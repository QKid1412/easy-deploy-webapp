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
  type MigrationRunOptions,
  type MigrationRunResult,
} from './common.js';

// Shared with the Prisma runner; still exported from here for existing callers.
export {
  hashMigrations,
  hasMigrationRecord,
  migrationFingerprint,
  pendingMigrations,
  type MigrationRunOptions,
  type MigrationRunResult,
} from './common.js';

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
  try {
    return await withDatabase(databaseUrl, async (sql) => {
      const rows = await sql<Array<{ hash: string; created_at: string | number | null }>>`
        select hash, created_at from drizzle.__drizzle_migrations`;
      const times = rows.map((row) => Number(row.created_at)).filter((value) => Number.isFinite(value));
      return { hashes: rows.map((row) => row.hash), lastCreatedAt: times.length > 0 ? Math.max(...times) : null };
    });
  } catch (error) {
    // 42P01 undefined_table, 3F000 invalid_schema_name: never migrated.
    const code = (error as { code?: string }).code;
    if (code === '42P01' || code === '3F000') return { hashes: [], lastCreatedAt: null };
    logger.debug(`Could not read the applied migrations from the database: ${errorMessage(error)}`);
    return null;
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
  const { pending, fromDatabase } = await pendingFiles(files, options, options.readApplied, async (all, applied) =>
    pendingFromDatabase(all, applied, await readJournal(projectRoot, migrationsDir)),
  );
  const analysis = analyzeSqlFiles(pending);
  const hash = hashMigrations(files);

  if (options.dryRun) {
    return { status: 'skipped', analysis, hash, message: 'Dry run - no migrations applied.' };
  }

  // --- 3. Gate on destructive changes -------------------------------------
  if (!(await confirmDestructive(analysis, options))) {
    return {
      status: 'declined',
      analysis,
      hash,
      message: 'Destructive migration declined - the database was not modified.',
    };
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
