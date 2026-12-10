/**
 * `vibe-deploy ci`: the generated workflow, the read-only credential bundle,
 * the encrypted upload to GitHub, the stale-bundle warning, and what a CI run
 * does differently (no push, no webhook recreation, migrations read from the
 * database).
 *
 * No test reaches a real API: GitHub is a fake Octokit, Stripe a fake client,
 * the database reader a stub, and drizzle-kit is never spawned.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({
  events: [] as string[],
  onGenerate: null as null | (() => Promise<void>),
}));

// drizzle-kit is "run" here; every other command (git) runs for real.
vi.mock('../src/utils/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/exec.js')>();
  return {
    ...actual,
    run: vi.fn(async (command: string, args: string[] = [], options?: Parameters<typeof actual.run>[2]) => {
      const at = args.indexOf('drizzle-kit');
      if (at === -1) return actual.run(command, args, options);
      spawned.events.push(`drizzle-kit ${args[at + 1]}`);
      if (args[at + 1] === 'generate') await spawned.onGenerate?.();
      return { code: 0, stdout: '', stderr: '', ok: true, command: `${command} ${args.join(' ')}` };
    }),
  };
});

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sodium from 'libsodium-wrappers';
import type { Octokit } from '@octokit/rest';
import { EnvironmentBackend, parseCredentialBundle, type CredentialBundle } from '../src/credentials/backends/environment.js';
import { getBackend, isReadOnlyStore, setBackend } from '../src/credentials/store.js';
import { clearCredentialCache, getCredentials, saveCredentials } from '../src/credentials/manager.js';
import { getProjectSecrets, setProjectSecret } from '../src/credentials/project-secrets.js';
import { clearSecretRegistry, mask, registerSecret } from '../src/utils/mask.js';
import { buildCredentialBundle, bundleHash, serializeBundle, warnIfCiBundleStale } from '../src/ci/bundle.js';
import { WORKFLOW_PATH, assertSafeToolSource, isPinned, renderWorkflow } from '../src/ci/workflow.js';
import { sealForGitHub } from '../src/ci/github-secrets.js';
import { detectToolSource } from '../src/ci/tool-source.js';
import { ciCommand } from '../src/cli/commands/ci.js';
import { credentialsCommand } from '../src/cli/commands/credentials.js';
import { doctorCommand } from '../src/cli/commands/doctor.js';
import { secretsCommand } from '../src/cli/commands/secrets.js';
import { allProviders } from '../src/providers/registry.js';
import { findSecrets } from '../src/privacy/scan.js';
import {
  migrationFingerprint,
  pendingFromDatabase,
  readAppliedFromDatabase,
  runMigrations,
  type MigrationRunOptions,
} from '../src/migrations/drizzle.js';
import { stripeProvider } from '../src/providers/stripe/index.js';
import { githubProvider } from '../src/providers/github/index.js';
import { deploy } from '../src/deployment/engine.js';
import { readState, writeState } from '../src/deployment/state.js';
import { logger } from '../src/core/logger.js';
import * as ui from '../src/core/ui.js';
import { VibeError } from '../src/utils/errors.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore, writeProjectFile } from './helpers.js';
import { SAAS_FILES, fakeVerify, startJourney, type Journey } from './journey-helpers.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SECRETS = {
  githubToken: `ghp_${'a'.repeat(36)}`,
  vercelToken: 'vercel_token_abcdefghijklmnop',
  neonKey: `napi_${'b'.repeat(40)}`,
  stripeTest: `sk_test_${'c'.repeat(24)}`,
  stripeLive: `sk_live_${'d'.repeat(24)}`,
  webhook: `whsec_${'e'.repeat(24)}`,
  otherWebhook: `whsec_${'f'.repeat(24)}`,
  renderKey: `rnd_${'g'.repeat(30)}`,
  clerk: 'clerk_secret_value_123456',
  undeclared: 'undeclared_value_123456',
  otherProject: 'other_project_secret_123',
};
const ALL_SECRET_VALUES = Object.values(SECRETS);
const TOOL = `git+https://github.com/kid/vibe-deploy.git#${'a'.repeat(40)}`;

const RAW_CONFIG = {
  projectName: 'test-app',
  deployment: { provider: 'vercel' },
  services: { github: true, database: 'neon', orm: 'none', payments: 'stripe', storage: 'none', email: 'none' },
  github: { repository: 'acme/test-app', defaultBranch: 'main' },
  database: { neon: { region: 'aws-us-east-2' } },
  payments: { stripe: { environment: 'test' } },
  secrets: [{ key: 'CLERK_SECRET_KEY' }],
};
const CONFIG = makeConfig(RAW_CONFIG);

async function storeEverything(): Promise<void> {
  await saveCredentials('github', { method: 'token', token: SECRETS.githubToken, login: 'acme', defaultVisibility: 'private' });
  await saveCredentials('vercel', { method: 'token', token: SECRETS.vercelToken, teamId: null });
  await saveCredentials('neon', { method: 'apiKey', apiKey: SECRETS.neonKey, orgId: null, defaultRegion: 'aws-us-east-2' });
  await saveCredentials('stripe', {
    defaultEnvironment: 'test',
    test: { secretKey: SECRETS.stripeTest, publishableKey: 'pk_test_public' },
    live: { secretKey: SECRETS.stripeLive },
    webhookSecrets: { 'test-app:test': SECRETS.webhook, 'other-app:test': SECRETS.otherWebhook },
    webhookEndpointIds: { 'test-app:test': 'we_1', 'other-app:test': 'we_2' },
  });
  // Connected on this computer, but not used by this project.
  await saveCredentials('render', { apiKey: SECRETS.renderKey, ownerId: 'tea-1' });
  await setProjectSecret('test-app', 'CLERK_SECRET_KEY', SECRETS.clerk);
  await setProjectSecret('test-app', 'UNDECLARED', SECRETS.undeclared);
  await setProjectSecret('other-app', 'CLERK_SECRET_KEY', SECRETS.otherProject);
}

const dirs: string[] = [];
let output: string[] = [];
let journey: Journey | null = null;

beforeEach(() => {
  useIsolatedStore();
  output = [];
  logger.setSink((line) => output.push(line));
  spawned.events.length = 0;
  spawned.onGenerate = null;
});

afterEach(async () => {
  await journey?.cleanup();
  journey = null;
  logger.setSink(null);
  ui.setPromptDriver(null);
  ui.setInteractive(true);
  delete process.env.GITHUB_ACTIONS;
  delete process.env.GITHUB_SHA;
  delete process.env.VIBE_DEPLOY_CREDENTIALS;
  vi.restoreAllMocks();
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function tempDir(prefix = 'vibe-ci-'): Promise<string> {
  const dir = await makeTempDir(prefix);
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
}

/** A project with vibe.config.json, in a git repository whose origin is acme/test-app on GitHub. */
async function project(): Promise<string> {
  const dir = await tempDir();
  await writeProjectFile(dir, 'vibe.config.json', JSON.stringify(RAW_CONFIG));
  git(dir, 'init', '-q');
  git(dir, 'checkout', '-q', '-B', 'main');
  git(dir, 'remote', 'add', 'origin', 'https://github.com/acme/test-app.git');
  return dir;
}

interface FakeGitHub {
  octokit: Octokit;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  keys: { publicKey: Uint8Array; privateKey: Uint8Array };
}

async function fakeGitHub(): Promise<FakeGitHub> {
  await sodium.ready;
  const keys = sodium.crypto_box_keypair();
  const calls: FakeGitHub['calls'] = [];
  const octokit = {
    rest: {
      actions: {
        getRepoPublicKey: async (params: Record<string, unknown>) => {
          calls.push({ method: 'getRepoPublicKey', params });
          return { data: { key_id: 'key-1', key: sodium.to_base64(keys.publicKey, sodium.base64_variants.ORIGINAL) } };
        },
        createOrUpdateRepoSecret: async (params: Record<string, unknown>) => {
          calls.push({ method: 'createOrUpdateRepoSecret', params });
          return { status: 201 };
        },
        deleteRepoSecret: async (params: Record<string, unknown>) => {
          calls.push({ method: 'deleteRepoSecret', params });
          return { status: 204 };
        },
      },
    },
  } as unknown as Octokit;
  return { octokit, calls, keys };
}

function open(github: FakeGitHub, encrypted: string): string {
  const sealed = sodium.from_base64(encrypted, sodium.base64_variants.ORIGINAL);
  return sodium.to_string(sodium.crypto_box_seal_open(sealed, github.keys.publicKey, github.keys.privateKey));
}

const printed = () => output.join('\n');

// ---------------------------------------------------------------------------
// The workflow
// ---------------------------------------------------------------------------

describe('the generated workflow', () => {
  const workflow = renderWorkflow({ branch: 'main', toolSource: TOOL, install: null });

  it('deploys production on pushes to the production branch, one run at a time', () => {
    expect(workflow).toContain('  push:\n    branches: ["main"]\n  workflow_dispatch:');
    expect(workflow).toContain("if: github.ref == 'refs/heads/main'");
    expect(workflow).toContain('concurrency:\n  group: vibe-deploy-production\n  cancel-in-progress: false');
    expect(workflow).toContain('permissions:\n  contents: read');
    expect(workflow).toContain('runs-on: ubuntu-latest');
    expect(workflow).toContain('uses: actions/checkout@v4');
    expect(workflow).toContain('uses: actions/setup-node@v4');
    expect(workflow).toContain('node-version: 22');
    expect(workflow).toContain('run: vibe-deploy deploy --production\n');
    expect(workflow).not.toMatch(/--force|pull_request/);
  });

  it('installs vibe-deploy pinned to one commit', () => {
    expect(workflow).toContain(`run: npm install --global "${TOOL}"`);
    expect(isPinned(TOOL)).toBe(true);
    expect(isPinned('git+https://github.com/kid/vibe-deploy.git#main')).toBe(false);
  });

  it('names the secret but holds no secret value, and passes the privacy scan', () => {
    expect(workflow).toContain('VIBE_DEPLOY_CREDENTIALS: ${{ secrets.VIBE_DEPLOY_CREDENTIALS }}');
    expect(findSecrets(workflow, ALL_SECRET_VALUES)).toEqual([]);
    for (const value of ALL_SECRET_VALUES) expect(workflow).not.toContain(value);
  });

  it('installs the app dependencies when drizzle-kit has to run, in the right folder', () => {
    const pnpm = renderWorkflow({ branch: 'prod', toolSource: TOOL, install: { manager: 'pnpm', directory: 'web', locked: true }, projectDirectory: 'web' });
    expect(pnpm).toContain('run: corepack enable');
    expect(pnpm).toContain('run: pnpm install --frozen-lockfile\n        working-directory: "web"');
    expect(pnpm).toContain('run: vibe-deploy deploy --production\n        working-directory: "web"');
    expect(pnpm).toContain('branches: ["prod"]');
    const npm = renderWorkflow({ branch: 'main', toolSource: TOOL, install: { manager: 'npm', directory: '', locked: true } });
    expect(npm).toContain('run: npm ci\n');
    expect(npm).not.toContain('working-directory');
  });

  it('refuses a tool source with credentials or odd characters', () => {
    expect(() => assertSafeToolSource('git+https://x-access-token:abc123@github.com/kid/vibe-deploy.git#main')).toThrow(/credentials/);
    expect(() => assertSafeToolSource('git+https://github.com/kid/x.git#main"; rm -rf /')).toThrow(/unexpected/);
    expect(() => assertSafeToolSource(TOOL)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// The bundle and the environment backend
// ---------------------------------------------------------------------------

describe('the credential bundle', () => {
  it("contains only this project's providers, environment, webhook and declared secrets", async () => {
    await storeEverything();
    const { bundle, summary, warnings } = await buildCredentialBundle(CONFIG);

    expect(Object.keys(bundle.providers).sort()).toEqual(['github', 'neon', 'stripe', 'vercel']);
    expect(bundle.providers.github).toEqual({ method: 'token', login: 'acme', defaultVisibility: 'private' });
    expect(bundle.providers.stripe).toEqual({
      defaultEnvironment: 'test',
      test: { secretKey: SECRETS.stripeTest, publishableKey: 'pk_test_public' },
      webhookSecrets: { 'test-app:test': SECRETS.webhook },
      webhookEndpointIds: { 'test-app:test': 'we_1' },
    });
    expect(bundle.secrets).toEqual({ CLERK_SECRET_KEY: SECRETS.clerk });
    expect(warnings).toEqual([]);

    const serialized = serializeBundle(bundle);
    for (const value of [SECRETS.githubToken, SECRETS.stripeLive, SECRETS.otherWebhook, SECRETS.renderKey, SECRETS.undeclared, SECRETS.otherProject]) {
      expect(serialized).not.toContain(value);
    }
    // The summary is names only.
    expect(summary.map((line) => line.label)).toEqual(['GitHub', 'Vercel', 'Neon PostgreSQL', 'Stripe', 'Project secrets']);
    for (const value of ALL_SECRET_VALUES) expect(JSON.stringify(summary)).not.toContain(value);
    expect(summary.find((line) => line.label === 'Stripe')?.names).toEqual(['test.secretKey', 'webhookSecrets.test-app:test']);
  });

  it('refuses a Vercel CLI login, which only works on this computer', async () => {
    await storeEverything();
    await saveCredentials('vercel', { method: 'cli', teamId: null });
    await expect(buildCredentialBundle(CONFIG)).rejects.toThrow(/cannot be used from GitHub Actions/);
  });

  it('warns when there is no webhook secret yet: CI never creates the webhook', async () => {
    await storeEverything();
    await saveCredentials('stripe', { defaultEnvironment: 'test', test: { secretKey: SECRETS.stripeTest } });
    const { warnings } = await buildCredentialBundle(CONFIG);
    expect(warnings.join('\n')).toMatch(/Deploy once from this computer.*ci --refresh/);
  });

  it('hashes the same content the same way, whatever the key order', () => {
    const a: CredentialBundle = { version: 1, project: 'p', providers: { neon: { apiKey: 'x', orgId: null } }, secrets: { A: '1', B: '2' } };
    const b: CredentialBundle = { secrets: { B: '2', A: '1' }, providers: { neon: { orgId: null, apiKey: 'x' } }, project: 'p', version: 1 };
    expect(bundleHash(a)).toBe(bundleHash(b));
    expect(bundleHash(a)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('the environment backend', () => {
  async function bundleJson(): Promise<string> {
    await storeEverything();
    return serializeBundle((await buildCredentialBundle(CONFIG)).bundle);
  }

  it('serves the bundle under the keychain keys and masks every secret on load', async () => {
    const raw = await bundleJson();
    clearSecretRegistry();
    setBackend(new EnvironmentBackend(raw));
    clearCredentialCache();

    // Masked before anything reads them.
    expect(mask(`token ${SECRETS.neonKey} and ${SECRETS.clerk}`)).not.toMatch(/napi_b|clerk_secret/);
    expect((await getCredentials('neon'))?.apiKey).toBe(SECRETS.neonKey);
    expect(await getProjectSecrets('test-app')).toEqual({ CLERK_SECRET_KEY: SECRETS.clerk });
    expect(await getCredentials('render')).toBeNull();
    expect(await isReadOnlyStore()).toBe(true);
  });

  it('refuses writes with a clear error', async () => {
    setBackend(new EnvironmentBackend(await bundleJson()));
    clearCredentialCache();
    await expect(saveCredentials('neon', { method: 'apiKey', apiKey: 'napi_new', defaultRegion: 'x' })).rejects.toThrow(/cannot be changed in CI/);
    const error = await setProjectSecret('test-app', 'CLERK_SECRET_KEY', 'new-value-123').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VibeError);
    expect((error as VibeError).fix.join('\n')).toContain('vibe-deploy ci --refresh');
  });

  it('is chosen automatically when VIBE_DEPLOY_CREDENTIALS is set', async () => {
    process.env.VIBE_DEPLOY_CREDENTIALS = await bundleJson();
    const override = process.env.VIBE_DEPLOY_CREDENTIAL_BACKEND;
    delete process.env.VIBE_DEPLOY_CREDENTIAL_BACKEND;
    try {
      setBackend(null);
      expect((await getBackend()).id).toBe('environment');
    } finally {
      if (override !== undefined) process.env.VIBE_DEPLOY_CREDENTIAL_BACKEND = override;
    }
  });

  it('rejects a broken bundle without echoing it', () => {
    const broken = '{"version":1,"project":"x","providers":{"neon":{"apiKey":"napi_leakyleakyleaky"';
    const error = (() => {
      try {
        new EnvironmentBackend(broken);
      } catch (caught) {
        return caught as VibeError;
      }
      return null;
    })();
    expect(error?.message).toMatch(/not a valid credential bundle/);
    expect(`${error?.message} ${error?.reason}`).not.toContain('leaky');
    expect(() => parseCredentialBundle('{"version":1,"project":"x","providers":{"heroku":{}},"secrets":{}}')).toThrow(/not a valid/);
  });

  it('connection checks: GitHub needs no token, and only the bundled services are listed', async () => {
    setBackend(new EnvironmentBackend(await bundleJson()));
    clearCredentialCache();
    expect(await githubProvider.validate()).toMatchObject({ ok: true, account: 'acme' });

    // Every other check would call its API.
    for (const provider of allProviders()) {
      if (provider.id !== 'github') vi.spyOn(provider, 'validate').mockResolvedValue({ ok: true, checks: [], warnings: [] });
    }
    await doctorCommand({ json: true });
    const report = JSON.parse(output.find((line) => line.trimStart().startsWith('{')) ?? '{}') as { results: Array<{ name: string }> };
    const names = report.results.map((result) => result.name);
    expect(names).toContain('GitHub authenticated (acme)');
    expect(names.filter((name) => name.endsWith(' authenticated') && /^(Neon|Vercel|Stripe)/.test(name))).toHaveLength(3);
    expect(names.join('\n')).not.toMatch(/Render not configured|First-time setup/);
  });

  it('commands that change credentials refuse before asking anything', async () => {
    setBackend(new EnvironmentBackend(await bundleJson()));
    clearCredentialCache();
    const prompt = vi.fn();
    ui.setInteractive(true);
    ui.setPromptDriver(prompt);

    await expect(credentialsCommand({ add: ['stripe'] })).rejects.toThrow(/cannot be changed in CI/);
    await expect(credentialsCommand({ removeAll: true, force: true })).rejects.toThrow(/cannot be changed in CI/);
    const dir = await project();
    await expect(secretsCommand({ cwd: dir, action: 'set', key: 'CLERK_SECRET_KEY' })).rejects.toThrow(/cannot be changed in CI/);
    expect(prompt).not.toHaveBeenCalled();
    expect(await getCredentials('stripe')).not.toBeNull();
  });

  it('tells GitHub Actions to hide every secret it registers', () => {
    process.env.GITHUB_ACTIONS = 'true';
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    registerSecret('runner-hidden-value-1');
    registerSecret('runner-hidden-value-1');
    expect(write.mock.calls.map((call) => call[0])).toEqual(['::add-mask::runner-hidden-value-1\n']);
  });
});

// ---------------------------------------------------------------------------
// vibe-deploy ci
// ---------------------------------------------------------------------------

describe('vibe-deploy ci', () => {
  it('uploads the bundle encrypted to the repository key and writes the workflow', async () => {
    await storeEverything();
    const dir = await project();
    const github = await fakeGitHub();

    expect(await ciCommand({ cwd: dir, yes: true, toolSource: TOOL, octokit: github.octokit })).toBe(0);

    const put = github.calls.find((call) => call.method === 'createOrUpdateRepoSecret')?.params;
    expect(put).toMatchObject({ owner: 'acme', repo: 'test-app', secret_name: 'VIBE_DEPLOY_CREDENTIALS', key_id: 'key-1' });
    const encrypted = String(put?.encrypted_value);
    for (const value of ALL_SECRET_VALUES) expect(encrypted).not.toContain(value);
    const uploaded = parseCredentialBundle(open(github, encrypted));
    expect(Object.keys(uploaded.providers).sort()).toEqual(['github', 'neon', 'stripe', 'vercel']);
    expect(uploaded.secrets).toEqual({ CLERK_SECRET_KEY: SECRETS.clerk });

    const workflow = await readFile(join(dir, WORKFLOW_PATH), 'utf8');
    expect(workflow).toContain(TOOL);
    const state = await readState(dir);
    expect(state.ci).toMatchObject({ repository: 'acme/test-app', secretName: 'VIBE_DEPLOY_CREDENTIALS', bundleHash: bundleHash(uploaded) });
    // State and output hold no value.
    for (const value of ALL_SECRET_VALUES) {
      expect(JSON.stringify(state)).not.toContain(value);
      expect(printed()).not.toContain(value);
    }
    expect(printed()).toContain('Neon PostgreSQL');
  });

  it('the sealed box opens with the matching private key only', async () => {
    const github = await fakeGitHub();
    const sealed = await sealForGitHub(sodium.to_base64(github.keys.publicKey, sodium.base64_variants.ORIGINAL), 'hello-secret');
    expect(open(github, sealed)).toBe('hello-secret');
    const other = sodium.crypto_box_keypair();
    expect(() => sodium.crypto_box_seal_open(sodium.from_base64(sealed, sodium.base64_variants.ORIGINAL), other.publicKey, other.privateKey)).toThrow();
  });

  it('needs an explicit yes: a run that cannot ask changes nothing', async () => {
    await storeEverything();
    const dir = await project();
    const github = await fakeGitHub();
    await expect(ciCommand({ cwd: dir, toolSource: TOOL, octokit: github.octokit })).rejects.toThrow(/needs your confirmation/);
    expect(github.calls).toEqual([]);
    expect(await readFile(join(dir, WORKFLOW_PATH), 'utf8').catch(() => null)).toBeNull();
  });

  it('a "no" uploads and writes nothing', async () => {
    await storeEverything();
    const dir = await project();
    const github = await fakeGitHub();
    ui.setPromptDriver(() => false);
    expect(await ciCommand({ cwd: dir, toolSource: TOOL, octokit: github.octokit })).toBe(1);
    expect(github.calls).toEqual([]);
    expect(await readFile(join(dir, WORKFLOW_PATH), 'utf8').catch(() => null)).toBeNull();
  });

  it('--no-secret writes the workflow only', async () => {
    const dir = await project();
    const github = await fakeGitHub();
    expect(await ciCommand({ cwd: dir, secret: false, toolSource: TOOL, octokit: github.octokit })).toBe(0);
    expect(github.calls).toEqual([]);
    expect(await readFile(join(dir, WORKFLOW_PATH), 'utf8')).toContain('vibe-deploy deploy --production');
  });

  it('refuses to overwrite a different workflow file unless --force', async () => {
    const dir = await project();
    await writeProjectFile(dir, WORKFLOW_PATH, 'name: mine\n');
    await expect(ciCommand({ cwd: dir, secret: false, toolSource: TOOL })).rejects.toThrow(/already exists and is different/);
    expect(await readFile(join(dir, WORKFLOW_PATH), 'utf8')).toBe('name: mine\n');

    expect(await ciCommand({ cwd: dir, secret: false, toolSource: TOOL, force: true })).toBe(0);
    const generated = await readFile(join(dir, WORKFLOW_PATH), 'utf8');
    expect(generated).toContain('vibe-deploy deploy --production');

    // The same file with Windows line endings is the same file.
    await writeFile(join(dir, WORKFLOW_PATH), generated.replace(/\n/g, '\r\n'));
    expect(await ciCommand({ cwd: dir, secret: false, toolSource: TOOL })).toBe(0);
    expect(printed()).toContain('is up to date');
  });

  it('--remove deletes the secret and the generated workflow, and forgets the upload', async () => {
    await storeEverything();
    const dir = await project();
    const github = await fakeGitHub();
    await ciCommand({ cwd: dir, yes: true, toolSource: TOOL, octokit: github.octokit });

    expect(await ciCommand({ cwd: dir, yes: true, remove: true, octokit: github.octokit })).toBe(0);
    expect(github.calls.at(-1)).toEqual({ method: 'deleteRepoSecret', params: { owner: 'acme', repo: 'test-app', secret_name: 'VIBE_DEPLOY_CREDENTIALS' } });
    expect(await readFile(join(dir, WORKFLOW_PATH), 'utf8').catch(() => null)).toBeNull();
    expect((await readState(dir)).ci).toBeUndefined();
  });

  it('--remove keeps a workflow file vibe-deploy did not write', async () => {
    const dir = await project();
    const github = await fakeGitHub();
    await writeProjectFile(dir, WORKFLOW_PATH, 'name: mine\n');
    await ciCommand({ cwd: dir, yes: true, remove: true, octokit: github.octokit });
    expect(await readFile(join(dir, WORKFLOW_PATH), 'utf8')).toBe('name: mine\n');
  });

  it('explains a token that cannot manage secrets', async () => {
    await storeEverything();
    const dir = await project();
    const octokit = {
      rest: { actions: { getRepoPublicKey: async () => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 })) } },
    } as unknown as Octokit;
    const error = await ciCommand({ cwd: dir, yes: true, toolSource: TOOL, octokit }).catch((caught: unknown) => caught as VibeError);
    expect((error as VibeError).fix.join('\n')).toMatch(/"repo" scope.*Secrets: Read and write/s);
    expect(await readFile(join(dir, WORKFLOW_PATH), 'utf8').catch(() => null)).toBeNull();
  });

  it('refuses to run with the CI credentials', async () => {
    await storeEverything();
    const raw = serializeBundle((await buildCredentialBundle(CONFIG)).bundle);
    setBackend(new EnvironmentBackend(raw));
    await expect(ciCommand({ cwd: await project(), yes: true, toolSource: TOOL })).rejects.toThrow(/runs on your computer/);
  });
});

describe('the stale-bundle warning', () => {
  it('warns after a local change to a value CI holds a copy of', async () => {
    await storeEverything();
    const { bundle } = await buildCredentialBundle(CONFIG);
    const state = { version: 1 as const, ci: { repository: 'acme/test-app', workflowPath: WORKFLOW_PATH, bundleHash: bundleHash(bundle) } };

    expect(await warnIfCiBundleStale(CONFIG, state)).toBe(false);
    expect(printed()).not.toContain('--refresh');

    // A local deploy recreated the webhook: new signing secret.
    const stripe = await getCredentials('stripe');
    await saveCredentials('stripe', { ...stripe!, webhookSecrets: { 'test-app:test': `whsec_${'z'.repeat(24)}` } });
    expect(await warnIfCiBundleStale(CONFIG, state)).toBe(true);
    expect(printed()).toContain('vibe-deploy ci --refresh');

    // A change CI does not see (another project's secret) is not a reason.
    expect(await warnIfCiBundleStale(CONFIG, { version: 1 })).toBe(false);
  });

  it('is checked at the end of a deploy on this computer', async () => {
    journey = await startJourney({ files: SAAS_FILES });
    await journey.connect('github', 'vercel', 'neon', 'stripe', 'cloudflare-r2', 'resend');
    const { writeConfigFile } = await import('../src/config/generate.js');
    await writeConfigFile(journey.project, makeConfig({ projectName: 'journey-app' }));
    await writeState(journey.project, { version: 1, ci: { repository: 'acme/journey-app', workflowPath: WORKFLOW_PATH, bundleHash: '0000000000000000' } });

    const migrate = async () => ({ status: 'applied' as const, hash: 'h' });
    await deploy({ projectRoot: journey.project, target: 'production', dryRun: false, assumeYes: true, force: false, migrate, verify: fakeVerify });
    expect(journey.output()).toContain('vibe-deploy ci --refresh');
  });
});

// ---------------------------------------------------------------------------
// A CI run
// ---------------------------------------------------------------------------

describe('Stripe with the read-only CI credentials', () => {
  type Endpoint = { id: string; url: string; enabled_events: string[] };
  function fakeStripe(endpoints: Endpoint[]) {
    const calls: string[] = [];
    return {
      calls,
      webhookEndpoints: {
        list: () => ({ autoPagingToArray: async () => endpoints }),
        update: async (id: string) => {
          calls.push(`update:${id}`);
          return { id };
        },
        del: async (id: string) => {
          calls.push(`del:${id}`);
        },
        create: async () => {
          calls.push('create');
          return { id: 'we_new', secret: 'whsec_new_abcdefghijklmnop' };
        },
      },
    };
  }
  const ensureWebhook = (context: unknown, stripe: unknown) =>
    (stripeProvider as unknown as { ensureWebhook: (...args: unknown[]) => Promise<void> }).ensureWebhook(context, stripe, 'test');
  const URL = 'https://test-app.vercel.app/api/stripe/webhook';
  const EVENTS = makeConfig().payments?.stripe.webhook.events ?? [];

  async function ciContext(stripe: Record<string, unknown>) {
    const bundle: CredentialBundle = { version: 1, project: 'test-app', providers: { stripe }, secrets: {} };
    setBackend(new EnvironmentBackend(JSON.stringify(bundle)));
    clearCredentialCache();
    const context = makeContext(await tempDir(), makeConfig());
    context.deploymentUrl = 'https://test-app.vercel.app';
    return context;
  }
  const keys = { defaultEnvironment: 'test', test: { secretKey: SECRETS.stripeTest } };

  it('reuses the endpoint the bundled secret belongs to', async () => {
    const context = await ciContext({ ...keys, webhookSecrets: { 'test-app:test': SECRETS.webhook }, webhookEndpointIds: { 'test-app:test': 'we_1' } });
    const stripe = fakeStripe([{ id: 'we_1', url: URL, enabled_events: EVENTS }]);
    await ensureWebhook(context, stripe);
    expect(stripe.calls).toEqual([]);
    expect(context.state.stripe?.test?.webhookEndpointId).toBe('we_1');
  });

  it('reuses an endpoint found by address without trying to save its id', async () => {
    const context = await ciContext({ ...keys, webhookSecrets: { 'test-app:test': SECRETS.webhook } });
    const stripe = fakeStripe([{ id: 'we_1', url: URL, enabled_events: EVENTS }]);
    await ensureWebhook(context, stripe);
    expect(stripe.calls).toEqual([]);
  });

  it('never recreates an endpoint whose secret it does not have', async () => {
    const context = await ciContext({ ...keys, webhookSecrets: { 'test-app:test': SECRETS.webhook }, webhookEndpointIds: { 'test-app:test': 'we_gone' } });
    const stripe = fakeStripe([{ id: 'we_2', url: URL, enabled_events: [] }]);
    await expect(ensureWebhook(context, stripe)).rejects.toThrow(/does not match the endpoint/);
    expect(stripe.calls).toEqual([]);
  });

  it('never creates one either', async () => {
    const context = await ciContext(keys);
    const stripe = fakeStripe([]);
    const error = await ensureWebhook(context, stripe).catch((caught: unknown) => caught as VibeError);
    expect((error as VibeError).message).toMatch(/does not exist yet/);
    expect((error as VibeError).fix.join('\n')).toContain('vibe-deploy ci --refresh');
    expect(stripe.calls).toEqual([]);
  });
});

describe('GitHub in a GitHub Actions job', () => {
  it('records the repository without a token, a commit or a push', async () => {
    const dir = await project();
    process.env.GITHUB_ACTIONS = 'true';
    process.env.GITHUB_SHA = 'abcdef1234567890';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await writeProjectFile(dir, 'uncommitted.txt', 'not pushed');
    const context = makeContext(dir, CONFIG);
    context.dryRun = false;

    await githubProvider.provision(context);
    expect(context.state.github).toMatchObject({ owner: 'acme', repo: 'test-app', fullName: 'acme/test-app', defaultBranch: 'main' });
    expect(printed()).toMatch(/acme\/test-app at abcdef1 \(already on GitHub, nothing to push\)/);
    expect(git(dir, 'status', '--porcelain')).toContain('uncommitted.txt');
  });

  it('refuses to deploy production from another branch', async () => {
    const dir = await project();
    git(dir, 'checkout', '-q', '-B', 'feature');
    process.env.GITHUB_ACTIONS = 'true';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(githubProvider.provision(makeContext(dir, CONFIG))).rejects.toThrow(/Not on the production branch/);
  });
});

describe('migrations in CI: the database says what is applied', () => {
  const init = { path: 'drizzle/0000_init.sql', sql: 'DROP TABLE legacy;\n' };
  const next = { path: 'drizzle/0001_add.sql', sql: 'ALTER TABLE notes ADD COLUMN title text;\n' };
  const journal = [
    { tag: '0000_init', when: 1000 },
    { tag: '0001_add', when: 2000 },
  ];
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');

  it("follows Drizzle's rule: journal entries after the newest applied one are pending", () => {
    expect(pendingFromDatabase([init, next], { hashes: [sha(init.sql)], lastCreatedAt: 1000 }, journal)).toEqual([next]);
    expect(pendingFromDatabase([init, next], { hashes: [], lastCreatedAt: 2000 }, journal)).toEqual([]);
    expect(pendingFromDatabase([init, next], { hashes: [], lastCreatedAt: null }, journal)).toEqual([init, next]);
    // Not in the journal: Drizzle never runs it.
    expect(pendingFromDatabase([init, next], { hashes: [], lastCreatedAt: null }, [journal[0]])).toEqual([init]);
  });

  it('without a journal, matches hashes whatever the line endings', () => {
    const appliedOnWindows = sha(init.sql.replace(/\n/g, '\r\n'));
    expect(pendingFromDatabase([init, next], { hashes: [appliedOnWindows], lastCreatedAt: 1 }, null)).toEqual([next]);
  });

  async function drizzleProject(): Promise<string> {
    const dir = await tempDir('vibe-ci-drizzle-');
    await writeProjectFile(dir, 'package.json', JSON.stringify({ devDependencies: { 'drizzle-kit': '0.30.0' } }));
    await writeProjectFile(dir, 'drizzle.config.ts', 'export default {};\n');
    await writeProjectFile(dir, init.path, init.sql);
    await writeProjectFile(dir, next.path, next.sql);
    await writeProjectFile(dir, 'drizzle/meta/_journal.json', JSON.stringify({ version: '7', dialect: 'postgresql', entries: journal }));
    return dir;
  }

  const base = {
    config: makeConfig(),
    databaseUrl: 'postgresql://user@db.invalid/neondb',
    dryRun: false,
    assumeYes: true,
    force: false,
  } satisfies Partial<MigrationRunOptions>;

  it('an old destructive migration is not checked again, and only new files are backed up', async () => {
    const projectRoot = await drizzleProject();
    const readApplied = vi.fn(async () => ({ hashes: [sha(init.sql)], lastCreatedAt: 1000 }));
    const beforeApply = vi.fn(async () => undefined);

    const result = await runMigrations({ ...base, projectRoot, readApplied, beforeApply });
    expect(result.status).toBe('applied');
    expect(readApplied).toHaveBeenCalledWith(base.databaseUrl);
    // What the database had is what a restore of the backup puts back.
    expect(beforeApply).toHaveBeenCalledWith(['drizzle/0001_add.sql'], [migrationFingerprint(init)]);
    expect(result.analysis?.destructive).toEqual([]);
  });

  it('when GitHub Actions also deploys, this computer asks the database before its own record', async () => {
    const projectRoot = await drizzleProject();
    // This computer's record predates both files; CI applied them since.
    const previous = { appliedFiles: [] as string[], lastAppliedHash: 'old' };
    const readApplied = vi.fn(async () => ({ hashes: [], lastCreatedAt: 2000 }));
    const beforeApply = vi.fn(async () => undefined);

    await runMigrations({ ...base, projectRoot, previous, readApplied, beforeApply, databaseFirst: true });
    expect(readApplied).toHaveBeenCalledTimes(1);
    expect(beforeApply).not.toHaveBeenCalled();

    // Unreadable database: the record is the answer, and the old DROP is checked again.
    const fallback = await runMigrations({ ...base, projectRoot, previous, readApplied: async () => null, databaseFirst: true });
    expect(fallback.status).toBe('declined');
    expect(printed()).toContain("using this computer's record instead");
  });

  it('nothing pending: no backup', async () => {
    const projectRoot = await drizzleProject();
    const beforeApply = vi.fn(async () => undefined);
    await runMigrations({ ...base, projectRoot, beforeApply, readApplied: async () => ({ hashes: [], lastCreatedAt: 2000 }) });
    expect(beforeApply).not.toHaveBeenCalled();
  });

  it('without the database read every file looks new, and the old DROP stops a run that cannot ask', async () => {
    const projectRoot = await drizzleProject();
    expect((await runMigrations({ ...base, projectRoot })).status).toBe('declined');
    expect((await runMigrations({ ...base, projectRoot, readApplied: async () => null })).status).toBe('declined');
    expect(printed()).toContain('Could not read which migrations the database already has');
  });

  it("state's record wins: the database is only asked when there is none", async () => {
    const projectRoot = await drizzleProject();
    const readApplied = vi.fn(async () => null);
    const first = await runMigrations({ ...base, projectRoot, readApplied: async () => ({ hashes: [], lastCreatedAt: 2000 }) });
    await runMigrations({ ...base, projectRoot, readApplied, previous: { appliedFiles: first.appliedFiles } });
    expect(readApplied).not.toHaveBeenCalled();
  });

  it('a destructive migration that is new still stops a CI run', async () => {
    const projectRoot = await drizzleProject();
    const result = await runMigrations({ ...base, projectRoot, readApplied: async () => ({ hashes: [], lastCreatedAt: null }) });
    expect(result.status).toBe('declined');
  });

  it('stops when drizzle-kit generate makes a new file on the runner', async () => {
    const projectRoot = await drizzleProject();
    process.env.GITHUB_ACTIONS = 'true';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    spawned.onGenerate = async () => {
      await writeProjectFile(projectRoot, 'drizzle/0002_uncommitted.sql', 'ALTER TABLE notes ADD COLUMN body text;\n');
    };
    await expect(runMigrations({ ...base, projectRoot, readApplied: async () => ({ hashes: [], lastCreatedAt: 2000 }) })).rejects.toThrow(
      /no committed migration/,
    );
    expect(spawned.events).toEqual(['drizzle-kit generate']);
  });

  it('the engine asks the database only inside GitHub Actions', async () => {
    journey = await startJourney({ files: SAAS_FILES });
    await journey.connect('github', 'vercel', 'neon', 'stripe', 'cloudflare-r2', 'resend');
    const { writeConfigFile } = await import('../src/config/generate.js');
    await writeConfigFile(journey.project, makeConfig({ projectName: 'journey-app' }));

    const readers: Array<MigrationRunOptions['readApplied']> = [];
    const first: Array<boolean | undefined> = [];
    const migrate = async (options: MigrationRunOptions) => {
      readers.push(options.readApplied);
      first.push(options.databaseFirst);
      return { status: 'skipped' as const };
    };
    const run = () => deploy({ projectRoot: journey!.project, target: 'production', dryRun: false, assumeYes: true, force: false, migrate, verify: fakeVerify });

    await run();
    process.env.GITHUB_ACTIONS = 'true';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await run();
    expect(readers).toEqual([undefined, readAppliedFromDatabase]);
    expect(first).toEqual([false, false]);

    // Back on the computer, once CI deploys too: the database first, the record as fallback.
    delete process.env.GITHUB_ACTIONS;
    const state = await readState(journey.project);
    await writeState(journey.project, {
      ...state,
      ci: { repository: 'acme/journey-app', workflowPath: WORKFLOW_PATH, secretName: 'VIBE_DEPLOY_CREDENTIALS' },
    });
    await run();
    expect(readers[2]).toBe(readAppliedFromDatabase);
    expect(first[2]).toBe(true);
  });
});

describe('where GitHub Actions installs vibe-deploy from', () => {
  it("is this checkout's GitHub repository at its current commit", async () => {
    const dir = await tempDir('vibe-ci-tool-');
    await writeProjectFile(dir, 'package.json', JSON.stringify({ name: 'vibe-deploy' }));
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');
    git(dir, 'remote', 'add', 'origin', 'git@github.com:kid/vibe-deploy.git');
    const sha = git(dir, 'rev-parse', 'HEAD');

    const source = await detectToolSource(dir);
    expect(source?.spec).toBe(`git+https://github.com/kid/vibe-deploy.git#${sha}`);
    expect(source?.warnings.join('\n')).toMatch(/not on its remote yet/);
  });

  it('is unknown for a folder that is not a vibe-deploy checkout', async () => {
    const dir = await tempDir('vibe-ci-tool-');
    await writeProjectFile(dir, 'package.json', JSON.stringify({ name: 'something-else' }));
    expect(await detectToolSource(dir)).toBeNull();
  });
});
