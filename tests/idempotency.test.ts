/**
 * Idempotency.
 *
 * Running `vibe-deploy deploy` twice must not create a second Vercel project,
 * Neon database, R2 bucket, Stripe product or webhook. Two mechanisms make
 * that true, and both are tested here:
 *
 *  1. deterministic resource names, so a lookup finds what a previous run made
 *  2. the project state file, which records the ids that were created
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readState, writeState, updateState, priceKey } from '../src/deployment/state.js';
import { pickProductionDomain } from '../src/providers/vercel/client.js';
import { resolveRepositoryTarget } from '../src/providers/github/index.js';
import { webhookSecretKey } from '../src/providers/stripe/index.js';
import { bucketName, neonProjectName, vercelProjectName, repoName } from '../src/utils/slug.js';
import { parseGitHubRemote } from '../src/utils/git.js';
import { makeConfig, makeTempDir, removeDir } from './helpers.js';

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map(removeDir));
});

async function tempProject(): Promise<string> {
  const dir = await makeTempDir('vibe-idem-');
  created.push(dir);
  return dir;
}

describe('deterministic resource names', () => {
  it('derives the same Vercel project name every time', () => {
    expect(vercelProjectName('My App')).toBe(vercelProjectName('My App'));
    expect(vercelProjectName('My App')).toBe('my-app');
  });

  it('derives the same Neon project name every time', () => {
    expect(neonProjectName('My App')).toBe(neonProjectName('My App'));
  });

  it('derives the same bucket name every time', () => {
    expect(bucketName('My App')).toBe(bucketName('My App'));
    expect(bucketName('My App')).toBe('my-app-files');
  });

  it('produces bucket names within the 3-63 character limit', () => {
    const long = bucketName('x'.repeat(200));
    expect(long.length).toBeLessThanOrEqual(63);
    expect(long.length).toBeGreaterThanOrEqual(3);
    expect(long).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
  });

  it('normalises unicode and punctuation consistently', () => {
    expect(vercelProjectName('Café  Déjà-Vu!')).toBe('cafe-deja-vu');
  });

  it('never produces an empty name', () => {
    expect(vercelProjectName('!!!')).toBe('app');
    expect(repoName('***')).toBe('app');
  });

  it('resolves the same GitHub target for the same config', () => {
    const config = makeConfig({ github: { repository: 'acme/widgets' } });

    const first = resolveRepositoryTarget(config, 'fallback-owner');
    const second = resolveRepositoryTarget(config, 'fallback-owner');

    expect(first).toEqual(second);
    expect(first).toEqual({ owner: 'acme', repo: 'widgets' });
  });

  it('falls back to the authenticated user when no owner is configured', () => {
    const config = makeConfig({ github: { repository: undefined } });
    expect(resolveRepositoryTarget(config, 'octocat')).toEqual({
      owner: 'octocat',
      repo: 'test-app',
    });
  });

  it('keys Stripe webhook secrets per project and environment', () => {
    expect(webhookSecretKey('app', 'test')).toBe('app:test');
    expect(webhookSecretKey('app', 'live')).not.toBe(webhookSecretKey('app', 'test'));
    expect(webhookSecretKey('other', 'test')).not.toBe(webhookSecretKey('app', 'test'));
  });

  it('keys Stripe prices by their full shape', () => {
    const monthly = priceKey('pro', 2000, 'usd', 'month');

    expect(priceKey('pro', 2000, 'USD', 'month')).toBe(monthly);
    expect(priceKey('pro', 2000, 'usd', 'year')).not.toBe(monthly);
    expect(priceKey('pro', 3000, 'usd', 'month')).not.toBe(monthly);
    expect(priceKey('pro', 2000, 'usd')).toContain('one_time');
  });
});

describe('project state', () => {
  it('starts empty for a fresh project', async () => {
    const dir = await tempProject();
    expect(await readState(dir)).toEqual({ version: 1 });
  });

  it('persists and reloads resource ids', async () => {
    const dir = await tempProject();

    await writeState(dir, {
      version: 1,
      vercel: { projectId: 'prj_1', projectName: 'test-app' },
      neon: { projectId: 'neon_1' },
    });

    const state = await readState(dir);
    expect(state.vercel?.projectId).toBe('prj_1');
    expect(state.neon?.projectId).toBe('neon_1');
  });

  it('merges updates without discarding other providers', async () => {
    const dir = await tempProject();

    await updateState(dir, (state) => {
      state.vercel = { projectId: 'prj_1' };
    });
    await updateState(dir, (state) => {
      state.neon = { projectId: 'neon_1' };
    });

    const state = await readState(dir);
    expect(state.vercel?.projectId).toBe('prj_1');
    expect(state.neon?.projectId).toBe('neon_1');
  });

  it('keeps ids created before a later step failed', async () => {
    const dir = await tempProject();

    // Simulates: GitHub + Vercel succeed, Neon then throws.
    await updateState(dir, (state) => {
      state.github = { owner: 'acme', repo: 'app', fullName: 'acme/app' };
    });
    await updateState(dir, (state) => {
      state.vercel = { projectId: 'prj_1' };
    });

    const afterFailure = await readState(dir);
    expect(afterFailure.github?.fullName).toBe('acme/app');
    expect(afterFailure.vercel?.projectId).toBe('prj_1');
  });

  it('records which resources vibe-deploy created itself', async () => {
    const dir = await tempProject();

    await updateState(dir, (state) => {
      state.neon = { projectId: 'neon_1', createdByVibeDeploy: true };
      state.r2 = { bucket: 'app-files', createdByVibeDeploy: false };
    });

    const state = await readState(dir);
    expect(state.neon?.createdByVibeDeploy).toBe(true);
    expect(state.r2?.createdByVibeDeploy).toBe(false);
  });

  it('stores no secrets', async () => {
    const dir = await tempProject();

    await writeState(dir, {
      version: 1,
      vercel: { projectId: 'prj_1', productionUrl: 'https://test-app.vercel.app' },
      neon: { projectId: 'neon_1', databaseName: 'neondb', roleName: 'owner' },
      stripe: { test: { webhookEndpointId: 'we_1', productIds: { pro: 'prod_1' } } },
    });

    const raw = JSON.stringify(await readState(dir));
    expect(raw).not.toMatch(/sk_(live|test)_/);
    expect(raw).not.toMatch(/whsec_/);
    expect(raw).not.toMatch(/postgres:\/\//);
  });

  it('tolerates a corrupted state file', async () => {
    const dir = await tempProject();
    const { writeText } = await import('../src/utils/fs.js');
    const { projectStatePath } = await import('../src/core/paths.js');

    await writeText(projectStatePath(dir), 'not json');
    expect(await readState(dir)).toEqual({ version: 1 });
  });

  it('keeps separate Stripe state per environment', async () => {
    const dir = await tempProject();

    await updateState(dir, (state) => {
      state.stripe = {
        test: { webhookEndpointId: 'we_test' },
        live: { webhookEndpointId: 'we_live' },
      };
    });

    const state = await readState(dir);
    expect(state.stripe?.test?.webhookEndpointId).toBe('we_test');
    expect(state.stripe?.live?.webhookEndpointId).toBe('we_live');
  });
});

describe('resource adoption', () => {
  it('parses every GitHub remote form so an existing repo is reused', () => {
    const expected = { owner: 'acme', repo: 'widgets' };

    expect(parseGitHubRemote('https://github.com/acme/widgets.git')).toEqual(expected);
    expect(parseGitHubRemote('git@github.com:acme/widgets.git')).toEqual(expected);
    expect(parseGitHubRemote('https://github.com/acme/widgets')).toEqual(expected);
    expect(parseGitHubRemote('ssh://git@github.com/acme/widgets.git')).toEqual(expected);
  });

  it('ignores non-GitHub remotes rather than guessing', () => {
    expect(parseGitHubRemote('https://gitlab.com/acme/widgets.git')).toBeNull();
    expect(parseGitHubRemote('not a url')).toBeNull();
  });

  it('prefers a verified custom domain over the generated one', () => {
    const domain = pickProductionDomain(
      [
        { name: 'test-app.vercel.app' },
        { name: 'app.example.com', verified: true },
      ],
      'test-app',
    );
    expect(domain).toBe('app.example.com');
  });

  it('picks the shortest vercel.app domain when there is no custom one', () => {
    const domain = pickProductionDomain(
      [
        { name: 'test-app-git-main-acme.vercel.app' },
        { name: 'test-app.vercel.app' },
      ],
      'test-app',
    );
    expect(domain).toBe('test-app.vercel.app');
  });

  it('falls back to the conventional domain when none are listed', () => {
    expect(pickProductionDomain([], 'test-app')).toBe('test-app.vercel.app');
  });

  it('ignores an unverified custom domain', () => {
    const domain = pickProductionDomain(
      [{ name: 'app.example.com', verified: false }, { name: 'test-app.vercel.app' }],
      'test-app',
    );
    expect(domain).toBe('test-app.vercel.app');
  });
});
