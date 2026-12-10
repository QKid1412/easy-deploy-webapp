/**
 * Prisma ORM integration.
 *
 * Applies the project's committed migrations with `prisma migrate deploy`,
 * through the project's own package manager (its pinned `prisma` CLI, never
 * one bundled with this CLI). `migrate dev` and `db push` are never run: they
 * can reset or drop data, and migrations are created on the developer's
 * computer, not during a deploy.
 *
 * Everything else works as for Drizzle (see drizzle.ts and common.ts): each
 * pending `<migrations>/<timestamp>_<name>/migration.sql` is analysed first and
 * a destructive one stops and asks; the Neon backup (`beforeApply`) runs right
 * before `migrate deploy`; applied files are recorded per database. A CI run
 * has no record, so there Prisma's own `_prisma_migrations` table says what is
 * applied - and a failed migration recorded there stops the deploy with
 * Prisma's fix (`prisma migrate resolve`).
 *
 * Where things are (https://www.prisma.io/docs/orm/prisma-schema/overview/location):
 * the schema is the file or folder named by `migrations.configPath`, by
 * prisma.config.ts (`schema`), by package.json (`prisma.schema`), else
 * prisma/schema.prisma, schema.prisma or a prisma/schema/ folder. Migrations
 * sit next to the file with the `datasource` block unless prisma.config.ts
 * names `migrations.path`.
 */
import { stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { VibeConfig } from '../config/schema.js';
import { logger } from '../core/logger.js';
import { VibeError, errorMessage } from '../utils/errors.js';
import { run } from '../utils/exec.js';
import { listDir, pathExists, readJson, readText } from '../utils/fs.js';
import { analyzeSqlFiles } from './safety.js';
import {
  confirmDestructive,
  hashMigrations,
  migrationFingerprint,
  packageRunner,
  pendingFiles,
  tail,
  withDatabase,
  type MigrationFile,
  type MigrationRunOptions,
  type MigrationRunResult,
} from './common.js';

export interface PrismaSetup {
  /** True when the project looks like it uses Prisma. */
  detected: boolean;
  /** The schema file or folder, relative to the Prisma root. */
  schemaPath: string | null;
  /** prisma.config.ts (or another name Prisma reads), relative to the Prisma root. */
  configPath: string | null;
  /** The migrations folder, relative to the Prisma root (it may not exist yet). */
  migrationsDir: string | null;
  /** The `prisma` CLI is a dependency of the project. */
  hasPrismaCli: boolean;
  /** The datasource block's `provider`. */
  provider: string | null;
  /** `provider` in <migrations>/migration_lock.toml. */
  lockProvider: string | null;
  /** The variable the schema's `url = env("...")` reads (Prisma 6 and earlier). */
  urlEnv: string | null;
  /** The variable the schema's `directUrl = env("...")` reads. */
  directUrlEnv: string | null;
  /** The variable prisma.config.ts's `datasource.url` reads (Prisma 7: the CLI's URL). */
  cliUrlEnv: string | null;
}

/** The settings detection reads (a whole VibeConfig fits). */
export interface PrismaConfigView {
  deployment: { rootDirectory?: string };
  services: { orm: VibeConfig['services']['orm'] };
  migrations?: { configPath?: string; directory?: string };
}

/** One migration: `<migrations>/<name>/migration.sql`. */
export interface PrismaMigrationFile extends MigrationFile {
  /** The folder name, as `_prisma_migrations.migration_name` records it. */
  name: string;
}

const CONFIG_CANDIDATES = [
  'prisma.config.ts',
  'prisma.config.mts',
  'prisma.config.cts',
  'prisma.config.js',
  'prisma.config.mjs',
  'prisma.config.cjs',
  '.config/prisma.ts',
  'prisma7.config.ts',
];

const SCHEMA_CANDIDATES = ['prisma/schema.prisma', 'schema.prisma', 'prisma/schema'];

/** Postgres, as Prisma names it. Neon is Postgres; nothing else can be migrated there. */
const POSTGRES_PROVIDERS = ['postgresql', 'postgres'];

/**
 * Where Prisma lives: the repository root, or the website's subfolder
 * (deployment.rootDirectory) when its schema or config is there and not at
 * the root.
 */
export async function prismaRoot(projectRoot: string, config?: PrismaConfigView): Promise<string> {
  const sub = config?.deployment.rootDirectory;
  if (!sub) return projectRoot;
  const configured = config?.services.orm === 'prisma' ? config.migrations?.configPath : undefined;
  const candidates = [configured, ...CONFIG_CANDIDATES, ...SCHEMA_CANDIDATES].filter((name): name is string => Boolean(name));
  for (const candidate of candidates) if (await pathExists(join(projectRoot, candidate))) return projectRoot;
  for (const candidate of candidates) if (await pathExists(join(projectRoot, sub, candidate))) return join(projectRoot, sub);
  return projectRoot;
}

/** Inspects a project for a usable Prisma setup. */
export async function detectPrisma(repositoryRoot: string, config?: PrismaConfigView): Promise<PrismaSetup> {
  const root = await prismaRoot(repositoryRoot, config);

  let configPath: string | null = null;
  for (const candidate of CONFIG_CANDIDATES) {
    if (await pathExists(join(root, candidate))) {
      configPath = candidate;
      break;
    }
  }
  const prismaConfig = configPath ? parsePrismaConfig((await readText(join(root, configPath))) ?? '', configPath) : null;

  const packageJson = await readJson<{
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    prisma?: { schema?: unknown };
  }>(join(root, 'package.json'));

  // --- The schema -----------------------------------------------------------
  const configured = config?.services.orm === 'prisma' ? config.migrations?.configPath : undefined;
  const packageSchema = typeof packageJson?.prisma?.schema === 'string' ? packageJson.prisma.schema : undefined;
  let schemaPath: string | null = null;
  for (const candidate of [configured, prismaConfig?.schema, packageSchema, ...SCHEMA_CANDIDATES]) {
    if (candidate && (await pathExists(join(root, candidate)))) {
      schemaPath = posix.normalize(candidate.replace(/\\/g, '/')).replace(/\/$/, '');
      break;
    }
  }

  const schemaFiles = schemaPath ? await prismaSchemaFiles(root, schemaPath) : [];
  let datasource: Datasource | null = null;
  let datasourceFile: string | null = null;
  for (const file of schemaFiles) {
    const found = parseDatasource((await readText(join(root, file))) ?? '');
    if (found) {
      datasource = found;
      datasourceFile = file;
      break;
    }
  }

  // --- The migrations folder -----------------------------------------------
  const configuredDir = config?.services.orm === 'prisma' ? config.migrations?.directory : undefined;
  let migrationsDir: string | null = configuredDir ?? prismaConfig?.migrationsPath ?? null;
  if (!migrationsDir && schemaPath) {
    // Next to the file with the datasource block; for a folder without one,
    // inside the folder.
    const base = datasourceFile
      ? posix.dirname(datasourceFile)
      : (await isDirectory(join(root, schemaPath)))
        ? schemaPath
        : posix.dirname(schemaPath);
    migrationsDir = base === '.' ? 'migrations' : `${base}/migrations`;
  }

  const lock = migrationsDir ? await readText(join(root, migrationsDir, 'migration_lock.toml')) : null;
  const lockProvider = lock ? (/^\s*provider\s*=\s*"([^"]+)"/m.exec(lock)?.[1] ?? null) : null;

  const deps = { ...(packageJson?.dependencies ?? {}), ...(packageJson?.devDependencies ?? {}) };
  return {
    detected: Boolean(schemaPath ?? configPath ?? ('prisma' in deps || '@prisma/client' in deps)),
    schemaPath,
    configPath,
    migrationsDir,
    hasPrismaCli: 'prisma' in deps,
    provider: datasource?.provider ?? null,
    lockProvider,
    urlEnv: datasource?.urlEnv ?? null,
    directUrlEnv: datasource?.directUrlEnv ?? prismaConfig?.directUrlEnv ?? null,
    cliUrlEnv: prismaConfig?.urlEnv ?? null,
  };
}

/**
 * The variable names Neon should set for this schema: `pooled` for the app,
 * `direct` for migrations. A schema's `directUrl` (often DIRECT_URL) or a
 * Prisma 7 config's `datasource.url` names the direct one; otherwise Neon's
 * own DATABASE_URL_UNPOOLED is used.
 */
export function prismaVariables(setup: PrismaSetup): { pooled: string; direct: string } {
  const pooled = setup.urlEnv ?? 'DATABASE_URL';
  const direct = setup.directUrlEnv ?? (setup.cliUrlEnv !== pooled ? setup.cliUrlEnv : null) ?? 'DATABASE_URL_UNPOOLED';
  return { pooled, direct: direct === pooled ? 'DATABASE_URL_UNPOOLED' : direct };
}

/**
 * A variable the schema or prisma.config.ts reads that the deploy does not
 * set, or null. The app (and `prisma generate` at build time) would not find it.
 */
export function prismaVariableWarning(setup: PrismaSetup, config: VibeConfig): string | null {
  if (config.services.database !== 'neon') return null;
  const names = config.database?.neon.variables ?? { pooled: 'DATABASE_URL', direct: 'DATABASE_URL_UNPOOLED' };
  const set = new Set([names.pooled, ...(config.database?.neon.pooled === false ? [] : [names.direct])]);
  const missing = [setup.urlEnv, setup.directUrlEnv, setup.cliUrlEnv].filter(
    (name, index, all): name is string => Boolean(name) && !set.has(name as string) && all.indexOf(name) === index,
  );
  if (missing.length === 0) return null;
  const wanted = prismaVariables(setup);
  return (
    `Prisma reads ${missing.join(', ')}, which this deploy does not set (it sets ${[...set].join(', ')}). ` +
    `Set database.neon.variables in vibe.config.ts to { pooled: "${wanted.pooled}", direct: "${wanted.direct}" }, or re-run vibe-deploy init.`
  );
}

/** Why the schema cannot be migrated on Neon (not Postgres), or null. */
export function prismaProviderProblem(setup: PrismaSetup): string | null {
  if (setup.lockProvider && !POSTGRES_PROVIDERS.includes(setup.lockProvider)) {
    return `${setup.migrationsDir}/migration_lock.toml says the migrations were made for "${setup.lockProvider}", but Neon is PostgreSQL.`;
  }
  if (setup.provider && !POSTGRES_PROVIDERS.includes(setup.provider)) {
    return `The Prisma schema's datasource provider is "${setup.provider}", but Neon is PostgreSQL.`;
  }
  return null;
}

/** The error for prismaProviderProblem(). */
export function prismaProviderError(problem: string): VibeError {
  return new VibeError('This Prisma schema is not for PostgreSQL', {
    provider: 'prisma',
    reason: problem,
    fix: [
      'Set provider = "postgresql" in the datasource block of your Prisma schema.',
      'Migrations made for another database cannot run on Postgres: move the old migrations folder aside, then on your computer run: npx prisma migrate dev --name init',
      'Commit the new migrations folder (with migration_lock.toml), then deploy again.',
    ],
    changesMade: false,
  });
}

/** Every migration with a migration.sql, in Prisma's order (by folder name). */
export async function readPrismaMigrations(projectRoot: string, migrationsDir: string): Promise<PrismaMigrationFile[]> {
  const files: PrismaMigrationFile[] = [];
  for (const name of (await listDir(join(projectRoot, migrationsDir))).sort()) {
    const sql = await readText(join(projectRoot, migrationsDir, name, 'migration.sql'));
    if (sql !== null) files.push({ name, path: `${migrationsDir}/${name}/migration.sql`, sql });
  }
  return files;
}

/**
 * True when a schema file was saved after the newest migration: a model may
 * have changed with no migration made for it. Checked by modification time
 * (cheap, no shadow database), so it can only warn.
 */
export async function schemaNewerThanMigrations(
  projectRoot: string,
  setup: PrismaSetup,
  files: PrismaMigrationFile[],
): Promise<boolean> {
  if (!setup.schemaPath || files.length === 0) return false;
  const newest = async (paths: string[]) => {
    let time = 0;
    for (const path of paths) time = Math.max(time, (await stat(join(projectRoot, path)).catch(() => null))?.mtimeMs ?? 0);
    return time;
  };
  const schema = await newest(await prismaSchemaFiles(projectRoot, setup.schemaPath));
  // Slack for a checkout that writes files a moment apart.
  return schema > (await newest(files.map((file) => file.path))) + 2000;
}

/** What `_prisma_migrations` says: applied migration names, and failed ones. */
export interface PrismaAppliedInDatabase {
  applied: string[];
  /** Started, never finished, not rolled back: `migrate deploy` refuses to run. */
  failed: string[];
}

export type PrismaAppliedReader = (databaseUrl: string) => Promise<PrismaAppliedInDatabase | null>;

/**
 * Reads Prisma's `_prisma_migrations` table (in the URL's `schema`, default
 * public). A row is applied when `finished_at` is set and `rolled_back_at` is
 * not; failed when neither is set. A missing table means nothing was applied.
 * Any other failure returns null: the caller then treats every file as new.
 */
export async function readPrismaAppliedFromDatabase(databaseUrl: string): Promise<PrismaAppliedInDatabase | null> {
  let url = databaseUrl;
  let schema = 'public';
  try {
    const parsed = new URL(databaseUrl);
    schema = parsed.searchParams.get('schema') || 'public';
    // A Prisma-only parameter: Postgres itself would reject it.
    parsed.searchParams.delete('schema');
    url = parsed.toString();
  } catch {
    return null;
  }
  try {
    return await withDatabase(url, async (sql) => {
      const rows = await sql<Array<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }>>`
        select migration_name, finished_at, rolled_back_at from ${sql(schema)}._prisma_migrations`;
      return {
        applied: rows.filter((row) => row.finished_at !== null && row.rolled_back_at === null).map((row) => row.migration_name),
        failed: rows.filter((row) => row.finished_at === null && row.rolled_back_at === null).map((row) => row.migration_name),
      };
    });
  } catch (error) {
    // 42P01 undefined_table, 3F000 invalid_schema_name: never migrated.
    const code = (error as { code?: string }).code;
    if (code === '42P01' || code === '3F000') return { applied: [], failed: [] };
    logger.debug(`Could not read the applied Prisma migrations from the database: ${errorMessage(error)}`);
    return null;
  }
}

/** The migrations `_prisma_migrations` does not record as applied. */
export function pendingFromPrismaDatabase<T extends PrismaMigrationFile>(files: T[], applied: PrismaAppliedInDatabase): T[] {
  const names = new Set(applied.applied);
  return files.filter((file) => !names.has(file.name));
}

/** The fix for a migration Prisma recorded as failed. */
function resolveSteps(names: string[]): string[] {
  const name = names[0] ?? '<migration name>';
  return [
    `Check what the failed migration changed (Neon console -> SQL Editor), then undo or finish it by hand.`,
    `Undone: npx prisma migrate resolve --rolled-back "${name}"   (deploy then applies it again)`,
    `Finished by hand: npx prisma migrate resolve --applied "${name}"`,
    'Run that on your computer with DATABASE_URL set to this database\'s direct connection string, then deploy again: vibe-deploy deploy',
  ];
}

/**
 * Applies the committed migrations with `prisma migrate deploy`.
 * Returns without touching the database when there are no migrations.
 */
export async function runPrismaMigrations(options: MigrationRunOptions): Promise<MigrationRunResult> {
  const { config, databaseUrl } = options;
  const projectRoot = await prismaRoot(options.projectRoot, config);

  if (config.migrations?.enabled === false) {
    return { status: 'skipped', message: 'Migrations are disabled in vibe.config.ts.' };
  }

  const setup = await detectPrisma(projectRoot, config);
  if (!setup.schemaPath || !setup.migrationsDir) {
    return { status: 'skipped', message: 'No Prisma schema found (prisma/schema.prisma) - nothing to migrate.' };
  }
  if (!setup.hasPrismaCli) {
    return { status: 'skipped', message: 'prisma is not a dependency of this project - skipping migrations.' };
  }
  const problem = prismaProviderProblem(setup);
  if (problem) throw prismaProviderError(problem);

  const files = await readPrismaMigrations(projectRoot, setup.migrationsDir);
  if (files.length === 0) {
    logger.warn(
      `No Prisma migrations in ${setup.migrationsDir}/. Create the first one on your computer: npx prisma migrate dev --name init, then commit it.`,
    );
    return { status: 'no-changes', message: 'No migration files found.' };
  }
  if (await schemaNewerThanMigrations(projectRoot, setup, files)) {
    logger.warn(
      `${setup.schemaPath} changed after the newest migration. If you changed a model, create its migration on your computer ` +
        '(npx prisma migrate dev --name <change>) and commit it: a deploy only applies committed migrations.',
    );
  }

  // Already-applied files were checked (and confirmed) when they first ran.
  const { pending, fromDatabase, applied } = await pendingFiles(
    files,
    options,
    options.readPrismaApplied,
    pendingFromPrismaDatabase,
  );
  if (applied && applied.failed.length > 0) {
    throw new VibeError('A Prisma migration failed earlier, so no migration can run', {
      provider: 'prisma',
      reason: `_prisma_migrations records ${applied.failed.join(', ')} as started but never finished. Prisma applies nothing until that is resolved.`,
      fix: resolveSteps(applied.failed),
      changesMade: false,
    });
  }

  const analysis = analyzeSqlFiles(pending);
  const hash = hashMigrations(files);
  if (options.dryRun) {
    return { status: 'skipped', analysis, hash, message: 'Dry run - no migrations applied.' };
  }

  if (!(await confirmDestructive(analysis, options))) {
    return {
      status: 'declined',
      analysis,
      hash,
      message: 'Destructive migration declined - the database was not modified.',
    };
  }

  if (pending.length > 0) {
    const before = fromDatabase ? files.filter((file) => !pending.includes(file)).map(migrationFingerprint) : undefined;
    await options.beforeApply?.(pending.map((file) => file.path), before);
  }

  // Every name the schema or config reads points at the direct URL: the
  // CLI must not go through the pooler.
  const env: NodeJS.ProcessEnv = { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: '1' };
  for (const name of ['DATABASE_URL', 'DIRECT_URL', 'DATABASE_URL_UNPOOLED', setup.urlEnv, setup.directUrlEnv, setup.cliUrlEnv]) {
    if (name) env[name] = databaseUrl;
  }
  const runner = await packageRunner(projectRoot);
  // prisma.config.ts names the schema itself; otherwise say where it is.
  const schemaArgs = setup.configPath ? [] : ['--schema', setup.schemaPath];
  const migrate = await run(runner.command, [...runner.prefix, 'prisma', 'migrate', 'deploy', ...schemaArgs], {
    cwd: projectRoot,
    env,
    timeout: 10 * 60 * 1000,
  });

  if (!migrate.ok) {
    const output = migrate.stderr || migrate.stdout;
    // A migration that failed now (or earlier) blocks the next ones until resolved.
    const failedName = /Migration name:\s*(\S+)/.exec(output)?.[1] ?? /The `(\d{8,}_\w+)` migration/.exec(output)?.[1];
    throw new VibeError('Database migration failed', {
      provider: 'prisma',
      reason: tail(output, 30),
      fix: /P3009|P3018|failed migration/i.test(output)
        ? resolveSteps(failedName ? [failedName] : [])
        : [
            'Read the error above - it usually names the failing statement.',
            'The database may be partially migrated; fix the migration and re-run: vibe-deploy deploy',
          ],
      changesMade: true,
    });
  }

  return { status: 'applied', analysis, hash, appliedFiles: files.map(migrationFingerprint) };
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

interface Datasource {
  provider: string | null;
  urlEnv: string | null;
  directUrlEnv: string | null;
}

/** The `datasource` block of a .prisma file, or null when it has none. */
export function parseDatasource(text: string): Datasource | null {
  const code = text.replace(/\/\/.*$/gm, '');
  const block = /\bdatasource\s+\w+\s*\{([^}]*)\}/.exec(code)?.[1];
  if (block === undefined) return null;
  const env = (key: string) => new RegExp(`(?:^|\\s)${key}\\s*=\\s*env\\(\\s*"([^"]+)"\\s*\\)`).exec(block)?.[1] ?? null;
  return {
    provider: /(?:^|\s)provider\s*=\s*"([^"]+)"/.exec(block)?.[1] ?? null,
    urlEnv: env('url'),
    directUrlEnv: env('directUrl'),
  };
}

interface PrismaConfigValues {
  /** Relative to the Prisma root. */
  schema?: string;
  migrationsPath?: string;
  urlEnv?: string;
  directUrlEnv?: string;
}

/**
 * The few prisma.config.ts values that matter here, read as text (the file is
 * never executed): string-literal paths and `env("X")` / `process.env.X` URLs.
 */
export function parsePrismaConfig(text: string, configPath: string): PrismaConfigValues {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const base = posix.dirname(configPath.replace(/\\/g, '/'));
  const relative = (value: string | undefined) => (value === undefined ? undefined : posix.normalize(posix.join(base, value)));
  const literal = (pattern: RegExp) => pattern.exec(code)?.[2];
  const envName = (key: string) => {
    const match = new RegExp(
      `\\b${key}\\s*:\\s*(?:env\\(\\s*(['"\`])([A-Za-z_][A-Za-z0-9_]*)\\1\\s*\\)|process\\.env\\.([A-Za-z_][A-Za-z0-9_]*)|process\\.env\\[\\s*(['"\`])([A-Za-z_][A-Za-z0-9_]*)\\4\\s*\\])`,
    ).exec(code);
    return match ? (match[2] ?? match[3] ?? match[5]) : undefined;
  };
  return {
    schema: relative(literal(/\bschema\s*:\s*(['"`])([^'"`]+)\1/)),
    migrationsPath: relative(literal(/\bmigrations\s*:\s*\{[^}]*?\bpath\s*:\s*(['"`])([^'"`]+)\1/)),
    urlEnv: envName('url'),
    directUrlEnv: envName('directUrl'),
  };
}

/** The .prisma files of a schema: the file itself, or every one in the folder (recursively). */
async function prismaSchemaFiles(projectRoot: string, schemaPath: string): Promise<string[]> {
  if (!(await isDirectory(join(projectRoot, schemaPath)))) return [schemaPath];
  const files: string[] = [];
  const walk = async (folder: string, depth: number) => {
    for (const name of (await listDir(join(projectRoot, folder))).sort()) {
      const path = `${folder}/${name}`;
      if (name.endsWith('.prisma')) files.push(path);
      else if (depth < 4 && name !== 'migrations' && name !== 'node_modules' && (await isDirectory(join(projectRoot, path)))) {
        await walk(path, depth + 1);
      }
    }
  };
  await walk(schemaPath, 0);
  // The file named schema.prisma first: it usually holds the datasource block.
  return files.sort((a, b) => Number(!a.endsWith('/schema.prisma')) - Number(!b.endsWith('/schema.prisma')));
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}
