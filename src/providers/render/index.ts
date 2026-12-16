/**
 * Render provider - hosts the project's backend service.
 *
 * A backend is anything that must keep running on a server: an API next to a
 * Vercel website, a WebSocket server, or a whole app packaged with Docker.
 *
 * Lifecycle, chosen around one Render behaviour: creating a service starts its
 * first deploy immediately. So:
 *   provision()        adopts an existing service (by recorded id, then name)
 *                      and resolves its URL - it never creates anything
 *   pushEnvironment()  creates the service WITH its full environment when it
 *                      does not exist yet (that first deploy is then the real
 *                      one), otherwise updates variables one by one, leaving
 *                      any variable set by hand in the dashboard untouched
 *   deploy()           waits for that first deploy, or starts a new one, and
 *                      reports build / pre-deploy (migration) failures
 */
import type { VibeConfig } from '../../config/schema.js';
import { getCredentials, saveCredentials } from '../../credentials/manager.js';
import { logger } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import type { EnvVarSpec } from '../../environment/manifest.js';
import { VibeError } from '../../utils/errors.js';
import { sleep } from '../../utils/http.js';
import { registerSecret } from '../../utils/mask.js';
import { slugify } from '../../utils/slug.js';
import type { DeploymentContext, PlannedAction, Provider, SetupOptions, ValidationResult } from '../types.js';
import {
  FINISHED_DEPLOY_STATES,
  RENDER_GITHUB_URL,
  RENDER_KEY_URL,
  RenderClient,
  githubRepoUrl,
  renderClient,
  type RenderDeploy,
  type RenderService,
} from './client.js';

/** Render service name for a project. */
export function renderServiceName(config: VibeConfig): string {
  const explicit = config.backend?.render.serviceName;
  if (explicit) return explicit;
  const base = slugify(config.projectName, { maxLength: 90 });
  return config.deployment.provider === 'none' ? base : `${base}-api`;
}

function serviceUrl(service: RenderService): string | undefined {
  const url = service.serviceDetails?.url;
  return typeof url === 'string' && url ? url.replace(/\/+$/, '') : undefined;
}

function dashboardLink(context: DeploymentContext): string {
  const id = context.state.render?.serviceId;
  return id ? `https://dashboard.render.com/web/${id}` : 'https://dashboard.render.com';
}

class RenderProvider implements Provider {
  readonly id = 'render' as const;
  readonly title = 'Render';
  readonly category = 'hosting' as const;
  readonly docsUrl = 'https://api-docs.render.com/reference';
  readonly summary = 'Backend hosting: creates the service from GitHub, sets its env vars, deploys and waits for it.';

  isEnabled(config: VibeConfig): boolean {
    return Boolean(config.backend);
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------

  async authenticate(options: SetupOptions): Promise<void> {
    ui.heading('Render Setup');

    const existing = await getCredentials('render');
    if (existing && !options.reconfigure) {
      logger.success('Already configured');
      return;
    }

    logger.info(`Create an API key at ${RENDER_KEY_URL}`);
    const apiKey = await ui.password({
      message: 'Render API Key',
      envVar: 'RENDER_API_KEY',
      validate: (value) => (value.length < 16 ? 'That key looks too short.' : undefined),
    });
    registerSecret(apiKey);

    let ownerId = existing?.ownerId ?? '';
    let ownerName = existing?.ownerName;

    if (!options.skipValidation) {
      const client = new RenderClient(apiKey);
      const owners = await ui.withSpinner('Validating Render credentials', async () => client.listOwners());
      if (owners.length === 0) {
        throw new VibeError('This Render API key has no workspace', {
          provider: 'render',
          fix: ['Create the key while signed in to the workspace that should own the service.'],
        });
      }
      logger.success('Render authentication successful');

      const chosen =
        owners.length === 1
          ? owners[0].id
          : await ui.select<string>({
              message: 'Render workspace',
              options: owners.map((owner) => ({ value: owner.id, label: owner.name, hint: owner.type })),
              initialValue: owners[0].id,
              fallback: owners[0].id,
            });
      const owner = owners.find((candidate) => candidate.id === chosen) ?? owners[0];
      ownerId = owner.id;
      ownerName = owner.name;
      logger.success(`Workspace: ${owner.name}`);
      logger.info(`Render builds from GitHub: connect it once at ${RENDER_GITHUB_URL} and allow your repository.`);
    } else if (!ownerId) {
      ownerId = await ui.text({ message: 'Render workspace id (starts with "tea-" or "usr-")' });
    }

    await saveCredentials('render', { apiKey, ownerId, ownerName }, { account: ownerName, details: { workspace: ownerName ?? ownerId } });
    logger.success('Render credentials stored securely');
  }

  async validate(): Promise<ValidationResult> {
    const credentials = await getCredentials('render');
    if (!credentials) {
      return { ok: false, checks: [], warnings: [], error: 'Render is not configured', fix: ['Run: vibe-deploy setup --only render'] };
    }
    try {
      const owners = await new RenderClient(credentials.apiKey).listOwners();
      const owner = owners.find((candidate) => candidate.id === credentials.ownerId);
      if (!owner) {
        return {
          ok: false,
          checks: ['Render authenticated'],
          warnings: [],
          error: 'The saved workspace is no longer available to this key',
          fix: ['Run: vibe-deploy setup --only render', 'Then pick the workspace again.'],
        };
      }
      return { ok: true, account: owner.name, checks: ['Render authenticated', `Workspace: ${owner.name}`], warnings: [] };
    } catch (error) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: error instanceof Error ? error.message : String(error),
        fix: error instanceof VibeError && error.fix.length > 0 ? error.fix : ['Run: vibe-deploy setup --only render'],
      };
    }
  }

  // -------------------------------------------------------------------------
  // Deployment
  // -------------------------------------------------------------------------

  async plan(context: DeploymentContext): Promise<PlannedAction[]> {
    const settings = context.config.backend?.render;
    if (!settings) return [];
    const name = renderServiceName(context.config);
    const known = context.state.render?.serviceId;
    const shape = `${settings.runtime === 'docker' ? 'Docker' : settings.runtime}${settings.rootDirectory ? ` in ${settings.rootDirectory}/` : ''}`;

    return [
      {
        provider: 'render',
        kind: known ? 'reuse' : 'create',
        title: known ? `Reuse Render service "${name}"` : `Link or create Render service "${name}"`,
        detail: `${shape}, ${settings.plan} plan${settings.plan === 'free' ? ' (sleeps after 15 minutes idle; the next visit waits for it to wake)' : ''}, ${settings.region}${settings.disk ? `, ${settings.disk.sizeGB} GB disk at ${settings.disk.mountPath}` : ''}`,
      },
      { provider: 'render', kind: 'update', title: 'Set backend environment variables' },
      {
        provider: 'render',
        kind: 'create',
        title: 'Deploy the backend and wait until it is live',
        detail: settings.preDeployCommand ? `Runs before release: ${settings.preDeployCommand}` : undefined,
      },
    ];
  }

  /** Adopts an existing service and resolves its URL. Never creates anything. */
  async provision(context: DeploymentContext): Promise<void> {
    const settings = context.config.backend?.render;
    if (!settings) return;
    this.checkPlan(context);

    const { client, credentials } = await renderClient();
    const name = renderServiceName(context.config);

    const recorded = context.state.render?.serviceId;
    let service = recorded ? await client.getService(recorded) : null;
    if (!service) service = await client.findServiceByName(name, credentials.ownerId);

    if (!service) {
      if (recorded) {
        // The recorded service was deleted on Render: forget it, or the next
        // step would try to update a service that no longer exists.
        logger.warn(`The Render service recorded for this project (${recorded}) no longer exists - a new one will be created.`);
        context.backendUrl = undefined;
        await context.saveState((state) => {
          state.render = { ownerId: state.render?.ownerId };
        });
      }
      logger.step(`Render service "${name}" will be created with its settings in the next step`);
      return;
    }

    const url = serviceUrl(service);
    logger.success(`Backend service connected: ${service.name}`);
    if (url) {
      context.backendUrl = url;
      logger.step(`Backend URL: ${url}`);
    }
    await context.saveState((state) => {
      state.render = { ...state.render, serviceId: service.id, serviceName: service.name, ownerId: service.ownerId, url: url ?? state.render?.url };
    });
  }

  async configureEnvironment(): Promise<EnvVarSpec[]> {
    return [];
  }

  /**
   * Creates the service with its environment, or updates the variables of an
   * existing one. Only the variables vibe-deploy manages are touched.
   */
  async pushEnvironment(context: DeploymentContext, specs: EnvVarSpec[]): Promise<{ pushed: number; unchanged: number }> {
    const settings = context.config.backend?.render;
    if (!settings) return { pushed: 0, unchanged: 0 };
    const { client, credentials } = await renderClient();
    // One environment: `value` is the production value, never a per-target
    // one (so the database stays production's, see database.neon.previewBranch).
    const envVars = specs.filter((spec) => spec.targets.includes(context.target)).map((spec) => ({ key: spec.key, value: spec.value }));

    const serviceId = context.state.render?.serviceId;
    if (!serviceId) {
      const repo = context.state.github?.fullName;
      if (!repo) {
        throw new VibeError('The backend needs a GitHub repository to build from', {
          provider: 'render',
          reason: 'No repository was recorded by the GitHub step.',
          fix: ['Enable GitHub in vibe.config.ts (services.github: true), then re-run: vibe-deploy deploy'],
          changesMade: true,
        });
      }

      const name = renderServiceName(context.config);
      let created: { service: RenderService; deployId?: string };
      try {
        created = await ui.withSpinner(`Creating Render service "${name}"`, async () =>
          client.createWebService({
            name,
            ownerId: credentials.ownerId,
            repo: githubRepoUrl(repo),
            branch: context.config.deployment.productionBranch ?? context.config.github?.defaultBranch ?? context.state.github?.defaultBranch ?? 'main',
            rootDir: settings.rootDirectory,
            autoDeploy: settings.autoDeploy,
            envVars,
            runtime: settings.runtime,
            plan: settings.plan,
            region: settings.region,
            numInstances: settings.numInstances,
            healthCheckPath: settings.healthCheckPath,
            preDeployCommand: settings.preDeployCommand,
            buildCommand: settings.buildCommand,
            startCommand: settings.startCommand,
            dockerfilePath: settings.dockerfilePath,
            dockerContext: settings.dockerContext,
            dockerCommand: settings.dockerCommand,
            disk: settings.disk,
          }),
        );
      } catch (error) {
        throw explainCreateError(error, repo);
      }

      const url = serviceUrl(created.service);
      context.backendUrl = url ?? context.backendUrl;
      context.backendDeployId = created.deployId;
      logger.success(`Backend service created: ${created.service.name}`);
      if (url) logger.step(`Backend URL: ${url}`);
      await context.saveState((state) => {
        state.render = {
          ...state.render,
          serviceId: created.service.id,
          serviceName: created.service.name,
          ownerId: created.service.ownerId,
          url,
          latestDeployId: created.deployId,
          createdByVibeDeploy: true,
        };
      });
      return { pushed: envVars.length, unchanged: 0 };
    }

    const existing = new Set(await client.listEnvKeys(serviceId));
    for (const variable of envVars) await client.upsertEnv(serviceId, variable.key, variable.value);
    const created = envVars.filter((variable) => !existing.has(variable.key)).length;
    return { pushed: created, unchanged: envVars.length - created };
  }

  /** Releases the backend and waits until it is live. */
  async deploy(context: DeploymentContext): Promise<{ url: string; deploymentId?: string }> {
    const serviceId = context.state.render?.serviceId;
    if (!serviceId) throw new VibeError('Render service is not linked', { provider: 'render', changesMade: true });
    const { client } = await renderClient();

    let deployId = context.backendDeployId;
    if (deployId) {
      logger.step('Waiting for the first release of the new service');
    } else {
      const started = await client.triggerDeploy(serviceId);
      deployId = started?.id ?? (await client.latestDeploy(serviceId))?.id;
      if (!deployId) {
        throw new VibeError('Render did not report the new deploy', {
          provider: 'render',
          fix: [`Open ${dashboardLink(context)} to follow the release.`],
          changesMade: true,
        });
      }
    }

    const finished = await waitForRenderDeploy(client, serviceId, deployId, dashboardLink(context));
    const url = context.backendUrl ?? context.state.render?.url;
    if (!url) throw new VibeError('Render did not report the service URL', { provider: 'render', changesMade: true });

    await context.saveState((state) => {
      state.render = { ...state.render, latestDeployId: finished.id, url };
    });
    return { url, deploymentId: finished.id };
  }

  private checkPlan(context: DeploymentContext): void {
    const settings = context.config.backend?.render;
    if (settings?.disk && settings.plan === 'free') {
      throw new VibeError('A persistent disk needs a paid Render plan', {
        provider: 'render',
        reason: 'Free Render services cannot have a disk, and their files are wiped on every deploy.',
        fix: ['Set backend.render.plan to "starter" (or larger) in vibe.config.ts, or remove the disk.'],
        changesMade: false,
      });
    }
    if (settings?.preDeployCommand && settings.plan === 'free') {
      throw new VibeError('A pre-deploy command needs a paid Render plan', {
        provider: 'render',
        reason: 'Render runs pre-deploy commands (such as database migrations) only on paid instance types.',
        fix: [
          'Set backend.render.plan to "starter" (or larger) in vibe.config.ts,',
          `or remove preDeployCommand and append it to the build command: "${settings.buildCommand ?? '<build>'} && ${settings.preDeployCommand}"`,
        ],
        changesMade: false,
      });
    }
  }
}

/**
 * Waits until a deploy (a release or a rollback) is live; any other final
 * state throws with a link to the logs. `dashboard` is the service's page.
 */
export async function waitForRenderDeploy(
  client: RenderClient,
  serviceId: string,
  deployId: string,
  dashboard: string,
  timeoutMs = 30 * 60 * 1000,
): Promise<RenderDeploy> {
  const started = Date.now();
  const spin = ui.spinner();
  spin.start('Releasing the backend on Render');
  try {
    for (;;) {
      const deploy = await client.getDeploy(serviceId, deployId);
      const status = deploy.status ?? 'queued';
      if (FINISHED_DEPLOY_STATES.includes(status)) {
        if (status === 'live') {
          spin.stop('Backend is live');
          return deploy;
        }
        spin.stop('Backend release failed', 1);
        throw new VibeError(`Render deploy ${status.replace(/_/g, ' ')}`, {
          provider: 'render',
          reason:
            status === 'pre_deploy_failed'
              ? 'The pre-deploy command (often database migrations) failed, so the previous version kept running.'
              : status === 'build_failed'
                ? 'The build failed.'
                : 'The new version did not start or did not pass its health check.',
          fix: [`Read the logs: ${dashboard}`, 'Fix the problem, then re-run: vibe-deploy deploy'],
          changesMade: true,
        });
      }
      if (Date.now() - started > timeoutMs) {
        spin.stop('Timed out', 1);
        throw new VibeError('Timed out waiting for the Render deploy', {
          provider: 'render',
          fix: [`The release may still finish - check ${dashboard}`],
          changesMade: true,
        });
      }
      spin.message(`Releasing the backend on Render (${status.replace(/_/g, ' ')})`);
      await sleep(5000);
    }
  } catch (error) {
    spin.stop(undefined, 1);
    throw error;
  }
}

/** Turns Render's terse create errors into something actionable. */
function explainCreateError(error: unknown, repo: string): unknown {
  if (!(error instanceof VibeError)) return error;
  const text = `${error.message} ${error.reason ?? ''}`.toLowerCase();
  if (error.status === 402 || text.includes('payment')) {
    return new VibeError('Render needs payment details for this plan', {
      provider: 'render',
      reason: error.reason,
      fix: ['Add a payment method in the Render dashboard, or use the free plan (no disk).'],
      changesMade: true,
      cause: error,
    });
  }
  if (text.includes('repo') || text.includes('github') || error.status === 404 || error.status === 400) {
    return new VibeError('Render could not create the service', {
      provider: 'render',
      reason: error.reason ?? error.message,
      fix: [
        `If Render cannot see ${repo}: connect GitHub at ${RENDER_GITHUB_URL} and allow that repository.`,
        'Then re-run: vibe-deploy deploy',
      ],
      changesMade: true,
      cause: error,
    });
  }
  return error;
}

export const renderProvider = new RenderProvider();
