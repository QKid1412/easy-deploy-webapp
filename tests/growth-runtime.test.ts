/**
 * vibe-deploy/analytics and vibe-deploy/seo: the helpers apps import.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureAttribution,
  createServerTracker,
  createTracker,
  getAttribution,
  ga4Adapter,
  parseAttribution,
  posthogAdapter,
  scrubProperties,
  type AnalyticsAdapter,
} from '../src/runtime/analytics/index.js';
import { article, breadcrumbList, faqPage, jsonLd, organization, softwareApplication, website } from '../src/runtime/seo/index.js';

const globals = globalThis as unknown as Record<string, unknown>;

/** A Map-backed localStorage for the browser-only paths. */
function memoryStorage() {
  const map = new Map<string, string>();
  return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value) };
}

function recorder(ready = true): AnalyticsAdapter & { sent: Array<[string, Record<string, unknown>]> } {
  const sent: Array<[string, Record<string, unknown>]> = [];
  return { name: 'test', sent, isReady: () => ready, send: (event, properties) => void sent.push([event, properties]) };
}

beforeEach(() => {
  globals.localStorage = memoryStorage();
});
afterEach(() => {
  delete globals.localStorage;
  delete globals.window;
});

describe('trackEvent', () => {
  it('sends to every ready adapter and skips the ones not on the page', () => {
    const ready = recorder();
    const absent = recorder(false);
    createTracker({ adapters: [ready, absent] }).track('signup_completed', { method: 'email' });
    expect(ready.sent).toEqual([['signup_completed', { method: 'email' }]]);
    expect(absent.sent).toEqual([]);
  });

  it('sends nothing without consent', () => {
    const adapter = recorder();
    createTracker({ adapters: [adapter], consent: () => false }).track('pricing_viewed');
    expect(adapter.sent).toEqual([]);
  });

  it('drops personal information from properties', () => {
    expect(scrubProperties({ plan: 'pro', email: 'a@b.co', user_name: 'Ann', note: 'mail me at a@b.co', count: 2 })).toEqual({ plan: 'pro', count: 2 });
  });

  it('does not fire the same event twice in a row, and trackOnce only once per browser', () => {
    const adapter = recorder();
    const tracker = createTracker({ adapters: [adapter], attribution: false });
    tracker.track('upgrade_clicked', { plan: 'pro' });
    tracker.track('upgrade_clicked', { plan: 'pro' });
    tracker.track('upgrade_clicked', { plan: 'team' });
    tracker.trackOnce('first_action_completed', { feature: 'export' });
    createTracker({ adapters: [adapter], attribution: false }).trackOnce('first_action_completed', { feature: 'export' });
    expect(adapter.sent.map(([event, props]) => `${event}:${props.plan ?? props.feature}`)).toEqual([
      'upgrade_clicked:pro',
      'upgrade_clicked:team',
      'first_action_completed:export',
    ]);
  });

  it('keeps working when one provider throws', () => {
    const broken: AnalyticsAdapter = { name: 'broken', isReady: () => true, send: () => { throw new Error('boom'); } };
    const adapter = recorder();
    createTracker({ adapters: [broken, adapter] }).track('feature_used', { feature: 'x' });
    expect(adapter.sent).toHaveLength(1);
  });

  it('calls the providers own browser APIs, and only when they are loaded', () => {
    expect(posthogAdapter().isReady()).toBe(false);
    const capture = vi.fn();
    const gtag = vi.fn();
    globals.window = { posthog: { capture }, gtag };
    createTracker({ adapters: [posthogAdapter(), ga4Adapter(), ga4Adapter(false)], attribution: false }).track('checkout_started', { plan: 'pro' });
    expect(capture).toHaveBeenCalledWith('checkout_started', { plan: 'pro' });
    expect(gtag).toHaveBeenCalledTimes(1);
    expect(gtag).toHaveBeenCalledWith('event', 'checkout_started', { plan: 'pro' });
  });
});

describe('attribution', () => {
  it('reads campaign parameters and only the referring site', () => {
    expect(parseAttribution('https://acme.dev/pricing?utm_source=newsletter&utm_campaign=launch&x=1', 'https://news.ycombinator.com/item?id=1')).toEqual({
      utm_source: 'newsletter',
      utm_campaign: 'launch',
      referrer: 'news.ycombinator.com',
      landing_page: '/pricing',
    });
    expect(parseAttribution('https://acme.dev/', 'https://acme.dev/other').referrer).toBeUndefined();
  });

  it('keeps the first touch and adds it to events', () => {
    captureAttribution('https://acme.dev/?utm_source=ph', '');
    captureAttribution('https://acme.dev/?utm_source=later', '');
    expect(getAttribution()?.utm_source).toBe('ph');
    const adapter = recorder();
    createTracker({ adapters: [adapter] }).track('signup_completed');
    expect(adapter.sent[0][1]).toMatchObject({ utm_source: 'ph', landing_page: '/' });
  });
});

describe('server-side events', () => {
  it('uses the documented PostHog and GA4 ingestion endpoints', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fakeFetch = (async (url: string, init: { body: string }) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response('{}');
    }) as unknown as typeof fetch;
    const track = createServerTracker({
      posthog: { projectKey: 'phc_key' },
      ga4: { measurementId: 'G-ABCDE12345', apiSecret: 'shh' },
      fetch: fakeFetch,
    });
    await track('user_123', 'payment_succeeded', { plan: 'pro', value: 19, currency: 'usd' });
    expect(calls[0]).toEqual({
      url: 'https://us.i.posthog.com/capture/',
      body: { api_key: 'phc_key', event: 'payment_succeeded', distinct_id: 'user_123', properties: { plan: 'pro', value: 19, currency: 'usd' } },
    });
    expect(calls[1].url).toBe('https://www.google-analytics.com/mp/collect?measurement_id=G-ABCDE12345&api_secret=shh');
  });
});

describe('structured data', () => {
  it('builds only from the facts given', () => {
    expect(organization({ name: 'Acme', url: 'https://acme.dev' })).toEqual({ '@context': 'https://schema.org', '@type': 'Organization', name: 'Acme', url: 'https://acme.dev' });
    const app = softwareApplication({ name: 'Acme', applicationCategory: 'BusinessApplication', offers: { price: '19.00', priceCurrency: 'USD' } });
    expect(app.offers).toEqual({ '@type': 'Offer', price: '19.00', priceCurrency: 'USD' });
    expect(JSON.stringify(app)).not.toMatch(/aggregateRating|review/);
    expect(website({ name: 'Acme', url: 'https://acme.dev' })['@type']).toBe('WebSite');
    expect(article({ headline: 'Hi', datePublished: '2026-01-01', author: 'Ann' }).author).toEqual({ '@type': 'Person', name: 'Ann' });
    expect((breadcrumbList([{ name: 'Home', url: 'https://acme.dev' }]).itemListElement as unknown[])[0]).toMatchObject({ position: 1 });
  });

  it('refuses to guess a missing required field', () => {
    expect(() => organization({ name: '', url: 'https://acme.dev' })).toThrow(/"name" is required/);
    expect(() => faqPage([])).toThrow(/at least one question/);
    expect(() => softwareApplication({ name: 'Acme', applicationCategory: '' })).toThrow(/applicationCategory/);
  });

  it('serialises safely for a script tag', () => {
    expect(jsonLd({ name: '</script><script>alert(1)</script>' })).not.toContain('</script>');
  });
});
