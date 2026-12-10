/**
 * The Neon backup taken right before migrations are applied: only when files
 * are pending, of the branch being migrated, kept to the newest N that
 * vibe-deploy made, and a failed backup means nothing is migrated.
 *
 * No test here may reach a real API: every Neon client method the code paths
 * call is mocked, `fetch` throws, and drizzle-kit is never spawned.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ events: [] as string[] }));

// drizzle-kit is "run" here; every other command (git) runs for real.
vi.mock('../src/utils/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/exec.js')>();
  return {
    ...actual,
    run: vi.fn(async (command: string, args: string[] = [], options?: Parameters<typeof actual.run>[2]) => {
      const at = args.indexOf('drizzle-kit');
      if (at === -1) return actual.run(command, args, options);
      spawned.events.push(`drizzle-kit ${args[at + 1]}`);
      return { code: 0, stdout: '', stderr: '', ok: true, command: `${command} ${args.join(' ')}` };
    }),
  };
});

import { neonProvider } from '../src/providers/neon/index.js';
import { NeonClient, type NeonBranch } from '../src/providers/neon/client.js';
import { backupBeforeMigrating, backupBranchName } from '../src/providers/neon/backup.js';
import { allProviders, useProviders } from '../src/providers/registry.js';
import { saveCredentials } from '../src/credentials/manager.js';
import { migrationBackups } from '../src/config/schema.js';
import { deploy } from '../src/deployment/engine.js';
import { buildPlan, buildSteps } from '../src/deployment/plan.js';
import { readState, type NeonBackupState, type ProjectState } from '../src/deployment/state.js';
import { runMigrations } from '../src/migrations/drizzle.js';
import { classifyError, explainError } from '../src/guide/friendly-errors.js';
import { logger } from '../src/core/logger.js';
import { VibeError } from '../src/utils/errors.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore, writeProjectFile } from './helpers.js';
import { SAAS_FILES, fakeVerify, startJourney, type Journey } from './journey-helpers.js';

const MAIN: NeonBranch = { id: 'br-main', name: 'main', default: true, primary: true };

/** A fake Neon project: its branches, and every create / delete. */
interface NeonWorld {
  branches: NeonBranch[];
  backups: Array<{ parentId: string; name: string }>;
  deleted: string[];
}

function newWorld(...extra: NeonBranch[]): NeonWorld {
  return { branches: [MAIN, ...extra], backups: [], deleted: [] };
}

function fakeNeon(world: NeonWorld): void {
  const project = { id: 'proj-1', name: 'journey-app', region_id: 'aws-us-east-2' };
  vi.spyOn(NeonClient.prototype, 'getProject').mockResolvedValue(project);
  vi.spyOn(NeonClient.prototype, 'findProjectByName').mockResolvedValue(project);
  vi.spyOn(NeonClient.prototype, 'listBranches').mockImplementation(async () => [...world.branches]);
  vi.spyOn(NeonClient.prototype, 'getBranch').mockImplementation(
    async (_projectId, branchId) => world.branches.find((branch) => branch.id === branchId) ?? null,
  );
  vi.spyOn(NeonClient.prototype, 'findBranchByName').mockImplementation(
    async (_projectId, name) => world.branches.find((branch) => branch.name === name) ?? null,
  );
  vi.spyOn(NeonClient.prototype, 'createBranch').mockImplementation(async ({ parentId, name }) => {
    const branch = { id: `br-${name}`, name, parent_id: parentId };
    world.branches.push(branch);
    return branch;
  });
  vi.spyOn(NeonClient.prototype, 'createBackupBranch').mockImplementation(async ({ parentId, name }) => {
    spawned.events.push(`backup ${parentId}`);
    world.backups.push({ parentId, name });
    const branch = { id: `br-backup-${world.backups.length}`, name, parent_id: parentId, parent_lsn: '0/1A2B3C4' };
    world.branches.push(branch);
    return branch;
  });
  vi.spyOn(NeonClient.prototype, 'deleteBranch').mockImplementation(async (_projectId, branchId) => {
    world.deleted.push(branchId);
    world.branches = world.branches.filter((branch) => branch.id !== branchId);
  });
  vi.spyOn(NeonClient.prototype, 'listDatabases').mockResolvedValue([{ id: 1, name: 'neondb', owner_name: 'neondb_owner' }]);
  vi.spyOn(NeonClient.prototype, 'listRoles').mockResolvedValue([{ name: 'neondb_owner' }]);
  vi.spyOn(NeonClient.prototype, 'getConnectionUri').mockImplementation(
    async (input) => `postgresql://neondb_owner:pwSecret99@${input.branchId ?? 'default'}${input.pooled ? '-pooler' : ''}.neon.tech/neondb`,
  );
}

const NEON_CREDENTIALS = {
  method: 'apiKey' as const,
  apiKey: 'neon_test_api_key_0123456789abcdef',
  orgId: null,
  orgName: 'Personal',
  defaultRegion: 'aws-us-east-2',
};

const NEON_STATE = {
  projectId: 'proj-1',
  branchId: 'br-main',
  branchName: 'main',
  previewBranchId: 'br-preview',
  previewBranchName: 'preview',
};

const dirs: string[] = [];
let journey: Journey | null = null;

beforeEach(async () => {
  spawned.events.length = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('Network access is not allowed in tests');
  }));
  useIsolatedStore();
  await saveCredentials('neon', NEON_CREDENTIALS);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await journey?.cleanup();
  journey = null;
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

function backup(id: string, createdAt: string, database: 'production' | 'preview' = 'production'): NeonBackupState {
  return {
    id,
    name: `vibe-backup-${id}`,
    createdAt,
    parentBranchId: database === 'preview' ? 'br-preview' : 'br-main',
    database,
    migrations: ['drizzle/0000_init.sql'],
  };
}

async function contextWith(state: ProjectState, overrides: Record<string, unknown> = {}) {
  const dir = await makeTempDir('vibe-backup-');
  dirs.push(dir);
  const context = makeContext(dir, makeConfig(overrides), state);
  context.dryRun = false;
  return context;
}

describe('the backup branch', () => {
  it('is named vibe-backup-<UTC yyyymmdd-hhmmss>', () => {
    expect(backupBranchName(new Date('2026-12-10T07:15:30.999Z'))).toBe('vibe-backup-20261210-071530');
  });

  it('copies production’s branch, without a compute, and records what a restore needs', async () => {
    const world = newWorld();
    fakeNeon(world);
    const context = await contextWith({
      version: 1,
      neon: NEON_STATE,
      migrations: { appliedFiles: ['drizzle/0000_init.sql:abc'] },
    });

    logger.startCapture();
    const made = await backupBeforeMigrating(context, {
      database: 'production',
      migrations: ['drizzle/0001_add.sql'],
      now: new Date('2026-12-10T07:15:30Z'),
    });
    const output = logger.stopCapture();

    expect(NeonClient.prototype.createBackupBranch).toHaveBeenCalledWith({
      projectId: 'proj-1',
      parentId: 'br-main',
      name: 'vibe-backup-20261210-071530',
    });
    expect(NeonClient.prototype.createBranch).not.toHaveBeenCalled();
    expect(made).toEqual({
      id: 'br-backup-1',
      name: 'vibe-backup-20261210-071530',
      createdAt: '2026-12-10T07:15:30.000Z',
      parentBranchId: 'br-main',
      parentBranchName: 'main',
      parentLsn: '0/1A2B3C4',
      database: 'production',
      migrations: ['drizzle/0001_add.sql'],
      appliedBefore: ['drizzle/0000_init.sql:abc'],
    });
    expect(context.state.neon?.backups).toEqual([made]);
    expect(output).toContain('Backup saved: Neon branch "vibe-backup-20261210-071530"');
    expect(output).toContain('npx neonctl branches restore main vibe-backup-20261210-071530 --project-id proj-1');
    expect(output).toContain('Backup & Restore');
  });

  it('a preview backup copies the preview branch', async () => {
    const world = newWorld();
    fakeNeon(world);
    const context = await contextWith({ version: 1, neon: NEON_STATE });
    const made = await backupBeforeMigrating(context, { database: 'preview', migrations: ['drizzle/0001_add.sql'] });
    expect(world.backups).toEqual([{ parentId: 'br-preview', name: made.name }]);
    expect(made.database).toBe('preview');
    expect(made.parentBranchName).toBe('preview');
  });

  it('never reuses a recorded name taken in the same second', async () => {
    fakeNeon(newWorld());
    const now = new Date('2026-12-10T07:15:30Z');
    const taken = { ...backup('x', now.toISOString()), name: 'vibe-backup-20261210-071530' };
    const context = await contextWith({ version: 1, neon: { ...NEON_STATE, backups: [taken] } });
    const made = await backupBeforeMigrating(context, { database: 'production', migrations: [], now });
    expect(made.name).toBe('vibe-backup-20261210-071530-2');
  });
});

describe('retention', () => {
  it('keeps the newest N of that database and deletes only recorded older ones', async () => {
    const unrecorded: NeonBranch = { id: 'br-someone-elses', name: 'vibe-backup-20200101-000000', parent_id: 'br-main' };
    const world = newWorld(unrecorded);
    fakeNeon(world);
    const recorded = [
      backup('br-old-1', '2026-12-01T00:00:00.000Z'),
      backup('br-old-2', '2026-12-02T00:00:00.000Z'),
      backup('br-old-3', '2026-12-03T00:00:00.000Z'),
      backup('br-preview-old', '2026-11-01T00:00:00.000Z', 'preview'),
    ];
    const context = await contextWith({ version: 1, neon: { ...NEON_STATE, backups: recorded } }, { migrations: { keepBackups: 2 } });

    const made = await backupBeforeMigrating(context, { database: 'production', migrations: ['drizzle/0001_add.sql'] });

    expect(world.deleted.sort()).toEqual(['br-old-1', 'br-old-2']);
    expect(world.branches.map((branch) => branch.id)).toContain('br-someone-elses');
    expect(context.state.neon?.backups?.map((entry) => entry.id)).toEqual(['br-old-3', 'br-preview-old', made.id]);
  });

  it('defaults to two', () => {
    expect(migrationBackups(makeConfig())).toEqual({ keep: 2 });
    expect(migrationBackups(makeConfig({ migrations: { backup: false } }))).toBeNull();
    expect(migrationBackups(makeConfig({ services: { orm: 'drizzle', database: 'none' }, database: undefined }))).toBeNull();
  });

  it('a failed delete is a warning; the record is kept for next time', async () => {
    const world = newWorld();
    fakeNeon(world);
    vi.mocked(NeonClient.prototype.deleteBranch).mockRejectedValue(
      new VibeError('Neon API error (422)', { provider: 'Neon', reason: 'cannot delete branch that has children', status: 422 }),
    );
    const context = await contextWith(
      { version: 1, neon: { ...NEON_STATE, backups: [backup('br-old-1', '2026-12-01T00:00:00.000Z')] } },
      { migrations: { keepBackups: 1 } },
    );

    logger.startCapture();
    await backupBeforeMigrating(context, { database: 'production', migrations: ['drizzle/0001_add.sql'] });
    const output = logger.stopCapture();

    expect(output).toMatch(/Could not delete the older backup branch "vibe-backup-br-old-1"/);
    expect(context.state.neon?.backups?.map((entry) => entry.id)).toEqual(['br-old-1', 'br-backup-1']);
  });
});

describe('a failed backup', () => {
  it('at the branch limit: a clear error, with the fixes', async () => {
    fakeNeon(newWorld());
    vi.mocked(NeonClient.prototype.createBackupBranch).mockRejectedValue(
      new VibeError('Neon API error (422)', { provider: 'Neon', reason: 'branches limit exceeded', status: 422 }),
    );
    const context = await contextWith({ version: 1, neon: NEON_STATE });

    const failure = (await backupBeforeMigrating(context, { database: 'production', migrations: ['drizzle/0001_add.sql'] }).catch(
      (error: unknown) => error,
    )) as VibeError;
    expect(failure).toBeInstanceOf(VibeError);
    expect(failure.message).toBe('Database backup failed - nothing was migrated');
    expect(failure.provider).toBe('neon');
    expect(failure.changesMade).toBe(true);
    expect(failure.reason).toMatch(/branches limit exceeded/);
    expect(failure.fix.join('\n')).toMatch(/Delete Neon branches you no longer use/);
    expect(failure.fix.join('\n')).toMatch(/migrations\.backup to false/);
    expect(context.state.neon?.backups).toBeUndefined();

    expect(classifyError(failure)).toBe('backup-failed');
    const friendly = explainError(failure);
    expect(friendly.headline).toMatch(/couldn't back up your database/);
    expect(friendly.advice).toMatch(/delete branches/);
  });
});

describe('runMigrations calls the backup right before applying', () => {
  async function drizzleProject(): Promise<string> {
    const dir = await makeTempDir('vibe-backup-drizzle-');
    dirs.push(dir);
    for (const path of ['package.json', 'drizzle.config.ts', 'drizzle/0000_init.sql']) {
      await writeProjectFile(dir, path, SAAS_FILES[path] as string);
    }
    return dir;
  }

  const base = { config: makeConfig(), databaseUrl: 'postgresql://x@h/db', dryRun: false, assumeYes: true, force: false };

  it('only when files are pending', async () => {
    const projectRoot = await drizzleProject();
    const seen: string[][] = [];
    const beforeApply = async (pending: string[]) => {
      seen.push(pending);
      spawned.events.push('backup');
    };

    const first = await runMigrations({ ...base, projectRoot, beforeApply });
    expect(seen).toEqual([['drizzle/0000_init.sql']]);
    expect(spawned.events).toEqual(['drizzle-kit generate', 'backup', 'drizzle-kit migrate']);

    spawned.events.length = 0;
    await runMigrations({ ...base, projectRoot, beforeApply, previous: { appliedFiles: first.appliedFiles } });
    expect(seen).toHaveLength(1);
    expect(spawned.events).toEqual(['drizzle-kit generate', 'drizzle-kit migrate']);
  });

  it('a failing backup stops before migrate', async () => {
    const projectRoot = await drizzleProject();
    const beforeApply = async () => {
      throw new VibeError('Database backup failed - nothing was migrated');
    };
    await expect(runMigrations({ ...base, projectRoot, beforeApply })).rejects.toThrow(/nothing was migrated/);
    expect(spawned.events).toEqual(['drizzle-kit generate']);
  });

  it('a dry run makes no backup', async () => {
    const projectRoot = await drizzleProject();
    const beforeApply = vi.fn(async () => undefined);
    await runMigrations({ ...base, projectRoot, beforeApply, dryRun: true });
    expect(beforeApply).not.toHaveBeenCalled();
  });
});

describe('a deploy', () => {
  async function deployWith(
    target: 'production' | 'preview',
    world: NeonWorld,
    overrides: Record<string, unknown> = {},
    prepare?: () => void,
  ) {
    if (!journey) {
      journey = await startJourney({ files: SAAS_FILES });
      await journey.connect('github', 'vercel', 'stripe', 'cloudflare-r2', 'resend');
      await saveCredentials('neon', NEON_CREDENTIALS);
      const { writeConfigFile } = await import('../src/config/generate.js');
      await writeConfigFile(journey.project, makeConfig({ projectName: 'journey-app', ...overrides }));
      useProviders(allProviders().map((provider) => (provider.id === 'neon' ? neonProvider : provider)));
      fakeNeon(world);
    }
    prepare?.();
    const progress: string[] = [];
    await deploy({
      projectRoot: journey.project,
      target,
      dryRun: false,
      assumeYes: true,
      force: false,
      verify: fakeVerify,
      onProgress: (event) => {
        if (event.type === 'done' && event.step === 'migrations') progress.push(event.detail ?? '');
      },
    });
    return progress;
  }

  it('backs up production before migrating, and not when nothing is pending', async () => {
    const world = newWorld();
    const progress = await deployWith('production', world);

    expect(world.backups).toEqual([{ parentId: 'br-main', name: expect.stringMatching(/^vibe-backup-\d{8}-\d{6}$/) }]);
    expect(spawned.events.filter((event) => !event.endsWith('generate'))).toEqual(['backup br-main', 'drizzle-kit migrate']);
    expect(progress[0]).toMatch(/^applied, backup vibe-backup-/);
    const state = await readState(journey!.project);
    expect(state.neon?.backups).toHaveLength(1);
    expect(state.neon?.backups?.[0]).toMatchObject({ database: 'production', parentBranchId: 'br-main', migrations: ['drizzle/0000_init.sql'] });

    spawned.events.length = 0;
    await deployWith('production', world);
    expect(world.backups).toHaveLength(1);
    expect(spawned.events).toContain('drizzle-kit migrate');
  });

  it('a preview deploy backs up the preview branch', async () => {
    const world = newWorld();
    await deployWith('preview', world);
    const preview = world.branches.find((branch) => branch.name === 'preview') as NeonBranch;
    expect(world.backups).toEqual([{ parentId: preview.id, name: expect.stringMatching(/^vibe-backup-/) }]);
    expect((await readState(journey!.project)).neon?.backups?.[0]?.database).toBe('preview');
  });

  it('stops before migrating when the backup fails', async () => {
    const world = newWorld();
    const failing = deployWith('production', world, {}, () => {
      vi.mocked(NeonClient.prototype.createBackupBranch).mockRejectedValue(
        new VibeError('Neon API error (422)', { provider: 'Neon', reason: 'branches limit exceeded', status: 422 }),
      );
    });

    await expect(failing).rejects.toThrow('Database backup failed - nothing was migrated');
    expect(spawned.events).not.toContain('drizzle-kit migrate');
    const state = await readState(journey!.project);
    expect(state.migrations).toBeUndefined();
    expect(state.lastAttempt?.failedStep).toBe('migrations');
  });

  it('switched off: no backup', async () => {
    const world = newWorld();
    await deployWith('production', world, { migrations: { backup: false } });
    expect(NeonClient.prototype.createBackupBranch).not.toHaveBeenCalled();
    expect(spawned.events).toContain('drizzle-kit migrate');
  });
});

describe('the dry run', () => {
  it('shows the backup in the plan and the steps', async () => {
    const dir = await makeTempDir('vibe-backup-plan-');
    dirs.push(dir);
    for (const [path, contents] of Object.entries(SAAS_FILES)) await writeProjectFile(dir, path, contents);
    const plan = await buildPlan(makeContext(dir, makeConfig()));

    expect(plan.actions.map((action) => action.title)).toContain(
      'Back up Neon branch "main" to "vibe-backup-<UTC time>" before applying migrations',
    );
    const steps = plan.steps;
    expect(steps.indexOf('Back up the database to a Neon branch (when migrations are pending)')).toBe(
      steps.indexOf('Run database migrations') - 1,
    );

    const previewContext = makeContext(dir, makeConfig());
    previewContext.target = 'preview';
    expect((await buildPlan(previewContext)).actions.map((action) => action.title)).toContain(
      'Back up Neon branch "preview" to "vibe-backup-<UTC time>" before applying migrations',
    );

    const off = makeConfig({ migrations: { backup: false } });
    expect(buildSteps(off, false).join('\n')).not.toMatch(/Back up/);
    expect((await buildPlan(makeContext(dir, off))).actions.map((action) => action.title).join('\n')).not.toMatch(/Back up/);
  });
});
