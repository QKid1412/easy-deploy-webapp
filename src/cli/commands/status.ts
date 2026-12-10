/**
 * `vibe-deploy status` - local state, remote state, and production health.
 */
import { join } from 'node:path';
import { logger, colors } from '../../core/logger.js';
import { requireConfig } from '../../config/load.js';
import { readState } from '../../deployment/state.js';
import { verifyDeployment } from '../../deployment/verify.js';
import { listConfiguredProviders } from '../../credentials/manager.js';
import { enabledProviders } from '../../providers/registry.js';
import { pathExists } from '../../utils/fs.js';
import { readGitState } from '../../utils/git.js';
import { detectDrizzle } from '../../migrations/drizzle.js';
import { errorMessage } from '../../utils/errors.js';
import { describeRollback } from '../../deployment/rollback.js';

export interface StatusOptions {
  cwd: string;
  json?: boolean;
  /** Skip remote API calls. */
  offline?: boolean;
}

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
  }

  // --- Remote --------------------------------------------------------------
  const configured = new Set(await listConfiguredProviders());
  const providers = enabledProviders(config);
  const remote: Array<{ id: string; title: string; ok: boolean; detail: string }> = [];

  if (!options.offline) {
    for (const provider of providers) {
      if (!configured.has(provider.id)) {
        remote.push({
          id: provider.id,
          title: provider.title,
          ok: false,
          detail: 'not configured - run vibe-deploy setup',
        });
        continue;
      }

      try {
        const validation = await provider.validate();
        remote.push({
          id: provider.id,
          title: provider.title,
          ok: validation.ok,
          detail: validation.ok ? (validation.account ?? 'connected') : (validation.error ?? 'failed'),
        });
      } catch (error) {
        remote.push({ id: provider.id, title: provider.title, ok: false, detail: errorMessage(error) });
      }
    }
  }

  // --- Production ----------------------------------------------------------
  // A backend-only project is reached through its Render address.
  const website = config.deployment.provider === 'vercel';
  const url = website ? state.vercel?.productionUrl : state.render?.url;
  let health: Awaited<ReturnType<typeof verifyDeployment>> | null = null;
  if (url && !options.offline) {
    health = await verifyDeployment(url, website ? config.healthCheckPath : (config.backend?.render.healthCheckPath ?? '/'));
  }

  if (options.json) {
    logger.json({
      project: config.projectName,
      local,
      remote,
      production: {
        url: url ?? null,
        healthy: health?.reachable ?? null,
        status: health?.status ?? null,
        lastDeployAt: state.lastDeployAt ?? null,
        lastDeployTarget: state.lastDeployTarget ?? null,
        lastRollback: state.lastRollback ?? null,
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
  if (config.services.orm === 'drizzle') {
    renderCheck('Migrations', local.migrations, local.migrations ? undefined : 'no drizzle.config.ts');
  }

  logger.print('');
  logger.print(colors.bold('Remote'));
  logger.rule(16);
  if (options.offline) {
    logger.skipped('Skipped (--offline)');
  } else {
    for (const entry of remote) {
      renderCheck(entry.title, entry.ok, entry.ok ? colors.dim(entry.detail) : entry.detail);
    }
  }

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

  logger.print('');
  return 0;
}

function renderCheck(label: string, ok: boolean, detail?: string): void {
  const mark = ok ? colors.green('✓') : colors.red('✗');
  logger.print(`${mark} ${label}${detail ? ` ${colors.dim(`- ${detail}`)}` : ''}`);
}
