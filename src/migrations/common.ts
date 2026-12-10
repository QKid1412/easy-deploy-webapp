/**
 * What the Drizzle and Prisma runners share: the per-file record of what an
 * earlier deploy applied, the choice between that record and the database's
 * own, the destructive-change gate, the package runner, and the read-only
 * database connection used to ask what is applied.
 */
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { VibeConfig } from '../config/schema.js';
import type { MigrationState } from '../deployment/state.js';
import { logger } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { errorMessage } from '../utils/errors.js';
import { pathExists } from '../utils/fs.js';
import type { MigrationAnalysis } from './safety.js';
import type { AppliedReader } from './drizzle.js';
import type { PrismaAppliedReader } from './prisma.js';

/** One migration file: its path (relative to the ORM root) and contents. */
export interface MigrationFile {
  path: string;
  sql: string;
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
   * Runs right before the migrations are applied, only when files are
   * pending, with their paths (e.g. the Neon backup). Throwing stops the run
   * unmigrated. `applied` (fingerprints of the files already applied) is
   * passed when the database said so; otherwise the record in `previous` is
   * the answer.
   */
  beforeApply?: (pending: string[], applied?: string[]) => Promise<void>;
  /**
   * Asks the database what Drizzle already applied, used when `previous` has
   * no record (the engine passes it in CI). Omitted: every file counts as new.
   */
  readApplied?: AppliedReader;
  /** The same question for Prisma (`_prisma_migrations`). */
  readPrismaApplied?: PrismaAppliedReader;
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

export type MigrationRunner = (options: MigrationRunOptions) => Promise<MigrationRunResult>;

/**
 * Stable hash of the migration set. Saved after a successful run so preflight
 * can tell whether the current set was already applied.
 */
export function hashMigrations(files: MigrationFile[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(file.path);
    hash.update(file.sql);
  }
  return hash.digest('hex').slice(0, 16);
}

/** Identifies one migration file's exact contents. */
export function migrationFingerprint(file: MigrationFile): string {
  return `${file.path}:${createHash('sha256').update(file.sql).digest('hex').slice(0, 16)}`;
}

/**
 * The files an earlier deploy has not applied yet. A state written before
 * per-file fingerprints existed only has the hash of the whole set: when that
 * still matches, everything was applied; otherwise every file counts as new,
 * which asks once more rather than risk skipping a check.
 */
export function pendingMigrations<T extends MigrationFile>(files: T[], previous: MigrationState | undefined): T[] {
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
 * A migration's short name for messages: the file name, or for a Prisma
 * `<folder>/migration.sql` the folder (every file has the same name).
 */
export function migrationLabel(path: string): string {
  const normalised = path.replace(/\\/g, '/');
  const name = basename(normalised);
  return name === 'migration.sql' ? basename(dirname(normalised)) : name;
}

/**
 * Files not applied yet: from state's record when there is one, else from the
 * database itself (a CI run starts with no state), else all of them. With
 * `databaseFirst` the database is asked first and the record is the fallback.
 * `applied` is what the database said, when it was asked and answered.
 */
export async function pendingFiles<T extends MigrationFile, Applied>(
  files: T[],
  options: Pick<MigrationRunOptions, 'previous' | 'dryRun' | 'databaseFirst' | 'databaseUrl'>,
  read: ((databaseUrl: string) => Promise<Applied | null>) | undefined,
  fromDatabase: (files: T[], applied: Applied) => T[] | Promise<T[]>,
): Promise<{ pending: T[]; fromDatabase: boolean; applied?: Applied }> {
  const recorded = hasMigrationRecord(options.previous);
  const fromRecord = () => ({ pending: pendingMigrations(files, options.previous), fromDatabase: false });
  if (!read || options.dryRun || (recorded && !options.databaseFirst)) return fromRecord();

  const applied = await read(options.databaseUrl).catch(() => null);
  if (!applied) {
    if (recorded) {
      logger.warn("Could not read which migrations the database already has; using this computer's record instead.");
      return fromRecord();
    }
    logger.warn('Could not read which migrations the database already has; every migration file is checked as new.');
    return { pending: files, fromDatabase: false };
  }
  const pending = await fromDatabase(files, applied);
  logger.step(`The database has ${files.length - pending.length} of ${files.length} migration file(s) applied already`);
  return { pending, fromDatabase: true, applied };
}

/**
 * Lists destructive statements and asks for the typed confirmation. False
 * when declined; true when there is nothing destructive or it was approved.
 */
export async function confirmDestructive(
  analysis: MigrationAnalysis,
  options: Pick<MigrationRunOptions, 'database' | 'force'>,
): Promise<boolean> {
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
    if (!approved) return false;
  }

  for (const finding of analysis.risky) {
    logger.warn(`${finding.rule}: ${finding.message}`);
  }
  return true;
}

/** Picks the package runner that matches the project's lockfile. */
export async function packageRunner(projectRoot: string): Promise<{ command: string; prefix: string[] }> {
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
 * Runs `query` over a short-lived connection; null when it cannot connect.
 * The URL's own sslmode / channel_binding apply (Neon sets both); TLS is
 * required when it names none. Query errors are thrown to the caller.
 */
export async function withDatabase<T>(
  databaseUrl: string,
  query: (sql: import('postgres').Sql) => Promise<T>,
): Promise<T | null> {
  const { default: postgres } = await import('postgres');
  let sql: import('postgres').Sql;
  try {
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
    return await query(sql);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => undefined);
  }
}

export function tail(text: string, lines: number): string {
  return text.split('\n').slice(-lines).join('\n');
}
