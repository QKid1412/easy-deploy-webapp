/**
 * Regression tests for the deployment fixes from the codebase review.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripTypeSyntax } from '../src/config/load.js';
import { writeConfigFile } from '../src/config/generate.js';
import { parseConfig, validateConsistency } from '../src/config/schema.js';
import { analyzeSql } from '../src/migrations/safety.js';
import { pickProductionDomain } from '../src/providers/vercel/client.js';
import { stripeProvider } from '../src/providers/stripe/index.js';
import { buildManifest } from '../src/deployment/engine.js';
import { saveCredentials, getCredentials } from '../src/credentials/manager.js';
import { logger } from '../src/core/logger.js';
import * as ui from '../src/core/ui.js';
import { registerSecret } from '../src/utils/mask.js';
import { writeSecureText } from '../src/utils/fs.js';
import { readGitState } from '../src/utils/git.js';
import type { EnvVarSpec } from '../src/environment/manifest.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore } from './helpers.js';

const dirs: string[] = [];
afterEach(async () => {
  ui.setPromptDriver(null);
  logger.setSink(null);
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('vibe-review-');
  dirs.push(dir);
  return dir;
}

describe('config files', () => {
  it('strips type annotations from code but never from string values', () => {
    const source = [
      "import { defineConfig } from 'vibe-deploy';",
      'export default defineConfig({',
      '  projectName: "a" as const,',
      '  env: { public: { X: "Billed as Yearly, cancel anytime", Y: "Wow!) ok", Z: \'it\\\'s as Foo\' } }, // as Bar!)',
      '} satisfies Config);',
    ].join('\n');
    const out = stripTypeSyntax(source);
    expect(out).toContain('"Billed as Yearly, cancel anytime"');
    expect(out).toContain('"Wow!) ok"');
    expect(out).toContain("'it\\'s as Foo'");
    expect(out).not.toContain('as const');
    expect(out).not.toContain('satisfies');
  });

  it('writes back to the existing config file in its own format', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'vibe.config.json'), JSON.stringify({ projectName: 'acme' }));
    const path = await writeConfigFile(dir, makeConfig({ projectName: 'acme' }));
    expect(path).toBe(join(dir, 'vibe.config.json'));
    expect(JSON.parse(await readFile(path, 'utf8')).projectName).toBe('acme');
    expect(await readdir(dir)).toEqual(['vibe.config.json']);
  });
});

describe('secure files', () => {
  it('writes atomically, replacing the old file and leaving no temp file behind', async () => {
    const dir = await tempDir();
    const target = join(dir, 'nested', 'secret.json');
    await writeSecureText(target, 'one');
    await writeSecureText(target, 'two');
    expect(await readFile(target, 'utf8')).toBe('two');
    expect(await readdir(join(dir, 'nested'))).toEqual(['secret.json']);
  });
});

describe('JSON output', () => {
  it('is masked like every other line', () => {
    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));
    registerSecret('review-secret-value-123456');
    logger.json({ error: 'rejected key review-secret-value-123456' });
    expect(lines.join('\n')).not.toContain('review-secret-value-123456');
  });
});

describe('git', () => {
  it('knows the branch before the first commit', async () => {
    const dir = await tempDir();
    execFileSync('git', ['init', '-q', '-b', 'master', dir]);
    const state = await readGitState(dir);
    expect(state.hasCommits).toBe(false);
    expect(state.branch).toBe('master');
  });
});

describe('migration safety', () => {
  it('finds destructive statements inside DO blocks and after WITH', () => {
    expect(analyzeSql('DO $$ BEGIN DROP TABLE "users"; END $$;').safe).toBe(false);
    expect(analyzeSql('WITH old AS (SELECT 1) DELETE FROM sessions;').safe).toBe(false);
  });

  it('does not flag a DELETE whose WHERE is on the next line, or text in comments and strings', () => {
    expect(analyzeSql('DELETE FROM sessions\nWHERE expires_at < now();').safe).toBe(true);
    expect(analyzeSql("-- DROP TABLE users\nINSERT INTO notes (body) VALUES ('DROP TABLE users');").safe).toBe(true);
  });
});

describe('Vercel production domain', () => {
  it('skips domains that only redirect or serve a preview branch', () => {
    const domains = [
      { name: 'acme.dev', verified: true, redirect: 'www.acme.dev' },
      { name: 'dev.acme.dev', verified: true, gitBranch: 'develop' },
      { name: 'www.acme.dev', verified: true },
      { name: 'acme.vercel.app', verified: true },
    ];
    expect(pickProductionDomain(domains, 'acme')).toBe('www.acme.dev');
  });
});

describe('which app gets a service', () => {
  const stripeSpec = (key: string): EnvVarSpec => ({ key, value: 'x', targets: ['production'], sensitive: key.includes('SECRET'), source: 'stripe' });
  const config = makeConfig({
    backend: { render: { runtime: 'docker' } },
    payments: { stripe: { environment: 'test', app: 'backend' } },
  });

  it('routes a provider to the app its block names; the publishable key still reaches the website', () => {
    const context = makeContext('/tmp/x', config);
    const specs = [stripeSpec('STRIPE_SECRET_KEY'), stripeSpec('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY')];
    const backend = buildManifest('backend', specs, [], {}, context);
    const web = buildManifest('web', specs, [], {}, context);
    expect(backend.entries().map((entry) => entry.key).sort()).toEqual(['NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY']);
    expect(web.entries().map((entry) => entry.key)).toEqual(['NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY']);
  });

  it('rejects an app that does not exist', () => {
    const parsed = parseConfig({ projectName: 'a', services: { email: 'resend' }, email: { resend: { app: 'backend' } } });
    expect(validateConsistency(parsed.config!).map((issue) => issue.path)).toContain('email.resend.app');
  });
});

describe('Stripe', () => {
  type Endpoint = { id: string; url: string; enabled_events: string[] };
  function fakeStripe(endpoints: Endpoint[]) {
    const calls: string[] = [];
    let next = 1;
    return {
      calls,
      webhookEndpoints: {
        list: () => ({ autoPagingToArray: async () => endpoints }),
        update: async (id: string, params: { url?: string }) => {
          calls.push(`update:${id}:${params.url ?? ''}`);
          return { id };
        },
        del: async (id: string) => {
          calls.push(`del:${id}`);
        },
        create: async (params: { url: string }) => {
          const id = `we_new${next++}`;
          calls.push(`create:${params.url}`);
          return { id, secret: `whsec_${id}_abcdefghijklmnop` };
        },
      },
    };
  }
  const ensureWebhook = (context: unknown, stripe: unknown) =>
    (stripeProvider as unknown as { ensureWebhook: (...args: unknown[]) => Promise<void> }).ensureWebhook(context, stripe, 'test');

  async function setup(stored: { secret?: string; endpointId?: string }) {
    useIsolatedStore();
    logger.setSink(() => undefined);
    await saveCredentials('stripe', {
      defaultEnvironment: 'test',
      test: { secretKey: 'sk_test_review_000000000000000000' },
      webhookSecrets: stored.secret ? { 'test-app:test': stored.secret } : {},
      webhookEndpointIds: stored.endpointId ? { 'test-app:test': stored.endpointId } : {},
    } as never);
    const context = makeContext(await tempDir(), makeConfig());
    context.deploymentUrl = 'https://new.acme.dev';
    return context;
  }

  it('moves its own endpoint to a new address instead of creating another', async () => {
    const context = await setup({ secret: 'whsec_mine', endpointId: 'we_1' });
    const stripe = fakeStripe([{ id: 'we_1', url: 'https://old.vercel.app/api/stripe/webhook', enabled_events: [] }]);
    await ensureWebhook(context, stripe);
    expect(stripe.calls).toEqual(['update:we_1:https://new.acme.dev/api/stripe/webhook']);
    expect(context.state.stripe?.test?.webhookEndpointId).toBe('we_1');
  });

  it('does not reuse a secret that belongs to an endpoint recreated elsewhere', async () => {
    const context = await setup({ secret: 'whsec_stale', endpointId: 'we_gone' });
    ui.setPromptDriver(() => true);
    const stripe = fakeStripe([{ id: 'we_2', url: 'https://new.acme.dev/api/stripe/webhook', enabled_events: [] }]);
    await ensureWebhook(context, stripe);
    expect(stripe.calls).toEqual(['del:we_2', 'create:https://new.acme.dev/api/stripe/webhook']);
    const saved = await getCredentials('stripe');
    expect(saved?.webhookSecrets?.['test-app:test']).toBe('whsec_we_new1_abcdefghijklmnop');
    expect(saved?.webhookEndpointIds?.['test-app:test']).toBe('we_new1');
  });

  it('keeps each created product id even when a later step fails', async () => {
    const context = await setup({});
    const stripe = {
      products: {
        retrieve: async () => null,
        search: async () => ({ data: [] }),
        create: async () => ({ id: 'prod_kept' }),
      },
      prices: {
        retrieve: async () => null,
        list: async () => {
          throw new Error('network down');
        },
        create: async () => ({ id: 'price_x' }),
      },
    };
    const products = [{ key: 'pro', name: 'Pro', prices: [{ amount: 1900, currency: 'usd', interval: 'month' as const }] }];
    await expect(
      (stripeProvider as unknown as { ensureProducts: (...args: unknown[]) => Promise<void> }).ensureProducts(context, stripe, 'test', products),
    ).rejects.toThrow('network down');
    expect(context.state.stripe?.test?.productIds).toEqual({ pro: 'prod_kept' });
  });
});
