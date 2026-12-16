/**
 * Deployment planning.
 *
 * `buildPlan()` produces what `--dry-run` prints. It makes read-only calls
 * only: no resource is created and no credential is written.
 */
import {
  migratesPreviewBranch,
  migrationBackups,
  neonPreviewBranch,
  productionBranch,
  pushesToGitHub,
  runsMigrations,
  usesGitHub,
  vercelAutoDeploy,
  type VibeConfig,
} from '../config/schema.js';
import { describeAutoDeploy, productionDeploysOff } from './auto-deploy.js';
import { buildsRemotely } from '../providers/vercel/index.js';
import { logger, colors } from '../core/logger.js';
import { enabledProviders } from '../providers/registry.js';
import type { DeploymentContext, PlannedAction } from '../providers/types.js';
import { detectDrizzle } from '../migrations/drizzle.js';
import { detectPrisma, prismaProviderProblem, prismaVariableWarning } from '../migrations/prisma.js';
import { ormTitle } from '../migrations/orm.js';
import { backendDatabaseWarnings, backendSettingsWarnings } from './backend-checks.js';
import { hasCommand } from '../utils/exec.js';
import { readGitState } from '../utils/git.js';
import { marketingEnvSpecs, marketingPlanActions } from '../marketing/integrations.js';
import { ANALYTICS_DOCS, ANALYTICS_PACKAGE, inspectAnalytics } from '../analytics/vercel-analytics.js';

export interface PlanService {
  id: string;
  title: string;
  detail?: string;
}

export interface DeploymentPlan {
  projectName: string;
  target: 'production' | 'preview';
  deploymentProvider: string;
  services: PlanService[];
  /** Provider-level actions, in execution order. */
  actions: PlannedAction[];
  /** High-level numbered steps shown in the dry-run summary. */
  steps: string[];
  warnings: string[];
}

/** Builds the plan for a deployment context. */
export async function buildPlan(context: DeploymentContext): Promise<DeploymentPlan> {
  const { config } = context;
  const providers = enabledProviders(config);
  const actions: PlannedAction[] = [];
  const warnings: string[] = [];

  actions.push({
    provider: 'core',
    kind: 'verify',
    title: 'Validate project configuration and credentials',
  });

  for (const provider of providers) {
    try {
      actions.push(...(await provider.plan(context)));
    } catch (error) {
      warnings.push(
        `${provider.title}: could not be planned (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  // The environment and migrations are engine-level concerns, not provider
  // ones, so they are appended here rather than owned by a single provider.
  actions.push({
    provider: 'core',
    kind: 'update',
    title: 'Generate and validate the environment variable manifest',
    detail: 'Secrets are checked against client-exposed variable names.',
  });
  actions.push(...marketingPlanActions(await marketingEnvSpecs(context.projectRoot, config)));

  const prisma = config.services.orm === 'prisma' ? await detectPrisma(context.projectRoot, config) : null;
  if (runsMigrations(config) && prisma) {
    const problem = prismaProviderProblem(prisma);
    const variables = prismaVariableWarning(prisma, config);
    if (variables) warnings.push(variables);
    if (!prisma.schemaPath) {
      warnings.push('Prisma is enabled but no Prisma schema was found - migrations will be skipped.');
      actions.push({ provider: 'prisma', kind: 'skip', title: 'Skip migrations (no Prisma schema)' });
    } else if (!prisma.hasPrismaCli) {
      warnings.push('prisma is not a project dependency - migrations will be skipped.');
      actions.push({ provider: 'prisma', kind: 'skip', title: 'Skip migrations (prisma CLI missing)' });
    } else if (problem) {
      warnings.push(`${problem} The deploy will stop before migrating.`);
      actions.push({ provider: 'prisma', kind: 'skip', title: 'Stop before migrating (the Prisma schema is not for PostgreSQL)' });
    } else {
      actions.push(...backupAction(config, context.target));
      actions.push({
        provider: 'prisma',
        kind: 'update',
        title: migratesPreviewBranch(config, context.target)
          ? `Apply committed Prisma migrations (prisma migrate deploy) to the Neon preview branch "${neonPreviewBranch(config)}"`
          : 'Apply committed Prisma migrations (prisma migrate deploy)',
        detail: 'Destructive statements stop the deploy and ask for confirmation. Never runs migrate dev or db push.',
      });
    }
  } else if (runsMigrations(config)) {
    const drizzle = await detectDrizzle(context.projectRoot, config);
    if (!drizzle.configPath) {
      warnings.push('Drizzle is enabled but no drizzle.config.ts was found - migrations will be skipped.');
      actions.push({
        provider: 'drizzle',
        kind: 'skip',
        title: 'Skip migrations (no drizzle.config.ts)',
      });
    } else if (!drizzle.hasDrizzleKit) {
      warnings.push('drizzle-kit is not a project dependency - migrations will be skipped.');
      actions.push({ provider: 'drizzle', kind: 'skip', title: 'Skip migrations (drizzle-kit missing)' });
    } else {
      actions.push(...backupAction(config, context.target));
      actions.push({
        provider: 'drizzle',
        kind: 'update',
        title: migratesPreviewBranch(config, context.target)
          ? `Generate and apply database migrations to the Neon preview branch "${neonPreviewBranch(config)}"`
          : 'Generate and apply database migrations',
        detail: 'Destructive statements stop the deploy and ask for confirmation.',
      });
    }
  }

  if (config.deployment.provider === 'vercel' && config.deployment.analytics) {
    const analytics = await inspectAnalytics(context.projectRoot, config);
    if (!analytics.wired) {
      warnings.push(
        `Web Analytics is on, but the app does not load ${ANALYTICS_PACKAGE}, so no visits will be counted. ` +
          (analytics.target
            ? 'Run `vibe-deploy` and choose "Add Vercel Analytics for me" in the final check, or add it by hand.'
            : `Add it by hand: ${ANALYTICS_DOCS}`),
      );
    }
  }

  // Auto-deploy: migrations Vercel would skip, a link that is not working, a production branch that differs.
  // Judged as the deploy will leave it: auto-deploy off unlinks a linked repository.
  const link = context.state.vercel?.git;
  const planned =
    config.deployment.autoDeploy === false && link?.status === 'linked'
      ? { ...context.state, vercel: { ...context.state.vercel, git: { ...link, status: 'unlinked' as const } } }
      : context.state;
  const autoDeploy = describeAutoDeploy(config, planned, await productionDeploysOff(context.projectRoot, config));
  warnings.push(...(autoDeploy?.warnings ?? []));
  if (
    config.deployment.provider === 'vercel' &&
    config.deployment.autoDeploy === false &&
    usesGitHub(config) &&
    !(await hasCommand('vercel'))
  ) {
    warnings.push(
      'Auto-deploy is off and the Vercel CLI is not installed: without the CLI the website is deployed through the repository link, which auto-deploy off removes, ' +
        'so the deploy will stop before changing Vercel. Install it (npm i -g vercel), or set deployment.autoDeploy to true.',
    );
  }

  // What the backend's code needs that the configuration does not give it.
  warnings.push(...(await backendDatabaseWarnings(context.projectRoot, config)));
  warnings.push(...(await backendSettingsWarnings(context.projectRoot, config)).map((warning) => warning.message));

  const git = await readGitState(context.projectRoot);
  if (!git.installed) warnings.push('git is not installed - the repository steps will fail.');
  if (git.isRepository && git.dirtyFiles.length > 0) {
    warnings.push(`${git.dirtyFiles.length} uncommitted file(s) in the working tree.`);
  }

  const services: PlanService[] = providers.map((provider) => ({
    id: provider.id,
    title: provider.title,
  }));

  if (config.services.orm !== 'none') {
    services.splice(
      services.findIndex((service) => service.id === 'neon') + 1 || services.length,
      0,
      { id: config.services.orm, title: `${ormTitle(config)} ORM` },
    );
  }

  const steps = buildSteps(config, await hasCommand('vercel'), context.target);

  return {
    projectName: config.projectName,
    target: context.target,
    deploymentProvider: config.deployment.provider,
    services,
    actions,
    steps,
    warnings,
  };
}

/** The Neon backup taken before pending migrations, when backups are on. */
function backupAction(config: VibeConfig, target: 'production' | 'preview'): PlannedAction[] {
  const backups = migrationBackups(config);
  if (!backups) return [];
  const branch = migratesPreviewBranch(config, target)
    ? (neonPreviewBranch(config) as string)
    : (config.database?.neon.branch ?? 'main');
  return [
    {
      provider: 'neon',
      kind: 'create',
      title: `Back up Neon branch "${branch}" to "vibe-backup-<UTC time>" before applying migrations`,
      detail: `Only when migrations are pending; no compute, storage only. Keeps the newest ${backups.keep} backup(s) of this database vibe-deploy made, deleting older ones. If the backup fails, nothing is migrated.`,
    },
  ];
}

/**
 * The numbered summary. It must describe the same hosts the detailed plan
 * does: Vercel steps only when there is a website, Render steps only when
 * there is a backend - in the order the engine runs them (the backend is
 * deployed before the website).
 */
export function buildSteps(
  config: VibeConfig,
  hasVercelCli: boolean,
  target: 'production' | 'preview' = 'production',
): string[] {
  const steps: string[] = [];
  const website = config.deployment.provider === 'vercel';
  const backend = config.backend?.render;

  if (pushesToGitHub(config)) steps.push('Link/create GitHub repository');
  else if (usesGitHub(config)) steps.push(`Look up GitHub repository ${config.github?.repository} (no commit or push)`);
  if (website) steps.push('Link/create Vercel project');
  if (website && usesGitHub(config)) {
    steps.push(
      vercelAutoDeploy(config)
        ? `Link the GitHub repository to Vercel (auto-deploy: pushes to ${productionBranch(config)} deploy production)`
        : 'Unlink the GitHub repository from Vercel, if linked (auto-deploy off)',
    );
  }
  if (website && config.deployment.analytics) steps.push('Enable Vercel Web Analytics');
  if (backend) steps.push('Link/create Render backend service');
  if (config.services.database === 'neon') steps.push('Create/reuse Neon database');
  const previewBranch = neonPreviewBranch(config);
  if (previewBranch) steps.push(`Create/reuse Neon preview branch "${previewBranch}" (preview and development)`);
  if (config.services.payments === 'stripe') steps.push('Configure Stripe');
  if (config.services.storage === 'r2') steps.push('Configure R2 bucket');
  if (config.services.email === 'resend') steps.push('Configure Resend');
  steps.push('Configure environment variables');
  if (runsMigrations(config)) {
    if (migrationBackups(config)) steps.push('Back up the database to a Neon branch (when migrations are pending)');
    steps.push(migratesPreviewBranch(config, target) ? `Run database migrations (on the "${previewBranch}" branch)` : 'Run database migrations');
  }
  if (backend) steps.push(`Build and deploy the backend (on Render, ${backend.runtime})`);
  if (website) {
    steps.push(hasVercelCli && !buildsRemotely(config) ? 'Build (locally, via the Vercel CLI)' : 'Build (on Vercel)');
    steps.push('Deploy');
  }
  steps.push('Verify deployment');

  return steps;
}

/** Renders the plan in the `--dry-run` format. */
export function renderPlan(plan: DeploymentPlan): void {
  logger.heading('Deployment Plan');

  logger.print('');
  logger.print(colors.dim('Project:'));
  logger.print(`  ${plan.projectName}`);

  logger.print('');
  logger.print(colors.dim('Deployment:'));
  const hosts = [
    plan.deploymentProvider === 'none' ? null : `${capitalise(plan.deploymentProvider)} website`,
    plan.services.some((service) => service.id === 'render') ? 'Render backend' : null,
  ].filter(Boolean);
  logger.print(`  ${hosts.length > 0 ? hosts.join(' + ') : 'Nothing to host'} (${plan.target})`);

  logger.print('');
  logger.print(colors.dim('Services:'));
  if (plan.services.length === 0) {
    logger.print('  (none selected)');
  }
  for (const service of plan.services) {
    logger.print(`  ${colors.green('✓')} ${service.title}`);
  }

  logger.print('');
  logger.print(colors.dim('Planned actions:'));
  plan.steps.forEach((step, index) => {
    logger.print(`  ${String(index + 1).padStart(2)}. ${step}`);
  });

  logger.print('');
  logger.print(colors.dim('Detail:'));
  for (const action of plan.actions) {
    const marker =
      action.kind === 'create'
        ? colors.green('+')
        : action.kind === 'reuse'
          ? colors.cyan('=')
          : action.kind === 'skip'
            ? colors.dim('-')
            : colors.yellow('~');
    logger.print(`  ${marker} ${colors.dim(`[${action.provider}]`)} ${action.title}`);
    if (action.detail) logger.print(`      ${colors.dim(action.detail)}`);
  }

  if (plan.warnings.length > 0) {
    logger.print('');
    logger.print(colors.dim('Warnings:'));
    for (const warning of plan.warnings) {
      // Printed on stdout, not stderr: the plan is one continuous report and
      // must stay in order even when the caller merges the two streams.
      logger.print(`  ${colors.yellow('⚠')} ${colors.yellow(warning)}`);
    }
  }

  logger.print('');
  logger.rule();
  logger.print(colors.bold('No changes will be made.'));
  logger.print('');
}

function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
