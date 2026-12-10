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
 * .vibe-deploy/state.json) are not asked about again. When files are pending,
 * `beforeApply` (the engine's Neon backup) runs just before `migrate`.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { VibeConfig } from '../config/schema.js';
import type { MigrationState } from '../deployment/state.js';
import { logger } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { VibeError } from '../utils/errors.js';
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
   */
  beforeApply?: (pending: string[]) => Promise<void>;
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

  // --- 1. Generate SQL from the schema ------------------------------------
  if (settings?.generate !== false && !options.dryRun) {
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
  }

  // --- 2. Analyse what is about to run ------------------------------------
  const migrationsDir = settings?.directory ?? setup.migrationsDir ?? 'drizzle';
  const files = await readMigrationFiles(projectRoot, migrationsDir);

  if (files.length === 0) {
    return { status: 'no-changes', message: 'No migration files found.' };
  }

  // Already-applied files were checked (and confirmed) when they first ran.
  const pending = pendingMigrations(files, options.previous);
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
  if (pending.length > 0) await options.beforeApply?.(pending.map((file) => file.path));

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

function tail(text: string, lines: number): string {
  return text.split('\n').slice(-lines).join('\n');
}
