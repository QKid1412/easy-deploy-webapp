/**
 * Neon API client (https://api-docs.neon.tech).
 *
 * Connection strings returned by this client contain a database password, so
 * every one of them is registered with the masker the moment it arrives.
 */
import { HttpClient } from '../../utils/http.js';
import { registerSecret } from '../../utils/mask.js';
import { AuthError, VibeError } from '../../utils/errors.js';
import { requireCredentials } from '../../credentials/manager.js';
import type { NeonCredentials } from '../../credentials/types.js';

export const NEON_API = 'https://console.neon.tech/api/v2';
export const NEON_API_KEY_URL = 'https://console.neon.tech/app/settings/api-keys';

/** Regions Neon exposes, in the order shown in the setup UI. */
export const NEON_REGIONS: Array<{ id: string; label: string }> = [
  { id: 'aws-us-east-1', label: 'US East (N. Virginia)' },
  { id: 'aws-us-east-2', label: 'US East (Ohio)' },
  { id: 'aws-us-west-2', label: 'US West (Oregon)' },
  { id: 'aws-ca-central-1', label: 'Canada (Central)' },
  { id: 'aws-eu-central-1', label: 'Europe (Frankfurt)' },
  { id: 'aws-eu-west-2', label: 'Europe (London)' },
  { id: 'aws-ap-southeast-1', label: 'Asia Pacific (Singapore)' },
  { id: 'aws-ap-southeast-2', label: 'Asia Pacific (Sydney)' },
  { id: 'azure-eastus2', label: 'Azure East US 2' },
  { id: 'azure-gwc', label: 'Azure Germany West Central' },
];

export interface NeonProject {
  id: string;
  name: string;
  region_id: string;
  org_id?: string;
  created_at?: string;
}

export interface NeonBranch {
  id: string;
  name: string;
  parent_id?: string;
  /** Where in the parent's history the branch starts (a Postgres LSN). */
  parent_lsn?: string;
  created_at?: string;
  primary?: boolean;
  default?: boolean;
  current_state?: string;
}

/** An asynchronous Neon job, e.g. the steps of a branch restore. */
export interface NeonOperation {
  id: string;
  action?: string;
  /** scheduling, running, finished, failed, error, cancelling, cancelled, skipped */
  status: string;
}

/** Operation states after which nothing changes any more. */
export const NEON_OPERATION_DONE = ['finished', 'skipped'];
export const NEON_OPERATION_FAILED = ['failed', 'error', 'cancelled'];

export interface NeonDatabase {
  id: number;
  name: string;
  owner_name: string;
}

export interface NeonRole {
  name: string;
  password?: string;
}

export interface NeonOrganization {
  id: string;
  name: string;
  handle?: string;
}

export interface NeonConnectionUri {
  connection_uri: string;
  connection_parameters?: {
    database: string;
    password: string;
    role: string;
    host: string;
    pooler_host?: string;
  };
}

export class NeonClient {
  private readonly http: HttpClient;

  constructor(apiKey: string) {
    registerSecret(apiKey);
    this.http = new HttpClient({
      baseUrl: NEON_API,
      provider: 'Neon',
      headers: { authorization: `Bearer ${apiKey}` },
    });
  }

  async getCurrentUser(): Promise<{ id: string; email?: string; login?: string; name?: string }> {
    return this.http.get('users/me');
  }

  async listOrganizations(): Promise<NeonOrganization[]> {
    const response = await this.http.get<{ organizations?: NeonOrganization[] }>(
      'users/me/organizations',
      { nullOn: [403, 404] },
    );
    return response?.organizations ?? [];
  }

  /** Every project, following Neon's cursor pagination (a missed one would be recreated). */
  async listProjects(orgId?: string | null): Promise<NeonProject[]> {
    const limit = 400;
    const projects: NeonProject[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const response = await this.http.get<{ projects: NeonProject[]; pagination?: { cursor?: string } }>('projects', {
        query: { limit, org_id: orgId ?? undefined, cursor },
      });
      const batch = response.projects ?? [];
      projects.push(...batch);
      cursor = response.pagination?.cursor;
      if (batch.length < limit || !cursor) break;
    }
    return projects;
  }

  async getProject(projectId: string): Promise<NeonProject | null> {
    const response = await this.http.get<{ project: NeonProject } | null>(
      `projects/${encodeURIComponent(projectId)}`,
      { nullOn: [404] },
    );
    return response?.project ?? null;
  }

  /** Finds a project by exact name. Neon allows duplicates, so we take the oldest. */
  async findProjectByName(name: string, orgId?: string | null): Promise<NeonProject | null> {
    const projects = await this.listProjects(orgId);
    const matches = projects.filter((project) => project.name === name);
    if (matches.length === 0) return null;
    return matches.sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))[0];
  }

  async createProject(input: {
    name: string;
    regionId: string;
    orgId?: string | null;
    databaseName?: string;
  }): Promise<{ project: NeonProject; connectionUris: NeonConnectionUri[] }> {
    const response = await this.http.post<{
      project: NeonProject;
      connection_uris?: NeonConnectionUri[];
    }>('projects', {
      project: {
        name: input.name,
        region_id: input.regionId,
        ...(input.orgId ? { org_id: input.orgId } : {}),
        ...(input.databaseName
          ? { branch: { database_name: input.databaseName, role_name: 'neondb_owner' } }
          : {}),
      },
    });

    for (const uri of response.connection_uris ?? []) {
      registerSecret(uri.connection_uri);
      if (uri.connection_parameters?.password) registerSecret(uri.connection_parameters.password);
    }

    return { project: response.project, connectionUris: response.connection_uris ?? [] };
  }

  /** Every branch, following `pagination.next` (a missed one would be created twice). */
  async listBranches(projectId: string): Promise<NeonBranch[]> {
    const branches: NeonBranch[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const response = await this.http.get<{ branches: NeonBranch[]; pagination?: { next?: string } }>(
        `projects/${encodeURIComponent(projectId)}/branches`,
        { query: { cursor } },
      );
      const batch = response.branches ?? [];
      branches.push(...batch);
      const next = response.pagination?.next;
      if (batch.length === 0 || !next || next === cursor) break;
      cursor = next;
    }
    return branches;
  }

  async getBranch(projectId: string, branchId: string): Promise<NeonBranch | null> {
    const response = await this.http.get<{ branch: NeonBranch } | null>(
      `projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}`,
      { nullOn: [404] },
    );
    return response?.branch ?? null;
  }

  /** Exact name match; Neon's `search` parameter also matches parts of names and ids. */
  async findBranchByName(projectId: string, name: string): Promise<NeonBranch | null> {
    const branches = await this.listBranches(projectId);
    return branches.find((branch) => branch.name === name) ?? null;
  }

  /**
   * Creates a branch from `parentId` (a copy of its data at this moment) with
   * a read-write compute endpoint, so it can be connected to straight away.
   */
  async createBranch(input: { projectId: string; parentId: string; name: string }): Promise<NeonBranch> {
    const response = await this.http.post<{ branch: NeonBranch }>(
      `projects/${encodeURIComponent(input.projectId)}/branches`,
      {
        branch: { name: input.name, parent_id: input.parentId },
        endpoints: [{ type: 'read_write' }],
      },
    );
    return response.branch;
  }

  /**
   * Creates a backup: a branch from `parentId` as of now, with no compute
   * (Neon creates none when `endpoints` is omitted), so it costs storage but
   * no compute time. Neon restores a branch from another branch's head with
   * POST projects/{id}/branches/{branch_id}/restore { source_branch_id,
   * preserve_under_name } (required while the target has children).
   */
  async createBackupBranch(input: { projectId: string; parentId: string; name: string }): Promise<NeonBranch> {
    const response = await this.http.post<{ branch: NeonBranch }>(
      `projects/${encodeURIComponent(input.projectId)}/branches`,
      { branch: { name: input.name, parent_id: input.parentId } },
    );
    return response.branch;
  }

  /**
   * Deletes a branch permanently; one already gone (404) counts as deleted.
   * Neon refuses the default branch, a protected branch and a branch with children.
   */
  async deleteBranch(projectId: string, branchId: string): Promise<void> {
    await this.http.delete(
      `projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}`,
      { nullOn: [404] },
    );
  }

  /**
   * Restores `branchId` to the head of `sourceBranchId`. The branch keeps its
   * id, name and compute (connection strings do not change); its state before
   * the restore is kept as a new branch `preserveUnderName`, which also takes
   * over the branch's children. Neon requires that name when the branch has
   * children. Returns the restored branch and the operations to wait for.
   */
  async restoreBranch(input: {
    projectId: string;
    branchId: string;
    sourceBranchId: string;
    preserveUnderName: string;
  }): Promise<{ branch: NeonBranch; operations: NeonOperation[] }> {
    const response = await this.http.post<{ branch: NeonBranch; operations?: NeonOperation[] }>(
      `projects/${encodeURIComponent(input.projectId)}/branches/${encodeURIComponent(input.branchId)}/restore`,
      { source_branch_id: input.sourceBranchId, preserve_under_name: input.preserveUnderName },
    );
    return { branch: response.branch, operations: response.operations ?? [] };
  }

  async getOperation(projectId: string, operationId: string): Promise<NeonOperation> {
    const response = await this.http.get<{ operation: NeonOperation }>(
      `projects/${encodeURIComponent(projectId)}/operations/${encodeURIComponent(operationId)}`,
    );
    return response.operation;
  }

  async listDatabases(projectId: string, branchId: string): Promise<NeonDatabase[]> {
    const response = await this.http.get<{ databases: NeonDatabase[] }>(
      `projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/databases`,
    );
    return response.databases ?? [];
  }

  async listRoles(projectId: string, branchId: string): Promise<NeonRole[]> {
    const response = await this.http.get<{ roles: NeonRole[] }>(
      `projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/roles`,
    );
    return response.roles ?? [];
  }

  /**
   * Fetches a ready-to-use connection string.
   * `pooled` returns the PgBouncer host, which is what serverless functions
   * should use - a direct connection exhausts Postgres connections fast.
   */
  async getConnectionUri(input: {
    projectId: string;
    branchId?: string;
    databaseName: string;
    roleName: string;
    pooled: boolean;
  }): Promise<string> {
    const response = await this.http.get<{ uri: string }>(
      `projects/${encodeURIComponent(input.projectId)}/connection_uri`,
      {
        query: {
          branch_id: input.branchId,
          database_name: input.databaseName,
          role_name: input.roleName,
          pooled: input.pooled,
        },
      },
    );

    registerSecret(response.uri);
    return response.uri;
  }
}

/** Builds a client from the stored credentials. */
export async function neonClient(): Promise<{ client: NeonClient; credentials: NeonCredentials }> {
  const credentials = await requireCredentials('neon');
  if (!credentials.apiKey) {
    throw new AuthError('Neon', 'The stored Neon credential has no API key.', {
      fix: ['Run: vibe-deploy setup', 'Then reconfigure Neon.'],
    });
  }
  return { client: new NeonClient(credentials.apiKey), credentials };
}

/**
 * True when a branch create failed on the plan's branch allowance: Neon
 * answers 422 BRANCHES_LIMIT_EXCEEDED ("branches limit exceeded"). A 429 is a
 * rate limit (transient), not the allowance.
 */
export function isBranchLimitError(error: unknown): error is VibeError {
  if (!(error instanceof VibeError) || error.status === 429) return false;
  return /limit|quota/i.test(`${error.reason ?? ''} ${error.message}`);
}

/** Human label for a region id. */
export function regionLabel(regionId: string): string {
  return NEON_REGIONS.find((region) => region.id === regionId)?.label ?? regionId;
}
