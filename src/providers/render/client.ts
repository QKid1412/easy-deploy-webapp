/**
 * Render REST client (https://api.render.com/v1).
 *
 * Only the endpoints vibe-deploy needs: workspaces (owners), services, env
 * vars and deploys. List endpoints wrap each item (`{ service, cursor }`) and
 * page with a cursor; single-resource endpoints return the bare object.
 */
import { requireCredentials } from '../../credentials/manager.js';
import type { RenderCredentials } from '../../credentials/types.js';
import { registerSecret } from '../../utils/mask.js';
import { HttpClient, withRetry } from '../../utils/http.js';

export const RENDER_API = 'https://api.render.com/v1';
export const RENDER_KEY_URL = 'https://dashboard.render.com/u/settings#api-keys';
export const RENDER_GITHUB_URL = 'https://dashboard.render.com/u/settings#git-providers';

export interface RenderOwner {
  id: string;
  name: string;
  email?: string;
  type: 'user' | 'team';
}

export interface RenderService {
  id: string;
  name: string;
  ownerId: string;
  type: string;
  repo?: string;
  branch?: string;
  rootDir?: string;
  dashboardUrl?: string;
  suspended?: string;
  serviceDetails?: { url?: string; [key: string]: unknown };
}

export type RenderDeployStatus =
  | 'created'
  | 'queued'
  | 'build_in_progress'
  | 'update_in_progress'
  | 'live'
  | 'deactivated'
  | 'build_failed'
  | 'update_failed'
  | 'canceled'
  | 'pre_deploy_in_progress'
  | 'pre_deploy_failed';

export interface RenderDeploy {
  id: string;
  status?: RenderDeployStatus;
  commit?: { id?: string; message?: string; createdAt?: string };
  /** What started it: new_commit, manual, api, rollback, ... */
  trigger?: string;
  createdAt?: string;
  finishedAt?: string;
}

/** Deploy states that will not change any more. */
export const FINISHED_DEPLOY_STATES: RenderDeployStatus[] = [
  'live',
  'deactivated',
  'build_failed',
  'update_failed',
  'canceled',
  'pre_deploy_failed',
];

export interface CreateWebServiceInput {
  name: string;
  ownerId: string;
  repo: string;
  branch: string;
  rootDir: string;
  autoDeploy: boolean;
  envVars: Array<{ key: string; value: string }>;
  runtime: 'python' | 'node' | 'docker';
  plan: string;
  region: string;
  numInstances: number;
  healthCheckPath?: string;
  preDeployCommand?: string;
  buildCommand?: string;
  startCommand?: string;
  dockerfilePath?: string;
  dockerContext?: string;
  dockerCommand?: string;
  disk?: { name: string; mountPath: string; sizeGB: number };
}

/** The request body for POST /services, as documented by Render. */
export function createServiceBody(input: CreateWebServiceInput): Record<string, unknown> {
  const envSpecificDetails =
    input.runtime === 'docker'
      ? Object.fromEntries(
          Object.entries({
            dockerfilePath: input.dockerfilePath,
            dockerContext: input.dockerContext,
            dockerCommand: input.dockerCommand,
          }).filter(([, value]) => value !== undefined),
        )
      : { buildCommand: input.buildCommand, startCommand: input.startCommand };

  return {
    type: 'web_service',
    name: input.name,
    ownerId: input.ownerId,
    repo: input.repo,
    branch: input.branch,
    rootDir: input.rootDir,
    autoDeployTrigger: input.autoDeploy ? 'commit' : 'off',
    envVars: input.envVars,
    serviceDetails: {
      runtime: input.runtime,
      plan: input.plan,
      region: input.region,
      numInstances: input.numInstances,
      ...(input.healthCheckPath ? { healthCheckPath: input.healthCheckPath } : {}),
      ...(input.preDeployCommand ? { preDeployCommand: input.preDeployCommand } : {}),
      ...(input.disk ? { disk: input.disk } : {}),
      envSpecificDetails,
    },
  };
}

export class RenderClient {
  private readonly http: HttpClient;

  constructor(apiKey: string) {
    registerSecret(apiKey);
    this.http = new HttpClient({
      baseUrl: RENDER_API,
      provider: 'Render',
      headers: { authorization: `Bearer ${apiKey}` },
    });
  }

  /** Workspaces this key can create services in. */
  async listOwners(): Promise<RenderOwner[]> {
    const page = await this.http.get<Array<{ owner: RenderOwner }>>('owners', { query: { limit: 100 } });
    return (page ?? []).map((item) => item.owner);
  }

  /** A service by exact name inside a workspace, or null. */
  async findServiceByName(name: string, ownerId: string): Promise<RenderService | null> {
    let cursor: string | undefined;
    for (let pages = 0; pages < 20; pages += 1) {
      const page = await this.http.get<Array<{ service: RenderService; cursor: string }>>('services', {
        query: { name, ownerId, limit: 100, includePreviews: false, cursor },
      });
      if (!page || page.length === 0) return null;
      const match = page.find((item) => item.service.name === name && item.service.ownerId === ownerId);
      if (match) return match.service;
      cursor = page[page.length - 1].cursor;
    }
    return null;
  }

  /** A service by id, or null when it no longer exists. */
  async getService(serviceId: string): Promise<RenderService | null> {
    return this.http.get<RenderService | null>(`services/${encodeURIComponent(serviceId)}`, { nullOn: [404] });
  }

  /** Creates a web service; Render starts its first deploy immediately. */
  async createWebService(input: CreateWebServiceInput): Promise<{ service: RenderService; deployId?: string }> {
    return this.http.post<{ service: RenderService; deployId?: string }>('services', createServiceBody(input));
  }

  /** Names of the variables set on a service (values are not needed). */
  async listEnvKeys(serviceId: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 20; pages += 1) {
      const page = await this.http.get<Array<{ envVar: { key: string }; cursor: string }>>(
        `services/${encodeURIComponent(serviceId)}/env-vars`,
        { query: { limit: 100, cursor } },
      );
      if (!page || page.length === 0) break;
      keys.push(...page.map((item) => item.envVar.key));
      cursor = page[page.length - 1].cursor;
    }
    return keys;
  }

  /** Adds or updates one variable; other variables on the service are left alone. */
  async upsertEnv(serviceId: string, key: string, value: string): Promise<void> {
    await withRetry(() =>
      this.http.put(`services/${encodeURIComponent(serviceId)}/env-vars/${encodeURIComponent(key)}`, { value }),
    );
  }

  async triggerDeploy(serviceId: string): Promise<RenderDeploy | null> {
    return this.http.post<RenderDeploy | null>(`services/${encodeURIComponent(serviceId)}/deploys`, {
      clearCache: 'do_not_clear',
    });
  }

  async getDeploy(serviceId: string, deployId: string): Promise<RenderDeploy> {
    return this.http.get<RenderDeploy>(
      `services/${encodeURIComponent(serviceId)}/deploys/${encodeURIComponent(deployId)}`,
    );
  }

  /** The most recent deploy, used when a trigger was queued without a body. */
  async latestDeploy(serviceId: string): Promise<RenderDeploy | null> {
    const page = await this.http.get<Array<{ deploy: RenderDeploy }>>(
      `services/${encodeURIComponent(serviceId)}/deploys`,
      { query: { limit: 1 } },
    );
    return page?.[0]?.deploy ?? null;
  }

  /** The service's most recent deploys, newest first. */
  async listDeploys(serviceId: string, limit = 20): Promise<RenderDeploy[]> {
    const page = await this.http.get<Array<{ deploy: RenderDeploy }>>(
      `services/${encodeURIComponent(serviceId)}/deploys`,
      { query: { limit } },
    );
    return (page ?? []).map((item) => item.deploy).filter((deploy) => deploy?.id);
  }

  /**
   * Redeploys the build of an earlier deploy (POST /services/{id}/rollback).
   * Through the API this does not turn auto-deploy off.
   */
  async rollback(serviceId: string, deployId: string): Promise<RenderDeploy> {
    return this.http.post<RenderDeploy>(`services/${encodeURIComponent(serviceId)}/rollback`, { deployId });
  }
}

export async function renderClient(): Promise<{ client: RenderClient; credentials: RenderCredentials }> {
  const credentials = await requireCredentials('render');
  return { client: new RenderClient(credentials.apiKey), credentials };
}

/** "https://github.com/owner/repo" for a repository full name. */
export function githubRepoUrl(fullName: string): string {
  return `https://github.com/${fullName}`;
}
