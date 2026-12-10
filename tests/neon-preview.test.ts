/**
 * The Neon preview branch: preview deploys, Vercel preview builds and local
 * development get their own database branch, never production's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { neonProvider } from '../src/providers/neon/index.js';
import { NeonClient, type NeonBranch } from '../src/providers/neon/client.js';
import { vercelProvider } from '../src/providers/vercel/index.js';
import { VercelClient } from '../src/providers/vercel/client.js';
import { allProviders, useProviders } from '../src/providers/registry.js';
import { saveCredentials } from '../src/credentials/manager.js';
import { validateConsistency } from '../src/config/schema.js';
import { deploy } from '../src/deployment/engine.js';
import { buildPlan, buildSteps } from '../src/deployment/plan.js';
import { readState } from '../src/deployment/state.js';
import { EnvManifest, targetGroups, valueFor, type EnvVarSpec } from '../src/environment/manifest.js';
import { VibeError } from '../src/utils/errors.js';
import type { MigrationRunOptions } from '../src/migrations/drizzle.js';
import type { ProjectState } from '../src/deployment/state.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore } from './helpers.js';
import { SAAS_FILES, fakeVerify, startJourney, type Journey } from './journey-helpers.js';

const MAIN: NeonBranch = { id: 'br-main', name: 'main', default: true, primary: true };

/** A fake Neon project: its branches, and every branch create. */
interface NeonWorld {
  branches: NeonBranch[];
  creates: Array<{ parentId: string; name: string }>;
}

function uri(branchId: string, pooled: boolean): string {
  return `postgresql://neondb_owner:pw${branchId.replace(/\W/g, '')}Secret99@${branchId}${pooled ? '-pooler' : ''}.neon.tech/neondb`;
}

function fakeNeon(world: NeonWorld): void {
  const project = { id: 'proj-1', name: 'test-app', region_id: 'aws-us-east-2' };
  vi.spyOn(NeonClient.prototype, 'getProject').mockResolvedValue(project);
  vi.spyOn(NeonClient.prototype, 'findProjectByName').mockResolvedValue(project);
  vi.spyOn(NeonClient.prototype, 'listBranches').mockImplementation(async () => [...world.branches]);
  vi.spyOn(NeonClient.prototype, 'getBranch').mockImplementation(
    async (_projectId, branchId) => world.branches.find((branch) => branch.id === branchId) ?? null,
  );
  vi.spyOn(NeonClient.prototype, 'createBranch').mockImplementation(async ({ parentId, name }) => {
    world.creates.push({ parentId, name });
    const branch = { id: `br-${name}-${world.creates.length}`, name, parent_id: parentId };
    world.branches.push(branch);
    return branch;
  });
  vi.spyOn(NeonClient.prototype, 'listDatabases').mockResolvedValue([{ id: 1, name: 'neondb', owner_name: 'neondb_owner' }]);
  vi.spyOn(NeonClient.prototype, 'getConnectionUri').mockImplementation(async (input) => uri(input.branchId ?? 'default', input.pooled));
}

const NEON_CREDENTIALS = {
  method: 'apiKey' as const,
  apiKey: 'neon_test_api_key_0123456789abcdef',
  orgId: null,
  orgName: 'Personal',
  defaultRegion: 'aws-us-east-2',
};

const dirs: string[] = [];
let journey: Journey | null = null;

beforeEach(async () => {
  useIsolatedStore();
  await saveCredentials('neon', NEON_CREDENTIALS);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await journey?.cleanup();
  journey = null;
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function provisioned(overrides: Record<string, unknown> = {}, state: ProjectState = { version: 1, neon: { projectId: 'proj-1' } }) {
  const dir = await makeTempDir('vibe-neon-preview-');
  dirs.push(dir);
  const context = makeContext(dir, makeConfig(overrides), state);
  context.dryRun = false;
  await neonProvider.provision(context);
  return context;
}

describe('the preview branch is created once', () => {
  it('creates it from the production branch and records its id', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    fakeNeon(world);
    const context = await provisioned();

    expect(world.creates).toEqual([{ parentId: 'br-main', name: 'preview' }]);
    expect(context.state.neon?.previewBranchId).toBe('br-preview-1');
    expect(context.state.neon?.previewBranchName).toBe('preview');
    expect(context.state.neon?.branchId).toBe('br-main');
  });

  it('reuses it by the recorded id', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    fakeNeon(world);
    const context = await provisioned();
    await neonProvider.provision(context);
    await neonProvider.provision(context);

    expect(world.creates).toHaveLength(1);
    expect(NeonClient.prototype.getBranch).toHaveBeenLastCalledWith('proj-1', 'br-preview-1');
  });

  it('reuses it by name when the state is lost or the recorded id is gone', async () => {
    const existing = { id: 'br-existing', name: 'preview', parent_id: 'br-main' };
    const world: NeonWorld = { branches: [MAIN, existing], creates: [] };
    fakeNeon(world);

    const fresh = await provisioned();
    expect(fresh.state.neon?.previewBranchId).toBe('br-existing');

    const stale = await provisioned({}, { version: 1, neon: { projectId: 'proj-1', previewBranchId: 'br-deleted', previewBranchName: 'preview' } });
    expect(stale.state.neon?.previewBranchId).toBe('br-existing');
    expect(world.creates).toEqual([]);
  });

  it('starts the new branch with production’s migration record', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    fakeNeon(world);
    const context = await provisioned({}, { version: 1, neon: { projectId: 'proj-1' }, migrations: { appliedFiles: ['drizzle/0000.sql:abc'] } });
    expect(context.state.neon?.previewMigrations?.appliedFiles).toEqual(['drizzle/0000.sql:abc']);
  });

  it('uses the configured name', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    fakeNeon(world);
    await provisioned({ database: { neon: { previewBranch: 'staging' } } });
    expect(world.creates).toEqual([{ parentId: 'br-main', name: 'staging' }]);
  });

  it('stops with a clear error at the plan’s branch limit', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    fakeNeon(world);
    vi.mocked(NeonClient.prototype.createBranch).mockRejectedValue(
      new VibeError('Neon API error (422)', { provider: 'Neon', reason: 'branches limit exceeded', status: 422 }),
    );

    const failure = await provisioned().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VibeError);
    expect((failure as VibeError).message).toMatch(/branch limit reached/);
    expect((failure as VibeError).fix.join('\n')).toMatch(/Delete branches/);
    expect((failure as VibeError).fix.join('\n')).toMatch(/previewBranch to false/);
  });

  it('a preview branch named like production is a config error', () => {
    const config = makeConfig({ database: { neon: { branch: 'main', previewBranch: 'main' } } });
    expect(validateConsistency(config).map((issue) => issue.path)).toContain('database.neon.previewBranch');
  });
});

describe('which target gets which database', () => {
  it('preview and development get the branch, production keeps main', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    fakeNeon(world);
    const context = await provisioned();
    const specs = await neonProvider.configureEnvironment(context);

    const pooled = specs.find((spec) => spec.key === 'DATABASE_URL') as EnvVarSpec;
    const direct = specs.find((spec) => spec.key === 'DATABASE_URL_UNPOOLED') as EnvVarSpec;
    expect(valueFor(pooled, 'production')).toBe(uri('br-main', true));
    expect(valueFor(pooled, 'preview')).toBe(uri('br-preview-1', true));
    expect(valueFor(pooled, 'development')).toBe(uri('br-preview-1', true));
    expect(valueFor(direct, 'production')).toBe(uri('br-main', false));
    expect(valueFor(direct, 'preview')).toBe(uri('br-preview-1', false));

    expect(targetGroups(pooled)).toEqual([
      { value: uri('br-main', true), targets: ['production'] },
      { value: uri('br-preview-1', true), targets: ['preview', 'development'] },
    ]);

    // `env pull` writes the development value.
    const dotenv = new EnvManifest().addMany(specs).toDotEnv('development');
    expect(dotenv).toContain(uri('br-preview-1', true));
    expect(dotenv).not.toContain(uri('br-main', true));
  });

  it('Vercel gets one variable per value, replacing the old all-targets one', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    fakeNeon(world);
    const context = await provisioned();
    context.state.vercel = { projectId: 'prj_1' };
    const specs = await neonProvider.configureEnvironment(context);

    await saveCredentials('vercel', { method: 'token', token: 'vercel_token_123456789', teamId: null } as never);
    vi.spyOn(VercelClient.prototype, 'listEnv').mockResolvedValue([
      { id: 'env_all', key: 'DATABASE_URL', target: ['production', 'preview', 'development'], type: 'encrypted' },
      { id: 'env_branch', key: 'DATABASE_URL', target: ['preview'], type: 'encrypted', gitBranch: 'feature' },
    ]);
    const deleted: string[] = [];
    vi.spyOn(VercelClient.prototype, 'deleteEnv').mockImplementation(async (_projectId, id) => {
      deleted.push(id);
    });
    const upserted: Array<{ key: string; value: string; target: string[] }> = [];
    vi.spyOn(VercelClient.prototype, 'upsertEnv').mockImplementation(async (_projectId, variables) => {
      upserted.push(...variables);
    });

    const result = await vercelProvider.pushEnvironment(context, specs.filter((spec) => spec.key === 'DATABASE_URL'));
    expect(deleted).toEqual(['env_all']);
    expect(upserted.map(({ key, value, target }) => ({ key, value, target }))).toEqual([
      { key: 'DATABASE_URL', value: uri('br-main', true), target: ['production'] },
      { key: 'DATABASE_URL', value: uri('br-preview-1', true), target: ['preview', 'development'] },
    ]);
    expect(result).toEqual({ pushed: 0, unchanged: 1 });
  });

  it('switched off: no branch, every target gets production', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    fakeNeon(world);
    const context = await provisioned({ database: { neon: { previewBranch: false } } });
    const specs = await neonProvider.configureEnvironment(context);

    expect(world.creates).toEqual([]);
    expect(context.state.neon?.previewBranchId).toBeUndefined();
    for (const spec of specs) {
      expect(spec.valueByTarget).toBeUndefined();
      expect(spec.targets).toEqual(['production', 'preview', 'development']);
    }
    expect((await neonProvider.plan(context)).map((action) => action.title).join('\n')).not.toMatch(/preview branch/);
  });

  it('env commands never fall back to production when the branch is missing', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    fakeNeon(world);
    const dir = await makeTempDir('vibe-neon-preview-');
    dirs.push(dir);
    const context = makeContext(dir, makeConfig(), {
      version: 1,
      neon: { projectId: 'proj-1', branchId: 'br-main', databaseName: 'neondb', roleName: 'neondb_owner' },
    });
    await expect(neonProvider.configureEnvironment(context)).rejects.toThrow(/preview branch "preview" is not set up yet/);
  });
});

describe('the dry run', () => {
  it('mentions the preview branch, and where a preview deploy migrates', async () => {
    const dir = await makeTempDir('vibe-neon-preview-');
    dirs.push(dir);
    const context = makeContext(dir, makeConfig());
    const plan = await buildPlan(context);
    expect(plan.actions.map((action) => action.title)).toContain('Create or reuse Neon preview branch "preview"');
    expect(plan.steps).toContain('Create/reuse Neon preview branch "preview" (preview and development)');
    expect(plan.steps).toContain('Run database migrations');

    expect(buildSteps(makeConfig(), false, 'preview')).toContain('Run database migrations (on the "preview" branch)');
    const off = makeConfig({ database: { neon: { previewBranch: false } } });
    expect(buildSteps(off, false, 'preview')).toContain('Run database migrations');
    expect(buildSteps(off, false, 'preview').join('\n')).not.toMatch(/preview branch/);
  });
});

describe('migrations follow the target', () => {
  async function deployWith(target: 'production' | 'preview', world: NeonWorld) {
    if (!journey) {
      journey = await startJourney({ files: SAAS_FILES });
      await journey.connect('github', 'vercel', 'stripe', 'cloudflare-r2', 'resend');
      await saveCredentials('neon', NEON_CREDENTIALS);
      const { writeConfigFile } = await import('../src/config/generate.js');
      await writeConfigFile(journey.project, makeConfig({ projectName: 'journey-app' }));
      useProviders(allProviders().map((provider) => (provider.id === 'neon' ? neonProvider : provider)));
      fakeNeon(world);
    }
    const seen: MigrationRunOptions[] = [];
    const migrate = async (options: MigrationRunOptions) => {
      seen.push(options);
      return { status: 'applied' as const, hash: `h-${target}`, appliedFiles: [`drizzle/0000.sql:${target}`] };
    };
    await deploy({ projectRoot: journey.project, target, dryRun: false, assumeYes: true, force: false, migrate, verify: fakeVerify });
    return seen[0];
  }

  it('a preview deploy migrates the preview branch; production migrates main', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };

    const preview = await deployWith('preview', world);
    expect(preview.databaseUrl).toBe(uri('br-preview-1', false));
    expect(preview.database).toBe('preview');
    let state = await readState(journey!.project);
    expect(state.neon?.previewMigrations?.appliedFiles).toEqual(['drizzle/0000.sql:preview']);
    expect(state.migrations).toBeUndefined();

    const production = await deployWith('production', world);
    expect(production.databaseUrl).toBe(uri('br-main', false));
    expect(production.database).toBe('production');
    // Production's destructive-change check is not skipped because preview applied the files.
    expect(production.previous).toBeUndefined();
    state = await readState(journey!.project);
    expect(state.migrations?.appliedFiles).toEqual(['drizzle/0000.sql:production']);

    const again = await deployWith('preview', world);
    expect(again.previous?.appliedFiles).toEqual(['drizzle/0000.sql:preview']);
    expect(world.creates).toHaveLength(1);
  });

  it('switched off, a preview deploy migrates production as before', async () => {
    const world: NeonWorld = { branches: [MAIN], creates: [] };
    journey = await startJourney({ files: SAAS_FILES });
    await journey.connect('github', 'vercel', 'stripe', 'cloudflare-r2', 'resend');
    await saveCredentials('neon', NEON_CREDENTIALS);
    const { writeConfigFile } = await import('../src/config/generate.js');
    await writeConfigFile(journey.project, makeConfig({ projectName: 'journey-app', database: { neon: { previewBranch: false } } }));
    useProviders(allProviders().map((provider) => (provider.id === 'neon' ? neonProvider : provider)));
    fakeNeon(world);

    const preview = await deployWith('preview', world);
    expect(preview.databaseUrl).toBe(uri('br-main', false));
    expect(world.creates).toEqual([]);
  });
});
