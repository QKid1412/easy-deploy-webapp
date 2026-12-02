/**
 * Backend hosting (Render), project secrets, per-app environments and the
 * privacy gate.
 *
 * The engine tests run the REAL deployment engine against small fake hosts
 * that behave like the real ones where it matters: Render only knows its URL
 * once the service exists, and creating it (in pushEnvironment) starts the
 * first deploy.
 */
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseConfig, validateConsistency } from '../src/config/schema.js';
import { saveCredentials } from '../src/credentials/manager.js';
import { getProjectSecrets, listProjectSecretKeys, removeProjectSecret, setProjectSecret } from '../src/credentials/project-secrets.js';
import { deploy, fillPlaceholders } from '../src/deployment/engine.js';
import type { EnvVarSpec } from '../src/environment/manifest.js';
import { findSecrets, scanRepository } from '../src/privacy/scan.js';
import { createServiceBody } from '../src/providers/render/client.js';
import { renderServiceName } from '../src/providers/render/index.js';
import { useProviders, type HostingProvider } from '../src/providers/registry.js';
import type { DeploymentContext, Provider } from '../src/providers/types.js';
import { logger } from '../src/core/logger.js';
import { VibeError } from '../src/utils/errors.js';
import { makeTempDir, removeDir, restoreStore, useIsolatedStore } from './helpers.js';

const WEB_URL = 'https://starry.vercel.app';
const API_URL = 'https://starry-api.onrender.com';

const dirs: string[] = [];
afterEach(async () => {
  useProviders(null);
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

function config(overrides: Record<string, unknown> = {}) {
  const parsed = parseConfig({
    projectName: 'starry',
    deployment: { provider: 'vercel', rootDirectory: 'web' },
    services: { github: true },
    backend: {
      render: {
        rootDirectory: 'api',
        runtime: 'python',
        buildCommand: 'pip install -r requirements.txt',
        startCommand: 'uvicorn app.main:app --host 0.0.0.0 --port $PORT',
        preDeployCommand: 'alembic upgrade head',
        healthCheckPath: '/api/v1/health',
      },
    },
    secrets: [
      { key: 'CLERK_SECRET_KEY', app: 'both' },
      { key: 'OPENAI_API_KEY', app: 'backend', optional: true },
    ],
    env: {
      public: { NEXT_PUBLIC_API_BASE_URL: '{{backend.url}}/api/v1' },
      backend: { CORS_ORIGINS: '{{web.url}}', ENVIRONMENT: 'production' },
    },
    ...overrides,
  });
  if (!parsed.success || !parsed.config) throw new Error(JSON.stringify(parsed.issues));
  return parsed.config;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

describe('backend + secrets config', () => {
  it('accepts a web + API project with secrets and placeholders', () => {
    expect(validateConsistency(config())).toEqual([]);
  });

  it('requires build and start commands for native runtimes, not for Docker', () => {
    const native = parseConfig({ projectName: 'x', backend: { render: { runtime: 'python' } } });
    expect(native.success).toBe(false);
    const docker = parseConfig({
      projectName: 'x',
      deployment: { provider: 'none' },
      backend: { render: { runtime: 'docker', disk: { mountPath: '/app/data' } } },
    });
    expect(docker.success).toBe(true);
    expect(docker.config?.backend?.render.disk).toEqual({ name: 'data', mountPath: '/app/data', sizeGB: 1 });
  });

  it('flags impossible combinations', () => {
    const noHost = config({ deployment: { provider: 'none' }, backend: undefined, secrets: [], env: {} });
    expect(validateConsistency(noHost).map((issue) => issue.path)).toContain('deployment.provider');

    const noGithub = config({ services: { github: false } });
    expect(validateConsistency(noGithub).map((issue) => issue.path)).toContain('services.github');

    const webSecretNoWeb = config({ deployment: { provider: 'none' }, secrets: [{ key: 'A_KEY', app: 'web' }], env: {} });
    expect(validateConsistency(webSecretNoWeb).map((issue) => issue.path)).toContain('secrets.A_KEY');

    const base = config().backend!.render;
    const freeWithPreDeploy = config({ backend: { render: { ...base, plan: 'free' } } });
    expect(validateConsistency(freeWithPreDeploy).map((issue) => issue.path)).toEqual(['backend.render.preDeployCommand']);
    const freeWithDisk = config({ backend: { render: { ...base, plan: 'free', preDeployCommand: undefined, disk: { mountPath: '/data' } } } });
    expect(validateConsistency(freeWithDisk).map((issue) => issue.path)).toEqual(['backend.render.disk']);
    expect(validateConsistency(config())).toEqual([]);

    const badPlaceholder = config({ env: { public: { NEXT_PUBLIC_X: '{{api.url}}' } } });
    expect(validateConsistency(badPlaceholder)[0].message).toMatch(/Unknown placeholder/);
  });

  it('still refuses secret-looking names and values in committed config', () => {
    expect(parseConfig({ projectName: 'x', env: { backend: { OPENAI_API_KEY: 'x' } } }).success).toBe(false);
    expect(parseConfig({ projectName: 'x', env: { backend: { URL: 'postgres://u:pw123456@host/db' } } }).success).toBe(false);
  });
});

describe('placeholders', () => {
  it('fills known URLs without trailing slashes', () => {
    expect(fillPlaceholders('{{backend.url}}/api/v1', { backend: `${API_URL}/` }, 'K')).toBe(`${API_URL}/api/v1`);
  });
  it('explains an address that does not exist yet', () => {
    expect(() => fillPlaceholders('{{backend.url}}', {}, 'K')).toThrow(/not known yet/);
  });
});

describe('Render requests', () => {
  it('builds a native web service body', () => {
    const body = createServiceBody({
      name: 'starry-api', ownerId: 'tea-1', repo: 'https://github.com/a/b', branch: 'main', rootDir: 'api', autoDeploy: false,
      envVars: [{ key: 'A', value: 'b' }], runtime: 'python', plan: 'starter', region: 'oregon', numInstances: 1,
      healthCheckPath: '/api/v1/health', preDeployCommand: 'alembic upgrade head', buildCommand: 'pip install -r requirements.txt', startCommand: 'uvicorn',
    });
    expect(body).toMatchObject({
      type: 'web_service',
      autoDeployTrigger: 'off',
      rootDir: 'api',
      serviceDetails: { runtime: 'python', preDeployCommand: 'alembic upgrade head', envSpecificDetails: { buildCommand: 'pip install -r requirements.txt', startCommand: 'uvicorn' } },
    });
  });

  it('builds a Docker service body with a disk', () => {
    const body = createServiceBody({
      name: 'portfolio', ownerId: 'tea-1', repo: 'https://github.com/a/b', branch: 'main', rootDir: '', autoDeploy: true,
      envVars: [], runtime: 'docker', plan: 'starter', region: 'frankfurt', numInstances: 1,
      dockerCommand: 'uvicorn app.main:app --port $PORT', disk: { name: 'data', mountPath: '/app/backend/data', sizeGB: 1 },
    }) as { autoDeployTrigger: string; serviceDetails: Record<string, unknown> };
    expect(body.autoDeployTrigger).toBe('commit');
    expect(body.serviceDetails.disk).toEqual({ name: 'data', mountPath: '/app/backend/data', sizeGB: 1 });
    expect(body.serviceDetails.envSpecificDetails).toEqual({ dockerCommand: 'uvicorn app.main:app --port $PORT' });
  });

  it('names the service after the project', () => {
    expect(renderServiceName(config())).toBe('starry-api');
    expect(renderServiceName(config({ deployment: { provider: 'none' }, env: {}, secrets: [] }))).toBe('starry');
  });
});

// ---------------------------------------------------------------------------
// Project secrets
// ---------------------------------------------------------------------------

describe('project secrets', () => {
  beforeEach(() => useIsolatedStore());

  it('stores values per project, never in a file, and lists only names', async () => {
    await setProjectSecret('Starry Soul', 'CLERK_SECRET_KEY', 'sk_test_supersecretvalue1');
    await setProjectSecret('Other', 'CLERK_SECRET_KEY', 'other');
    expect(await listProjectSecretKeys('Starry Soul')).toEqual(['CLERK_SECRET_KEY']);
    expect((await getProjectSecrets('Starry Soul')).CLERK_SECRET_KEY).toBe('sk_test_supersecretvalue1');
    expect(await removeProjectSecret('Starry Soul', 'CLERK_SECRET_KEY')).toBe(true);
    expect(await listProjectSecretKeys('Starry Soul')).toEqual([]);
    expect((await getProjectSecrets('Other')).CLERK_SECRET_KEY).toBe('other');
  });

  it('rejects names that are not environment variable names', async () => {
    await expect(setProjectSecret('x', 'bad name', 'v')).rejects.toThrow(/Invalid variable name/);
  });
});

// ---------------------------------------------------------------------------
// Engine: two hosts
// ---------------------------------------------------------------------------

interface World {
  calls: string[];
  env: Record<'web' | 'backend', Record<string, string>>;
  renderExists: boolean;
}

function fakes(world: World): Provider[] {
  const base = (id: 'github' | 'vercel' | 'render', category: Provider['category']) => ({
    id,
    title: id,
    category,
    docsUrl: 'https://example.com',
    summary: id,
    authenticate: async () => undefined,
    validate: async () => ({ ok: true, checks: [], warnings: [] }),
    plan: async () => [],
    configureEnvironment: async (): Promise<EnvVarSpec[]> => [],
  });

  const github: Provider = {
    ...base('github', 'scm'),
    isEnabled: (cfg) => cfg.services.github,
    async provision(context) {
      world.calls.push('github.provision');
      await context.saveState((state) => {
        state.github = { fullName: 'me/starry', owner: 'me', repo: 'starry' };
      });
    },
  };

  const vercel: HostingProvider = {
    ...base('vercel', 'hosting'),
    isEnabled: (cfg) => cfg.deployment.provider === 'vercel',
    async provision(context: DeploymentContext) {
      world.calls.push('vercel.provision');
      context.deploymentUrl = WEB_URL;
      await context.saveState((state) => {
        state.vercel = { projectId: 'prj_1', productionUrl: WEB_URL };
      });
    },
    async pushEnvironment(_context, specs) {
      world.calls.push('vercel.env');
      world.env.web = Object.fromEntries(specs.map((spec) => [spec.key, spec.value]));
      return { pushed: specs.length, unchanged: 0 };
    },
    async deploy() {
      world.calls.push('vercel.deploy');
      return { url: WEB_URL };
    },
  };

  const render: HostingProvider = {
    ...base('render', 'hosting'),
    isEnabled: (cfg) => Boolean(cfg.backend),
    async provision(context: DeploymentContext) {
      world.calls.push('render.provision');
      if (world.renderExists) context.backendUrl = API_URL;
    },
    async pushEnvironment(context, specs) {
      world.calls.push(world.renderExists ? 'render.env' : 'render.create');
      if (!world.renderExists) {
        context.backendUrl = API_URL;
        context.backendDeployId = 'dep-1';
        world.renderExists = true;
        await context.saveState((state) => {
          state.render = { serviceId: 'srv-1', url: API_URL };
        });
      }
      world.env.backend = Object.fromEntries(specs.map((spec) => [spec.key, spec.value]));
      return { pushed: specs.length, unchanged: 0 };
    },
    async deploy() {
      world.calls.push('render.deploy');
      return { url: API_URL };
    },
  };

  return [github, vercel, render];
}

async function project(cfg: unknown): Promise<string> {
  const dir = await makeTempDir('vibe-backend-');
  dirs.push(dir);
  await writeFile(join(dir, 'vibe.config.json'), JSON.stringify(cfg), 'utf8');
  return dir;
}

const VERIFY = async (url: string) => ({ url, reachable: true, status: 200, durationMs: 5, message: 'ok' });

async function connectAll(): Promise<void> {
  for (const id of ['github', 'vercel', 'render'] as const) await saveCredentials(id, { apiKey: 'x' } as never);
}

const RAW = {
  projectName: 'starry',
  deployment: { provider: 'vercel', rootDirectory: 'web' },
  services: { github: true },
  backend: { render: { rootDirectory: 'api', runtime: 'python', buildCommand: 'b', startCommand: 's', healthCheckPath: '/api/v1/health' } },
  secrets: [
    { key: 'CLERK_SECRET_KEY', app: 'both' },
    { key: 'OPENAI_API_KEY', app: 'backend', optional: true },
  ],
  env: {
    public: { NEXT_PUBLIC_API_BASE_URL: '{{backend.url}}/api/v1' },
    backend: { CORS_ORIGINS: '{{web.url}}' },
  },
};

describe('deploying a website and a backend', () => {
  beforeEach(() => useIsolatedStore());

  it('creates the backend with its environment first, then wires the website to it', async () => {
    const world: World = { calls: [], env: { web: {}, backend: {} }, renderExists: false };
    useProviders(fakes(world));
    await connectAll();
    await setProjectSecret('starry', 'CLERK_SECRET_KEY', 'sk_test_clerkSecretValue123');
    const root = await project(RAW);

    const result = await deploy({ projectRoot: root, target: 'production', dryRun: false, assumeYes: true, force: false, verify: VERIFY });

    expect(world.calls).toEqual([
      'github.provision',
      'vercel.provision',
      'render.provision',
      'render.create',
      'vercel.env',
      'render.deploy',
      'vercel.deploy',
    ]);
    expect(world.env.backend).toEqual({ CLERK_SECRET_KEY: 'sk_test_clerkSecretValue123', CORS_ORIGINS: WEB_URL });
    expect(world.env.web).toEqual({ CLERK_SECRET_KEY: 'sk_test_clerkSecretValue123', NEXT_PUBLIC_API_BASE_URL: `${API_URL}/api/v1` });
    expect(result).toMatchObject({ url: WEB_URL, backendUrl: API_URL, healthy: true });
  });

  it('updates an existing backend instead of creating it again', async () => {
    const world: World = { calls: [], env: { web: {}, backend: {} }, renderExists: true };
    useProviders(fakes(world));
    await connectAll();
    await setProjectSecret('starry', 'CLERK_SECRET_KEY', 'sk_test_clerkSecretValue123');
    await setProjectSecret('starry', 'OPENAI_API_KEY', 'sk-openaiTestValue');
    const root = await project(RAW);

    await deploy({ projectRoot: root, target: 'production', dryRun: false, assumeYes: true, force: false, verify: VERIFY });
    expect(world.calls).toContain('render.env');
    expect(world.calls).not.toContain('render.create');
    expect(world.env.backend.OPENAI_API_KEY).toBe('sk-openaiTestValue');
    expect(world.env.web.OPENAI_API_KEY).toBeUndefined();
  });

  it('stops before changing anything when a required secret is missing', async () => {
    const world: World = { calls: [], env: { web: {}, backend: {} }, renderExists: false };
    useProviders(fakes(world));
    await connectAll();
    const root = await project(RAW);

    const error = await deploy({ projectRoot: root, target: 'production', dryRun: false, assumeYes: true, force: false, verify: VERIFY }).catch((e) => e);
    expect(error).toBeInstanceOf(VibeError);
    expect((error as VibeError).fix).toContain('Run: vibe-deploy secrets set CLERK_SECRET_KEY');
    expect(world.calls.some((call) => call.endsWith('.env') || call === 'render.create')).toBe(false);
  });

  it('a dry run names the secrets still to set, and changes nothing', async () => {
    const world: World = { calls: [], env: { web: {}, backend: {} }, renderExists: false };
    useProviders(fakes(world));
    await connectAll();
    const root = await project(RAW);
    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));
    try {
      await deploy({ projectRoot: root, target: 'production', dryRun: true, assumeYes: true, force: false, verify: VERIFY });
    } finally {
      logger.setSink(null);
    }
    const output = lines.join('\n');
    expect(output).toContain('Secrets not set on this machine: CLERK_SECRET_KEY.');
    expect(output).not.toContain('OPENAI_API_KEY');
    expect(world.calls).toEqual([]);
  });

  it('refuses a secret in a browser-visible variable', async () => {
    const world: World = { calls: [], env: { web: {}, backend: {} }, renderExists: true };
    useProviders(fakes(world));
    await connectAll();
    await setProjectSecret('starry', 'NEXT_PUBLIC_LEAKY_TOKEN', 'abcdefghijklmnop');
    const root = await project({ ...RAW, secrets: [{ key: 'NEXT_PUBLIC_LEAKY_TOKEN', app: 'web' }], env: {} });

    await expect(deploy({ projectRoot: root, target: 'production', dryRun: false, assumeYes: true, force: false, verify: VERIFY })).rejects.toThrow(
      /validation failed/,
    );
    // Nothing was pushed anywhere.
    expect(world.calls.filter((call) => call.endsWith('.env') || call === 'render.create')).toEqual([]);
  });

  it('deploys a backend-only app (one container, no website)', async () => {
    const world: World = { calls: [], env: { web: {}, backend: {} }, renderExists: false };
    useProviders(fakes(world));
    await connectAll();
    await setProjectSecret('portfolio', 'ADMIN_API_KEY', 'admin-key-value-123');
    const root = await project({
      projectName: 'portfolio',
      deployment: { provider: 'none' },
      services: { github: true },
      backend: { render: { runtime: 'docker', healthCheckPath: '/api/v1/health', disk: { mountPath: '/app/backend/data' } } },
      secrets: [{ key: 'ADMIN_API_KEY', app: 'backend' }],
      env: { backend: { ADMIN_COOKIE_SECURE: 'true' } },
    });

    const result = await deploy({ projectRoot: root, target: 'production', dryRun: false, assumeYes: true, force: false, verify: VERIFY });
    expect(world.calls).toEqual(['github.provision', 'render.provision', 'render.create', 'render.deploy']);
    expect(world.env.backend).toEqual({ ADMIN_API_KEY: 'admin-key-value-123', ADMIN_COOKIE_SECURE: 'true' });
    expect(result.url).toBe(API_URL);
  });

  it('sends provider settings to the backend when there is no website', async () => {
    const world: World = { calls: [], env: { web: {}, backend: {} }, renderExists: false };
    // Stripe-like: contributes a variable without saying which app it is for.
    const payments: Provider = {
      id: 'stripe',
      title: 'stripe',
      category: 'payments',
      docsUrl: 'https://example.com',
      summary: 'stripe',
      isEnabled: (cfg) => cfg.services.payments === 'stripe',
      authenticate: async () => undefined,
      validate: async () => ({ ok: true, checks: [], warnings: [] }),
      plan: async () => [],
      provision: async () => undefined,
      configureEnvironment: async (): Promise<EnvVarSpec[]> => [
        { key: 'STRIPE_SECRET_KEY', value: 'sk_test_routing', targets: ['production'], sensitive: true, source: 'stripe' },
      ],
    };
    useProviders([...fakes(world), payments]);
    await connectAll();
    await saveCredentials('stripe', { apiKey: 'x' } as never);
    const root = await project({
      projectName: 'pyshop',
      deployment: { provider: 'none' },
      services: { github: true, payments: 'stripe' },
      payments: { stripe: {} },
      backend: { render: { runtime: 'python', buildCommand: 'b', startCommand: 's' } },
    });

    await deploy({ projectRoot: root, target: 'production', dryRun: false, assumeYes: true, force: false, verify: VERIFY });
    expect(world.env.backend.STRIPE_SECRET_KEY).toBe('sk_test_routing');
  });
});

// ---------------------------------------------------------------------------
// Privacy
// ---------------------------------------------------------------------------

describe('privacy scan', () => {
  it('recognises credential shapes and stored values, not ordinary text', () => {
    const hits = findSecrets(
      [
        'DATABASE_URL=postgresql://neondb_owner:Abcdef123456@ep-x.neon.tech/neondb',
        'key = "sk_live_' + 'a'.repeat(24) + '"',
        'token: ghp_' + 'b'.repeat(36),
        'const harmless = "sk_test_fake";',
        'my admin password is hunter2-but-stored',
        'DATABASE_URL=postgresql://USER:PASSWORD@ep-xxxx.neon.tech/neondb',
        'DATABASE_URL=postgres://app:${DB_PASSWORD}@db:5432/app',
      ].join('\n'),
      ['hunter2-but-stored'],
    );
    expect(hits.map((hit) => [hit.line, hit.kind])).toEqual([
      [1, 'database URL with a password'],
      [2, 'Stripe secret key'],
      [3, 'GitHub token'],
      [5, 'a stored project secret'],
    ]);
  });

  function git(cwd: string, ...args: string[]) {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
  }

  async function repo(): Promise<string> {
    const dir = await makeTempDir('vibe-privacy-');
    dirs.push(dir);
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    return dir;
  }

  it('finds secrets in files about to be pushed, private files, and earlier commits', async () => {
    const dir = await repo();
    await writeFile(join(dir, 'config.py'), `DB = "postgres://user:${'p'.repeat(10)}@host/db"\n`, 'utf8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'oops');
    await writeFile(join(dir, 'config.py'), 'DB = os.environ["DATABASE_URL"]\n', 'utf8');
    git(dir, 'commit', '-qam', 'fix');
    await writeFile(join(dir, '.env'), 'X=1\n', 'utf8');
    await writeFile(join(dir, 'notes.md'), 'admin key: correct-horse-battery\n', 'utf8');

    const report = await scanRepository(dir, { knownValues: ['correct-horse-battery'] });
    const summary = report.findings.map((finding) => `${finding.where}:${finding.file}:${finding.kind}`).sort();
    expect(summary).toEqual([
      'history:config.py:database URL with a password',
      'working-tree:.env:a private file that should not be committed',
      'working-tree:notes.md:a stored project secret',
    ]);
  });

  it('respects .gitignore and the allow list', async () => {
    const dir = await repo();
    await writeFile(join(dir, '.gitignore'), '.env\n', 'utf8');
    await writeFile(join(dir, '.env'), 'X=1\n', 'utf8');
    await writeFile(join(dir, 'fixture.test.ts'), `const key = "sk_live_${'c'.repeat(24)}";\n`, 'utf8');
    const report = await scanRepository(dir, { allow: ['*.test.ts'] });
    expect(report.findings).toEqual([]);
  });
});
