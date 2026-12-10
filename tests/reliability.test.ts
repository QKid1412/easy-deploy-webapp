/**
 * Fixes for the issues found in the PR #2 review: migration re-confirmation,
 * Vercel CLI credentials, retries, stale Render services, `env` manifests,
 * schema defaults and custom domains.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { migrationFingerprint, pendingMigrations } from '../src/migrations/drizzle.js';
import { parseConfig, runsMigrations } from '../src/config/schema.js';
import { deploy, deploymentSteps } from '../src/deployment/engine.js';
import { buildSteps } from '../src/deployment/plan.js';
import { readState, writeState } from '../src/deployment/state.js';
import { isTransient } from '../src/utils/http.js';
import { VibeError } from '../src/utils/errors.js';
import { cliEnvironment, resolveOrgId, vercelProvider } from '../src/providers/vercel/index.js';
import { VercelClient } from '../src/providers/vercel/client.js';
import { renderProvider } from '../src/providers/render/index.js';
import { RenderClient } from '../src/providers/render/client.js';
import { saveCredentials } from '../src/credentials/manager.js';
import { setProjectSecret } from '../src/credentials/project-secrets.js';
import { envCommand } from '../src/cli/commands/env.js';
import { logger } from '../src/core/logger.js';
import type { MigrationRunOptions } from '../src/migrations/drizzle.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore } from './helpers.js';
import { SAAS_FILES, fakeVerify, startJourney, type Journey } from './journey-helpers.js';

const dirs: string[] = [];
let journey: Journey | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  logger.setSink(null);
  await journey?.cleanup();
  journey = null;
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('vibe-reliability-');
  dirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// 1. Destructive migrations are confirmed once, not on every deploy
// ---------------------------------------------------------------------------

describe('already-applied migrations', () => {
  const init = { path: 'drizzle/0000_init.sql', sql: 'CREATE TABLE notes (id serial);' };
  const drop = { path: 'drizzle/0001_drop.sql', sql: 'DROP TABLE legacy;' };

  it('only files not applied before are pending', () => {
    const previous = { appliedFiles: [migrationFingerprint(init), migrationFingerprint(drop)] };
    expect(pendingMigrations([init, drop], previous)).toEqual([]);

    const next = { path: 'drizzle/0002_more.sql', sql: 'ALTER TABLE notes DROP COLUMN body;' };
    expect(pendingMigrations([init, drop, next], previous)).toEqual([next]);
  });

  it('treats an edited file as new', () => {
    const previous = { appliedFiles: [migrationFingerprint(drop)] };
    const edited = { ...drop, sql: 'DROP TABLE legacy; DROP TABLE other;' };
    expect(pendingMigrations([edited], previous)).toEqual([edited]);
  });

  it('understands state written before per-file fingerprints existed', async () => {
    const { hashMigrations } = await import('../src/migrations/drizzle.js');
    expect(pendingMigrations([init, drop], { lastAppliedHash: hashMigrations([init, drop]) })).toEqual([]);
    // A different set: ask about everything rather than skip a check.
    expect(pendingMigrations([init, drop], { lastAppliedHash: 'something-else' })).toEqual([init, drop]);
    expect(pendingMigrations([init, drop], undefined)).toEqual([init, drop]);
  });

  it('the engine hands the previous run to the migrator and records what it applied', async () => {
    journey = await startJourney({ files: SAAS_FILES });
    await journey.connect('github', 'vercel', 'neon', 'stripe', 'cloudflare-r2', 'resend');
    const { writeConfigFile } = await import('../src/config/generate.js');
    await writeConfigFile(journey.project, makeConfig({ projectName: 'journey-app' }));

    const seen: Array<MigrationRunOptions['previous']> = [];
    const migrate = async (options: MigrationRunOptions) => {
      seen.push(options.previous);
      return { status: 'applied' as const, hash: 'h1', appliedFiles: ['drizzle/0001_drop.sql:abc'] };
    };
    const run = () =>
      deploy({ projectRoot: journey!.project, target: 'production', dryRun: false, assumeYes: true, force: false, migrate, verify: fakeVerify });

    await run();
    await run();
    expect(seen[0]).toBeUndefined();
    expect(seen[1]?.appliedFiles).toEqual(['drizzle/0001_drop.sql:abc']);
    expect((await readState(journey.project)).migrations?.appliedFiles).toEqual(['drizzle/0001_drop.sql:abc']);
  });

  it('the final check does not warn about a destructive migration that already ran', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { 'drizzle-orm': '1' }, devDependencies: { 'drizzle-kit': '1' } }));
    await writeFile(join(dir, 'drizzle.config.ts'), 'export default {};');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'drizzle'));
    await writeFile(join(dir, 'drizzle', '0001_drop.sql'), drop.sql);
    await writeState(dir, { version: 1, migrations: { appliedFiles: [migrationFingerprint({ path: 'drizzle/0001_drop.sql', sql: drop.sql })] } });

    useIsolatedStore();
    const { runPreflight } = await import('../src/guided/preflight.js');
    const { analyzeProject } = await import('../src/detection/requirements.js');
    const report = await runPreflight(dir, makeConfig({ github: undefined, services: { github: false, database: 'neon', orm: 'drizzle' } }), await analyzeProject(dir), { live: false });
    expect(report.checks.find((check) => check.label === 'Migration safe')?.status).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// 3. Vercel CLI: personal accounts and the token
// ---------------------------------------------------------------------------

describe('Vercel CLI credentials', () => {
  it('passes the token in the environment, and both ids or neither', () => {
    expect(cliEnvironment('tok', 'team_1', 'prj_1')).toEqual({ VERCEL_TOKEN: 'tok', VERCEL_ORG_ID: 'team_1', VERCEL_PROJECT_ID: 'prj_1' });
    expect(cliEnvironment('tok', null, 'prj_1')).toEqual({ VERCEL_TOKEN: 'tok' });
  });

  it('uses the project owner for a personal account', async () => {
    const client = {
      getProject: vi.fn(async () => ({ id: 'prj_1', name: 'app', accountId: 'user_abc' })),
      getUser: vi.fn(async () => ({ id: 'user_fallback', username: 'me' })),
    };
    expect(await resolveOrgId(client, 'prj_1', 'team_1')).toBe('team_1');
    expect(await resolveOrgId(client, 'prj_1', null)).toBe('user_abc');

    client.getProject.mockResolvedValueOnce({ id: 'prj_1', name: 'app' } as never);
    expect(await resolveOrgId(client, 'prj_1', null)).toBe('user_fallback');

    client.getProject.mockRejectedValueOnce(new Error('offline'));
    client.getUser.mockRejectedValueOnce(new Error('offline'));
    expect(await resolveOrgId(client, 'prj_1', null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. Retries see network failures
// ---------------------------------------------------------------------------

describe('isTransient', () => {
  it('retries rate limits, server errors and network failures - not client errors', () => {
    expect(isTransient(new VibeError('Vercel API error (503)', { status: 503 }))).toBe(true);
    expect(isTransient(new VibeError('Vercel API error (429)', { status: 429 }))).toBe(true);
    expect(isTransient(new VibeError('Vercel API error (401)', { status: 401 }))).toBe(false);
    // HttpClient's network failure: the cause is only in `reason`.
    expect(isTransient(new VibeError('Neon request failed', { reason: 'Could not reach https://x: fetch failed' }))).toBe(true);
    expect(isTransient(new VibeError('Neon request failed', { reason: 'Request to https://x timed out.' }))).toBe(true);
    expect(isTransient(new Error('Invalid input'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. A deleted Render service is forgotten
// ---------------------------------------------------------------------------

describe('Render service deleted outside vibe-deploy', () => {
  it('clears the stale id so the next step creates a new service', async () => {
    useIsolatedStore();
    await saveCredentials('render', { apiKey: 'rnd_key_123456789012', ownerId: 'tea_1' } as never);
    vi.spyOn(RenderClient.prototype, 'getService').mockResolvedValue(null);
    vi.spyOn(RenderClient.prototype, 'findServiceByName').mockResolvedValue(null);

    const config = makeConfig({ deployment: { provider: 'none' }, services: { github: true }, database: undefined, payments: undefined, storage: undefined, email: undefined, backend: { render: { runtime: 'docker' } } });
    const context = makeContext(await tempDir(), config, {
      version: 1,
      render: { serviceId: 'srv-gone', url: 'https://gone.onrender.com', ownerId: 'tea_1' },
    });
    context.backendUrl = 'https://gone.onrender.com';

    await renderProvider.provision(context);
    expect(context.state.render).toEqual({ ownerId: 'tea_1' });
    expect(context.backendUrl).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 6. `env` uses the deploy's manifest
// ---------------------------------------------------------------------------

describe('env command', () => {
  async function backendProject(): Promise<string> {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'vibe.config.json'),
      JSON.stringify({
        projectName: 'envapp',
        deployment: { provider: 'none' },
        services: { github: true },
        backend: { render: { runtime: 'docker' } },
        secrets: [{ key: 'ADMIN_TOKEN', app: 'backend' }],
        env: { backend: { CORS_ORIGIN: 'https://example.com' } },
      }),
    );
    return dir;
  }

  it('lists the backend settings and secrets for a backend-only project', async () => {
    useIsolatedStore();
    const dir = await backendProject();
    await setProjectSecret('envapp', 'ADMIN_TOKEN', 'admin-token-value');
    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));

    expect(await envCommand({ cwd: dir, action: 'list', json: true })).toBe(0);
    const output = JSON.parse(lines.join('\n'));
    expect(output.app).toBe('backend');
    expect(output.variables.map((variable: { key: string }) => variable.key).sort()).toEqual(['ADMIN_TOKEN', 'CORS_ORIGIN']);
    expect(lines.join('\n')).not.toContain('admin-token-value');
  });

  it('warns instead of failing when a secret is not set, for list', async () => {
    useIsolatedStore();
    const dir = await backendProject();
    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));
    expect(await envCommand({ cwd: dir, action: 'list', json: true })).toBe(0);
    expect(JSON.parse(lines.join('\n')).warnings.join(' ')).toContain('not set');
  });

  it('refuses to push to a backend that does not exist yet', async () => {
    useIsolatedStore();
    const dir = await backendProject();
    logger.setSink(() => undefined);
    expect(await envCommand({ cwd: dir, action: 'push' })).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 7. Schema defaults that were ignored
// ---------------------------------------------------------------------------

describe('schema defaults', () => {
  it('subscribes the default webhook events when the block is left out', () => {
    const config = parseConfig({ projectName: 'a', services: { payments: 'stripe' }, payments: { stripe: {} } }).config!;
    expect(config.payments?.stripe.webhook.events).toHaveLength(6);
    expect(config.payments?.stripe.webhook.enabled).toBe(true);
  });

  it('leaves migrations out of the plan when they are switched off', () => {
    const off = makeConfig({ migrations: { enabled: false } });
    expect(runsMigrations(off)).toBe(false);
    expect(deploymentSteps(off)).not.toContain('migrations');
    expect(buildSteps(off, false)).not.toContain('Run database migrations');
    expect(runsMigrations(makeConfig())).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Custom domains are applied
// ---------------------------------------------------------------------------

describe('custom domains', () => {
  it('adds only the missing domains, and plans them', async () => {
    useIsolatedStore();
    await saveCredentials('vercel', { method: 'token', token: 'vercel_token_123456789', teamId: null } as never);
    vi.spyOn(VercelClient.prototype, 'getProject').mockResolvedValue({ id: 'prj_1', name: 'test-app' });
    vi.spyOn(VercelClient.prototype, 'linkRepository').mockResolvedValue(undefined);
    vi.spyOn(VercelClient.prototype, 'setWebAnalytics').mockResolvedValue(true);
    vi.spyOn(VercelClient.prototype, 'listDomains').mockResolvedValue([
      { name: 'test-app.vercel.app', verified: true },
      { name: 'www.example.com', verified: true },
    ]);
    const add = vi.spyOn(VercelClient.prototype, 'addDomain').mockImplementation(async (_id, name) => ({ name, verified: false }));
    logger.setSink(() => undefined);

    const config = makeConfig({ deployment: { provider: 'vercel', domains: ['www.example.com', 'example.com'] } });
    const context = makeContext(await tempDir(), config);
    await vercelProvider.provision(context);

    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith('prj_1', 'example.com');
    // The verified custom domain is the production address.
    expect(context.deploymentUrl).toBe('https://www.example.com');

    const titles = (await vercelProvider.plan(context)).map((action) => action.title);
    expect(titles).toContain('Add custom domain example.com (if missing)');
  });
});
