/**
 * The deployment engine.
 *
 * Stages run in an order chosen so that every stage's inputs already exist
 * (see `deploymentSteps()`):
 *
 *   check (config, privacy gate, credentials)
 *   -> provision each enabled provider, in registry order
 *   -> environment (one manifest per deployed app, backend first)
 *   -> migrations (a Neon backup branch first, when files are pending)
 *   -> deploy (backend, then website) -> verify
 *
 * Failures are reported with the provider's own message plus a fix, and the
 * engine records every resource id it creates as it goes, so a retry reuses
 * them rather than creating duplicates.
 *
 * Stage progress goes to `onProgress` (what the beginner-mode progress view
 * draws) and is persisted as `state.lastAttempt` so the recovery wizard can
 * explain exactly what already succeeded.
 */
import { loadConfig, requireConfig } from '../config/load.js';
import { logger, colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { deploymentLogPath } from '../core/paths.js';
import { listConfiguredProviders } from '../credentials/manager.js';
import type { ProviderId } from '../credentials/types.js';
import { writeText } from '../utils/fs.js';
import { VibeError, errorMessage } from '../utils/errors.js';
import { mask } from '../utils/mask.js';
import { EnvManifest, valueFor, type EnvVarSpec } from '../environment/manifest.js';
import { backendHost, enabledProviders, webHost } from '../providers/registry.js';
import { getProjectSecrets, listProjectSecretKeys } from '../credentials/project-secrets.js';
import { privacyGate } from '../privacy/gate.js';
import type { DeploymentContext } from '../providers/types.js';
import { readAppliedFromDatabase, type AppliedReader } from '../migrations/drizzle.js';
import { readPrismaAppliedFromDatabase, type PrismaAppliedReader } from '../migrations/prisma.js';
import type { MigrationRunner } from '../migrations/common.js';
import { ormTitle, runOrmMigrations } from '../migrations/orm.js';
import { inGitHubActions } from '../ci/runner.js';
import { warnIfCiBundleStale } from '../ci/bundle.js';
import { marketingEnvSpecs } from '../marketing/integrations.js';
import { backupBeforeMigrating } from '../providers/neon/backup.js';
import { standardPostgresUrl } from '../providers/neon/url.js';
import {
  migratesPreviewBranch,
  migrationBackups,
  neonPreviewBranch,
  pushesToGitHub,
  runsMigrations,
  validateConsistency,
  type AppTarget,
  type VibeConfig,
} from '../config/schema.js';
import { buildPlan, renderPlan } from './plan.js';
import { readState, updateState, type NeonBackupState, type ProjectState } from './state.js';
import { backendProbe, verifyDeployment } from './verify.js';

/** Coarse pipeline stages, as reported to `onProgress`. */
export type DeployStepId =
  | 'check'
  | ProviderId
  | 'environment'
  | 'migrations'
  | 'deploy'
  | 'verify';

export type ProgressEvent =
  | { type: 'start'; step: DeployStepId }
  | { type: 'done'; step: DeployStepId; detail?: string }
  | { type: 'skip'; step: DeployStepId; detail?: string }
  | { type: 'fail'; step: DeployStepId; error: unknown };

export interface DeployOptions {
  projectRoot: string;
  target: 'production' | 'preview';
  dryRun: boolean;
  assumeYes: boolean;
  force: boolean;
  /** Stop after provisioning, env push and migrations: no build, deploy or verify. */
  provisionOnly?: boolean;
  /** Receives a coarse event as each pipeline stage starts and ends. */
  onProgress?: (event: ProgressEvent) => void;
  /** Replaces the Drizzle / Prisma migration runner (tests). */
  migrate?: MigrationRunner;
  /** Replaces the post-deploy health check (tests). */
  verify?: typeof verifyDeployment;
  /** Replaces the database read of applied Drizzle migrations (tests). */
  readApplied?: AppliedReader;
  /** Replaces the database read of applied Prisma migrations (tests). */
  readPrismaApplied?: PrismaAppliedReader;
}

export interface DeployResult {
  /** The website URL, or the backend URL when there is no website. */
  url?: string;
  backendUrl?: string;
  target: 'production' | 'preview';
  dryRun: boolean;
  envVarCount: number;
  migrationStatus?: string;
  healthy?: boolean;
}

/** The stages a deployment of `config` will go through, in order. */
export function deploymentSteps(
  config: VibeConfig,
  options: { provisionOnly?: boolean } = {},
): DeployStepId[] {
  const steps: DeployStepId[] = ['check'];
  for (const provider of enabledProviders(config)) steps.push(provider.id);
  steps.push('environment');
  if (runsMigrations(config)) steps.push('migrations');
  if (!options.provisionOnly) steps.push('deploy', 'verify');
  return steps;
}

/** Creates the mutable context shared by every provider during a deploy. */
async function createContext(options: DeployOptions): Promise<DeploymentContext> {
  const { config } = await requireConfig(options.projectRoot);
  const state = await readState(options.projectRoot);

  const context: DeploymentContext = {
    projectRoot: options.projectRoot,
    config,
    state,
    target: options.target,
    dryRun: options.dryRun,
    assumeYes: options.assumeYes,
    force: options.force,
    deploymentUrl: state.vercel?.productionUrl,
    backendUrl: state.render?.url,
    environment: new Map<string, string>(),
    async saveState(mutate: (state: ProjectState) => void) {
      mutate(context.state);
      if (!options.dryRun) {
        await updateState(options.projectRoot, (persisted) => {
          Object.assign(persisted, context.state);
        });
      }
    },
  };

  return context;
}

/** Runs a dry-run: builds and prints the plan without touching anything. */
export async function planDeployment(options: DeployOptions): Promise<DeploymentPlanResult> {
  const context = await createContext({ ...options, dryRun: true });
  const plan = await buildPlan(context);
  return { plan, context };
}

export interface DeploymentPlanResult {
  plan: Awaited<ReturnType<typeof buildPlan>>;
  context: DeploymentContext;
}

/** The full deployment pipeline. */
export async function deploy(options: DeployOptions): Promise<DeployResult> {
  logger.startCapture();

  try {
    return await runPipeline(options);
  } finally {
    const log = logger.stopCapture();
    if (!options.dryRun && log.trim()) {
      // The captured log is already masked by the logger.
      await writeText(deploymentLogPath(options.projectRoot), log).catch(() => undefined);
    }
  }
}

/**
 * Tracks the current stage: emits progress events and mirrors them into
 * `state.lastAttempt` so a failure can be explained - and retried - later.
 */
class StepTracker {
  private current: DeployStepId | null = null;
  private readonly completed: DeployStepId[] = [];

  constructor(
    private readonly context: DeploymentContext,
    private readonly options: DeployOptions,
  ) {}

  async begin(): Promise<void> {
    if (this.options.dryRun) return;
    await this.context.saveState((state) => {
      state.lastAttempt = {
        startedAt: new Date().toISOString(),
        target: this.options.target,
        completedSteps: [],
      };
    });
  }

  start(step: DeployStepId): void {
    this.current = step;
    this.options.onProgress?.({ type: 'start', step });
  }

  async done(step: DeployStepId, detail?: string, skipped = false): Promise<void> {
    this.current = null;
    this.completed.push(step);
    this.options.onProgress?.(skipped ? { type: 'skip', step, detail } : { type: 'done', step, detail });
    if (this.options.dryRun) return;
    await this.context.saveState((state) => {
      if (state.lastAttempt) state.lastAttempt.completedSteps = [...this.completed];
    });
  }

  async fail(error: unknown): Promise<void> {
    const step = this.current;
    if (!step) return;
    this.options.onProgress?.({ type: 'fail', step, error });
    if (this.options.dryRun) return;
    await this.context
      .saveState((state) => {
        if (!state.lastAttempt) return;
        state.lastAttempt.failedStep = step;
        state.lastAttempt.finishedAt = new Date().toISOString();
        state.lastAttempt.error = mask(errorMessage(error));
        state.lastAttempt.succeeded = false;
      })
      .catch(() => undefined);
  }

  async succeed(): Promise<void> {
    if (this.options.dryRun) return;
    await this.context.saveState((state) => {
      if (!state.lastAttempt) return;
      state.lastAttempt.finishedAt = new Date().toISOString();
      state.lastAttempt.succeeded = true;
      delete state.lastAttempt.failedStep;
      delete state.lastAttempt.error;
    });
  }
}

async function runPipeline(options: DeployOptions): Promise<DeployResult> {
  const loaded = await loadConfig(options.projectRoot);
  if (!loaded) {
    throw new VibeError('This project is not configured for vibe-deploy', {
      reason: `No vibe.config.ts in ${options.projectRoot}`,
      fix: ['Run: vibe-deploy init'],
      changesMade: false,
    });
  }

  const { config } = loaded;
  const context = await createContext(options);
  const tracker = new StepTracker(context, options);

  try {
    const result = await runStages(options, config, context, tracker);
    await tracker.succeed();
    // This deploy may have changed a value GitHub Actions holds a copy of.
    if (!options.dryRun) await warnIfCiBundleStale(config, context.state);
    return result;
  } catch (error) {
    await tracker.fail(error);
    throw error;
  }
}

async function runStages(
  options: DeployOptions,
  config: VibeConfig,
  context: DeploymentContext,
  tracker: StepTracker,
): Promise<DeployResult> {
  ui.banner(`Deploying ${config.projectName}`);

  // --- Check: configuration -----------------------------------------------
  // Recorded from the start, so a failed check never edits the previous attempt.
  await tracker.begin();
  tracker.start('check');
  const issues = validateConsistency(config);
  if (issues.length > 0) {
    throw new VibeError('Project configuration is invalid', {
      reason: issues.map((issue) => `${issue.path}: ${issue.message}`).join('\n'),
      fix: ['Run: vibe-deploy init'],
      changesMade: false,
    });
  }
  logger.success('Project configuration validated');

  // Nothing private may reach GitHub: check before the first push, every time.
  if (pushesToGitHub(config)) {
    if (options.dryRun) {
      await privacyGate(options.projectRoot, config).catch((error) => {
        logger.warn(error instanceof VibeError ? `${error.message}:\n${error.reason ?? ''}` : errorMessage(error));
      });
    } else {
      await privacyGate(options.projectRoot, config);
    }
  }

  // --- Check: credentials -------------------------------------------------
  const providers = enabledProviders(config);
  const configured = new Set(await listConfiguredProviders());
  const missing = providers.filter((provider) => !configured.has(provider.id));

  // --- Dry run stops here --------------------------------------------------
  // A dry run is how you find out what a deploy WOULD do, so it still produces
  // a full plan when credentials are missing - it just says so.
  if (options.dryRun) {
    if (missing.length === 0) {
      logger.success('Credentials validated');
    } else {
      logger.warn(
        `Not configured on this machine: ${missing.map((provider) => provider.title).join(', ')}`,
      );
    }

    const plan = await buildPlan(context);
    const stored = new Set(await listProjectSecretKeys(config.projectName).catch(() => []));
    const unset = config.secrets.filter((secret) => !secret.optional && !stored.has(secret.key));
    if (unset.length > 0) {
      plan.warnings.unshift(
        `Secrets not set on this machine: ${unset.map((secret) => secret.key).join(', ')}. Run: ${unset.map((secret) => `vibe-deploy secrets set ${secret.key}`).join(', then ')}`,
      );
    }
    if (missing.length > 0) {
      plan.warnings.unshift(
        `Run \`vibe-deploy setup\` before deploying: ${missing.map((provider) => provider.title).join(', ')} ${missing.length === 1 ? 'is' : 'are'} not configured.`,
      );
    }

    renderPlan(plan);
    return { target: options.target, dryRun: true, envVarCount: 0 };
  }

  if (missing.length > 0) {
    throw new VibeError('Missing credentials', {
      reason: `Not configured on this machine: ${missing.map((provider) => provider.title).join(', ')}`,
      fix: [
        'Run: vibe-deploy setup',
        `Configure: ${missing.map((provider) => provider.title).join(', ')}`,
      ],
      changesMade: false,
    });
  }
  logger.success('Credentials validated');
  await tracker.done('check');

  // --- Provision each provider --------------------------------------------
  for (const provider of providers) {
    logger.section(provider.title);
    tracker.start(provider.id);
    try {
      await provider.provision(context);
    } catch (error) {
      throw decorate(error, provider.title);
    }
    await tracker.done(provider.id);
  }

  // --- Environment manifests ----------------------------------------------
  // One manifest per deployed app. The backend is built and pushed first:
  // creating a Render service needs its environment, and its URL is what the
  // website's settings may reference ({{backend.url}}).
  logger.section('Environment');
  tracker.start('environment');

  const web = webHost(config);
  const backend = backendHost(config);
  const contributed: EnvVarSpec[] = [];
  for (const provider of providers) {
    try {
      contributed.push(...(await provider.configureEnvironment(context)));
    } catch (error) {
      throw decorate(error, provider.title);
    }
  }
  // Public ids of the configured analytics providers (marketing.analytics).
  contributed.push(...(await marketingEnvSpecs(options.projectRoot, config)));

  const secrets = await projectSecretSpecs(config);
  const required = config.env?.required ?? [];
  let pushedTotal = 0;
  let backendManifest: EnvManifest | null = null;

  // Check the website's settings before pushing anything, so a mistake (e.g. a
  // secret in a NEXT_PUBLIC_ variable) stops the deploy with nothing changed.
  // The backend address may not exist yet; a stand-in is enough to validate.
  if (web) {
    const preview = buildManifest('web', contributed, secrets, config.env?.public ?? {}, context, {
      backend: context.backendUrl ?? 'https://backend.pending.invalid',
    });
    validateManifest(preview, 'website', true);
  }

  if (backend) {
    backendManifest = buildManifest('backend', contributed, secrets, config.env?.backend ?? {}, context);
    validateManifest(backendManifest, 'backend');
    const pushed = await backend.pushEnvironment(context, backendManifest.entries());
    pushedTotal += backendManifest.size();
    logger.success(`Backend settings configured (${pushed.pushed} new, ${pushed.unchanged} updated)`);
  }

  let webManifest: EnvManifest | null = null;
  if (web) {
    webManifest = buildManifest('web', contributed, secrets, config.env?.public ?? {}, context);
    validateManifest(webManifest, 'website');
    const pushed = await web.pushEnvironment(context, webManifest.entries());
    pushedTotal += webManifest.size();
    logger.success(`Website settings configured (${pushed.pushed} new, ${pushed.unchanged} updated)`);
  }

  const missingRequired = required.filter((key) => !webManifest?.has(key) && !backendManifest?.has(key));
  if (missingRequired.length > 0) {
    throw new VibeError('Environment variable validation failed', {
      reason: missingRequired.map((key) => `${key}: Required environment variable is missing.`).join('\n'),
      fix: ['Enable the provider that supplies it, declare it under `secrets`, or add it to env.public / env.backend if it is not a secret.'],
      changesMade: true,
    });
  }

  // What this deploy's apps see: the backend (one environment) its production
  // values, the website the values for the target being deployed.
  for (const spec of backendManifest?.entries() ?? []) context.environment.set(spec.key, spec.value);
  for (const spec of webManifest?.entries() ?? []) context.environment.set(spec.key, valueFor(spec, options.target));
  await tracker.done('environment', `${pushedTotal} settings`);

  // --- Migrations ---------------------------------------------------------
  let migrationStatus: string | undefined;
  /** The step tracker's detail: the status, plus the backup branch when one was made. */
  let migrationDetail: string | undefined;

  if (runsMigrations(config)) {
    logger.section(ormTitle(config));
    tracker.start('migrations');
    const names = config.database?.neon.variables ?? { pooled: 'DATABASE_URL', direct: 'DATABASE_URL_UNPOOLED' };
    // A preview deploy migrates the preview branch, never production.
    const preview = migratesPreviewBranch(config, options.target);
    // The website's copy, else the backend's as a plain postgresql:// URL
    // (database.neon.urlScheme may have given the backend a driver scheme).
    const production = (key: string) => {
      const value = webManifest?.get(key)?.value ?? backendManifest?.get(key)?.value;
      return value === undefined ? undefined : standardPostgresUrl(value);
    };
    const databaseUrl = preview
      ? previewDatabaseUrl(webManifest, names)
      : production(names.direct) ?? production(names.pooled);

    if (!databaseUrl) {
      logger.warn('No DATABASE_URL available - skipping migrations.');
      migrationStatus = 'skipped';
    } else {
      if (preview) logger.info(`Migrating the preview database (Neon branch "${neonPreviewBranch(config)}")`);
      const database = preview ? 'preview' : 'production';
      const ciDeploys = Boolean(context.state.ci?.secretName);
      // A Neon copy of the branch about to change, taken only when files are pending.
      const taken: { backup?: NeonBackupState } = {};
      const beforeApply = migrationBackups(config)
        ? async (pending: string[], applied?: string[]) => {
            taken.backup = await backupBeforeMigrating(context, { database, migrations: pending, appliedBefore: applied });
          }
        : undefined;
      // A CI run starts with no state: the database says what is applied.
      // When CI also deploys production, this computer's record misses what
      // CI applied, so the production database is asked here too.
      const readDatabase = inGitHubActions() || (ciDeploys && !preview);
      const result = await (options.migrate ?? runOrmMigrations)({
        projectRoot: options.projectRoot,
        config,
        databaseUrl,
        database,
        dryRun: false,
        assumeYes: options.assumeYes,
        force: options.force,
        previous: preview ? context.state.neon?.previewMigrations : context.state.migrations,
        beforeApply,
        readApplied: options.readApplied ?? (readDatabase ? readAppliedFromDatabase : undefined),
        readPrismaApplied: options.readPrismaApplied ?? (readDatabase ? readPrismaAppliedFromDatabase : undefined),
        databaseFirst: ciDeploys && !preview,
      });

      migrationStatus = result.status;
      if (taken.backup) migrationDetail = `${result.status}, backup ${taken.backup.name}`;

      if (result.status === 'applied') {
        logger.success('Migration completed');
        const applied = {
          lastAppliedHash: result.hash,
          lastAppliedAt: new Date().toISOString(),
          appliedFiles: result.appliedFiles,
        };
        await context.saveState((state) => {
          if (preview) state.neon = { ...state.neon, previewMigrations: applied };
          else state.migrations = applied;
        });
      } else if (result.status === 'declined') {
        throw new VibeError('Deployment stopped before the database was modified', {
          provider: config.services.orm === 'prisma' ? 'prisma' : 'drizzle',
          reason: result.message,
          fix: [
            'Review the destructive statements listed above.',
            'Edit your schema to avoid data loss, or re-run with --force if the loss is intended.',
          ],
          changesMade: true,
        });
      } else {
        logger.skipped(result.message ?? `Migrations ${result.status}`);
      }
    }
    await tracker.done('migrations', migrationDetail ?? migrationStatus, migrationStatus !== 'applied');
  }

  if (options.provisionOnly) {
    if (context.backendDeployId) {
      logger.info('Creating the Render service started its first release; it continues on Render.');
    }
    return {
      target: options.target,
      dryRun: false,
      envVarCount: pushedTotal,
      migrationStatus,
      url: context.deploymentUrl ?? context.backendUrl,
      backendUrl: context.backendUrl,
    };
  }

  // --- Build + deploy -----------------------------------------------------
  // The backend goes first so the website never goes live talking to an API
  // that is not there yet.
  tracker.start('deploy');
  let backendUrl: string | undefined;
  let webUrl: string | undefined;

  if (backend) {
    logger.section('Backend');
    const outcome = await backend.deploy(context);
    backendUrl = outcome.url;
    context.backendUrl = outcome.url;
    logger.success(`Backend is live: ${outcome.url}`);
  }

  if (web) {
    logger.section('Build');
    const outcome = await web.deploy(context);
    webUrl = outcome.url;
    logger.section('Vercel');
    logger.success(`${options.target === 'production' ? 'Production' : 'Preview'} deployment successful`);
    await context.saveState((state) => {
      state.vercel = {
        ...state.vercel,
        productionUrl: options.target === 'production' ? outcome.url : state.vercel?.productionUrl,
        latestDeploymentId: outcome.deploymentId,
      };
    });
  }

  await context.saveState((state) => {
    state.lastDeployAt = new Date().toISOString();
    state.lastDeployTarget = options.target;
    // Production moved forward again (the website deploy promoted itself if it had to).
    // (Set to undefined, not deleted: saveState merges into the file with Object.assign.)
    if (options.target === 'production') state.lastRollback = undefined;
  });
  const mainUrl = (webUrl ?? backendUrl) as string;
  await tracker.done('deploy', mainUrl);

  // --- Verify -------------------------------------------------------------
  tracker.start('verify');
  for (const provider of providers) {
    if (provider.postDeploy) {
      context.deploymentUrl = webUrl ?? context.deploymentUrl;
      await provider.postDeploy(context).catch((error) => {
        logger.warn(`${provider.title} post-deploy step failed: ${errorMessage(error)}`);
      });
    }
  }

  const check = options.verify ?? verifyDeployment;
  let healthy = true;
  if (backendUrl) {
    const probe = backendProbe(config);
    const health = await check(backendUrl, probe.path, probe.options);
    healthy &&= health.reachable;
    if (health.reachable) {
      logger.success(probe.options.anyResponse ? `Backend is answering (${health.durationMs}ms)` : `Backend verified (${health.status} in ${health.durationMs}ms)`);
    }
    else logger.warn(`Could not verify the backend: ${health.message}`);
  }
  if (webUrl) {
    const health = await check(webUrl, config.healthCheckPath);
    healthy &&= health.reachable;
    if (health.reachable) logger.success(`Deployment verified (${health.status} in ${health.durationMs}ms)`);
    else logger.warn(`Could not verify the deployment: ${health.message}`);
  }
  await tracker.done('verify', healthy ? 'responding' : 'unverified', !healthy);

  // --- Print the URLs -----------------------------------------------------
  logger.print('');
  logger.rule();
  logger.print('');
  if (webUrl) {
    logger.print(`${colors.green('\u{1F680}')} ${colors.bold(options.target === 'production' ? 'Production:' : 'Preview:')}`);
    logger.print(colors.cyan(webUrl));
  }
  if (backendUrl) {
    logger.print(`${colors.green('\u{1F9E9}')} ${colors.bold('Backend:')}`);
    logger.print(colors.cyan(backendUrl));
  }
  logger.print('');

  return {
    url: mainUrl,
    backendUrl,
    target: options.target,
    dryRun: false,
    envVarCount: pushedTotal,
    migrationStatus,
    healthy,
  };
}

/** Values for the declared project secrets, read from the OS keychain. */
export async function projectSecretSpecs(config: VibeConfig): Promise<EnvVarSpec[]> {
  if (config.secrets.length === 0) return [];
  const stored = await getProjectSecrets(config.projectName);
  const missing = config.secrets.filter((secret) => !secret.optional && !stored[secret.key]);
  if (missing.length > 0) {
    throw new VibeError('Some secrets for this project are not set on this computer', {
      reason: missing.map((secret) => `${secret.key}${secret.description ? ` - ${secret.description}` : ''}`).join('\n'),
      fix: missing.map((secret) => `Run: vibe-deploy secrets set ${secret.key}`),
      changesMade: true,
    });
  }
  return config.secrets
    .filter((secret) => stored[secret.key])
    .map((secret) => ({
      key: secret.key,
      value: stored[secret.key],
      app: secret.app,
      targets: ['production', 'preview', 'development'],
      sensitive: true,
      source: 'secrets',
      description: secret.description ?? 'Project secret (vibe-deploy secrets).',
    }));
}

/** Fills {{web.url}} / {{backend.url}} placeholders; unknown ones were rejected by the config check. */
export function fillPlaceholders(value: string, urls: { web?: string; backend?: string }, key: string): string {
  return value.replace(/\{\{\s*(web\.url|backend\.url)\s*\}\}/g, (_match, name: string) => {
    const url = name === 'web.url' ? urls.web : urls.backend;
    if (!url) {
      throw new VibeError(`${key} uses {{${name}}}, which is not known yet`, {
        reason:
          name === 'backend.url'
            ? 'The backend service has not been created, so its address does not exist yet. A backend setting cannot refer to its own address on the very first deploy.'
            : 'The website project has no address yet.',
        fix: ['Re-run: vibe-deploy deploy  (the address is known after the first run)'],
        changesMade: true,
      });
    }
    return url.replace(/\/+$/, '');
  });
}

/** The manifest for one deployed app: provider values routed to it, its secrets, and its plain settings. */
export function buildManifest(
  app: 'web' | 'backend',
  contributed: EnvVarSpec[],
  secrets: EnvVarSpec[],
  plain: Record<string, string>,
  context: DeploymentContext,
  urls: { web?: string; backend?: string } = {},
): EnvManifest {
  const manifest = new EnvManifest();
  // A variable that names no app goes to the website - or, when there is no
  // website (a backend-only project), to the backend, so it is never dropped.
  const fallback = context.config.deployment.provider === 'none' ? 'backend' : 'web';
  // A provider block can name the app that uses it (payments.stripe.app...).
  const configured: Record<string, AppTarget | undefined> = {
    stripe: context.config.payments?.stripe.app,
    'cloudflare-r2': context.config.storage?.r2.app,
    resend: context.config.email?.resend.app,
  };
  const routed = (spec: EnvVarSpec) => {
    let target = spec.app ?? configured[spec.source] ?? fallback;
    // A browser value (the Stripe publishable key) still reaches a website.
    if (target === 'backend' && fallback === 'web' && /^NEXT_PUBLIC_/.test(spec.key)) target = 'both';
    return target === 'both' || target === app;
  };
  manifest.addMany(contributed.filter(routed));
  manifest.addMany(secrets.filter(routed));
  for (const [key, value] of Object.entries(plain)) {
    manifest.add({
      key,
      value: fillPlaceholders(value, { web: urls.web ?? context.deploymentUrl, backend: urls.backend ?? context.backendUrl }, key),
      targets: ['production', 'preview', 'development'],
      sensitive: false,
      source: 'vibe.config.ts',
      description: app === 'web' ? 'Declared in env.public.' : 'Declared in env.backend.',
    });
  }
  return manifest;
}

/**
 * Stops the deploy on manifest errors (e.g. a secret in a NEXT_PUBLIC_ variable).
 * Required keys are checked across both manifests by the caller instead.
 */
function validateManifest(manifest: EnvManifest, label: string, quiet = false): void {
  const issues = manifest.validate();
  for (const issue of issues.filter((candidate) => !quiet && candidate.level === 'warning')) {
    logger.warn(`${issue.key}: ${issue.message}`);
  }
  const errors = issues.filter((issue) => issue.level === 'error');
  if (errors.length > 0) {
    throw new VibeError('Environment variable validation failed', {
      reason: errors.map((issue) => `${issue.key} (${label}): ${issue.message}${issue.fix ? ` (${issue.fix})` : ''}`).join('\n'),
      fix: ['Fix the issues above, then re-run: vibe-deploy deploy'],
      changesMade: true,
    });
  }
  if (!quiet) logger.success(`${manifest.size()} ${label} setting(s) validated`);
}

/**
 * The preview branch's URL for migrations (direct, else pooled). Stops the
 * deploy rather than fall back to production's.
 */
function previewDatabaseUrl(manifest: EnvManifest | null, names: { pooled: string; direct: string }): string {
  const spec = manifest?.get(names.direct) ?? manifest?.get(names.pooled);
  const url = spec?.valueByTarget?.preview;
  if (!spec || !url || url === spec.value) {
    throw new VibeError('The preview database is not available', {
      provider: 'neon',
      reason: `A preview deploy migrates the Neon preview branch, but ${names.direct} / ${names.pooled} has no preview value for the website.`,
      fix: [
        'Re-run: vibe-deploy deploy --preview',
        'Or set database.neon.previewBranch to false in vibe.config.ts to migrate production on every deploy.',
      ],
      changesMade: true,
    });
  }
  return url;
}

/** Attaches the failing provider's name to an error without losing its fix. */
function decorate(error: unknown, providerTitle: string): VibeError {
  if (error instanceof VibeError) return error;

  return new VibeError(`${providerTitle} step failed`, {
    reason: errorMessage(error),
    fix: ['Run: vibe-deploy doctor', 'Then re-run: vibe-deploy deploy'],
    changesMade: true,
    cause: error,
  });
}
