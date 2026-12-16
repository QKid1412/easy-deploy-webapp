/**
 * Per-project deployment state: .vibe-deploy/state.json
 *
 * This is the cache that makes repeated deploys idempotent. It records the ids
 * of every resource vibe-deploy created or adopted, so the next run reuses them
 * instead of creating a second Vercel project / Neon database / R2 bucket /
 * Stripe webhook.
 *
 * The file is gitignored and contains NO secrets - only resource identifiers.
 * If it is deleted, deploys still work: every provider falls back to looking
 * the resource up by its deterministic name.
 */
import { projectStatePath } from '../core/paths.js';
import { readJson, writeJson } from '../utils/fs.js';

export interface GitHubState {
  owner?: string;
  repo?: string;
  /** Full name 'owner/repo' as confirmed by the API. */
  fullName?: string;
  defaultBranch?: string;
  createdByVibeDeploy?: boolean;
}

export interface VercelState {
  projectId?: string;
  projectName?: string;
  teamId?: string | null;
  /** Latest production deployment URL. */
  productionUrl?: string;
  latestDeploymentId?: string;
  createdByVibeDeploy?: boolean;
  /** Web Analytics was switched on for the project by vibe-deploy. */
  analyticsEnabled?: boolean;
  /** The project's git link as the last deploy left it (what `status` reports as auto-deploy). */
  git?: VercelGitState;
}

/**
 * linked: connected to the expected repository; Vercel deploys every push.
 * unlinked: not connected; pushes deploy nothing.
 * other-repo: connected to `repo`, not to `expected`; left as it is.
 * no-access: connecting to `expected` failed (usually the Vercel GitHub app cannot see it).
 */
export interface VercelGitState {
  status: 'linked' | 'unlinked' | 'other-repo' | 'no-access';
  /** The repository the project is connected to, as Vercel reports it. */
  repo?: string;
  /** The repository vibe-deploy wanted it connected to. */
  expected?: string;
  /** Vercel's production branch for the connected repository. */
  productionBranch?: string;
  checkedAt: string;
}

export interface NeonState {
  projectId?: string;
  projectName?: string;
  branchId?: string;
  branchName?: string;
  databaseName?: string;
  roleName?: string;
  region?: string;
  createdByVibeDeploy?: boolean;
  /** The branch preview and development settings use (database.neon.previewBranch). */
  previewBranchId?: string;
  previewBranchName?: string;
  /** Migrations applied to the preview branch; `migrations` is production's. */
  previewMigrations?: MigrationState;
  /** Backup branches vibe-deploy made before migrating, oldest first. Only these are ever deleted. */
  backups?: NeonBackupState[];
}

/**
 * A Neon branch copied from the migrated branch right before migrations ran.
 * Restoring means: restore `parentBranchId` from branch `id` (its head), or
 * from the parent's own history at `createdAt` / `parentLsn`.
 */
export interface NeonBackupState {
  /** The backup branch's id and name ("vibe-backup-<UTC yyyymmdd-hhmmss>"). */
  id: string;
  name: string;
  /** When the copy was taken (ISO 8601, UTC). */
  createdAt: string;
  /** The branch that was backed up and then migrated: the one a restore targets. */
  parentBranchId: string;
  parentBranchName?: string;
  /** The point in the parent's history the copy starts from, when Neon reports it. */
  parentLsn?: string;
  database: 'production' | 'preview';
  /** Migration files that were about to be applied (paths relative to the Drizzle / Prisma root). */
  migrations: string[];
  /**
   * This database's migration record before them (`appliedFiles`, empty when
   * none had run): what to put back after a restore, so the next deploy
   * checks those files again. Missing means unknown, and `rollback --database`
   * refuses to restore.
   */
  appliedBefore?: string[];
}

export interface StripeState {
  /** Keyed by environment so test and live never collide. */
  test?: StripeEnvironmentState;
  live?: StripeEnvironmentState;
}

export interface StripeEnvironmentState {
  accountId?: string;
  webhookEndpointId?: string;
  webhookUrl?: string;
  /** config product key -> Stripe product id. */
  productIds?: Record<string, string>;
  /** '<productKey>:<amount>:<currency>:<interval>' -> Stripe price id. */
  priceIds?: Record<string, string>;
}

export interface R2State {
  bucket?: string;
  accountId?: string;
  publicUrl?: string;
  createdByVibeDeploy?: boolean;
}

export interface ResendState {
  fromEmail?: string;
  /** The sending domain last checked, its Resend id and status. */
  domain?: string;
  domainId?: string;
  domainStatus?: string;
  domainVerified?: boolean;
}

export interface RenderState {
  serviceId?: string;
  serviceName?: string;
  ownerId?: string;
  /** Public URL, e.g. https://my-app-api.onrender.com */
  url?: string;
  latestDeployId?: string;
  createdByVibeDeploy?: boolean;
}

export interface MigrationState {
  /** Hash of the last successfully applied migration folder. */
  lastAppliedHash?: string;
  lastAppliedAt?: string;
  /**
   * Fingerprints (`path:sha`) of every migration file that has been applied.
   * Only files missing from this list are checked for destructive changes,
   * so a confirmed migration is never asked about again.
   */
  appliedFiles?: string[];
}

/**
 * What happened during the most recent deploy attempt. Drives the recovery
 * wizard ("the database was created, but the Vercel deployment failed") and
 * lets a retry say what it is reusing. Step ids only - never values.
 */
export interface DeployAttemptState {
  startedAt: string;
  finishedAt?: string;
  target: 'production' | 'preview';
  /** Step ids that finished, in order (see `DeployStepId`). */
  completedSteps: string[];
  failedStep?: string;
  /** Masked, human-readable failure message. */
  error?: string;
  succeeded?: boolean;
}

/** One version a rollback went back to (ids, times and commit labels only). */
export interface RollbackVersionState {
  /** Vercel deployment id or Render deploy id. */
  id: string;
  /** When that version was originally deployed (ISO 8601). */
  createdAt?: string;
  commit?: string;
}

/**
 * The last `vibe-deploy rollback`. Cleared by the next successful production
 * deploy. `website.pendingPromotion` means Vercel is not giving new production
 * deployments the domains until one is promoted, which that deploy does.
 */
export interface RollbackState {
  at: string;
  website?: { from?: string; to: RollbackVersionState; pendingPromotion?: boolean };
  backend?: { from?: string; to: RollbackVersionState; rollbackDeployId?: string };
  database?: {
    /** The backup branch production was restored from, and when it was taken. */
    backupName: string;
    backupCreatedAt: string;
    /** Production's state just before the restore. */
    preservedBranchName: string;
  };
}

/** What `vibe-deploy ci` set up for this project's repository. */
export interface CiState {
  /** 'owner/repo' the workflow and the Actions secret belong to. */
  repository: string;
  /** The workflow file, relative to the project root. */
  workflowPath: string;
  /** The Actions secret holding the credential bundle, when uploaded. */
  secretName?: string;
  /**
   * sha256 (first 16 hex) of the bundle at upload time. Not reversible and
   * holds no value; compared after a local deploy to tell when CI's copy is stale.
   */
  bundleHash?: string;
  uploadedAt?: string;
  /**
   * `vibe-deploy ci` added `git.deploymentEnabled.<branch>: false` to this
   * vercel.json (relative to the project root); `ci --remove` takes it out again.
   */
  vercelJson?: { path: string; branch: string; createdFile: boolean };
}

export interface ProjectState {
  version: 1;
  projectName?: string;
  lastDeployAt?: string;
  lastDeployTarget?: 'production' | 'preview';
  lastAttempt?: DeployAttemptState;
  lastRollback?: RollbackState;
  github?: GitHubState;
  vercel?: VercelState;
  neon?: NeonState;
  stripe?: StripeState;
  r2?: R2State;
  resend?: ResendState;
  render?: RenderState;
  migrations?: MigrationState;
  ci?: CiState;
}

const EMPTY: ProjectState = { version: 1 };

export async function readState(projectRoot: string): Promise<ProjectState> {
  const state = await readJson<ProjectState>(projectStatePath(projectRoot));
  if (!state || state.version !== 1) return structuredClone(EMPTY);
  return state;
}

export async function writeState(projectRoot: string, state: ProjectState): Promise<void> {
  await writeJson(projectStatePath(projectRoot), state);
}

/**
 * Read-modify-write helper. The engine persists every `saveState()` through
 * this, so a later failure never loses the ids already created - that is what
 * keeps a retried deploy from duplicating resources.
 */
export async function updateState(
  projectRoot: string,
  mutate: (state: ProjectState) => void,
): Promise<ProjectState> {
  const state = await readState(projectRoot);
  mutate(state);
  await writeState(projectRoot, state);
  return state;
}

/** Deterministic key for a Stripe price, used for idempotent reuse. */
export function priceKey(
  productKey: string,
  amount: number,
  currency: string,
  interval?: string,
): string {
  return `${productKey}:${amount}:${currency.toLowerCase()}:${interval ?? 'one_time'}`;
}
