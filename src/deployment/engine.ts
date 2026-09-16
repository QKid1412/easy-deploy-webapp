/**
 * The deployment engine.
 *
 * Runs the 18-step pipeline described in the README, in an order chosen so
 * that every step's inputs already exist:
 *
 *   config -> credentials -> git -> GitHub -> Vercel (URL!) -> Neon -> Stripe
 *   -> R2 -> Resend -> env manifest -> env push -> migrations -> build
 *   -> deploy -> verify
 *
 * Failures are reported with the provider's own message plus a fix, and the
 * engine records every resource id it creates as it goes, so a retry reuses
 * them rather than creating duplicates.
 */
import { loadConfig, requireConfig } from '../config/load.js';
import { logger, colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { deploymentLogPath } from '../core/paths.js';
import { listConfiguredProviders } from '../credentials/manager.js';
import { writeText } from '../utils/fs.js';
import { VibeError, errorMessage } from '../utils/errors.js';
import { EnvManifest, type EnvVarSpec } from '../environment/manifest.js';
import { enabledProviders } from '../providers/registry.js';
import { vercelProvider } from '../providers/vercel/index.js';
import type { DeploymentContext } from '../providers/types.js';
import { runMigrations } from '../migrations/drizzle.js';
import { validateConsistency } from '../config/schema.js';
import { buildPlan, renderPlan } from './plan.js';
import { readState, updateState, type ProjectState } from './state.js';
import { verifyDeployment } from './verify.js';

export interface DeployOptions {
  projectRoot: string;
  target: 'production' | 'preview';
  dryRun: boolean;
  assumeYes: boolean;
  force: boolean;
  /** Skip the build+deploy steps, only provision and push env vars. */
  provisionOnly?: boolean;
}

export interface DeployResult {
  url?: string;
  target: 'production' | 'preview';
  dryRun: boolean;
  envVarCount: number;
  migrationStatus?: string;
  healthy?: boolean;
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

  ui.banner(`Deploying ${config.projectName}`);

  // --- 1. Configuration ----------------------------------------------------
  const issues = validateConsistency(config);
  if (issues.length > 0) {
    throw new VibeError('Project configuration is invalid', {
      reason: issues.map((issue) => `${issue.path}: ${issue.message}`).join('\n'),
      fix: ['Run: vibe-deploy init'],
      changesMade: false,
    });
  }
  logger.success('Project configuration validated');

  // --- 2. Credentials ------------------------------------------------------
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

  // --- 3-10. Provision each provider --------------------------------------
  for (const provider of providers) {
    logger.section(provider.title);
    try {
      await provider.provision(context);
    } catch (error) {
      throw decorate(error, provider.title);
    }
  }

  // --- 11. Environment manifest -------------------------------------------
  logger.section('Environment');
  const manifest = new EnvManifest();

  for (const provider of providers) {
    let specs: EnvVarSpec[] = [];
    try {
      specs = await provider.configureEnvironment(context);
    } catch (error) {
      throw decorate(error, provider.title);
    }
    manifest.addMany(specs);
  }

  // Non-secret values declared in vibe.config.ts.
  for (const [key, value] of Object.entries(config.env?.public ?? {})) {
    manifest.add({
      key,
      value,
      targets: ['production', 'preview', 'development'],
      sensitive: false,
      source: 'vibe.config.ts',
      description: 'Declared in env.public.',
    });
  }

  for (const spec of manifest.entries()) {
    context.environment.set(spec.key, spec.value);
  }

  // --- 12. Validate before pushing ----------------------------------------
  const envIssues = manifest.validate(config.env?.required ?? []);
  const envErrors = envIssues.filter((issue) => issue.level === 'error');

  for (const issue of envIssues.filter((candidate) => candidate.level === 'warning')) {
    logger.warn(`${issue.key}: ${issue.message}`);
  }

  if (envErrors.length > 0) {
    throw new VibeError('Environment variable validation failed', {
      reason: envErrors
        .map((issue) => `${issue.key}: ${issue.message}${issue.fix ? ` (${issue.fix})` : ''}`)
        .join('\n'),
      fix: ['Fix the issues above, then re-run: vibe-deploy deploy'],
      changesMade: true,
    });
  }
  logger.success(`${manifest.size()} environment variable(s) validated`);

  // --- 13. Push to Vercel --------------------------------------------------
  const pushed = await vercelProvider.pushEnvironment(context, manifest.entries());
  logger.success(
    `Environment variables configured (${pushed.pushed} new, ${pushed.unchanged} updated)`,
  );

  // --- 14. Migrations ------------------------------------------------------
  let migrationStatus: string | undefined;

  if (config.services.orm === 'drizzle') {
    logger.section('Drizzle');
    const databaseUrl =
      context.environment.get('DATABASE_URL_UNPOOLED') ?? context.environment.get('DATABASE_URL');

    if (!databaseUrl) {
      logger.warn('No DATABASE_URL available - skipping migrations.');
      migrationStatus = 'skipped';
    } else {
      const result = await runMigrations({
        projectRoot: options.projectRoot,
        config,
        databaseUrl,
        dryRun: false,
        assumeYes: options.assumeYes,
        force: options.force,
      });

      migrationStatus = result.status;

      if (result.status === 'applied') {
        logger.success('Migration completed');
        await context.saveState((state) => {
          state.migrations = { lastAppliedHash: result.hash, lastAppliedAt: new Date().toISOString() };
        });
      } else if (result.status === 'declined') {
        throw new VibeError('Deployment stopped before the database was modified', {
          provider: 'drizzle',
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
  }

  if (options.provisionOnly) {
    return {
      target: options.target,
      dryRun: false,
      envVarCount: manifest.size(),
      migrationStatus,
      url: context.deploymentUrl,
    };
  }

  // --- 15-16. Build + deploy ----------------------------------------------
  logger.section('Build');
  const outcome = await vercelProvider.deploy(context);

  logger.section('Vercel');
  logger.success(
    `${options.target === 'production' ? 'Production' : 'Preview'} deployment successful`,
  );

  await context.saveState((state) => {
    state.lastDeployAt = new Date().toISOString();
    state.lastDeployTarget = options.target;
    state.vercel = {
      ...state.vercel,
      productionUrl: options.target === 'production' ? outcome.url : state.vercel?.productionUrl,
      latestDeploymentId: outcome.deploymentId,
    };
  });

  // --- 17. Verify ----------------------------------------------------------
  for (const provider of providers) {
    if (provider.postDeploy) {
      context.deploymentUrl = outcome.url;
      await provider.postDeploy(context).catch((error) => {
        logger.warn(`${provider.title} post-deploy step failed: ${errorMessage(error)}`);
      });
    }
  }

  const health = await verifyDeployment(outcome.url, config.healthCheckPath);
  if (health.reachable) {
    logger.success(`Deployment verified (${health.status} in ${health.durationMs}ms)`);
  } else {
    logger.warn(`Could not verify the deployment: ${health.message}`);
  }

  // --- 18. Print the URL ---------------------------------------------------
  logger.print('');
  logger.rule();
  logger.print('');
  logger.print(
    `${colors.green('\u{1F680}')} ${colors.bold(options.target === 'production' ? 'Production:' : 'Preview:')}`,
  );
  logger.print(colors.cyan(outcome.url));
  logger.print('');

  return {
    url: outcome.url,
    target: options.target,
    dryRun: false,
    envVarCount: manifest.size(),
    migrationStatus,
    healthy: health.reachable,
  };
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
