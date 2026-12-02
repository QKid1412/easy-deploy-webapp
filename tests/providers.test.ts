/**
 * Provider registry, service selection, and the authentication-validation
 * contract every provider must honour.
 *
 * No test here touches a real API: providers are exercised with an empty
 * credential store, and a mock provider stands in where a network round-trip
 * would otherwise be needed.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  allProviders,
  enabledProviders,
  getProvider,
  hasProvider,
} from '../src/providers/registry.js';
import type {
  DeploymentContext,
  PlannedAction,
  Provider,
  SetupOptions,
  ValidationResult,
} from '../src/providers/types.js';
import type { EnvVarSpec } from '../src/environment/manifest.js';
import type { VibeConfig } from '../src/config/schema.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore } from './helpers.js';

const created: string[] = [];

beforeEach(() => {
  useIsolatedStore();
});

afterEach(async () => {
  restoreStore();
  await Promise.all(created.splice(0).map(removeDir));
});

async function tempProject(): Promise<string> {
  const dir = await makeTempDir('vibe-providers-');
  created.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// Mock provider - the reference implementation of the contract
// ---------------------------------------------------------------------------

class MockProvider implements Provider {
  readonly id = 'resend' as const;
  readonly title = 'Mock';
  readonly category = 'email' as const;
  readonly docsUrl = 'https://example.com';
  readonly summary = 'A provider used only by the test suite.';

  authenticated = false;
  provisioned = 0;
  /** Set to make validate() report failure. */
  shouldFail = false;

  async authenticate(_options: SetupOptions): Promise<void> {
    this.authenticated = true;
  }

  async validate(): Promise<ValidationResult> {
    if (this.shouldFail) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: 'Mock credentials rejected',
        fix: ['Run: vibe-deploy setup'],
      };
    }
    return { ok: true, checks: ['Mock authenticated'], warnings: [], account: 'mock-account' };
  }

  isEnabled(config: VibeConfig): boolean {
    return config.services.email === 'resend';
  }

  async plan(context: DeploymentContext): Promise<PlannedAction[]> {
    return [
      {
        provider: 'resend',
        kind: context.state.resend ? 'reuse' : 'create',
        title: 'Mock action',
      },
    ];
  }

  async provision(context: DeploymentContext): Promise<void> {
    this.provisioned += 1;
    await context.saveState((state) => {
      state.resend = { fromEmail: 'mock@example.com' };
    });
  }

  async configureEnvironment(): Promise<EnvVarSpec[]> {
    return [
      {
        key: 'MOCK_VALUE',
        value: 'ok',
        targets: ['production'],
        sensitive: false,
        source: 'mock',
      },
    ];
  }
}

// ---------------------------------------------------------------------------

describe('registry', () => {
  it('registers every supported provider', () => {
    const ids = allProviders().map((provider) => provider.id);

    expect(ids).toEqual(['github', 'vercel', 'render', 'neon', 'stripe', 'cloudflare-r2', 'resend']);
  });

  it('orders providers so dependencies come first', () => {
    const ids = allProviders().map((provider) => provider.id);

    // GitHub before Vercel (the repo must exist to link it).
    expect(ids.indexOf('github')).toBeLessThan(ids.indexOf('vercel'));
    // Vercel before Stripe (the deployment URL is the webhook target).
    expect(ids.indexOf('vercel')).toBeLessThan(ids.indexOf('stripe'));
    // GitHub before Render (Render builds from the repository).
    expect(ids.indexOf('github')).toBeLessThan(ids.indexOf('render'));
  });

  it('looks providers up by id', () => {
    expect(getProvider('neon').title).toBe('Neon PostgreSQL');
    expect(hasProvider('neon')).toBe(true);
    expect(hasProvider('mysql')).toBe(false);
  });

  it('throws for an unknown id', () => {
    expect(() => getProvider('nope' as never)).toThrow(/Unknown provider/);
  });

  it('gives every provider the metadata the UI needs', () => {
    for (const provider of allProviders()) {
      expect(provider.title.length).toBeGreaterThan(0);
      expect(provider.summary.length).toBeGreaterThan(0);
      expect(provider.docsUrl).toMatch(/^https:\/\//);
      expect(typeof provider.authenticate).toBe('function');
      expect(typeof provider.validate).toBe('function');
      expect(typeof provider.plan).toBe('function');
      expect(typeof provider.provision).toBe('function');
      expect(typeof provider.configureEnvironment).toBe('function');
    }
  });
});

describe('service selection', () => {
  it('enables exactly the providers a config selects', () => {
    const config = makeConfig();
    expect(enabledProviders(config).map((provider) => provider.id)).toEqual([
      'github',
      'vercel',
      'neon',
      'stripe',
      'cloudflare-r2',
      'resend',
    ]);
  });

  it('enables only Vercel for a bare project', () => {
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

    expect(enabledProviders(config).map((provider) => provider.id)).toEqual(['vercel']);
  });

  it('disables a provider when its service is set to none', () => {
    const config = makeConfig({
      services: {
        github: true,
        database: 'neon',
        orm: 'drizzle',
        payments: 'none',
        storage: 'none',
        email: 'none',
      },
      payments: undefined,
      storage: undefined,
      email: undefined,
    });

    const ids = enabledProviders(config).map((provider) => provider.id);
    expect(ids).toContain('neon');
    expect(ids).not.toContain('stripe');
    expect(ids).not.toContain('cloudflare-r2');
    expect(ids).not.toContain('resend');
  });

  it('always keeps Vercel enabled - it is the deployment target', () => {
    const config = makeConfig();
    expect(enabledProviders(config).some((provider) => provider.id === 'vercel')).toBe(true);
  });
});

describe('authentication validation', () => {
  it('reports "not configured" rather than throwing when credentials are absent', async () => {
    for (const provider of allProviders()) {
      const result = await provider.validate();

      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/not configured/i);
      expect(result.fix?.join(' ')).toContain('vibe-deploy setup');
    }
  });

  it('returns a result shape the UI can always render', async () => {
    for (const provider of allProviders()) {
      const result = await provider.validate();

      expect(Array.isArray(result.checks)).toBe(true);
      expect(Array.isArray(result.warnings)).toBe(true);
      expect(typeof result.ok).toBe('boolean');
    }
  });
});

describe('mock provider contract', () => {
  it('reports success with an account label', async () => {
    const mock = new MockProvider();
    const result = await mock.validate();

    expect(result.ok).toBe(true);
    expect(result.account).toBe('mock-account');
  });

  it('reports failure with a fix', async () => {
    const mock = new MockProvider();
    mock.shouldFail = true;

    const result = await mock.validate();
    expect(result.ok).toBe(false);
    expect(result.fix).toContain('Run: vibe-deploy setup');
  });

  it('plans "create" first and "reuse" once state exists', async () => {
    const mock = new MockProvider();
    const dir = await tempProject();
    const context = makeContext(dir, makeConfig());

    expect((await mock.plan(context))[0].kind).toBe('create');

    await mock.provision(context);
    expect((await mock.plan(context))[0].kind).toBe('reuse');
  });

  it('is enabled only when its service is selected', () => {
    const mock = new MockProvider();

    expect(mock.isEnabled(makeConfig())).toBe(true);
    expect(
      mock.isEnabled(
        makeConfig({
          services: {
            github: true,
            database: 'none',
            orm: 'none',
            payments: 'none',
            storage: 'none',
            email: 'none',
          },
          database: undefined,
          payments: undefined,
          storage: undefined,
          email: undefined,
        }),
      ),
    ).toBe(false);
  });
});
