/**
 * Provider extensions for growth: the Resend sending domain and Stripe's
 * live-mode confirmation. The Resend SDK is mocked; no network is used.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const domains = {
  existing: [] as Array<{ id: string; name: string; status: string }>,
  created: [] as string[],
  verified: [] as string[],
  status: 'pending',
};

vi.mock('resend', () => ({
  Resend: class {
    domains = {
      list: async () => ({ data: { data: domains.existing }, error: null }),
      create: async ({ name }: { name: string }) => {
        domains.created.push(name);
        const entry = { id: `dom_${name}`, name, status: 'not_started' };
        domains.existing.push(entry);
        return { data: entry, error: null };
      },
      verify: async (id: string) => {
        domains.verified.push(id);
        return { data: { id }, error: null };
      },
      get: async (id: string) => ({
        data: {
          id,
          name: id.replace('dom_', ''),
          status: domains.status,
          records: [
            { record: 'SPF', type: 'TXT', name: 'send', value: 'v=spf1 include:amazonses.com ~all', status: domains.status === 'verified' ? 'verified' : 'pending' },
            { record: 'DKIM', type: 'TXT', name: 'resend._domainkey', value: 'p=MIGf...', status: 'verified' },
          ],
        },
        error: null,
      }),
    };
  },
}));

const { ensureResendDomain, resendDomainStatus, resendProvider } = await import('../src/providers/resend/index.js');
const { stripeProvider } = await import('../src/providers/stripe/index.js');
const { saveCredentials } = await import('../src/credentials/manager.js');
const ui = await import('../src/core/ui.js');
const { logger } = await import('../src/core/logger.js');
const { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore } = await import('./helpers.js');

const dirs: string[] = [];
afterEach(async () => {
  domains.existing = [];
  domains.created = [];
  domains.verified = [];
  domains.status = 'pending';
  ui.setPromptDriver(null);
  ui.setInteractive(true);
  logger.setSink(null);
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

describe('Resend sending domain', () => {
  it('adds a missing domain once, triggers a check and lists the DNS records still needed', async () => {
    const first = await ensureResendDomain('re_test_key_1234567890abc', 'acme.dev');
    expect(first).toMatchObject({ id: 'dom_acme.dev', status: 'pending', created: true });
    expect(first.records).toEqual([{ type: 'TXT', name: 'send', value: 'v=spf1 include:amazonses.com ~all', status: 'pending' }]);

    const second = await ensureResendDomain('re_test_key_1234567890abc', 'ACME.dev');
    expect(second.created).toBe(false);
    expect(domains.created).toEqual(['acme.dev']);
    expect(domains.verified).toEqual(['dom_acme.dev', 'dom_acme.dev']);
  });

  it('reports the status of a known domain', async () => {
    domains.existing = [{ id: 'dom_1', name: 'acme.dev', status: 'verified' }];
    expect(await resendDomainStatus('re_test_key_1234567890abc', 'acme.dev')).toBe('verified');
    expect(await resendDomainStatus('re_test_key_1234567890abc', 'other.dev')).toBeNull();
  });

  it('records the result in state during a deploy and plans the step', async () => {
    useIsolatedStore();
    await saveCredentials('resend', { apiKey: 're_test_key_1234567890abc', fromEmail: 'hi@acme.dev' });
    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));
    const dir = await makeTempDir('vibe-resend-');
    dirs.push(dir);
    const context = makeContext(dir, makeConfig({ email: { resend: { fromEmail: 'hi@acme.dev', domain: 'acme.dev' } } }));

    const plan = await resendProvider.plan(context);
    expect(plan[0].title).toBe('Add sending domain acme.dev to Resend (if missing)');

    await resendProvider.provision(context);
    expect(context.state.resend).toMatchObject({ domain: 'acme.dev', domainId: 'dom_acme.dev', domainStatus: 'pending', domainVerified: false });
    expect(lines.join('\n')).toContain('TXT  send  v=spf1 include:amazonses.com ~all');

    domains.status = 'verified';
    await resendProvider.provision(context);
    expect(context.state.resend?.domainVerified).toBe(true);
  });
});

describe('Stripe live mode', () => {
  function fakeStripe() {
    const created: string[] = [];
    return {
      created,
      products: {
        retrieve: async () => null,
        search: async () => ({ data: [] }),
        create: async (input: { name: string }) => (created.push(`product:${input.name}`), { id: 'prod_1' }),
      },
      prices: {
        retrieve: async () => null,
        list: async () => ({ data: [] }),
        create: async (input: { unit_amount: number }) => (created.push(`price:${input.unit_amount}`), { id: 'price_1' }),
      },
    };
  }
  const products = [{ key: 'pro', name: 'Pro', prices: [{ amount: 1900, currency: 'usd', interval: 'month' as const }] }];
  const ensure = (context: unknown, stripe: unknown, environment: 'test' | 'live') =>
    (stripeProvider as unknown as { ensureProducts: (...args: unknown[]) => Promise<void> }).ensureProducts(context, stripe, environment, products);

  async function context() {
    const dir = await makeTempDir('vibe-stripe-');
    dirs.push(dir);
    const ctx = makeContext(dir, makeConfig());
    ctx.assumeYes = false;
    return ctx;
  }

  it('asks before creating anything in live mode, and creates nothing when declined', async () => {
    logger.setSink(() => undefined);
    const asked: string[] = [];
    ui.setPromptDriver((request) => (asked.push(request.message), false));
    const stripe = fakeStripe();
    await ensure(await context(), stripe, 'live');
    expect(asked).toEqual(['Create products and prices in Stripe LIVE mode? Customers will pay real money.']);
    expect(stripe.created).toEqual([]);
  });

  it('creates once confirmed, asking only once', async () => {
    logger.setSink(() => undefined);
    let asked = 0;
    ui.setPromptDriver(() => (asked++, true));
    const stripe = fakeStripe();
    await ensure(await context(), stripe, 'live');
    expect(asked).toBe(1);
    expect(stripe.created).toEqual(['product:Pro', 'price:1900']);
  });

  it('never asks in test mode', async () => {
    logger.setSink(() => undefined);
    ui.setPromptDriver(() => {
      throw new Error('should not ask');
    });
    const stripe = fakeStripe();
    await ensure(await context(), stripe, 'test');
    expect(stripe.created).toEqual(['product:Pro', 'price:1900']);
  });
});
