/**
 * Drizzle ORM integration.
 *
 * Runs `drizzle-kit generate` and `drizzle-kit migrate` through the project's
 * own package manager, so the project's pinned drizzle-kit version is used -
 * never a copy bundled with this CLI.
 *
 * Every .sql file not yet applied is analysed before `migrate` runs: a
 * migration that can destroy data stops and asks, and declining leaves the
 * database untouched. Files applied by an earlier deploy (recorded in
 * .vibe-deploy/state.json) are not asked about again. A CI run starts with no
 * such record, so there the database's own Drizzle table says what was
 * applied. When files are pending, `beforeApply` (the engine's Neon backup)
 * runs just before `migrate`.
 */
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { inGitHubActions } from '../ci/runner.js';
import type { VibeConfig } from '../config/schema.js';
import type { MigrationState } from '../deployment/state.js';
import { logger } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { VibeError, errorMessage } from '../utils/errors.js';
import { run } from '../utils/exec.js';
import { listDir, pathExists, readJson, readText } from '../utils/fs.js';
import { analyzeSqlFiles, type MigrationAnalysis } from './safety.js';

export interface DrizzleSetup {
  /** True when the project looks like it uses Drizzle. */
  detected: boolean;
  configPath: string | null;
  migrationsDir: string | null;
  schemaPath: string | null;
  /** drizzle-kit is resolvable from the project. */
  hasDrizzleKit: boolean;
}

const CONFIG_CANDIDATES = [
  'drizzle.config.ts',
  'drizzle.config.js',
  'drizzle.config.mjs',
  'drizzle.config.json',
];

const SCHEMA_CANDIDATES = [
  'src/db/schema.ts',
  'src/lib/db/schema.ts',
  'db/schema.ts',
  'lib/db/schema.ts',
  'app/db/schema.ts',
  'src/schema.ts',
  'schema.ts',
];

/**
 * Where Drizzle lives: the repository root, or the website's subfolder
 * (deployment.rootDirectory, e.g. "frontend") when its config is there.
 */
export async function drizzleRoot(projectRoot: string, config?: VibeConfig): Promise<string> {
  const sub = config?.deployment.rootDirectory;
  if (!sub) return projectRoot;
  const candidates = [config?.migrations?.configPath, ...CONFIG_CANDIDATES].filter((name): name is string => Boolean(name));
  for (const candidate of candidates) if (await pathExists(join(projectRoot, candidate))) return projectRoot;
  for (const candidate of candidates) if (await pathExists(join(projectRoot, sub, candidate))) return join(projectRoot, sub);
  return projectRoot;
}

/** Inspects a project for a usable Drizzle setup. */
export async function detectDrizzle(
  repositoryRoot: string,
  config?: VibeConfig,
): Promise<DrizzleSetup> {
  const projectRoot = await drizzleRoot(repositoryRoot, config);
  let configPath: string | null = null;

  const configured = config?.migrations?.configPath;
  if (configured && (await pathExists(join(projectRoot, configured)))) {
    configPath = configured;
  } else {
    for (const candidate of CONFIG_CANDIDATES) {
      if (await pathExists(join(projectRoot, candidate))) {
        configPath = candidate;
        break;
      }
    }
  }

  const migrationsDirName = config?.migrations?.directory ?? 'drizzle';
  const migrationsDir = (await pathExists(join(projectRoot, migrationsDirName)))
    ? migrationsDirName
    : null;

  let schemaPath: string | null = null;
  for (const candidate of SCHEMA_CANDIDATES) {
    if (await pathExists(join(projectRoot, candidate))) {
      schemaPath = candidate;
      break;
    }
  }

  const packageJson = await readJson<{
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>(join(projectRoot, 'package.json'));

  const deps = { ...(packageJson?.dependencies ?? {}), ...(packageJson?.devDependencies ?? {}) };
  const hasDrizzleKit = 'drizzle-kit' in deps;

  return {
    detected: Boolean(configPath ?? migrationsDir ?? 'drizzle-orm' in deps),
    configPath,
    migrationsDir,
    schemaPath,
    hasDrizzleKit,
  };
}

/** Reads every `.sql` file in the migrations directory. */
export async function readMigrationFiles(
  projectRoot: string,
  migrationsDir: string,
): Promise<Array<{ path: string; sql: string }>> {
  const absolute = join(projectRoot, migrationsDir);
  const entries = await listDir(absolute);
  const files: Array<{ path: string; sql: string }> = [];

  for (const entry of entries.filter((name) => name.endsWith('.sql')).sort()) {
    const sql = await readText(join(absolute, entry));
    if (sql) files.push({ path: `${migrationsDir}/${entry}`, sql });
  }

  return files;
}

/**
 * Stable hash of the migration set. Saved after a successful run so preflight
 * can tell whether the current set was already applied.
 */
export function hashMigrations(files: Array<{ path: string; sql: string }>): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(file.path);
    hash.update(file.sql);
  }
  return hash.digest('hex').slice(0, 16);
}

/** Identifies one migration file's exact contents. */
export function migrationFingerprint(file: { path: string; sql: string }): string {
  return `${file.path}:${createHash('sha256').update(file.sql).digest('hex').slice(0, 16)}`;
}

/**
 * The files an earlier deploy has not applied yet. A state written before
 * per-file fingerprints existed only has the hash of the whole set: when that
 * still matches, everything was applied; otherwise every file counts as new,
 * which asks once more rather than risk skipping a check.
 */
export function pendingMigrations<T extends { path: string; sql: string }>(files: T[], previous: MigrationState | undefined): T[] {
  if (previous?.appliedFiles) {
    const applied = new Set(previous.appliedFiles);
    return files.filter((file) => !applied.has(migrationFingerprint(file)));
  }
  if (previous?.lastAppliedHash && previous.lastAppliedHash === hashMigrations(files)) return [];
  return files;
}

/** True when state records what an earlier deploy applied to this database. */
export function hasMigrationRecord(previous: MigrationState | undefined): boolean {
  return Boolean(previous?.appliedFiles || previous?.lastAppliedHash);
}

/**
 * What Drizzle itself recorded in the database (`drizzle.__drizzle_migrations`):
 * the sha256 of each applied file and the journal time (`when`) of the newest.
 */
export interface AppliedInDatabase {
  hashes: string[];
  /** Largest `created_at`, or null when nothing was applied. */
  lastCreatedAt: number | null;
}

/** Reads Drizzle's record from the database; null when it cannot be read. */
export type AppliedReader = (databaseUrl: string) => Promise<AppliedInDatabase | null>;

/**
 * Reads `drizzle.__drizzle_migrations` (drizzle-kit's default table). A
 * missing table means nothing was applied. Any other failure returns null:
 * the caller then treats every file as new, as before.
 */
export async function readAppliedFromDatabase(databaseUrl: string): Promise<AppliedInDatabase | null> {
  const { default: postgres } = await import('postgres');
  let sql: ReturnType<typeof postgres>;
  try {
    // The URL's own sslmode / channel_binding apply (Neon sets both); TLS
    // is required when it names none.
    const sslmode = new URL(databaseUrl).searchParams.get('sslmode');
    sql = postgres(databaseUrl, {
      ...(sslmode ? {} : { ssl: 'require' as const }),
      max: 1,
      connect_timeout: 20,
      idle_timeout: 1,
      onnotice: () => undefined,
    });
  } catch (error) {
    logger.debug(`Could not connect to read the applied migrations: ${errorMessage(error)}`);
    return null;
  }
  try {
    const rows = await sql<Array<{ hash: string; created_at: string | number | null }>>`
      select hash, created_at from drizzle.__drizzle_migrations`;
    const times = rows.map((row) => Number(row.created_at)).filter((value) => Number.isFinite(value));
    return { hashes: rows.map((row) => row.hash), lastCreatedAt: times.length > 0 ? Math.max(...times) : null };
  } catch (error) {
    // 42P01 undefined_table, 3F000 invalid_schema_name: never migrated.
    const code = (error as { code?: string }).code;
    if (code === '42P01' || code === '3F000') return { hashes: [], lastCreatedAt: null };
    logger.debug(`Could not read the applied migrations from the database: ${errorMessage(error)}`);
    return null;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => undefined);
  }
}

/** sha256 of a file as Drizzle hashes it, for either line ending a checkout may have. */
function drizzleHashes(sql: string): string[] {
  const lf = sql.replace(/\r\n/g, '\n');
  return [...new Set([sql, lf, lf.replace(/\n/g, '\r\n')])].map((text) => createHash('sha256').update(text).digest('hex'));
}

/**
 * The files Drizzle has not applied to the database yet, by Drizzle's own
 * rule: a journal entry is applied when its `when` is not after the newest
 * `created_at`. Files missing from the journal are never run by Drizzle, so
 * they are not pending. Without a journal, a file is applied when its hash is
 * recorded (with either line ending: a Windows and a Linux checkout differ).
 */
export function pendingFromDatabase<T extends { path: string; sql: string }>(
  files: T[],
  applied: AppliedInDatabase,
  journal: Array<{ tag: string; when: number }> | null,
): T[] {
  if (journal) {
    const when = new Map(journal.map((entry) => [entry.tag, entry.when]));
    return files.filter((file) => {
      const time = when.get(basename(file.path).replace(/\.sql$/, ''));
      if (time === undefined) return false;
      return applied.lastCreatedAt === null || time > applied.lastCreatedAt;
    });
  }
  const hashes = new Set(applied.hashes);
  return files.filter((file) => !drizzleHashes(file.sql).some((hash) => hashes.has(hash)));
}

/** Drizzle's journal (`<migrations>/meta/_journal.json`), or null. */
async function readJournal(projectRoot: string, migrationsDir: string): Promise<Array<{ tag: string; when: number }> | null> {
  const journal = await readJson<{ entries?: Array<{ tag?: unknown; when?: unknown }> }>(
    join(projectRoot, migrationsDir, 'meta', '_journal.json'),
  );
  if (!journal || !Array.isArray(journal.entries)) return null;
  return journal.entries
    .filter((entry) => typeof entry.tag === 'string' && typeof entry.when === 'number')
    .map((entry) => ({ tag: entry.tag as string, when: entry.when as number }));
}

export interface MigrationRunOptions {
  projectRoot: string;
  config: VibeConfig;
  /** What earlier deploys applied - decides which files still need checking. */
  previous?: MigrationState;
  /** Connection string used for the migration. Prefer a direct (unpooled) URL. */
  databaseUrl: string;
  /** Which database `databaseUrl` is (the Neon preview branch or production). Default production. */
  database?: 'production' | 'preview';
  dryRun: boolean;
  assumeYes: boolean;
  /** Skip the destructive-change confirmation. Only set by --force. */
  force: boolean;
  /**
   * Runs right before `drizzle-kit migrate`, only when files are pending,
   * with their paths (e.g. the Neon backup). Throwing stops the run unmigrated.
   * `applied` (fingerprints of the files already applied) is passed when the
   * database said so; otherwise the record in `previous` is the answer.
   */
  beforeApply?: (pending: string[], applied?: string[]) => Promise<void>;
  /**
   * Asks the database what Drizzle already applied, used when `previous` has
   * no record (the engine passes it in CI). Omitted: every file counts as new.
   */
  readApplied?: AppliedReader;
  /**
   * Ask the database even when `previous` has a record, which then serves only
   * if the database cannot be read. Set when GitHub Actions also deploys the
   * project: migrations it applied are not in this computer's record.
   */
  databaseFirst?: boolean;
}

export interface MigrationRunResult {
  status: 'applied' | 'skipped' | 'no-changes' | 'declined';
  /** Analysis of the files not applied before this run. */
  analysis?: MigrationAnalysis;
  hash?: string;
  /** Fingerprints of every migration file, once applied. */
  appliedFiles?: string[];
  message?: string;
}

/** Picks the package runner that matches the project's lockfile. */
async function packageRunner(projectRoot: string): Promise<{ command: string; prefix: string[] }> {
  if (await pathExists(join(projectRoot, 'pnpm-lock.yaml'))) {
    return { command: 'pnpm', prefix: ['exec'] };
  }
  if (await pathExists(join(projectRoot, 'yarn.lock'))) {
    return { command: 'yarn', prefix: [] };
  }
  if (await pathExists(join(projectRoot, 'bun.lockb'))) {
    return { command: 'bunx', prefix: [] };
  }
  return { command: 'npx', prefix: ['--no-install'] };
}

/**
 * Generates (optionally) and applies migrations.
 * Returns without touching the database when there are no migration files.
 */
export async function runMigrations(options: MigrationRunOptions): Promise<MigrationRunResult> {
  const { config, databaseUrl } = options;
  const projectRoot = await drizzleRoot(options.projectRoot, config);
  const settings = config.migrations;

  if (settings?.enabled === false) {
    return { status: 'skipped', message: 'Migrations are disabled in vibe.config.ts.' };
  }

  const setup = await detectDrizzle(projectRoot, config);

  if (!setup.configPath) {
    return {
      status: 'skipped',
      message: 'No drizzle.config.ts found - nothing to migrate.',
    };
  }

  if (!setup.hasDrizzleKit) {
    return {
      status: 'skipped',
      message: 'drizzle-kit is not a dependency of this project - skipping migrations.',
    };
  }

  const runner = await packageRunner(projectRoot);
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    // Several drizzle.config.ts templates read one of these instead.
    DATABASE_URL_UNPOOLED: databaseUrl,
    POSTGRES_URL: databaseUrl,
  };

  const migrationsDir = settings?.directory ?? setup.migrationsDir ?? 'drizzle';

  // --- 1. Generate SQL from the schema ------------------------------------
  if (settings?.generate !== false && !options.dryRun) {
    const before = new Set((await readMigrationFiles(projectRoot, migrationsDir)).map((file) => file.path));
    const generate = await run(
      runner.command,
      [...runner.prefix, 'drizzle-kit', 'generate', '--config', setup.configPath],
      { cwd: projectRoot, env, timeout: 5 * 60 * 1000 },
    );

    if (!generate.ok) {
      throw new VibeError('drizzle-kit generate failed', {
        provider: 'drizzle',
        reason: tail(generate.stderr || generate.stdout, 30),
        fix: [
          'Fix the schema errors above.',
          `Reproduce locally: npx drizzle-kit generate --config ${setup.configPath}`,
        ],
        changesMade: false,
      });
    }

    // A file generated on a CI runner is applied, then thrown away with the
    // runner: the repository would never have it, and the next generate on a
    // computer would produce it again and fail on the changed database.
    if (inGitHubActions()) {
      const created = (await readMigrationFiles(projectRoot, migrationsDir)).filter((file) => !before.has(file.path));
      if (created.length > 0) {
        throw new VibeError('The schema has changes with no committed migration', {
          provider: 'drizzle',
          reason: `drizzle-kit generate created ${created.map((file) => file.path).join(', ')} on the CI runner. Nothing was applied.`,
          fix: [
            `On your computer: npx drizzle-kit generate --config ${setup.configPath}`,
            'Commit the new files in the migrations folder and push.',
          ],
          changesMade: false,
        });
      }
    }
  }

  // --- 2. Analyse what is about to run ------------------------------------
  const files = await readMigrationFiles(projectRoot, migrationsDir);

  if (files.length === 0) {
    return { status: 'no-changes', message: 'No migration files found.' };
  }

  // Already-applied files were checked (and confirmed) when they first ran.
  const { pending, fromDatabase } = await pendingFiles(files, options, projectRoot, migrationsDir);
  const analysis = analyzeSqlFiles(pending);
  const hash = hashMigrations(files);

  if (options.dryRun) {
    return { status: 'skipped', analysis, hash, message: 'Dry run - no migrations applied.' };
  }

  // --- 3. Gate on destructive changes -------------------------------------
  if (analysis.destructive.length > 0) {
    logger.print('');
    logger.failure('This migration contains destructive statements:');
    for (const finding of analysis.destructive) {
      logger.print(`    ${finding.file ?? ''}`);
      logger.print(`      ${finding.message}`);
      logger.print(`      ${finding.statement}`);
    }
    logger.print('');

    const preview = options.database === 'preview';
    const approved = await ui.confirmDangerous({
      message: `This will permanently delete data from your ${preview ? 'preview' : 'production'} database.`,
      detail: 'vibe-deploy never runs a destructive migration without an explicit confirmation.',
      force: options.force,
      // A destructive migration is irreversible: a yes/no is not enough.
      phrase: preview ? 'DELETE PREVIEW DATA' : 'DELETE PRODUCTION DATA',
    });

    if (!approved) {
      return {
        status: 'declined',
        analysis,
        hash,
        message: 'Destructive migration declined - the database was not modified.',
      };
    }
  }

  for (const finding of analysis.risky) {
    logger.warn(`${finding.rule}: ${finding.message}`);
  }

  // --- 4. Apply ------------------------------------------------------------
  if (pending.length > 0) {
    const applied = fromDatabase ? files.filter((file) => !pending.includes(file)).map(migrationFingerprint) : undefined;
    await options.beforeApply?.(pending.map((file) => file.path), applied);
  }

  const migrate = await run(
    runner.command,
    [...runner.prefix, 'drizzle-kit', 'migrate', '--config', setup.configPath],
    { cwd: projectRoot, env, timeout: 10 * 60 * 1000 },
  );

  if (!migrate.ok) {
    throw new VibeError('Database migration failed', {
      provider: 'drizzle',
      reason: tail(migrate.stderr || migrate.stdout, 30),
      fix: [
        'Read the error above - it usually names the failing statement.',
        'The database may be partially migrated; fix the schema and re-run: vibe-deploy deploy',
      ],
      changesMade: true,
    });
  }

  return { status: 'applied', analysis, hash, appliedFiles: files.map(migrationFingerprint) };
}

/**
 * Files not applied yet: from state's record when there is one, else from the
 * database itself (a CI run starts with no state), else all of them. With
 * `databaseFirst` the database is asked first and the record is the fallback.
 */
async function pendingFiles<T extends { path: string; sql: string }>(
  files: T[],
  options: MigrationRunOptions,
  projectRoot: string,
  migrationsDir: string,
): Promise<{ pending: T[]; fromDatabase: boolean }> {
  const recorded = hasMigrationRecord(options.previous);
  const fromRecord = () => ({ pending: pendingMigrations(files, options.previous), fromDatabase: false });
  if (!options.readApplied || options.dryRun || (recorded && !options.databaseFirst)) return fromRecord();

  const applied = await options.readApplied(options.databaseUrl).catch(() => null);
  if (!applied) {
    if (recorded) {
      logger.warn("Could not read which migrations the database already has; using this computer's record instead.");
      return fromRecord();
    }
    logger.warn('Could not read which migrations the database already has; every migration file is checked as new.');
    return { pending: files, fromDatabase: false };
  }
  const pending = pendingFromDatabase(files, applied, await readJournal(projectRoot, migrationsDir));
  logger.step(`The database has ${files.length - pending.length} of ${files.length} migration file(s) applied already`);
  return { pending, fromDatabase: true };
}

function tail(text: string, lines: number): string {
  return text.split('\n').slice(-lines).join('\n');
}
