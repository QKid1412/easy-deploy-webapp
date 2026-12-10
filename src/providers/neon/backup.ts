/**
 * A Neon backup right before migrations are applied.
 *
 * When Drizzle or Prisma is about to apply at least one pending migration to a Neon
 * database, the branch being migrated (production's, or the preview branch on
 * a preview deploy) is first copied to a new branch named
 * "vibe-backup-<UTC yyyymmdd-hhmmss>". The copy has no compute, so it costs
 * storage only. It is recorded in state.neon.backups with what a restore needs
 * (the parent branch, the time, the LSN). If the copy cannot be made, nothing
 * is migrated.
 *
 * Afterwards, only the newest `migrations.keepBackups` backups of that
 * database are kept: older ones recorded in state are deleted. A branch
 * vibe-deploy did not record is never deleted, and a failed delete is a
 * warning, never an error.
 *
 * `vibe-deploy rollback --database` restores production from the newest
 * production backup (restoreFromBackup, src/deployment/rollback.ts).
 */
import { migrationBackups } from '../../config/schema.js';
import { logger } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import type { NeonBackupState } from '../../deployment/state.js';
import { VibeError, errorMessage } from '../../utils/errors.js';
import type { DeploymentContext } from '../types.js';
import { sleep } from '../../utils/http.js';
import {
  NEON_OPERATION_DONE,
  NEON_OPERATION_FAILED,
  type NeonBranch,
  type NeonClient,
  isBranchLimitError,
  neonClient,
} from './client.js';

export type BackupDatabase = NeonBackupState['database'];

/** "vibe-backup-20261210-071530" for 2026-12-10 07:15:30 UTC. */
export function backupBranchName(now: Date): string {
  const iso = now.toISOString();
  return `vibe-backup-${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`;
}

/**
 * The one line printed after a backup: where it is and how to restore from it.
 * For production the main route is `vibe-deploy rollback --database`, which
 * also resets the migration record. The fallbacks restore the data only: the
 * neonctl command (the backup branch is a restore source from the CLI or API,
 * not from the console, whose Backup & Restore page only takes a root branch),
 * or production's own history in the console, which reaches back as far as
 * the plan's history window (6 hours on Free).
 */
export function restoreHint(backup: NeonBackupState, projectId: string): string {
  const parent = backup.parentBranchName ?? backup.parentBranchId;
  const stamp = backup.name.replace(/^vibe-backup-/, '');
  const when = backup.createdAt.slice(0, 19).replace('T', ' ');
  const command = `npx neonctl branches restore ${arg(parent)} ${arg(backup.name)} --project-id ${projectId} --preserve-under-name ${arg(`${parent}-replaced-${stamp}`)}`;
  if (backup.database === 'production') {
    return (
      `Backup saved: Neon branch "${backup.name}" holds "${parent}" from before these migrations. ` +
      `To undo them: vibe-deploy rollback --database (fallback: ${command}; or, within your plan's history window, ` +
      `Neon console -> branch "${parent}" -> Backup & Restore -> Restore from history to ${when} UTC).`
    );
  }
  return `Backup saved: Neon branch "${backup.name}" holds "${parent}" from before these migrations. To undo them: ${command}.`;
}

/** "main-replaced-20261210-071530": where production's state before a restore is kept. */
export function preservedBranchName(branchName: string, now: Date): string {
  return `${branchName}-replaced-${backupBranchName(now).replace(/^vibe-backup-/, '')}`;
}

function arg(value: string): string {
  return /^[\w.-]+$/.test(value) ? value : JSON.stringify(value);
}

/**
 * Backs up the branch `database` uses, then prunes older backups. Throws a
 * VibeError (nothing migrated) when the backup cannot be created.
 */
export async function backupBeforeMigrating(
  context: DeploymentContext,
  input: {
    database: BackupDatabase;
    migrations: string[];
    /** Fingerprints already applied, when the database itself said (else state's record). */
    appliedBefore?: string[];
    now?: Date;
  },
): Promise<NeonBackupState> {
  const keep = migrationBackups(context.config)?.keep ?? 2;
  const neon = context.state.neon;
  const preview = input.database === 'preview';
  const appliedBefore = input.appliedBefore ?? (preview ? neon?.previewMigrations : context.state.migrations)?.appliedFiles;
  const parentBranchId = preview ? neon?.previewBranchId : neon?.branchId;
  const parentBranchName = preview ? neon?.previewBranchName : neon?.branchName;
  const projectId = neon?.projectId;

  const now = input.now ?? new Date();
  const base = backupBranchName(now);
  const taken = new Set((neon?.backups ?? []).map((backup) => backup.name));
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;

  if (!projectId || !parentBranchId) {
    throw backupFailed(
      new Error(`The Neon ${preview ? 'preview branch' : 'project or branch'} is not recorded in .vibe-deploy/state.json.`),
      { name, database: input.database, parent: parentBranchName },
    );
  }

  let created: { client: NeonClient; branch: NeonBranch };
  try {
    const { client } = await neonClient();
    const branch = await ui.withSpinner(`Backing up the ${input.database} database to Neon branch "${name}"`, async () =>
      client.createBackupBranch({ projectId, parentId: parentBranchId, name }),
    );
    created = { client, branch };
  } catch (error) {
    throw backupFailed(error, { name, database: input.database, parent: parentBranchName ?? parentBranchId });
  }
  const { client, branch } = created;

  const backup: NeonBackupState = {
    id: branch.id,
    name: branch.name ?? name,
    createdAt: branch.created_at ? new Date(branch.created_at).toISOString() : now.toISOString(),
    parentBranchId,
    ...(parentBranchName ? { parentBranchName } : {}),
    ...(branch.parent_lsn ? { parentLsn: branch.parent_lsn } : {}),
    database: input.database,
    migrations: [...input.migrations],
    // Empty when nothing had been applied yet: a restore puts exactly this back.
    appliedBefore: [...(appliedBefore ?? [])],
  };
  await context.saveState((state) => {
    state.neon = { ...state.neon, backups: [...(state.neon?.backups ?? []), backup] };
  });
  logger.success(restoreHint(backup, projectId));

  await pruneBackups(context, client, projectId, input.database, keep);
  return backup;
}

/**
 * Deletes this database's recorded backups beyond the newest `keep`. Never
 * touches a branch that is not in state.neon.backups, nor the branches the
 * deploy uses.
 */
async function pruneBackups(
  context: DeploymentContext,
  client: NeonClient,
  projectId: string,
  database: BackupDatabase,
  keep: number,
): Promise<void> {
  const recorded = context.state.neon?.backups ?? [];
  const inUse = new Set([context.state.neon?.branchId, context.state.neon?.previewBranchId]);
  const newestFirst = recorded
    .map((backup, index) => ({ backup, index }))
    .filter(({ backup }) => backup.database === database)
    .sort((a, b) => b.backup.createdAt.localeCompare(a.backup.createdAt) || b.index - a.index)
    .map(({ backup }) => backup);

  for (const old of newestFirst.slice(keep)) {
    if (inUse.has(old.id)) continue;
    try {
      await client.deleteBranch(projectId, old.id);
    } catch (error) {
      logger.warn(
        `Could not delete the older backup branch "${old.name}" (${error instanceof VibeError ? (error.reason ?? error.message) : errorMessage(error)}). ` +
          'It is kept and retried on the next backup; delete it in the Neon console (Branches) if you no longer need it.',
      );
      continue;
    }
    await context.saveState((state) => {
      if (state.neon?.backups) state.neon.backups = state.neon.backups.filter((backup) => backup.id !== old.id);
    });
    logger.info(`Deleted the older backup branch "${old.name}" (keeping the newest ${keep})`);
  }
}

/** The newest recorded backup of the production database, or undefined. */
export function newestProductionBackup(backups: NeonBackupState[] | undefined): NeonBackupState | undefined {
  return (backups ?? [])
    .map((backup, index) => ({ backup, index }))
    .filter(({ backup }) => backup.database === 'production')
    .sort((a, b) => b.backup.createdAt.localeCompare(a.backup.createdAt) || b.index - a.index)[0]?.backup;
}

/**
 * Restores `branchId` to the head of the backup branch and waits for Neon to
 * finish. The branch keeps its id, name and connection strings; its previous
 * state becomes the branch `preserveName`, which also takes over its children
 * (the preview branch, older backups).
 */
export async function restoreFromBackup(
  client: NeonClient,
  input: { projectId: string; branchId: string; backupId: string; preserveName: string; timeoutMs?: number },
): Promise<NeonBranch> {
  const { branch, operations } = await client.restoreBranch({
    projectId: input.projectId,
    branchId: input.branchId,
    sourceBranchId: input.backupId,
    preserveUnderName: input.preserveName,
  });
  const started = Date.now();
  for (const first of operations) {
    let operation = first;
    while (!NEON_OPERATION_DONE.includes(operation.status)) {
      if (NEON_OPERATION_FAILED.includes(operation.status)) {
        throw new VibeError(`Neon could not finish the restore (${operation.action ?? 'operation'} ${operation.status})`, {
          provider: 'neon',
          changesMade: true,
        });
      }
      if (Date.now() - started > (input.timeoutMs ?? 5 * 60 * 1000)) {
        throw new VibeError('Timed out waiting for Neon to finish the restore', {
          provider: 'neon',
          fix: ['It may still finish: check the branch in the Neon console (Branches).'],
          changesMade: true,
        });
      }
      await sleep(2000);
      operation = await client.getOperation(input.projectId, operation.id);
    }
  }
  return branch;
}

function backupFailed(
  error: unknown,
  input: { name: string; database: BackupDatabase; parent?: string },
): VibeError {
  const limit = isBranchLimitError(error);
  const said = error instanceof VibeError ? (error.reason ?? error.message) : errorMessage(error);
  const branch = input.parent ? ` (Neon branch "${input.parent}")` : '';
  return new VibeError('Database backup failed - nothing was migrated', {
    provider: 'neon',
    reason:
      `Before applying migrations, vibe-deploy copies the ${input.database} database${branch} to a backup branch, ` +
      `and could not create "${input.name}": ${said}` +
      (limit ? ' Your Neon plan allows a limited number of branches per project.' : ''),
    fix: [
      ...(limit
        ? ['Delete Neon branches you no longer use: Neon console -> your project -> Branches.', 'Then re-run: vibe-deploy deploy']
        : [
            'Re-run: vibe-deploy deploy',
            'If Neon says the branch limit is reached, delete branches you no longer use: Neon console -> your project -> Branches.',
          ]),
      'Or migrate without a backup: set migrations.backup to false in vibe.config.ts.',
    ],
    changesMade: true,
    status: error instanceof VibeError ? error.status : undefined,
    cause: error,
  });
}
