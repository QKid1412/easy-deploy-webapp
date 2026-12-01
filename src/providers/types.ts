/**
 * The provider contract.
 *
 * Every integration implements the same five-phase lifecycle, which is what
 * keeps the deployment engine free of per-provider special cases and makes
 * adding a new provider a matter of dropping in one directory.
 *
 *   authenticate()        one-time, interactive: collect + verify credentials
 *   validate()            cheap health check of stored credentials
 *   plan()                describe what provision() WOULD do (no side effects)
 *   provision()           create or reuse remote resources (idempotent)
 *   configureEnvironment() contribute environment variables
 *
 * Optional hooks:
 *   postDeploy()          runs once the deployment URL is known
 *   status()              richer reporting for `vibe-deploy status`
 */
import type { VibeConfig } from '../config/schema.js';
import type { ProviderId } from '../credentials/types.js';
import type { EnvVarSpec } from '../environment/manifest.js';
import type { ProjectState } from '../deployment/state.js';

export type ProviderCategory =
  | 'scm'
  | 'hosting'
  | 'database'
  | 'payments'
  | 'storage'
  | 'email';

/** What a planned action will do to remote state. */
export type ActionKind = 'create' | 'reuse' | 'update' | 'skip' | 'verify';

export interface PlannedAction {
  provider: ProviderId | 'drizzle' | 'core';
  kind: ActionKind;
  title: string;
  detail?: string;
}

export interface ValidationResult {
  ok: boolean;
  /** Successful checks, rendered as ticks. */
  checks: string[];
  /** Non-fatal observations. */
  warnings: string[];
  /** Reason for failure - already masked. */
  error?: string;
  /** How to fix a failure. */
  fix?: string[];
  /** Display-only account label, e.g. a GitHub login. */
  account?: string;
}

export interface SetupOptions {
  /** Re-configure even when credentials already exist. */
  reconfigure: boolean;
  /** Skip the live validation call (offline setup). */
  skipValidation?: boolean;
}

/**
 * Everything a provider needs during a deployment.
 * Providers never read global state directly - it all arrives here.
 */
export interface DeploymentContext {
  projectRoot: string;
  config: VibeConfig;
  state: ProjectState;
  target: 'production' | 'preview';
  dryRun: boolean;
  /** Non-interactive mode (--yes). */
  assumeYes: boolean;
  /** Allow operations that normally require an extra confirmation. */
  force: boolean;
  /**
   * Production/preview URL of the deployment. Populated by the hosting
   * provider during provision() so that later providers (Stripe webhooks,
   * R2 public URLs) can reference it before the build runs.
   */
  deploymentUrl?: string;
  /** Public URL of the backend service (Render), once known. */
  backendUrl?: string;
  /** A backend deploy already started during this run (creating a Render service starts one). */
  backendDeployId?: string;
  /** Environment variables gathered so far. */
  environment: Map<string, string>;
  /** Persists a change to .vibe-deploy/state.json immediately. */
  saveState(mutate: (state: ProjectState) => void): Promise<void>;
}

export interface Provider {
  readonly id: ProviderId;
  readonly title: string;
  readonly category: ProviderCategory;
  readonly docsUrl: string;
  /** Short line shown in `vibe-deploy services`. */
  readonly summary: string;

  /** Interactive credential configuration. Persists via the credential store. */
  authenticate(options: SetupOptions): Promise<void>;

  /** Verifies stored credentials against the live API. Never mutates. */
  validate(): Promise<ValidationResult>;

  /** True when this provider is enabled for the given project config. */
  isEnabled(config: VibeConfig): boolean;

  /** Describes the actions provision() would take. Must not mutate anything. */
  plan(context: DeploymentContext): Promise<PlannedAction[]>;

  /** Creates or reuses remote resources. Must be safe to run repeatedly. */
  provision(context: DeploymentContext): Promise<void>;

  /** Environment variables this provider contributes. */
  configureEnvironment(context: DeploymentContext): Promise<EnvVarSpec[]>;

  /** Optional: runs after the application has been deployed. */
  postDeploy?(context: DeploymentContext): Promise<void>;
}

/** Convenience: a provider that is configured but not enabled for a project. */
export function disabledResult(title: string): ValidationResult {
  return { ok: false, checks: [], warnings: [], error: `${title} is not configured` };
}
