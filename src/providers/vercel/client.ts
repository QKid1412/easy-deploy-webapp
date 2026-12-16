/**
 * Vercel REST API client.
 *
 * Uses the documented public API (https://vercel.com/docs/rest-api) only.
 * Every call is team-scoped through the `teamId` query parameter so personal
 * and team accounts behave identically.
 */
import { join } from 'node:path';
import { homedir } from 'node:os';
import { HttpClient, withRetry } from '../../utils/http.js';
import { readJson } from '../../utils/fs.js';
import { registerSecret } from '../../utils/mask.js';
import { AuthError } from '../../utils/errors.js';
import { requireCredentials } from '../../credentials/manager.js';
import type { VercelCredentials } from '../../credentials/types.js';
import type { EnvTarget } from '../../environment/manifest.js';

export const VERCEL_API = 'https://api.vercel.com';
export const VERCEL_TOKEN_URL = 'https://vercel.com/account/tokens';

export interface VercelUser {
  id: string;
  username: string;
  name?: string | null;
  email?: string;
}

export interface VercelTeam {
  id: string;
  slug: string;
  name: string;
}

export interface VercelProject {
  id: string;
  name: string;
  framework?: string | null;
  accountId?: string;
  targets?: Record<string, { id?: string; alias?: string[]; url?: string; createdAt?: number } | undefined>;
  latestDeployments?: Array<{ id: string; url: string; readyState?: string }>;
  /**
   * The last promote or rollback request. Only returned with
   * `?rollbackInfo=true`; otherwise always null.
   */
  lastAliasRequest?: VercelAliasRequest | null;
  /**
   * The connected git repository, when there is one. For GitHub, `org` is
   * the owner and `repo` the repository name; `productionBranch` is the
   * branch Vercel deploys to production.
   */
  link?: VercelGitLink | null;
}

export interface VercelGitLink {
  type?: string;
  org?: string;
  repo?: string;
  repoId?: number;
  productionBranch?: string;
}

/** "owner/repo" for a GitHub link, null for no link or another git host. */
export function linkedRepository(link: VercelGitLink | null | undefined): string | null {
  if (!link || !link.type?.startsWith('github') || !link.repo) return null;
  // `repo` is the bare name; older responses gave "owner/repo".
  return link.repo.includes('/') ? link.repo : link.org ? `${link.org}/${link.repo}` : null;
}

/** A promote or rollback job (`lastAliasRequest` on the project). */
export interface VercelAliasRequest {
  fromDeploymentId?: string | null;
  toDeploymentId: string;
  jobStatus: 'pending' | 'in-progress' | 'succeeded' | 'failed' | 'skipped';
  requestedAt: number;
  type: 'promote' | 'rollback';
}

export interface VercelDomain {
  name: string;
  apexName?: string;
  verified?: boolean;
  /** Set when the domain only redirects to another one (e.g. example.com -> www.example.com). */
  redirect?: string | null;
  /** Set when the domain serves one git branch (a preview), not production. */
  gitBranch?: string | null;
}

export interface VercelDeployment {
  id: string;
  url: string;
  readyState?: 'QUEUED' | 'BUILDING' | 'READY' | 'ERROR' | 'CANCELED' | 'INITIALIZING';
  status?: string;
  target?: string | null;
  inspectorUrl?: string;
  createdAt?: number;
  /** List endpoints name the id `uid` and the creation time `created`. */
  uid?: string;
  created?: number;
  alias?: string[];
  /** STAGED: built but never given the production domains; PROMOTED: served production. */
  readySubstate?: 'STAGED' | 'ROLLING' | 'PROMOTED';
  isRollbackCandidate?: boolean | null;
  /** Git metadata, e.g. githubCommitSha, githubCommitMessage. */
  meta?: Record<string, string | undefined>;
  projectId?: string;
}

export interface VercelEnvVariable {
  id: string;
  key: string;
  target: string[] | string;
  type: string;
  /** Set when the variable applies to one preview branch only. */
  gitBranch?: string | null;
  createdAt?: number;
}

export class VercelClient {
  private readonly http: HttpClient;
  readonly teamId: string | null;

  constructor(token: string, teamId: string | null = null) {
    registerSecret(token);
    this.teamId = teamId ?? null;
    this.http = new HttpClient({
      baseUrl: VERCEL_API,
      provider: 'Vercel',
      headers: { authorization: `Bearer ${token}` },
    });
  }

  /** Adds the team scope to every request that supports it. */
  private scope(extra: Record<string, string | number | boolean | undefined> = {}) {
    return this.teamId ? { teamId: this.teamId, ...extra } : extra;
  }

  async getUser(): Promise<VercelUser> {
    const response = await this.http.get<{ user: VercelUser }>('v2/user');
    return response.user;
  }

  async listTeams(): Promise<VercelTeam[]> {
    const response = await this.http.get<{ teams: VercelTeam[] }>('v2/teams', {
      query: { limit: 100 },
    });
    return response.teams ?? [];
  }

  /** Returns the project, or null when it does not exist. */
  async getProject(idOrName: string): Promise<VercelProject | null> {
    return this.http.get<VercelProject | null>(`v9/projects/${encodeURIComponent(idOrName)}`, {
      query: this.scope(),
      nullOn: [404],
    });
  }

  async createProject(input: {
    name: string;
    framework?: string | null;
    gitRepository?: { type: 'github'; repo: string };
    rootDirectory?: string;
    buildCommand?: string | null;
    installCommand?: string | null;
    outputDirectory?: string | null;
  }): Promise<VercelProject> {
    return this.http.post<VercelProject>('v10/projects', input, { query: this.scope() });
  }

  /**
   * Connects an existing project to a GitHub repository
   * (POST /v9/projects/{id}/link). Fails when the Vercel GitHub app cannot
   * see the repository. Not in Vercel's current REST reference, which offers
   * no other way to do it (the dashboard uses this endpoint).
   */
  async linkRepository(projectId: string, repo: string): Promise<void> {
    await this.http.post(
      `v9/projects/${encodeURIComponent(projectId)}/link`,
      { type: 'github', repo },
      { query: this.scope() },
    );
  }

  /** Disconnects the project's git repository (DELETE /v9/projects/{id}/link). Same caveat as linkRepository. */
  async unlinkRepository(projectId: string): Promise<void> {
    await this.http.delete(`v9/projects/${encodeURIComponent(projectId)}/link`, { query: this.scope() });
  }

  /**
   * Turns Web Analytics on or off for a project. This is the toggle listed in
   * Vercel's REST reference (POST /web/insights/toggle); the projects API has
   * no documented field for it. Callers treat a failure as non-fatal.
   */
  async setWebAnalytics(projectId: string, enabled: boolean): Promise<boolean> {
    const response = await this.http.post<{ value?: boolean }>(
      'web/insights/toggle',
      { value: enabled },
      { query: this.scope({ projectId }) },
    );
    return response?.value ?? enabled;
  }

  /** Adds a custom domain to the project. It serves once its DNS points at Vercel. */
  async addDomain(projectId: string, name: string): Promise<VercelDomain> {
    return this.http.post<VercelDomain>(
      `v10/projects/${encodeURIComponent(projectId)}/domains`,
      { name },
      { query: this.scope() },
    );
  }

  async listDomains(projectId: string): Promise<VercelDomain[]> {
    const response = await this.http.get<{ domains: VercelDomain[] }>(
      `v9/projects/${encodeURIComponent(projectId)}/domains`,
      { query: this.scope({ limit: 50 }) },
    );
    return response.domains ?? [];
  }

  async listEnv(projectId: string): Promise<VercelEnvVariable[]> {
    const response = await this.http.get<{ envs: VercelEnvVariable[] }>(
      `v9/projects/${encodeURIComponent(projectId)}/env`,
      { query: this.scope() },
    );
    return response.envs ?? [];
  }

  /**
   * Creates or updates environment variables.
   * `upsert=true` makes repeated deploys idempotent instead of failing with
   * "environment variable already exists".
   */
  async upsertEnv(
    projectId: string,
    variables: Array<{
      key: string;
      value: string;
      target: EnvTarget[];
      type: 'encrypted' | 'plain';
      comment?: string;
    }>,
  ): Promise<void> {
    if (variables.length === 0) return;
    await withRetry(() =>
      this.http.post(`v10/projects/${encodeURIComponent(projectId)}/env`, variables, {
        query: this.scope({ upsert: 'true' }),
      }),
    );
  }

  async deleteEnv(projectId: string, envId: string): Promise<void> {
    await this.http.delete(
      `v9/projects/${encodeURIComponent(projectId)}/env/${encodeURIComponent(envId)}`,
      { query: this.scope() },
    );
  }

  /** Triggers a deployment from a connected GitHub repository. */
  async createGitDeployment(input: {
    name: string;
    project: string;
    target: 'production' | 'staging' | null;
    org: string;
    repo: string;
    ref: string;
  }): Promise<VercelDeployment> {
    return this.http.post<VercelDeployment>(
      'v13/deployments',
      {
        name: input.name,
        project: input.project,
        target: input.target,
        gitSource: { type: 'github', org: input.org, repo: input.repo, ref: input.ref },
      },
      { query: this.scope({ forceNew: 1 }) },
    );
  }

  async getDeployment(idOrUrl: string): Promise<VercelDeployment> {
    return this.http.get<VercelDeployment>(`v13/deployments/${encodeURIComponent(idOrUrl)}`, {
      query: this.scope(),
    });
  }

  async listDeployments(projectId: string, limit = 5): Promise<VercelDeployment[]> {
    const response = await this.http.get<{ deployments: VercelDeployment[] }>('v6/deployments', {
      query: this.scope({ projectId, limit }),
    });
    return response.deployments ?? [];
  }

  /**
   * The project's finished production deployments, newest first
   * (GET /v7/deployments?target=production&state=READY).
   */
  async listProductionDeployments(projectId: string, limit = 20): Promise<VercelDeployment[]> {
    const response = await this.http.get<{ deployments: VercelDeployment[] }>('v7/deployments', {
      query: this.scope({ projectId, target: 'production', state: 'READY', limit }),
    });
    return (response.deployments ?? [])
      .map((deployment) => ({
        ...deployment,
        id: deployment.id ?? deployment.uid ?? '',
        createdAt: deployment.createdAt ?? deployment.created,
      }))
      .filter((deployment) => deployment.id)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }

  /** The project with `lastAliasRequest` filled in (the last promote / rollback job). */
  async getProjectRollbackInfo(projectId: string): Promise<VercelProject | null> {
    return this.http.get<VercelProject | null>(`v9/projects/${encodeURIComponent(projectId)}`, {
      query: this.scope({ rollbackInfo: true }),
      nullOn: [404],
    });
  }

  /**
   * Instant Rollback: points the production domains at an earlier production
   * deployment, without a rebuild (POST /v1/projects/{id}/rollback/{deploymentId}).
   * Afterwards Vercel stops giving new production deployments the domains
   * until one is promoted.
   */
  async rollback(projectId: string, deploymentId: string, description?: string): Promise<void> {
    await this.http.post(
      `v1/projects/${encodeURIComponent(projectId)}/rollback/${encodeURIComponent(deploymentId)}`,
      undefined,
      { query: this.scope({ description }) },
    );
  }

  /**
   * Gives a production deployment the production domains without a rebuild,
   * and turns automatic domain assignment back on after a rollback
   * (POST /v10/projects/{id}/promote/{deploymentId}).
   */
  async promote(projectId: string, deploymentId: string): Promise<void> {
    await this.http.post(
      `v10/projects/${encodeURIComponent(projectId)}/promote/${encodeURIComponent(deploymentId)}`,
      {},
      { query: this.scope() },
    );
  }
}

/**
 * Best-effort discovery of the token the `vercel` CLI is already using, so
 * "log in with the CLI" does not force the user to also paste a token.
 *
 * The CLI stores it in its global config directory (overridable with
 * VERCEL_CONFIG_DIR). When the file is absent or has moved, we fall back to
 * asking for a token - never to guessing.
 */
export async function readCliToken(): Promise<string | null> {
  const candidates: string[] = [];
  const configDir = process.env.VERCEL_CONFIG_DIR;

  if (configDir) {
    candidates.push(join(configDir, 'auth.json'));
  }

  const home = homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    candidates.push(
      join(appData, 'com.vercel.cli', 'auth.json'),
      join(appData, 'com.vercel.cli', 'Data', 'auth.json'),
      join(localAppData, 'com.vercel.cli', 'Data', 'auth.json'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      join(home, 'Library', 'Application Support', 'com.vercel.cli', 'auth.json'),
      join(home, '.local', 'share', 'com.vercel.cli', 'auth.json'),
    );
  } else {
    const xdg = process.env.XDG_DATA_HOME ?? join(home, '.local', 'share');
    candidates.push(join(xdg, 'com.vercel.cli', 'auth.json'));
  }

  for (const candidate of candidates) {
    const parsed = await readJson<{ token?: string }>(candidate);
    if (parsed?.token) {
      registerSecret(parsed.token);
      return parsed.token;
    }
  }

  return null;
}

/** Resolves the effective token for a credential record. */
export async function resolveVercelToken(credentials: VercelCredentials): Promise<string> {
  if (credentials.token) {
    registerSecret(credentials.token);
    return credentials.token;
  }

  const cliToken = await readCliToken();
  if (cliToken) return cliToken;

  throw new AuthError('Vercel', 'No usable Vercel token was found.', {
    fix: [
      'Run: vercel login',
      `Or create an access token at ${VERCEL_TOKEN_URL} and run: vibe-deploy setup`,
    ],
  });
}

/** Builds a client from the stored credentials. */
export async function vercelClient(): Promise<{
  client: VercelClient;
  credentials: VercelCredentials;
  token: string;
}> {
  const credentials = await requireCredentials('vercel');
  const token = await resolveVercelToken(credentials);
  return {
    client: new VercelClient(token, credentials.teamId ?? null),
    credentials,
    token,
  };
}

/**
 * Picks the canonical production domain for a project: the shortest verified
 * custom domain, else the shortest `*.vercel.app` domain (the auto-assigned
 * one), else `<projectName>.vercel.app`. Domains that only redirect, or serve
 * a preview branch, are never picked: a webhook registered there would get a
 * redirect, which Stripe does not follow.
 */
export function pickProductionDomain(allDomains: VercelDomain[], projectName: string): string | null {
  const domains = allDomains.filter((domain) => !domain.redirect && !domain.gitBranch);
  const custom = domains.filter((domain) => !domain.name.endsWith('.vercel.app') && domain.verified);
  if (custom.length > 0) {
    return custom.sort((a, b) => a.name.length - b.name.length)[0].name;
  }

  const vercelDomains = domains
    .filter((domain) => domain.name.endsWith('.vercel.app'))
    .sort((a, b) => a.name.length - b.name.length);

  if (vercelDomains.length > 0) return vercelDomains[0].name;
  return projectName ? `${projectName}.vercel.app` : null;
}
