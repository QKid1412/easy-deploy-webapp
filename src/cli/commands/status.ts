/**
 * `vibe-deploy status` - local state, the services the project uses, and
 * production health. `vibe-deploy services` (a hidden alias) prints the
 * Services section for every supported service.
 *
 * serviceStatuses() and productionTarget() are shared with the guided status
 * screen (src/guided/status-view.ts); the live connection test is the one
 * `credentials --test` runs.
 */
import { join } from 'node:path';
import { logger, colors } from '../../core/logger.js';
import { loadConfig, requireConfig } from '../../config/load.js';
import type { VibeConfig } from '../../config/schema.js';
import { readState, type ProjectState } from '../../deployment/state.js';
import { backendProbe, verifyDeployment, type VerifyOptions } from '../../deployment/verify.js';
import { listConfiguredProviders } from '../../credentials/manager.js';
import type { ProviderId } from '../../credentials/types.js';
import { allProviders, enabledProviders } from '../../providers/registry.js';
import { pathExists } from '../../utils/fs.js';
import { readGitState } from '../../utils/git.js';
import { detectDrizzle } from '../../migrations/drizzle.js';
import { detectPrisma } from '../../migrations/prisma.js';
import { describeRollback } from '../../deployment/rollback.js';
import { describeAutoDeploy, productionDeploysOff } from '../../deployment/auto-deploy.js';
import { checkConnections } from '../../credentials/connections.js';
import { isReadOnlyStore } from '../../credentials/store.js';
import { CREDENTIALS_ENV } from '../../credentials/backends/environment.js';

export interface StatusOptions {
  cwd: string;
  json?: boolean;
  /** Skip remote API calls. */
  offline?: boolean;
}

export interface ServiceStatus {
  id: ProviderId;
  title: string;
  category: string;
  summary: string;
  docsUrl: string;
  /** Connected (credentials stored) on this computer. */
  configured: boolean;
  /** Used by the project in this folder. */
  enabledInProject: boolean;
}

const CATEGORY_LABELS: Record<string, string> = {
  scm: 'Source control',
  hosting: 'Hosting',
  database: 'Database',
  payments: 'Payments',
  storage: 'Storage',
  email: 'Email',
};

/** Every supported service: connected on this computer? used by this project? */
export async function serviceStatuses(config: VibeConfig | null): Promise<ServiceStatus[]> {
  const configured = new Set(await listConfiguredProviders());
  const enabled = new Set(config ? enabledProviders(config).map((provider) => provider.id) : []);
  return allProviders().map((provider) => ({
    id: provider.id,
    title: provider.title,
    category: provider.category,
    summary: provider.summary,
    docsUrl: provider.docsUrl,
    configured: configured.has(provider.id),
    enabledInProject: enabled.has(provider.id),
  }));
}

/** Where the app is live, and the path a health check asks for. A backend-only project is reached through its Render address. */
export function productionTarget(config: VibeConfig, state: ProjectState): { url?: string; healthPath: string; options: VerifyOptions } {
  const website = config.deployment.provider === 'vercel';
  const backend = backendProbe(config);
  return {
    url: website ? state.vercel?.productionUrl : state.render?.url,
    healthPath: website ? config.healthCheckPath : backend.path,
    options: website ? {} : backend.options,
  };
}

const addHint = (id: string) => `not connected - run vibe-deploy credentials --add ${id}`;

export async function statusCommand(options: StatusOptions): Promise<number> {
  const { config } = await requireConfig(options.cwd);
  const state = await readState(options.cwd);

  const local = {
    dependencies: await pathExists(join(options.cwd, 'node_modules')),
    config: true,
    git: false,
    gitBranch: null as string | null,
    gitClean: false,
    migrations: false,
  };

  const git = await readGitState(options.cwd);
  local.git = git.isRepository;
  local.gitBranch = git.branch;
  local.gitClean = git.dirtyFiles.length === 0;

  if (config.services.orm === 'drizzle') {
    const drizzle = await detectDrizzle(options.cwd, config);
    local.migrations = Boolean(drizzle.configPath);
  } else if (config.services.orm === 'prisma') {
    local.migrations = Boolean((await detectPrisma(options.cwd, config)).schemaPath);
  }

  // --- Services: stored locally, then (online) tested live -----------------
  const services = await serviceStatuses(config);
  const used = services.filter((service) => service.enabledInProject);
  const checks = options.offline ? [] : await checkConnections(used.map((service) => service.id));
  // CI: a service missing from VIBE_DEPLOY_CREDENTIALS means the uploaded copy is out of date.
  const hint = (await isReadOnlyStore()) ? () => `not in ${CREDENTIALS_ENV} - on your computer: vibe-deploy ci --refresh` : addHint;
  const remote = checks.map((check) => ({
    id: check.id,
    title: check.title,
    ok: check.ok,
    detail: !check.configured ? hint(check.id) : check.ok ? (check.account ?? 'connected') : (check.error ?? 'failed'),
  }));

  // --- Production ----------------------------------------------------------
  const { url, healthPath, options: probeOptions } = productionTarget(config, state);
  let health: Awaited<ReturnType<typeof verifyDeployment>> | null = null;
  if (url && !options.offline) health = await verifyDeployment(url, healthPath, probeOptions);
  const autoDeploy = describeAutoDeploy(config, state, await productionDeploysOff(options.cwd, config));

  if (options.json) {
    logger.json({
      project: config.projectName,
      local,
      services,
      remote,
      production: {
        url: url ?? null,
        healthy: health?.reachable ?? null,
        status: health?.status ?? null,
        lastDeployAt: state.lastDeployAt ?? null,
        lastDeployTarget: state.lastDeployTarget ?? null,
        lastRollback: state.lastRollback ?? null,
        autoDeploy: autoDeploy ? { status: autoDeploy.line, ok: autoDeploy.ok, warnings: autoDeploy.warnings } : null,
      },
    });
    return 0;
  }

  // --- Render --------------------------------------------------------------
  logger.print('');
  logger.print(`${colors.bold('Project:')} ${config.projectName}`);

  logger.print('');
  logger.print(colors.bold('Local'));
  logger.rule(16);
  renderCheck('Dependencies', local.dependencies, local.dependencies ? undefined : 'run npm install');
  renderCheck('Configuration', local.config, undefined);
  renderCheck(
    'Git',
    local.git,
    local.git
      ? `${local.gitBranch ?? 'detached'}${local.gitClean ? '' : ' (uncommitted changes)'}`
      : 'not a git repository',
  );
  if (config.services.orm !== 'none') {
    renderCheck('Migrations', local.migrations, local.migrations ? undefined : config.services.orm === 'prisma' ? 'no Prisma schema' : 'no drizzle.config.ts');
  }

  logger.print('');
  logger.print(colors.bold('Services'));
  logger.rule(16);
  if (options.offline) {
    for (const service of used) renderCheck(service.title, service.configured, service.configured ? 'connected (not tested: --offline)' : addHint(service.id));
  } else {
    for (const entry of remote) renderCheck(entry.title, entry.ok, entry.detail);
  }
  if (used.length === 0) logger.skipped('This project uses none of the supported services');

  logger.print('');
  logger.print(colors.bold('Production'));
  logger.rule(16);

  if (!url) {
    logger.skipped('Not deployed yet');
    logger.print(`  ${colors.dim('Run: vibe-deploy deploy')}`);
  } else {
    logger.keyValue('URL', colors.cyan(url));
    if (state.lastDeployAt) {
      logger.keyValue('Last deploy', `${state.lastDeployAt} (${state.lastDeployTarget ?? 'production'})`);
    }
    const rolledBack = describeRollback(state.lastRollback);
    if (rolledBack) logger.keyValue('Rolled back', colors.yellow(rolledBack));
    if (health) {
      logger.keyValue(
        'Deployment',
        health.reachable ? colors.green('Healthy') : colors.red(`Unreachable - ${health.message}`),
      );
    }
  }
  if (autoDeploy) {
    logger.keyValue('Auto-deploy', autoDeploy.ok ? autoDeploy.line : colors.red(autoDeploy.line));
    for (const warning of autoDeploy.warnings) logger.warn(warning);
  }

  logger.print('');
  return 0;
}

/**
 * `vibe-deploy services`: every supported service, whether it is connected
 * here and whether this project uses it. Local only; no API calls.
 */
export async function servicesCommand(options: { cwd: string; json?: boolean }): Promise<number> {
  const loaded = await loadConfig(options.cwd).catch(() => null);
  const services = await serviceStatuses(loaded?.config ?? null);

  if (options.json) {
    logger.json({ project: loaded?.config.projectName ?? null, providers: services });
    return 0;
  }

  logger.heading('Services');
  for (const service of services) {
    const state = [service.configured ? 'connected' : 'not connected', loaded && service.enabledInProject ? 'used by this project' : null]
      .filter(Boolean)
      .join(', ');
    const mark = service.configured ? colors.green('✓') : colors.dim('○');
    logger.print(`${mark} ${service.title} ${colors.dim(`(${CATEGORY_LABELS[service.category] ?? service.category}) - ${state}`)}`);
    logger.print(`    ${colors.dim(service.summary)}`);
  }

  logger.print('');
  logger.print(
    colors.dim(loaded ? `Project: ${loaded.config.projectName}` : 'No vibe.config.ts in this directory - run `vibe-deploy init` to configure a project.'),
  );
  logger.print(colors.dim('Connect one: vibe-deploy credentials --add <id>. Full project status: vibe-deploy status.'));
  logger.print('');
  return 0;
}

function renderCheck(label: string, ok: boolean, detail?: string): void {
  const mark = ok ? colors.green('✓') : colors.red('✗');
  logger.print(`${mark} ${label}${detail ? ` ${colors.dim(`- ${detail}`)}` : ''}`);
}
