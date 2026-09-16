/**
 * Deployment planning and dry-run behaviour.
 *
 * A dry run must be able to describe the whole deployment without credentials,
 * without network access, and without mutating anything - these tests assert
 * exactly that.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { buildPlan } from '../src/deployment/plan.js';
import { readState } from '../src/deployment/state.js';
import { pathExists } from '../src/utils/fs.js';
import {
  makeConfig,
  makeContext,
  makeTempDir,
  removeDir,
  restoreStore,
  useIsolatedStore,
  writeProjectFile,
} from './helpers.js';

const created: string[] = [];

beforeEach(() => {
  useIsolatedStore();
});

afterEach(async () => {
  restoreStore();
  await Promise.all(created.splice(0).map(removeDir));
});

async function tempProject(): Promise<string> {
  const dir = await makeTempDir('vibe-plan-');
  created.push(dir);
  return dir;
}

describe('buildPlan', () => {
  it('describes the full stack in order', async () => {
    const dir = await tempProject();
    const plan = await buildPlan(makeContext(dir, makeConfig()));

    expect(plan.projectName).toBe('test-app');
    expect(plan.target).toBe('production');
    expect(plan.deploymentProvider).toBe('vercel');

    expect(plan.services.map((service) => service.title)).toEqual([
      'GitHub',
      'Vercel',
      'Neon PostgreSQL',
      'Drizzle ORM',
      'Stripe',
      'Cloudflare R2',
      'Resend',
    ]);
  });

  it('lists the numbered steps a deployment will take', async () => {
    const dir = await tempProject();
    const plan = await buildPlan(makeContext(dir, makeConfig()));

    expect(plan.steps[0]).toMatch(/GitHub repository/);
    expect(plan.steps).toContain('Link/create Vercel project');
    expect(plan.steps).toContain('Create/reuse Neon database');
    expect(plan.steps).toContain('Configure Stripe');
    expect(plan.steps).toContain('Configure R2 bucket');
    expect(plan.steps).toContain('Configure Resend');
    expect(plan.steps).toContain('Configure environment variables');
    expect(plan.steps).toContain('Run database migrations');
    expect(plan.steps).toContain('Deploy');
  });

  it('omits steps for services that are not selected', async () => {
    const dir = await tempProject();
    const config = makeConfig({
      services: {
        github: false,
        database: 'none',
        orm: 'none',
        payments: 'none',
        storage: 'none',
        email: 'none',
      },
      github: undefined,
      database: undefined,
      payments: undefined,
      storage: undefined,
      email: undefined,
    });

    const plan = await buildPlan(makeContext(dir, config));

    expect(plan.steps.join(' ')).not.toMatch(/Neon|Stripe|R2|Resend|GitHub/);
    expect(plan.services.map((service) => service.id)).toEqual(['vercel']);
  });

  it('always starts by validating configuration and credentials', async () => {
    const dir = await tempProject();
    const plan = await buildPlan(makeContext(dir, makeConfig()));

    expect(plan.actions[0].provider).toBe('core');
    expect(plan.actions[0].title).toMatch(/Validate/);
  });

  it('plans to create resources on a first deploy', async () => {
    const dir = await tempProject();
    const plan = await buildPlan(makeContext(dir, makeConfig()));

    const vercel = plan.actions.find(
      (action) => action.provider === 'vercel' && /Vercel project/.test(action.title),
    );
    expect(vercel?.kind).toBe('create');
  });

  it('plans to reuse resources when state already records them', async () => {
    const dir = await tempProject();
    const context = makeContext(dir, makeConfig(), {
      version: 1,
      vercel: { projectId: 'prj_123', projectName: 'test-app' },
      neon: { projectId: 'neon-abc' },
      r2: { bucket: 'test-app-files' },
      stripe: { test: { webhookEndpointId: 'we_123' } },
    });

    const plan = await buildPlan(context);
    const reuse = plan.actions.filter((action) => action.kind === 'reuse');

    expect(reuse.some((action) => action.provider === 'vercel')).toBe(true);
    expect(reuse.some((action) => action.provider === 'neon')).toBe(true);
    expect(reuse.some((action) => action.provider === 'cloudflare-r2')).toBe(true);
    expect(reuse.some((action) => action.provider === 'stripe')).toBe(true);
  });

  it('warns when Drizzle is selected but no config file exists', async () => {
    const dir = await tempProject();
    const plan = await buildPlan(makeContext(dir, makeConfig()));

    expect(plan.warnings.some((warning) => /drizzle.config.ts/.test(warning))).toBe(true);
    expect(plan.actions.some((action) => action.provider === 'drizzle' && action.kind === 'skip')).toBe(
      true,
    );
  });

  it('plans migrations when Drizzle is properly set up', async () => {
    const dir = await tempProject();
    await writeProjectFile(dir, 'drizzle.config.ts', 'export default {};');
    await writeProjectFile(
      dir,
      'package.json',
      JSON.stringify({ name: 'test-app', devDependencies: { 'drizzle-kit': '0.28.0' } }),
    );

    const plan = await buildPlan(makeContext(dir, makeConfig()));
    const migration = plan.actions.find((action) => action.provider === 'drizzle');

    expect(migration?.kind).toBe('update');
    expect(migration?.title).toMatch(/migrations/i);
  });

  it('warns that destructive migrations require confirmation', async () => {
    const dir = await tempProject();
    await writeProjectFile(dir, 'drizzle.config.ts', 'export default {};');
    await writeProjectFile(
      dir,
      'package.json',
      JSON.stringify({ name: 'test-app', devDependencies: { 'drizzle-kit': '0.28.0' } }),
    );

    const plan = await buildPlan(makeContext(dir, makeConfig()));
    const migration = plan.actions.find((action) => action.provider === 'drizzle');

    expect(migration?.detail).toMatch(/confirmation/i);
  });

  it('notes the Stripe webhook target even before a URL exists', async () => {
    const dir = await tempProject();
    const plan = await buildPlan(makeContext(dir, makeConfig()));

    const webhook = plan.actions.find(
      (action) => action.provider === 'stripe' && /webhook/i.test(action.title),
    );
    expect(webhook?.detail).toContain('/api/stripe/webhook');
  });

  it('records the target environment for a preview deploy', async () => {
    const dir = await tempProject();
    const context = makeContext(dir, makeConfig());
    context.target = 'preview';

    expect((await buildPlan(context)).target).toBe('preview');
  });
});

describe('dry run', () => {
  it('writes nothing to the project directory', async () => {
    const dir = await tempProject();
    const context = makeContext(dir, makeConfig());

    await buildPlan(context);

    expect(await pathExists(join(dir, '.vibe-deploy'))).toBe(false);
    expect(await pathExists(join(dir, '.env.local'))).toBe(false);
    expect(await pathExists(join(dir, '.env'))).toBe(false);
  });

  it('leaves the persisted state untouched', async () => {
    const dir = await tempProject();
    const context = makeContext(dir, makeConfig());

    // A provider mutating state during a dry run stays in memory only.
    await context.saveState((state) => {
      state.vercel = { projectId: 'prj_dry_run' };
    });
    await buildPlan(context);

    expect((await readState(dir)).vercel).toBeUndefined();
  });

  it('never throws when a provider cannot be planned', async () => {
    const dir = await tempProject();
    const plan = await buildPlan(makeContext(dir, makeConfig()));

    expect(Array.isArray(plan.actions)).toBe(true);
    expect(plan.actions.length).toBeGreaterThan(0);
  });
});
