/**
 * `vibe-deploy rollback`: put production back to the previous working
 * version.
 *
 *   database (Neon)   only with --database and a typed confirmation: the
 *                     production branch is restored from the newest backup
 *                     taken before migrations; its state just before the
 *                     restore is kept in a "<branch>-replaced-<UTC>" branch.
 *   website (Vercel)  Instant Rollback to the production deployment before
 *                     the current one (or --to <id or URL>). No rebuild.
 *   backend (Render)  redeploy of the previous successful deploy's build
 *                     (or --to <dep-id>), waited for like a deploy.
 *
 * Everything is planned first with read-only calls, so --dry-run is exact,
 * then confirmed, then done in that order (the database first, so a failed
 * restore leaves everything as it was, and every retry suggested afterwards
 * repeats only what is left). The rollback is recorded in state.lastRollback;
 * the next production deploy moves forward again (and promotes its Vercel
 * deployment, which Vercel requires after a rollback).
 */
import { productionBranch, vercelAutoDeploy, type VibeConfig } from '../config/schema.js';
import { requireConfig } from '../config/load.js';
import { colors, logger } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { neonClient, type NeonBranch, type NeonClient } from '../providers/neon/client.js';
import { newestProductionBackup, preservedBranchName, restoreFromBackup } from '../providers/neon/backup.js';
import { renderClient, type RenderClient, type RenderDeploy } from '../providers/render/client.js';
import { waitForRenderDeploy } from '../providers/render/index.js';
import { vercelClient, type VercelClient, type VercelDeployment } from '../providers/vercel/client.js';
import { waitForAliasJob } from '../providers/vercel/rollback.js';
import { VibeError, errorMessage } from '../utils/errors.js';
import {
  readState,
  updateState,
  type NeonBackupState,
  type ProjectState,
  type RollbackState,
  type RollbackVersionState,
} from './state.js';
import { backendProbe, verifyDeployment } from './verify.js';
import { inGitHubActions } from '../ci/runner.js';
import { isReadOnlyStore } from '../credentials/store.js';
import { migrationLabel } from '../migrations/common.js';

export interface RollbackOptions {
  projectRoot: string;
  /** A Vercel deployment id or URL, or a Render deploy id (dep-...). */
  to?: string;
  /** Also restore the production database from the newest backup. */
  database?: boolean;
  /** Non-interactive approval of the database restore (with yes). */
  confirmDatabaseRestore?: boolean;
  dryRun?: boolean;
  /** The explicit --yes flag: approves the code rollback without asking. */
  yes?: boolean;
  json?: boolean;
  /** Replaces the post-rollback health check (tests). */
  verify?: typeof verifyDeployment;
  now?: Date;
}

/** One version of the website or backend, as shown in the plan. */
export interface VersionInfo {
  id: string;
  url?: string;
  /** When it was deployed (ISO 8601). */
  createdAt?: string;
  commitSha?: string;
  commitMessage?: string;
}

export interface HostRollbackPlan {
  current?: VersionInfo;
  target: VersionInfo;
}

export interface DatabaseRestorePlan {
  backup: NeonBackupState;
  projectId: string;
  branchId: string;
  branchName: string;
  preserveName: string;
}

export interface RollbackPlan {
  website?: HostRollbackPlan;
  backend?: HostRollbackPlan;
  database?: DatabaseRestorePlan;
  warnings: string[];
}

export interface RollbackResult {
  dryRun: boolean;
  plan: RollbackPlan;
  /** False when the user said no. */
  rolledBack: boolean;
  healthy?: boolean;
}

/** Deploys whose build Render can roll back to: ones that went live. */
const SUCCEEDED: Array<RenderDeploy['status']> = ['live', 'deactivated'];

export const DATABASE_RESTORE_PHRASE = 'RESTORE PRODUCTION DATABASE';

export async function rollback(options: RollbackOptions): Promise<RollbackResult> {
  await refuseInCi();
  const { config } = await requireConfig(options.projectRoot);
  const state = await readState(options.projectRoot);
  const now = options.now ?? new Date();

  const plan = await buildRollbackPlan(config, state, options, now);
  if (!options.json) printPlan(config, plan, Boolean(options.dryRun));

  if (options.dryRun) {
    if (options.json) logger.json(jsonResult({ dryRun: true, plan, rolledBack: false }));
    else {
      logger.print('');
      logger.info('Dry run - nothing was changed.');
    }
    return { dryRun: true, plan, rolledBack: false };
  }

  if (!(await confirmRollback(plan, options))) {
    logger.print('');
    logger.info('Nothing was changed.');
    if (options.json) logger.json(jsonResult({ dryRun: false, plan, rolledBack: false }));
    return { dryRun: false, plan, rolledBack: false };
  }

  const result = await executeRollback(config, state, plan, options, now);
  if (options.json) logger.json(jsonResult(result));
  return result;
}

/**
 * A CI run has no .vibe-deploy/state.json of its own (the database backups,
 * the deployed project ids), and could not record the rollback for the next
 * deploy either. Rollbacks are run on the computer that deploys.
 */
async function refuseInCi(): Promise<void> {
  if (!inGitHubActions() && !(await isReadOnlyStore())) return;
  throw new VibeError('Roll back from your computer, not from CI', {
    reason:
      'A rollback needs what .vibe-deploy/state.json on your computer records (the deployed versions and the database backups), ' +
      'and the next deploy needs the rollback recorded there. A CI run has neither.',
    fix: [
      'On your computer, in the project folder: vibe-deploy rollback',
      'Or roll back in the Vercel dashboard (Deployments -> ... -> Instant Rollback) or the Render dashboard (your service -> Events -> Rollback).',
    ],
    changesMade: false,
  });
}

// ---------------------------------------------------------------------------
// Plan (read-only)
// ---------------------------------------------------------------------------

export async function buildRollbackPlan(
  config: VibeConfig,
  state: ProjectState,
  options: Pick<RollbackOptions, 'to' | 'database'>,
  now: Date,
): Promise<RollbackPlan> {
  const hasWebsite = config.deployment.provider === 'vercel' && Boolean(state.vercel?.projectId);
  const hasBackend = Boolean(config.backend && state.render?.serviceId);
  if (!hasWebsite && !hasBackend) throw nothingDeployed();

  // --to names one version, so only that host goes back.
  const toRender = options.to ? /^dep-/.test(options.to.trim()) : false;
  if (options.to && toRender && !hasBackend) {
    throw new VibeError('Nothing to roll back to', {
      reason: `"${options.to}" looks like a Render deploy id, but this project has no deployed Render backend.`,
      fix: ['Pass a Vercel deployment id (dpl_...) or URL, or leave --to out.'],
    });
  }
  if (options.to && !toRender && !hasWebsite) {
    throw new VibeError('Nothing to roll back to', {
      reason: `"${options.to}" is not a Render deploy id (dep-...), and this project has no deployed Vercel website.`,
      fix: ['Pass a Render deploy id (Render dashboard -> your service -> Events), or leave --to out.'],
    });
  }

  const plan: RollbackPlan = { warnings: [] };
  if (hasWebsite && (!options.to || !toRender)) {
    const { client } = await vercelClient();
    plan.website = await planWebsite(client, state.vercel!.projectId!, options.to, state);
  }
  if (hasBackend && (!options.to || toRender)) {
    const { client } = await renderClient();
    plan.backend = await planBackend(client, state.render!.serviceId!, options.to);
  }
  if (options.database) {
    const { client } = await neonClient();
    plan.database = await planDatabase(client, config, state, now);
  } else {
    plan.warnings.push(...schemaWarnings(config, state, plan));
  }
  if (state.ci?.secretName && config.services.database !== 'none') {
    // CI runs keep no state: their backups and migrations are not in this file.
    plan.warnings.push(
      options.database
        ? 'This project also deploys from GitHub Actions, and backups taken by those runs are not recorded on this computer: ' +
            'the backup above is the newest one a deploy from this computer took. Check its time before you confirm.'
        : 'This project also deploys from GitHub Actions: migrations those runs applied are not recorded on this computer, ' +
            'so the database may be newer than shown here.',
    );
  }
  return plan;
}

function nothingDeployed(): VibeError {
  return new VibeError('Nothing to roll back yet', {
    reason:
      'No production deployment of this project is recorded in .vibe-deploy/state.json, so there is no earlier version to go back to.',
    fix: [
      'Run this in the project folder you deployed from, after at least two deploys: vibe-deploy deploy',
      'Deployed from another computer? Roll back in the Vercel dashboard (Deployments -> ... -> Instant Rollback) or the Render dashboard (your service -> Events -> Rollback).',
    ],
  });
}

function iso(time: number | string | undefined): string | undefined {
  if (time === undefined || time === '') return undefined;
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function vercelVersion(deployment: VercelDeployment): VersionInfo {
  const meta = deployment.meta ?? {};
  return {
    id: deployment.id ?? deployment.uid ?? '',
    url: deployment.url ? `https://${deployment.url.replace(/^https?:\/\//, '')}` : undefined,
    createdAt: iso(deployment.createdAt ?? deployment.created),
    commitSha: meta.githubCommitSha ?? meta.gitlabCommitSha ?? meta.bitbucketCommitSha,
    commitMessage: meta.githubCommitMessage ?? meta.gitlabCommitMessage ?? meta.bitbucketCommitMessage,
  };
}

function renderVersion(deploy: RenderDeploy): VersionInfo {
  return {
    id: deploy.id,
    createdAt: iso(deploy.finishedAt ?? deploy.createdAt),
    commitSha: deploy.commit?.id,
    commitMessage: deploy.commit?.message,
  };
}

/** "dpl_abc", "https://app-abc.vercel.app/path" or "app-abc.vercel.app" -> what /v13/deployments/{idOrUrl} takes. */
export function vercelReference(value: string): string {
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) return new URL(trimmed).host;
  return trimmed.includes('.') ? trimmed.split('/')[0] : trimmed;
}

async function planWebsite(
  client: VercelClient,
  projectId: string,
  to: string | undefined,
  state: ProjectState,
): Promise<HostRollbackPlan> {
  const project = await client.getProjectRollbackInfo(projectId);
  const deployments = await client.listProductionDeployments(projectId, 20);
  const currentId = project?.targets?.production?.id ?? state.vercel?.latestDeploymentId;
  const current =
    deployments.find((deployment) => deployment.id === currentId) ??
    (currentId ? await client.getDeployment(currentId).catch(() => null) : null) ??
    deployments[0];

  let target: VercelDeployment | undefined;
  if (to) {
    const found = await client.getDeployment(vercelReference(to)).catch((error: unknown) => {
      if (error instanceof VibeError && error.status === 404) return null;
      throw error;
    });
    if (!found || (found.projectId && found.projectId !== projectId)) {
      throw new VibeError('Nothing to roll back to', {
        provider: 'vercel',
        reason: `Vercel has no deployment "${to}" in this project.`,
        fix: ['Copy the id (dpl_...) or URL from the Vercel dashboard: your project -> Deployments.'],
      });
    }
    if (found.target !== 'production' || (found.readyState ?? found.status) !== 'READY') {
      throw new VibeError('Nothing to roll back to', {
        provider: 'vercel',
        reason: `Deployment "${to}" is not a finished production deployment, so Vercel cannot roll back to it.`,
        fix: ['Pick one marked Production and Ready in the Vercel dashboard (Deployments), or leave --to out.'],
      });
    }
    target = found;
  } else {
    const currentTime = current?.createdAt ?? current?.created ?? Number.POSITIVE_INFINITY;
    target = deployments.find(
      (deployment) =>
        deployment.id !== current?.id &&
        (deployment.createdAt ?? 0) < currentTime &&
        deployment.isRollbackCandidate !== false &&
        deployment.readySubstate !== 'STAGED',
    );
    if (!target) {
      throw new VibeError('Nothing to roll back to', {
        provider: 'vercel',
        reason: 'Vercel has no earlier production version of the website to go back to.',
        fix: ['Fix the problem and deploy again: vibe-deploy deploy'],
      });
    }
  }

  if (current && target.id === current.id) {
    throw new VibeError('Nothing to roll back to', {
      provider: 'vercel',
      reason: `Deployment ${target.id} is already the live website.`,
      fix: ['Leave --to out to go back to the version before it.'],
    });
  }
  return { current: current ? vercelVersion(current) : undefined, target: vercelVersion(target) };
}

async function planBackend(client: RenderClient, serviceId: string, to: string | undefined): Promise<HostRollbackPlan> {
  const deploys = await client.listDeploys(serviceId, 20);
  const current = deploys.find((deploy) => deploy.status === 'live');

  let target: RenderDeploy | undefined;
  if (to) {
    const found = await client.getDeploy(serviceId, to.trim()).catch((error: unknown) => {
      if (error instanceof VibeError && error.status === 404) return null;
      throw error;
    });
    if (!found) {
      throw new VibeError('Nothing to roll back to', {
        provider: 'render',
        reason: `Render has no deploy "${to}" for this service.`,
        fix: ['Copy a deploy id (dep-...) from the Render dashboard: your service -> Events.'],
      });
    }
    if (!SUCCEEDED.includes(found.status)) {
      throw new VibeError('Nothing to roll back to', {
        provider: 'render',
        reason: `Deploy "${to}" never went live (${found.status ?? 'unknown status'}), so there is no working version to go back to.`,
        fix: ['Pick a deploy that went live (Render dashboard -> your service -> Events), or leave --to out.'],
      });
    }
    target = found;
  } else {
    // A rollback is itself a new deploy of an older commit: measure "previous"
    // from the deploy it copied, or the next rollback would go forward again.
    let from = current ? deploys.indexOf(current) : -1;
    if (current?.trigger === 'rollback' && current.commit?.id) {
      const copied = deploys.findIndex(
        (deploy, index) => index > from && deploy.commit?.id === current.commit?.id && SUCCEEDED.includes(deploy.status),
      );
      if (copied !== -1) from = copied;
    }
    target = deploys.find(
      (deploy, index) =>
        index > from &&
        SUCCEEDED.includes(deploy.status) &&
        !(current?.commit?.id && deploy.commit?.id === current.commit.id),
    );
    if (!target) {
      throw new VibeError('Nothing to roll back to', {
        provider: 'render',
        reason: 'Render has no earlier successful deploy of the backend to go back to (or its build is no longer kept).',
        fix: ['Fix the problem and deploy again: vibe-deploy deploy'],
      });
    }
  }

  if (current && target.id === current.id) {
    throw new VibeError('Nothing to roll back to', {
      provider: 'render',
      reason: `Deploy ${target.id} is already the live backend.`,
      fix: ['Leave --to out to go back to the deploy before it.'],
    });
  }
  return { current: current ? renderVersion(current) : undefined, target: renderVersion(target) };
}

async function planDatabase(client: NeonClient, config: VibeConfig, state: ProjectState, now: Date): Promise<DatabaseRestorePlan> {
  const neon = state.neon;
  if (config.services.database !== 'neon' || !neon?.projectId || !neon.branchId) {
    throw new VibeError('No database backup to restore', {
      provider: 'neon',
      reason: 'This project has no Neon database recorded in .vibe-deploy/state.json.',
      fix: ['Leave --database out to roll back the code only.'],
    });
  }
  const backup = newestProductionBackup(neon.backups);
  if (!backup) {
    throw new VibeError('No database backup to restore', {
      provider: 'neon',
      reason:
        'vibe-deploy backs up the production database right before it applies migrations, and no such backup is recorded for this project.',
      fix: [
        'Leave --database out to roll back the code only.',
        `To go back to an earlier point in time, use Neon's history restore: Neon console -> branch "${neon.branchName ?? 'main'}" -> Backup & Restore.`,
      ],
    });
  }
  if (!backup.appliedBefore) {
    throw new VibeError('This backup cannot be restored safely by vibe-deploy', {
      provider: 'neon',
      reason:
        `Backup "${backup.name}" does not record which migrations had run before it, so after a restore the next deploy ` +
        'could re-run the migration that caused the problem without checking it for data loss.',
      fix: [
        'Leave --database out to roll back the code only.',
        `Or restore it by hand: npx neonctl branches restore ${neon.branchName ?? neon.branchId} ${backup.name} --project-id ${neon.projectId} --preserve-under-name ${preservedBranchName(neon.branchName ?? 'main', now)}`,
        'then delete the "migrations" entry in .vibe-deploy/state.json, so the next deploy checks every migration again.',
      ],
    });
  }
  if (backup.parentBranchId !== neon.branchId) {
    throw new VibeError('This backup is of a different database branch', {
      provider: 'neon',
      reason: `Backup "${backup.name}" is a copy of branch ${backup.parentBranchName ?? backup.parentBranchId}, but production now uses ${neon.branchName ?? neon.branchId}.`,
      fix: ['Leave --database out to roll back the code only, or restore by hand in the Neon console.'],
    });
  }
  const [branch, source] = await Promise.all([
    client.getBranch(neon.projectId, neon.branchId),
    client.getBranch(neon.projectId, backup.id),
  ]);
  if (!branch) {
    throw new VibeError('The production database branch was not found', {
      provider: 'neon',
      reason: `Neon has no branch ${neon.branchId} in project ${neon.projectId}.`,
      fix: ['Run: vibe-deploy deploy  (re-finds the production branch), then try again.'],
    });
  }
  if (!source) {
    throw new VibeError('No database backup to restore', {
      provider: 'neon',
      reason: `The backup branch "${backup.name}" no longer exists in Neon (it was deleted).`,
      fix: [
        'Leave --database out to roll back the code only.',
        `Or use Neon's history restore: Neon console -> branch "${branch.name}" -> Backup & Restore.`,
      ],
    });
  }
  return {
    backup,
    projectId: neon.projectId,
    branchId: neon.branchId,
    branchName: branch.name,
    preserveName: preservedBranchName(branch.name, now),
  };
}

/**
 * The code goes back; the database does not. Says so when a migration was
 * applied after the version being restored went live.
 */
function schemaWarnings(config: VibeConfig, state: ProjectState, plan: RollbackPlan): string[] {
  if (config.services.database === 'none' && !state.migrations) return [];
  const times = [plan.website?.target.createdAt, plan.backend?.target.createdAt].filter((time): time is string => Boolean(time));
  const oldest = times.sort()[0];
  const later = new Set<string>();
  if (oldest) {
    for (const backup of state.neon?.backups ?? []) {
      if (backup.database === 'production' && backup.createdAt > oldest) for (const file of backup.migrations) later.add(file);
    }
  }
  const lastApplied = state.migrations?.lastAppliedAt;
  if (later.size > 0 || (oldest && lastApplied && lastApplied > oldest)) {
    const files = [...later].map(migrationLabel).join(', ');
    const backup = newestProductionBackup(state.neon?.backups);
    return [
      `The database was changed after that version went live${files ? ` (${files})` : ''}, and a code rollback does not undo that: ` +
        'the older code will run against the newer database.' +
        (backup ? ` To restore the database too, add --database (back to ${when(backup.createdAt)}).` : ''),
    ];
  }
  if (config.services.database !== 'none') {
    return ['Only the code goes back: the database is not changed (add --database to restore it from the latest backup).'];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Show and confirm
// ---------------------------------------------------------------------------

function when(time: string | undefined): string {
  return time ? `${time.slice(0, 16).replace('T', ' ')} UTC` : 'unknown time';
}

export function describeVersion(version: VersionInfo): string {
  const parts = [version.id, `deployed ${when(version.createdAt)}`];
  if (version.commitSha || version.commitMessage) {
    const message = version.commitMessage?.split('\n')[0].trim();
    parts.push([version.commitSha?.slice(0, 7), message ? `"${message.length > 60 ? `${message.slice(0, 57)}...` : message}"` : ''].filter(Boolean).join(' '));
  }
  return parts.join(' - ');
}

function printPlan(config: VibeConfig, plan: RollbackPlan, dryRun: boolean): void {
  ui.banner(dryRun ? `Rollback plan for ${config.projectName}` : `Rolling back ${config.projectName}`);
  const host = (title: string, entry: HostRollbackPlan) => {
    logger.print(colors.bold(title));
    logger.keyValue('Now live', entry.current ? describeVersion(entry.current) : 'unknown');
    logger.keyValue('Goes back to', colors.cyan(describeVersion(entry.target)));
    logger.print('');
  };
  if (plan.website) host('Website (Vercel)', plan.website);
  if (plan.backend) host('Backend (Render)', plan.backend);
  if (plan.database) {
    logger.print(colors.bold('Database (Neon)'));
    logger.keyValue('Restore to', colors.cyan(`backup "${plan.database.backup.name}" from ${when(plan.database.backup.createdAt)}`));
    logger.keyValue('Undoes migrations', plan.database.backup.migrations.map(migrationLabel).join(', ') || 'none recorded');
    logger.keyValue('Kept as branch', `"${plan.database.preserveName}" (the live data just before the restore)`);
    logger.print('');
  }
  for (const warning of plan.warnings) logger.warn(warning);
}

/** The yes for the code rollback, then the typed confirmation for the database. */
async function confirmRollback(plan: RollbackPlan, options: RollbackOptions): Promise<boolean> {
  const interactive = ui.isInteractive();
  if (!interactive && !options.yes) {
    throw new VibeError('Rollback needs your confirmation', {
      reason: 'This run cannot ask questions (--json, CI or no terminal), and production is only changed after a yes.',
      fix: [
        'Re-run with --yes to roll back without the question: vibe-deploy rollback --yes',
        'See the plan first: vibe-deploy rollback --dry-run',
      ],
    });
  }
  if (plan.database && !interactive && !options.confirmDatabaseRestore) {
    throw new VibeError('Database restore needs explicit confirmation', {
      provider: 'neon',
      reason:
        `Restoring replaces the live production database with the backup from ${when(plan.database.backup.createdAt)}; ` +
        '--yes alone is not enough for that.',
      fix: [
        'Add --confirm-database-restore: vibe-deploy rollback --database --yes --confirm-database-restore',
        'Or run it in a terminal and type the confirmation.',
      ],
    });
  }

  if (interactive) {
    const go = await ui.confirm({
      message: plan.database ? 'Go back to these versions (the database is asked about next)?' : 'Go back to this version?',
      initialValue: false,
    });
    if (!go) return false;
  }

  if (plan.database) {
    const backup = plan.database.backup;
    const detail =
      `Everything written to the live database since ${when(backup.createdAt)} (new sign-ups, orders, edits) will be gone from it. ` +
      `It is not deleted: the database as it is now is kept in the Neon branch "${plan.database.preserveName}".`;
    if (!interactive) {
      // --yes --database --confirm-database-restore, checked above.
      logger.warn(detail);
      logger.warn('Restoring because --confirm-database-restore was passed.');
      return true;
    }
    return ui.confirmDangerous({
      message: `Restore the production database to ${when(backup.createdAt)}?`,
      detail,
      phrase: DATABASE_RESTORE_PHRASE,
      undoNote: `To undo the restore later, restore "${plan.database.branchName}" from "${plan.database.preserveName}" in Neon.`,
    });
  }
  return true;
}

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

async function executeRollback(
  config: VibeConfig,
  state: ProjectState,
  plan: RollbackPlan,
  options: RollbackOptions,
  now: Date,
): Promise<RollbackResult> {
  const record: Omit<RollbackState, 'at'> = {};
  const done: string[] = [];
  const save = (mutate: (state: ProjectState) => void) => updateState(options.projectRoot, mutate);
  const versionState = (version: VersionInfo): RollbackVersionState => ({
    id: version.id,
    ...(version.createdAt ? { createdAt: version.createdAt } : {}),
    ...(version.commitSha || version.commitMessage
      ? { commit: [version.commitSha?.slice(0, 7), version.commitMessage?.split('\n')[0]].filter(Boolean).join(' ') }
      : {}),
  });
  const recordRollback = () =>
    save((persisted) => {
      // An earlier rollback's parts stay (e.g. a website still waiting for a promotion).
      const previous = persisted.lastRollback;
      const website = record.website ?? previous?.website;
      const backend = record.backend ?? previous?.backend;
      persisted.lastRollback = {
        at: now.toISOString(),
        ...(website ? { website } : {}),
        ...(backend ? { backend } : {}),
        ...(record.database ? { database: record.database } : {}),
      };
    });

  const toArg = options.to ? ` --to ${options.to}` : '';
  const failed = (what: string, error: unknown, provider: string, retry: string): VibeError => {
    const said = error instanceof VibeError ? (error.reason ?? error.message) : errorMessage(error);
    const status = error instanceof VibeError ? error.status : undefined;
    const hobby = provider === 'vercel' && (status === 402 || /upgrade|pro plan|hobby|previous production/i.test(said));
    const busy = status === 409;
    return new VibeError(`Rollback failed: ${what}`, {
      provider,
      reason: hobby
        ? `Vercel said: ${said} On the Hobby plan Vercel only rolls back to the production deployment just before the current one.`
        : `${provider === 'neon' ? 'Neon' : provider === 'render' ? 'Render' : 'Vercel'} said: ${said}`,
      fix: [
        ...(hobby ? ['Leave --to out to go back one version, or upgrade the Vercel team to Pro.'] : []),
        ...(busy ? ['Another rollback or promotion is still running: wait a minute, then try again.'] : []),
        ...(done.length > 0 ? [`Already done: ${done.join('; ')}.`] : []),
        `Try again: ${retry}`,
      ],
      changesMade: done.length > 0,
      status,
      cause: error,
    });
  };

  // --- Database first: when it fails, nothing has changed yet ------------------
  if (plan.database) {
    const db = plan.database;
    let restored: NeonBranch | undefined;
    try {
      const { client } = await neonClient();
      restored = await ui.withSpinner(`Restoring the production database to ${when(db.backup.createdAt)}`, () =>
        restoreFromBackup(client, {
          projectId: db.projectId,
          branchId: db.branchId,
          backupId: db.backup.id,
          preserveName: db.preserveName,
        }),
      );
    } catch (error) {
      const wrapped = failed('the database could not be restored', error, 'neon', `vibe-deploy rollback --database${toArg}`);
      throw new VibeError('Database restore failed', {
        provider: 'neon',
        reason: wrapped.reason,
        fix: [
          ...wrapped.fix,
          `Or by hand: npx neonctl branches restore ${db.branchName} ${db.backup.name} --project-id ${db.projectId} --preserve-under-name ${db.preserveName}`,
        ],
        // Nothing else has run yet; Neon may have started (a timeout, a failed step).
        changesMade: error instanceof VibeError && error.changesMade,
        status: wrapped.status,
        cause: error,
      });
    }
    done.push('the database was restored');
    record.database = {
      backupName: db.backup.name,
      backupCreatedAt: db.backup.createdAt,
      preservedBranchName: db.preserveName,
    };
    await save((persisted) => {
      // The data is from before these migrations: put their record back, so
      // the next deploy checks (and backs up before) applying them again.
      persisted.migrations = { appliedFiles: [...(db.backup.appliedBefore ?? [])] };
      persisted.neon = {
        ...persisted.neon,
        // Neon keeps the branch id on a restore; follow it if that ever changes.
        branchId: restored?.id ?? persisted.neon?.branchId,
        // The used backup is now production's parent: Neon will not delete it,
        // so it leaves the list vibe-deploy prunes.
        backups: (persisted.neon?.backups ?? []).filter((backup) => backup.id !== db.backup.id),
      };
    });
    await recordRollback();
    logger.success(`Database restored to ${when(db.backup.createdAt)}`);
  }

  // --- Website ---------------------------------------------------------------
  if (plan.website) {
    const projectId = state.vercel!.projectId!;
    const target = plan.website.target;
    try {
      const { client } = await vercelClient();
      await ui.withSpinner('Moving the website back on Vercel', async () => {
        await client.rollback(projectId, target.id, 'vibe-deploy rollback');
        await waitForAliasJob(client, projectId, target.id, 'rollback');
      });
    } catch (error) {
      throw failed('the website could not go back', error, 'vercel', `vibe-deploy rollback${toArg}`);
    }
    record.website = {
      ...(plan.website.current ? { from: plan.website.current.id } : {}),
      to: versionState(target),
      pendingPromotion: true,
    };
    done.push('the website went back');
    await save((persisted) => {
      persisted.vercel = {
        ...persisted.vercel,
        latestDeploymentId: target.id,
        productionUrl: persisted.vercel?.productionUrl ?? target.url,
      };
    });
    await recordRollback();
    logger.success(`Website is back to ${describeVersion(target)}`);
  }

  // --- Backend ---------------------------------------------------------------
  if (plan.backend) {
    const serviceId = state.render!.serviceId!;
    const target = plan.backend.target;
    let live: RenderDeploy;
    try {
      const { client } = await renderClient();
      const started = await client.rollback(serviceId, target.id);
      live = await waitForRenderDeploy(client, serviceId, started.id, `https://dashboard.render.com/web/${serviceId}`);
    } catch (error) {
      // Again without --to would take the website back one more version.
      throw failed('the backend could not go back', error, 'render', record.website ? `vibe-deploy rollback --to ${target.id}` : `vibe-deploy rollback${toArg}`);
    }
    record.backend = {
      ...(plan.backend.current ? { from: plan.backend.current.id } : {}),
      to: versionState(target),
      rollbackDeployId: live.id,
    };
    done.push('the backend went back');
    await save((persisted) => {
      persisted.render = { ...persisted.render, latestDeployId: live.id };
    });
    await recordRollback();
    logger.success(`Backend is back to ${describeVersion(target)}`);
  }

  // --- Check and explain -------------------------------------------------------
  const check = options.verify ?? verifyDeployment;
  let healthy: boolean | undefined;
  const after = await readState(options.projectRoot);
  if (plan.backend && after.render?.url) {
    const probe = backendProbe(config);
    const health = await check(after.render.url, probe.path, probe.options);
    healthy = health.reachable;
    if (health.reachable) logger.success(probe.options.anyResponse ? 'Backend responding' : `Backend responding (${health.status})`);
    else logger.warn(`The backend is not responding yet: ${health.message}`);
  }
  if (plan.website && after.vercel?.productionUrl) {
    const health = await check(after.vercel.productionUrl, config.healthCheckPath);
    healthy = (healthy ?? true) && health.reachable;
    if (health.reachable) logger.success(`Website responding (${health.status})`);
    else logger.warn(`The website is not responding yet: ${health.message}`);
  }

  logger.print('');
  if (plan.website) {
    logger.info(
      'Vercel keeps production on this version: new deployments do not go live by themselves until one is promoted. ' +
        (vercelAutoDeploy(config) && after.vercel?.git?.status !== 'unlinked'
          ? `With auto-deploy on, pushes to ${productionBranch(config)} still build, but stay off production. `
          : '') +
        '`vibe-deploy deploy` does that for you.',
    );
  }
  if (plan.backend) {
    logger.info(
      config.backend?.render.autoDeploy
        ? `Render auto-deploy is still on: the next push to ${productionBranch(config)} replaces this rollback.`
        : 'Render auto-deploy is unchanged (a rollback through the API does not turn it off).',
    );
  }
  if (plan.database) {
    const count = plan.database.backup.migrations.length;
    logger.info(
      `The database's state before the restore is kept in the Neon branch "${plan.database.preserveName}" ` +
        '(the preview branch and older backups now sit under it). Delete it in the Neon console when you no longer need it.',
    );
    logger.info(
      `The migration record is back to before the backup: the next deploy checks the ${count} migration${count === 1 ? '' : 's'} it undid ` +
        'again (and asks before anything that deletes data).',
    );
  }
  logger.print(`  ${colors.dim('Fix the problem, then go forward again:')} ${colors.cyan('vibe-deploy deploy')}`);
  logger.print('');

  return { dryRun: false, plan, rolledBack: true, healthy };
}

/**
 * "on 2026-12-10 07:15 UTC to the website from 2026-12-09 18:02 UTC (abc1234 Fix);
 * deploy again to go forward", or null when production has moved on.
 */
export function describeRollback(rollback: RollbackState | undefined): string | null {
  if (!rollback) return null;
  const version = (label: string, entry: RollbackVersionState) =>
    `${label} from ${when(entry.createdAt)}${entry.commit ? ` (${entry.commit})` : ''}`;
  const parts = [
    rollback.website ? version('the website', rollback.website.to) : null,
    rollback.backend ? version('the backend', rollback.backend.to) : null,
    rollback.database ? `the database backup from ${when(rollback.database.backupCreatedAt)}` : null,
  ].filter(Boolean);
  return `on ${when(rollback.at)} to ${parts.join(', ')}; deploy again to go forward`;
}

function jsonResult(result: RollbackResult): Record<string, unknown> {
  const { plan } = result;
  return {
    dryRun: result.dryRun,
    rolledBack: result.rolledBack,
    healthy: result.healthy ?? null,
    website: plan.website ?? null,
    backend: plan.backend ?? null,
    database: plan.database
      ? {
          backup: plan.database.backup.name,
          backupCreatedAt: plan.database.backup.createdAt,
          migrations: plan.database.backup.migrations,
          preservedBranchName: plan.database.preserveName,
        }
      : null,
    warnings: plan.warnings,
  };
}
