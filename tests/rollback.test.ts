/**
 * `vibe-deploy rollback`: which version goes back, the confirmations, the
 * Neon restore and its state changes, and the Vercel promotion the next
 * production deploy needs after a rollback.
 *
 * No test here may reach a real API: `fetch` throws, and every client method
 * the code paths call is mocked.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// No Vercel CLI: the provider takes the REST (Git deployment) path.
vi.mock('../src/utils/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/exec.js')>();
  return { ...actual, hasCommand: vi.fn(async () => false) };
});

import { rollback, describeRollback, vercelReference } from '../src/deployment/rollback.js';
import { readState, writeState, type NeonBackupState, type ProjectState } from '../src/deployment/state.js';
import { VercelClient, type VercelAliasRequest, type VercelDeployment } from '../src/providers/vercel/client.js';
import { vercelProvider } from '../src/providers/vercel/index.js';
import { RenderClient, type RenderDeploy } from '../src/providers/render/client.js';
import { NeonClient } from '../src/providers/neon/client.js';
import { restoreHint } from '../src/providers/neon/backup.js';
import { clearCredentialCache, saveCredentials } from '../src/credentials/manager.js';
import { setBackend } from '../src/credentials/store.js';
import { EnvironmentBackend } from '../src/credentials/backends/environment.js';
import { classifyError, explainError } from '../src/guide/friendly-errors.js';
import { logger } from '../src/core/logger.js';
import * as ui from '../src/core/ui.js';
import { VibeError } from '../src/utils/errors.js';
import { deploy } from '../src/deployment/engine.js';
import { useProviders, type HostingProvider } from '../src/providers/registry.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore } from './helpers.js';

const NOW = new Date('2026-12-10T12:00:00Z');
const VERIFY = async (url: string) => ({ url, reachable: true, status: 200, durationMs: 5, message: '200 OK' });

const WEB_ONLY = {
  projectName: 'roll-app',
  deployment: { provider: 'vercel' },
  services: { github: true, database: 'neon', orm: 'drizzle' },
  database: { neon: { region: 'aws-us-east-2' } },
};

const WITH_BACKEND = {
  ...WEB_ONLY,
  backend: { render: { runtime: 'python', buildCommand: 'b', startCommand: 's' } },
};

function backup(id: string, createdAt: string, extra: Partial<NeonBackupState> = {}): NeonBackupState {
  return {
    id,
    name: `vibe-backup-${id}`,
    createdAt,
    parentBranchId: 'br-main',
    parentBranchName: 'main',
    database: 'production',
    migrations: ['drizzle/0003_drop_notes.sql'],
    appliedBefore: ['drizzle/0000_init.sql:aaa', 'drizzle/0001_users.sql:bbb'],
    ...extra,
  };
}

const BASE_STATE: ProjectState = {
  version: 1,
  vercel: { projectId: 'prj_1', projectName: 'roll-app', productionUrl: 'https://roll-app.vercel.app', latestDeploymentId: 'dpl_3' },
  neon: {
    projectId: 'proj-1',
    branchId: 'br-main',
    branchName: 'main',
    previewBranchId: 'br-preview',
    previewBranchName: 'preview',
    backups: [
      backup('br-b1', '2026-12-08T10:00:00.000Z', { migrations: ['drizzle/0002_x.sql'], appliedBefore: ['drizzle/0000_init.sql:aaa'] }),
      backup('br-bp', '2026-12-09T23:00:00.000Z', { database: 'preview', parentBranchId: 'br-preview', parentBranchName: 'preview' }),
      backup('br-b2', '2026-12-09T20:00:00.000Z'),
    ],
  },
  migrations: {
    lastAppliedHash: 'hash-after',
    lastAppliedAt: '2026-12-09T20:00:05.000Z',
    appliedFiles: ['drizzle/0000_init.sql:aaa', 'drizzle/0001_users.sql:bbb', 'drizzle/0003_drop_notes.sql:ccc'],
  },
};

const dirs: string[] = [];

async function project(raw: unknown, state: ProjectState): Promise<string> {
  const dir = await makeTempDir('vibe-rollback-');
  dirs.push(dir);
  await writeFile(join(dir, 'vibe.config.json'), JSON.stringify(raw), 'utf8');
  await writeState(dir, structuredClone(state));
  return dir;
}

function deployment(id: string, created: number, extra: Partial<VercelDeployment> = {}): VercelDeployment {
  return {
    id,
    url: `roll-app-${id}.vercel.app`,
    createdAt: created,
    readyState: 'READY',
    target: 'production',
    readySubstate: 'PROMOTED',
    meta: { githubCommitSha: `${id}0000000sha`, githubCommitMessage: `Commit for ${id}` },
    ...extra,
  };
}

/** A fake Vercel project: its production deployment and its last alias job. */
function fakeVercel(world: { current: string; job: VercelAliasRequest | null; deployments: VercelDeployment[] }) {
  vi.spyOn(VercelClient.prototype, 'getProjectRollbackInfo').mockImplementation(async () => ({
    id: 'prj_1',
    name: 'roll-app',
    targets: { production: { id: world.current } },
    lastAliasRequest: world.job,
  }));
  vi.spyOn(VercelClient.prototype, 'listProductionDeployments').mockImplementation(async () => world.deployments);
  vi.spyOn(VercelClient.prototype, 'getDeployment').mockImplementation(async (idOrUrl) => {
    const found = world.deployments.find((entry) => entry.id === idOrUrl || entry.url === idOrUrl);
    if (!found) throw new VibeError('Vercel API error (404)', { status: 404 });
    return { ...found, projectId: 'prj_1' };
  });
  const rollbackSpy = vi.spyOn(VercelClient.prototype, 'rollback').mockImplementation(async (_projectId, deploymentId) => {
    world.job = { type: 'rollback', toDeploymentId: deploymentId, jobStatus: 'succeeded', requestedAt: 1, fromDeploymentId: world.current };
    world.current = deploymentId;
  });
  const promoteSpy = vi.spyOn(VercelClient.prototype, 'promote').mockImplementation(async (_projectId, deploymentId) => {
    world.job = { type: 'promote', toDeploymentId: deploymentId, jobStatus: 'succeeded', requestedAt: 2, fromDeploymentId: world.current };
    world.current = deploymentId;
  });
  return { rollbackSpy, promoteSpy };
}

function standardVercel() {
  const world = {
    current: 'dpl_3',
    job: null as VercelAliasRequest | null,
    deployments: [
      // Built after the current one but never promoted: not a rollback target.
      deployment('dpl_4', 4000, { readySubstate: 'STAGED' }),
      deployment('dpl_3', 3000),
      deployment('dpl_2', 2000),
      deployment('dpl_1', 1000),
    ],
  };
  return { world, ...fakeVercel(world) };
}

beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('Network access is not allowed in tests');
  }));
  useIsolatedStore();
  ui.setInteractive(false);
  await saveCredentials('vercel', { method: 'token', token: 'vercel_token_123456789', teamId: null } as never);
  await saveCredentials('render', { apiKey: 'rnd_key_123456789012', ownerId: 'tea_1' } as never);
  await saveCredentials('neon', {
    method: 'apiKey',
    apiKey: 'neon_test_api_key_0123456789abcdef',
    orgId: null,
    orgName: 'Personal',
    defaultRegion: 'aws-us-east-2',
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  ui.setPromptDriver(null);
  ui.setInteractive(true);
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

describe('rolling back the website (Vercel)', () => {
  it('goes back to the production deployment before the current one and records it', async () => {
    const { rollbackSpy } = standardVercel();
    const dir = await project(WEB_ONLY, BASE_STATE);

    logger.startCapture();
    const result = await rollback({ projectRoot: dir, yes: true, verify: VERIFY, now: NOW });
    const output = logger.stopCapture();

    expect(rollbackSpy).toHaveBeenCalledTimes(1);
    expect(rollbackSpy).toHaveBeenCalledWith('prj_1', 'dpl_2', 'vibe-deploy rollback');
    expect(result.rolledBack).toBe(true);
    expect(result.plan.website?.current?.id).toBe('dpl_3');
    expect(output).toContain('dpl_3');
    expect(output).toContain('dpl_2 - deployed 1970-01-01 00:00 UTC - dpl_200 "Commit for dpl_2"');
    // The database was migrated after dpl_2 went live: the plan says the code rollback does not undo it.
    expect(output).toContain('a code rollback does not undo that');
    expect(output).toContain('0003_drop_notes.sql');

    const state = await readState(dir);
    expect(state.vercel?.latestDeploymentId).toBe('dpl_2');
    expect(state.vercel?.productionUrl).toBe('https://roll-app.vercel.app');
    expect(state.lastRollback).toMatchObject({
      at: NOW.toISOString(),
      website: { from: 'dpl_3', to: { id: 'dpl_2' }, pendingPromotion: true },
    });
    // The database is untouched without --database.
    expect(state.migrations).toEqual(BASE_STATE.migrations);
    expect(describeRollback(state.lastRollback)).toMatch(/^on 2026-12-10 12:00 UTC to the website from .*; deploy again to go forward$/);
  });

  it('--to takes a deployment id or URL', async () => {
    const { rollbackSpy } = standardVercel();
    const dir = await project(WEB_ONLY, BASE_STATE);

    await rollback({ projectRoot: dir, to: 'https://roll-app-dpl_1.vercel.app/some/page', yes: true, verify: VERIFY, now: NOW });
    expect(VercelClient.prototype.getDeployment).toHaveBeenCalledWith('roll-app-dpl_1.vercel.app');
    expect(rollbackSpy).toHaveBeenCalledWith('prj_1', 'dpl_1', 'vibe-deploy rollback');
    expect(vercelReference('dpl_abc')).toBe('dpl_abc');

    await expect(rollback({ projectRoot: dir, to: 'dpl_missing', yes: true, verify: VERIFY })).rejects.toThrow('Nothing to roll back to');
  });

  it('--dry-run shows the plan and changes nothing', async () => {
    const { rollbackSpy, promoteSpy } = standardVercel();
    vi.spyOn(NeonClient.prototype, 'getBranch').mockImplementation(async (_projectId, id) => ({ id, name: id === 'br-main' ? 'main' : id }));
    const restore = vi.spyOn(NeonClient.prototype, 'restoreBranch');
    const dir = await project(WEB_ONLY, BASE_STATE);

    logger.startCapture();
    const result = await rollback({ projectRoot: dir, dryRun: true, database: true, now: NOW });
    const output = logger.stopCapture();

    expect(restore).not.toHaveBeenCalled();
    expect(result.plan.database).toMatchObject({ backup: { id: 'br-b2' }, preserveName: 'main-replaced-20261210-120000' });
    expect(result).toMatchObject({ dryRun: true, rolledBack: false });
    expect(result.plan.website?.target.id).toBe('dpl_2');
    expect(output).toContain('Dry run - nothing was changed.');
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(promoteSpy).not.toHaveBeenCalled();
    expect(await readState(dir)).toEqual(BASE_STATE);
  });

  it('refuses to run without a question or --yes', async () => {
    const { rollbackSpy } = standardVercel();
    const dir = await project(WEB_ONLY, BASE_STATE);

    const failure = await rollback({ projectRoot: dir, verify: VERIFY }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VibeError);
    expect((failure as VibeError).message).toBe('Rollback needs your confirmation');
    expect((failure as VibeError).fix.join('\n')).toContain('--yes');
    expect(rollbackSpy).not.toHaveBeenCalled();
  });

  it('asks first, and a no changes nothing', async () => {
    const { rollbackSpy } = standardVercel();
    const dir = await project(WEB_ONLY, BASE_STATE);
    ui.setInteractive(true);
    const asked: Array<{ message: string; initialValue: unknown }> = [];
    ui.setPromptDriver((request) => {
      asked.push({ message: request.message, initialValue: request.initialValue });
      return false;
    });

    const result = await rollback({ projectRoot: dir, verify: VERIFY });
    expect(result.rolledBack).toBe(false);
    expect(asked).toEqual([{ message: 'Go back to this version?', initialValue: false }]);
    expect(rollbackSpy).not.toHaveBeenCalled();
  });

  it('explains when there is nothing deployed to roll back', async () => {
    const dir = await project(WEB_ONLY, { version: 1 });
    const failure = await rollback({ projectRoot: dir, dryRun: true }).catch((error: unknown) => error);
    expect((failure as VibeError).message).toBe('Nothing to roll back yet');
    expect(classifyError(failure)).toBe('rollback-unavailable');
    expect(explainError(failure).headline).toBe("There's no earlier version I can go back to.");
  });

  it("surfaces Vercel's Hobby limit plainly", async () => {
    standardVercel();
    vi.spyOn(VercelClient.prototype, 'rollback').mockRejectedValue(
      new VibeError('Vercel API error (402)', {
        status: 402,
        reason: 'To rollback further than the previous production deployment, upgrade to pro.',
      }),
    );
    const dir = await project(WEB_ONLY, BASE_STATE);
    const failure = (await rollback({ projectRoot: dir, to: 'dpl_1', yes: true, verify: VERIFY }).catch((error: unknown) => error)) as VibeError;
    expect(failure.message).toBe('Rollback failed: the website could not go back');
    expect(failure.reason).toContain('Hobby plan');
    expect(failure.changesMade).toBe(false);
    expect(classifyError(failure)).toBe('rollback-failed');
    expect(explainError(failure).explanation).toContain('only go back one version');
  });
});

describe('rolling back the backend (Render)', () => {
  function fakeRender(deploys: RenderDeploy[]) {
    vi.spyOn(RenderClient.prototype, 'listDeploys').mockResolvedValue(deploys);
    vi.spyOn(RenderClient.prototype, 'getDeploy').mockImplementation(async (_serviceId, id) =>
      id === 'dep-new' ? { id, status: 'live' } : deploys.find((deploy) => deploy.id === id) ?? { id },
    );
    return vi.spyOn(RenderClient.prototype, 'rollback').mockResolvedValue({ id: 'dep-new', status: 'created' });
  }

  const BACKEND_STATE: ProjectState = {
    ...BASE_STATE,
    render: { serviceId: 'srv-1', url: 'https://roll-app-api.onrender.com', latestDeployId: 'dep-4' },
  };

  it('goes back to the previous successful deploy of a different commit, and waits until it is live', async () => {
    standardVercel();
    const renderRollback = fakeRender([
      { id: 'dep-5', status: 'build_failed', commit: { id: 'c5' } },
      { id: 'dep-4', status: 'live', commit: { id: 'c4', message: 'Break things' }, trigger: 'new_commit' },
      { id: 'dep-3', status: 'deactivated', commit: { id: 'c4' } },
      { id: 'dep-2', status: 'update_failed', commit: { id: 'c3' } },
      { id: 'dep-1', status: 'deactivated', commit: { id: 'c2', message: 'Working' }, finishedAt: '2026-12-01T09:00:00Z' },
    ]);
    const dir = await project(WITH_BACKEND, BACKEND_STATE);

    const result = await rollback({ projectRoot: dir, yes: true, verify: VERIFY, now: NOW });
    expect(renderRollback).toHaveBeenCalledWith('srv-1', 'dep-1');
    expect(result.plan.backend).toMatchObject({ current: { id: 'dep-4' }, target: { id: 'dep-1', commitMessage: 'Working' } });
    // The website went back too: no --to means every host.
    expect(VercelClient.prototype.rollback).toHaveBeenCalledWith('prj_1', 'dpl_2', 'vibe-deploy rollback');

    const state = await readState(dir);
    expect(state.render?.latestDeployId).toBe('dep-new');
    expect(state.lastRollback?.backend).toMatchObject({ from: 'dep-4', to: { id: 'dep-1', createdAt: '2026-12-01T09:00:00.000Z' }, rollbackDeployId: 'dep-new' });
  });

  it('after a rollback, the next one goes further back instead of forward again', async () => {
    standardVercel();
    const renderRollback = fakeRender([
      { id: 'dep-6', status: 'live', commit: { id: 'c2' }, trigger: 'rollback' },
      { id: 'dep-4', status: 'deactivated', commit: { id: 'c4' } },
      { id: 'dep-2', status: 'deactivated', commit: { id: 'c2' } },
      { id: 'dep-1', status: 'deactivated', commit: { id: 'c1' } },
    ]);
    const dir = await project(WITH_BACKEND, BACKEND_STATE);
    await rollback({ projectRoot: dir, yes: true, verify: VERIFY });
    expect(renderRollback).toHaveBeenCalledWith('srv-1', 'dep-1');
  });

  it('--to dep-... rolls back only the backend', async () => {
    const { rollbackSpy } = standardVercel();
    const renderRollback = fakeRender([
      { id: 'dep-4', status: 'live', commit: { id: 'c4' } },
      { id: 'dep-2', status: 'deactivated', commit: { id: 'c2' } },
    ]);
    const dir = await project(WITH_BACKEND, BACKEND_STATE);
    await rollback({ projectRoot: dir, to: 'dep-2', yes: true, verify: VERIFY });
    expect(renderRollback).toHaveBeenCalledWith('srv-1', 'dep-2');
    expect(rollbackSpy).not.toHaveBeenCalled();
  });
});

describe('restoring the database (--database)', () => {
  function fakeNeon() {
    vi.spyOn(NeonClient.prototype, 'getBranch').mockImplementation(async (_projectId, id) => ({ id, name: id === 'br-main' ? 'main' : id }));
    return vi.spyOn(NeonClient.prototype, 'restoreBranch').mockResolvedValue({
      branch: { id: 'br-main', name: 'main', parent_id: 'br-b2' },
      operations: [{ id: 'op-1', action: 'timeline_unarchive', status: 'finished' }],
    });
  }

  it('needs the explicit flag on top of --yes when it cannot ask', async () => {
    const { rollbackSpy } = standardVercel();
    const restore = fakeNeon();
    const dir = await project(WEB_ONLY, BASE_STATE);

    const failure = (await rollback({ projectRoot: dir, database: true, yes: true, verify: VERIFY }).catch((error: unknown) => error)) as VibeError;
    expect(failure.message).toBe('Database restore needs explicit confirmation');
    expect(failure.fix.join('\n')).toContain('--confirm-database-restore');
    // Nothing at all happened: the code waits for the database's answer too.
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    expect(await readState(dir)).toEqual(BASE_STATE);
  });

  it('asks for the typed phrase: a wrong one changes nothing', async () => {
    const { rollbackSpy } = standardVercel();
    const restore = fakeNeon();
    const dir = await project(WEB_ONLY, BASE_STATE);
    ui.setInteractive(true);
    ui.setPromptDriver((request) => (request.kind === 'confirm' ? true : 'yes'));

    logger.startCapture();
    const result = await rollback({ projectRoot: dir, database: true, verify: VERIFY, now: NOW });
    const output = logger.stopCapture();
    expect(result.rolledBack).toBe(false);
    expect(output).toContain('RESTORE PRODUCTION DATABASE');
    expect(output).toContain('will be gone from it');
    expect(output).toContain('main-replaced-20261210-120000');
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });

  it('restores production from the newest production backup, preserves the old state and resets the migration record', async () => {
    const { rollbackSpy } = standardVercel();
    const restore = fakeNeon();
    const dir = await project(WEB_ONLY, BASE_STATE);
    ui.setInteractive(true);
    ui.setPromptDriver((request) => (request.kind === 'confirm' ? true : 'RESTORE PRODUCTION DATABASE'));

    logger.startCapture();
    const result = await rollback({ projectRoot: dir, database: true, verify: VERIFY, now: NOW });
    const output = logger.stopCapture();

    expect(result.rolledBack).toBe(true);
    expect(rollbackSpy).toHaveBeenCalledWith('prj_1', 'dpl_2', 'vibe-deploy rollback');
    expect(restore).toHaveBeenCalledWith({
      projectId: 'proj-1',
      branchId: 'br-main',
      sourceBranchId: 'br-b2',
      preserveUnderName: 'main-replaced-20261210-120000',
    });
    expect(output).toContain('Database restored to 2026-12-09 20:00 UTC');

    const state = await readState(dir);
    // The next deploy sees 0003 as pending again: checked for data loss and backed up first.
    expect(state.migrations).toEqual({ appliedFiles: ['drizzle/0000_init.sql:aaa', 'drizzle/0001_users.sql:bbb'] });
    expect(state.neon?.branchId).toBe('br-main');
    expect(state.neon?.previewBranchId).toBe('br-preview');
    // The used backup is production's parent now: Neon will not delete it, so it leaves the pruned list.
    expect(state.neon?.backups?.map((entry) => entry.id)).toEqual(['br-b1', 'br-bp']);
    expect(state.lastRollback?.database).toEqual({
      backupName: 'vibe-backup-br-b2',
      backupCreatedAt: '2026-12-09T20:00:00.000Z',
      preservedBranchName: 'main-replaced-20261210-120000',
    });
  });

  it('non-interactive: --yes --database --confirm-database-restore', async () => {
    standardVercel();
    const restore = fakeNeon();
    const dir = await project(WEB_ONLY, BASE_STATE);
    await rollback({ projectRoot: dir, database: true, yes: true, confirmDatabaseRestore: true, verify: VERIFY, now: NOW });
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('stops with a clear error when there is no production backup', async () => {
    standardVercel();
    const restore = fakeNeon();
    const dir = await project(WEB_ONLY, {
      ...BASE_STATE,
      neon: { ...BASE_STATE.neon, backups: [backup('br-bp', '2026-12-09T23:00:00.000Z', { database: 'preview', parentBranchId: 'br-preview' })] },
    });
    const failure = (await rollback({ projectRoot: dir, database: true, dryRun: true }).catch((error: unknown) => error)) as VibeError;
    expect(failure.message).toBe('No database backup to restore');
    expect(failure.fix.join('\n')).toContain('Leave --database out');
    expect(classifyError(failure)).toBe('rollback-unavailable');
    expect(restore).not.toHaveBeenCalled();
  });

  it('refuses a backup that does not record the migrations before it', async () => {
    standardVercel();
    fakeNeon();
    const dir = await project(WEB_ONLY, {
      ...BASE_STATE,
      neon: { ...BASE_STATE.neon, backups: [backup('br-b2', '2026-12-09T20:00:00.000Z', { appliedBefore: undefined })] },
    });
    const failure = (await rollback({ projectRoot: dir, database: true, dryRun: true }).catch((error: unknown) => error)) as VibeError;
    expect(failure.message).toBe('This backup cannot be restored safely by vibe-deploy');
    expect(failure.reason).toContain('re-run the migration');
  });

  it("the backup's restore hint points at rollback --database first", () => {
    const hint = restoreHint(backup('br-b2', '2026-12-09T20:00:00.000Z', { name: 'vibe-backup-20261209-200000' }), 'proj-1');
    expect(hint).toContain('To undo them: vibe-deploy rollback --database (fallback: npx neonctl branches restore main vibe-backup-20261209-200000');
  });
});

describe('the next production deploy after a Vercel rollback', () => {
  async function deployContext(rolledBack: boolean) {
    const dir = await makeTempDir('vibe-rollback-deploy-');
    dirs.push(dir);
    const context = makeContext(dir, makeConfig(), {
      version: 1,
      vercel: { projectId: 'prj_1', projectName: 'test-app', productionUrl: 'https://test-app.vercel.app' },
      github: { owner: 'acme', repo: 'test-app', fullName: 'acme/test-app' },
      ...(rolledBack ? { lastRollback: { at: NOW.toISOString(), website: { to: { id: 'dpl_2' }, pendingPromotion: true } } } : {}),
    });
    context.dryRun = false;
    context.deploymentUrl = 'https://test-app.vercel.app';
    vi.spyOn(VercelClient.prototype, 'createGitDeployment').mockResolvedValue({ id: 'dpl_9', url: 'test-app-9.vercel.app' });
    return context;
  }

  it('promotes the new deployment, which turns automatic domain assignment back on', async () => {
    const world = {
      current: 'dpl_2',
      job: { type: 'rollback', toDeploymentId: 'dpl_2', jobStatus: 'succeeded', requestedAt: 1 } as VercelAliasRequest,
      deployments: [deployment('dpl_9', 9000, { readySubstate: 'STAGED' }), deployment('dpl_3', 3000), deployment('dpl_2', 2000)],
    };
    const { promoteSpy } = fakeVercel(world);
    const context = await deployContext(true);

    const outcome = await vercelProvider.deploy(context);
    expect(promoteSpy).toHaveBeenCalledWith('prj_1', 'dpl_9');
    expect(world.current).toBe('dpl_9');
    expect(outcome).toMatchObject({ url: 'https://test-app.vercel.app', deploymentId: 'dpl_9' });
  });

  it("follows Vercel's record over vibe-deploy's: rolled back in the dashboard counts too", async () => {
    const world = {
      current: 'dpl_2',
      job: { type: 'rollback', toDeploymentId: 'dpl_2', jobStatus: 'succeeded', requestedAt: 1 } as VercelAliasRequest,
      deployments: [deployment('dpl_9', 9000), deployment('dpl_2', 2000)],
    };
    const { promoteSpy } = fakeVercel(world);
    await vercelProvider.deploy(await deployContext(false));
    expect(promoteSpy).toHaveBeenCalledWith('prj_1', 'dpl_9');
  });

  it('does nothing extra when the project is not rolled back', async () => {
    const world = {
      current: 'dpl_9',
      job: { type: 'promote', toDeploymentId: 'dpl_3', jobStatus: 'succeeded', requestedAt: 1 } as VercelAliasRequest,
      deployments: [deployment('dpl_9', 9000), deployment('dpl_3', 3000)],
    };
    const { promoteSpy } = fakeVercel(world);
    // vibe-deploy still thinks so, but Vercel says production was promoted since.
    await vercelProvider.deploy(await deployContext(true));
    expect(promoteSpy).not.toHaveBeenCalled();
  });

  it('a failed promotion stops with what to do', async () => {
    const world = {
      current: 'dpl_2',
      job: { type: 'rollback', toDeploymentId: 'dpl_2', jobStatus: 'succeeded', requestedAt: 1 } as VercelAliasRequest,
      deployments: [deployment('dpl_9', 9000), deployment('dpl_2', 2000)],
    };
    fakeVercel(world);
    vi.spyOn(VercelClient.prototype, 'promote').mockRejectedValue(new VibeError('Vercel API error (409)', { status: 409, reason: 'busy' }));
    const failure = (await vercelProvider.deploy(await deployContext(true)).catch((error: unknown) => error)) as VibeError;
    expect(failure.message).toBe('The new version is built but not live yet');
    expect(failure.fix[0]).toBe('Promote it yourself: npx vercel promote dpl_9');
    expect(classifyError(failure)).toBe('rollback-failed');
  });

  it('a successful production deploy clears the rollback from state (status stops mentioning it)', async () => {
    const web: HostingProvider = {
      id: 'vercel',
      title: 'Vercel',
      category: 'hosting',
      docsUrl: 'https://example.com',
      summary: 'fake',
      authenticate: async () => undefined,
      validate: async () => ({ ok: true, checks: [], warnings: [] }),
      isEnabled: () => true,
      plan: async () => [],
      provision: async (context) => {
        context.deploymentUrl = 'https://roll-app.vercel.app';
      },
      configureEnvironment: async () => [],
      pushEnvironment: async () => ({ pushed: 0, unchanged: 0 }),
      deploy: async () => ({ url: 'https://roll-app.vercel.app', deploymentId: 'dpl_9' }),
    };
    useProviders([web]);
    try {
      const dir = await project(
        { projectName: 'roll-app', deployment: { provider: 'vercel' }, services: { github: false } },
        { version: 1, vercel: { projectId: 'prj_1' }, lastRollback: { at: NOW.toISOString(), website: { to: { id: 'dpl_2' }, pendingPromotion: true } } },
      );
      await deploy({ projectRoot: dir, target: 'production', dryRun: false, assumeYes: true, force: false, verify: VERIFY });
      const state = await readState(dir);
      expect(state.lastRollback).toBeUndefined();
      expect(describeRollback(state.lastRollback)).toBeNull();
      expect(state.vercel?.latestDeploymentId).toBe('dpl_9');
    } finally {
      useProviders(null);
    }
  });

  it('the dry-run plan says the deploy will promote', async () => {
    const context = await deployContext(true);
    context.dryRun = true;
    const titles = (await vercelProvider.plan(context)).map((action) => action.title);
    expect(titles).toContain('Promote the new deployment to production');
  });
});

describe('rollback and GitHub Actions (vibe-deploy ci)', () => {
  const CI_STATE: ProjectState = {
    ...BASE_STATE,
    ci: { repository: 'acme/roll-app', workflowPath: '.github/workflows/vibe-deploy.yml', secretName: 'VIBE_DEPLOY_CREDENTIALS' },
  };

  it('refuses inside a GitHub Actions job, before any API call', async () => {
    const { rollbackSpy } = standardVercel();
    const listed = vi.mocked(VercelClient.prototype.listProductionDeployments);
    const dir = await project(WEB_ONLY, CI_STATE);
    process.env.GITHUB_ACTIONS = 'true';
    try {
      const failure = (await rollback({ projectRoot: dir, yes: true, verify: VERIFY }).catch((error: unknown) => error)) as VibeError;
      expect(failure.message).toBe('Roll back from your computer, not from CI');
      expect(failure.fix.join('\n')).toContain('Instant Rollback');
    } finally {
      delete process.env.GITHUB_ACTIONS;
    }
    expect(listed).not.toHaveBeenCalled();
    expect(rollbackSpy).not.toHaveBeenCalled();
  });

  it('refuses with the read-only CI credentials too', async () => {
    standardVercel();
    const dir = await project(WEB_ONLY, CI_STATE);
    const bundle = { version: 1, project: 'roll-app', providers: { vercel: { method: 'token', token: 'vercel_token_123456789', teamId: null } }, secrets: {} };
    setBackend(new EnvironmentBackend(JSON.stringify(bundle)));
    clearCredentialCache();
    await expect(rollback({ projectRoot: dir, dryRun: true })).rejects.toThrow('Roll back from your computer, not from CI');
  });

  it("says that CI's backups and migrations are not recorded on this computer", async () => {
    standardVercel();
    vi.spyOn(NeonClient.prototype, 'getBranch').mockImplementation(async (_projectId, id) => ({ id, name: id === 'br-main' ? 'main' : id }));
    const dir = await project(WEB_ONLY, CI_STATE);

    const codeOnly = await rollback({ projectRoot: dir, dryRun: true, now: NOW });
    expect(codeOnly.plan.warnings.join('\n')).toContain('migrations those runs applied are not recorded on this computer');
    const withDatabase = await rollback({ projectRoot: dir, dryRun: true, database: true, now: NOW });
    expect(withDatabase.plan.warnings.join('\n')).toContain('backups taken by those runs are not recorded on this computer');

    // Without CI: neither.
    const local = await rollback({ projectRoot: await project(WEB_ONLY, BASE_STATE), dryRun: true, database: true, now: NOW });
    expect(local.plan.warnings.join('\n')).not.toContain('GitHub Actions');
  });
});
