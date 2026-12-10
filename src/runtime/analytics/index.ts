/**
 * vibe-deploy/analytics - one typed trackEvent() for whichever analytics the
 * app loads, plus first-touch campaign attribution.
 *
 *   import { createTracker, posthogAdapter, ga4Adapter } from 'vibe-deploy/analytics';
 *
 *   export const tracker = createTracker({
 *     adapters: [posthogAdapter(), ga4Adapter()],
 *     consent: () => localStorage.getItem('consent') === 'yes',
 *   });
 *   tracker.track('signup_completed', { method: 'email' });
 *
 * Everything runs in the app, talking straight to the providers it loaded.
 * Nothing is sent to vibe-deploy. Adapters never load a provider's script;
 * one whose script is not on the page simply does nothing, so a disabled
 * provider never initialises.
 */

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** The standard funnel, with the properties each event may carry. */
export interface StandardEvents {
  // Acquisition
  page_view: { path?: string };
  landing_page_view: { path?: string };
  referral_visit: { ref?: string };
  // Activation
  signup_started: { method?: string };
  signup_completed: { method?: string };
  onboarding_completed: Record<string, never>;
  first_action_completed: { feature?: string };
  // Engagement
  feature_used: { feature: string };
  content_shared: { channel?: string };
  // Monetization
  pricing_viewed: Record<string, never>;
  upgrade_clicked: { plan?: string };
  checkout_started: { plan?: string };
  payment_succeeded: { plan?: string; value?: number; currency?: string };
  subscription_created: { plan?: string };
  subscription_cancelled: { plan?: string };
  // Retention
  user_returned: { days_since_last?: number };
  subscription_renewed: { plan?: string };
}

export type EventProperties = Record<string, string | number | boolean | undefined>;

export interface AnalyticsAdapter {
  name: string;
  /** False when the provider is not on the page (or not enabled). */
  isReady(): boolean;
  send(event: string, properties: EventProperties): void;
}

// ---------------------------------------------------------------------------
// Adapters - each calls the provider's own documented browser API
// ---------------------------------------------------------------------------

type Win = Record<string, unknown>;
interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
/** Browser globals, typed loosely so this module also loads on a server. */
const browser = globalThis as unknown as {
  window?: Win;
  localStorage?: StorageLike;
  location?: { href?: string };
  document?: { referrer?: string };
};
const win = (): Win | null => browser.window ?? null;

/** PostHog: `posthog.capture(event, properties)`. Expects posthog-js (or the snippet) on the page. */
export function posthogAdapter(enabled = true): AnalyticsAdapter {
  return {
    name: 'posthog',
    isReady: () => enabled && typeof (win()?.posthog as { capture?: unknown } | undefined)?.capture === 'function',
    send: (event, properties) => (win()?.posthog as { capture: (e: string, p: EventProperties) => void }).capture(event, properties),
  };
}

/** Google Analytics 4: `gtag('event', name, params)`. Expects the gtag.js snippet. */
export function ga4Adapter(enabled = true): AnalyticsAdapter {
  return {
    name: 'ga4',
    isReady: () => enabled && typeof win()?.gtag === 'function',
    send: (event, properties) => (win()?.gtag as (...args: unknown[]) => void)('event', event, properties),
  };
}

/** Microsoft Clarity: `clarity('event', name)` - Clarity events carry no properties. */
export function clarityAdapter(enabled = true): AnalyticsAdapter {
  return {
    name: 'clarity',
    isReady: () => enabled && typeof win()?.clarity === 'function',
    send: (event) => (win()?.clarity as (...args: unknown[]) => void)('event', event),
  };
}

/**
 * Vercel Web Analytics custom events. Pass `track` from '@vercel/analytics' -
 * it is not imported here, so apps without the package are unaffected.
 */
export function vercelAdapter(track: (name: string, properties?: EventProperties) => void, enabled = true): AnalyticsAdapter {
  return { name: 'vercel', isReady: () => enabled, send: (event, properties) => track(event, properties) };
}

// ---------------------------------------------------------------------------
// Tracker
// ---------------------------------------------------------------------------

/** Property names that would carry personal data. Such properties are dropped. */
const PII_KEYS = /(e-?mail|phone|name|address|password|passwd|token|secret|ssn|card|iban|birth|dob|ip_?addr)/i;
const EMAIL_VALUE = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/** Removes properties that look like personal information. */
export function scrubProperties(properties: EventProperties = {}): EventProperties {
  const clean: EventProperties = {};
  for (const [key, value] of Object.entries(properties)) {
    if (value === undefined || PII_KEYS.test(key)) continue;
    if (typeof value === 'string' && EMAIL_VALUE.test(value)) continue;
    clean[key] = value;
  }
  return clean;
}

export interface TrackerOptions {
  adapters: AnalyticsAdapter[];
  /** Return false to send nothing (e.g. before the visitor consents). Defaults to always true. */
  consent?: () => boolean;
  /** Identical events within this window are sent once (double clicks, re-renders). Default 1000 ms. */
  dedupeMs?: number;
  /** Adds the stored campaign attribution to every event. Default true. */
  attribution?: boolean;
}

export interface Tracker {
  track<E extends keyof StandardEvents>(event: E, properties?: StandardEvents[E] & EventProperties): void;
  /** For events outside the standard list. */
  trackCustom(event: string, properties?: EventProperties): void;
  /** Sends `event` only the first time per browser (e.g. "first_action_completed") - retried until a provider receives it. */
  trackOnce<E extends keyof StandardEvents>(event: E, properties?: StandardEvents[E] & EventProperties): void;
}

export function createTracker(options: TrackerOptions): Tracker {
  const recent = new Map<string, number>();
  const dedupeWindow = options.dedupeMs ?? 1000;

  /** True when at least one provider received the event. */
  const send = (event: string, properties: EventProperties = {}): boolean => {
    if (options.consent && !options.consent()) return false;
    const props = scrubProperties({ ...(options.attribution === false ? {} : attributionProperties()), ...properties });
    const key = `${event}:${JSON.stringify(props)}`;
    const now = Date.now();
    if ((recent.get(key) ?? -Infinity) > now - dedupeWindow) return false;
    let delivered = false;
    for (const adapter of options.adapters) {
      if (!adapter.isReady()) continue;
      try {
        adapter.send(event, props);
        delivered = true;
      } catch {
        // One provider failing must not break the others, or the app.
      }
    }
    // Only a delivered event counts as recent: one sent before any provider
    // loaded can be tried again straight away.
    if (delivered) recent.set(key, now);
    return delivered;
  };

  return {
    track: (event, properties) => {
      send(event, properties as EventProperties);
    },
    trackCustom: (event, properties) => {
      send(event, properties);
    },
    trackOnce: (event, properties) => {
      const storageKey = `vd_once_${event}`;
      if (readStorage(storageKey)) return;
      // Remembered only once a provider has it: without consent, or before
      // any provider loaded, a later call tries again.
      if (send(event, properties as EventProperties)) writeStorage(storageKey, '1');
    },
  };
}

// ---------------------------------------------------------------------------
// Attribution (UTM, referrer, landing page) - first touch, kept in the browser
// ---------------------------------------------------------------------------

export interface Attribution {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  referrer?: string;
  landing_page?: string;
}

const ATTRIBUTION_KEY = 'vd_attribution';
const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;

function readStorage(key: string): string | null {
  try {
    return browser.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    browser.localStorage?.setItem(key, value);
  } catch {
    // Private mode or storage disabled: attribution is simply not kept.
  }
}

/** Reads UTM parameters, referrer and landing page from a URL. Pure. */
export function parseAttribution(url: string, referrer = ''): Attribution {
  const parsed = new URL(url);
  const result: Attribution = {};
  for (const key of UTM) {
    const value = parsed.searchParams.get(key);
    if (value) result[key] = value.slice(0, 200);
  }
  // Only the referring site, never its full URL (it can carry personal data).
  if (referrer) {
    try {
      const host = new URL(referrer).hostname;
      if (host && host !== parsed.hostname) result.referrer = host;
    } catch {
      // not a URL
    }
  }
  result.landing_page = redactPath(parsed.pathname);
  return result;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

/**
 * Replaces path segments that look like secrets or ids (invite and reset
 * tokens, JWTs, UUIDs, long hex) with "[redacted]", so a landing page such as
 * /invite/9f86d081884c7d659a2feaa0c55ad015 is kept as /invite/[redacted].
 * Readable slugs ("/blog/my-first-post-2024") stay as they are.
 */
export function redactPath(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => {
      if (UUID.test(segment)) return '[redacted]';
      if (segment.length < 16 || SLUG.test(segment)) return segment;
      return /\d/.test(segment) || segment.length >= 32 ? '[redacted]' : segment;
    })
    .join('/');
}

export interface CaptureOptions {
  url?: string;
  referrer?: string;
  /**
   * Return false to keep nothing in the browser yet (e.g. before the visitor
   * consents). The attribution is still returned; call again after consent.
   */
  consent?: () => boolean;
}

/**
 * Records the first visit's campaign data (call once on page load). Later
 * visits keep the first touch. Returns the stored attribution.
 *
 *   captureAttribution();                                   // current page
 *   captureAttribution({ consent: () => hasConsent() });    // only stored with consent
 *   captureAttribution('https://acme.dev/?utm_source=x', document.referrer);
 */
export function captureAttribution(urlOrOptions?: string | CaptureOptions, referrerArg?: string): Attribution {
  const options: CaptureOptions = typeof urlOrOptions === 'object' && urlOrOptions !== null ? urlOrOptions : { url: urlOrOptions, referrer: referrerArg };
  const url = options.url ?? browser.location?.href;
  const referrer = options.referrer ?? browser.document?.referrer ?? '';
  const stored = getAttribution();
  if (stored || !url) return stored ?? {};
  const fresh = parseAttribution(url, referrer);
  if (options.consent && !options.consent()) return fresh;
  writeStorage(ATTRIBUTION_KEY, JSON.stringify(fresh));
  return fresh;
}

export function getAttribution(): Attribution | null {
  const raw = readStorage(ATTRIBUTION_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Attribution;
  } catch {
    return null;
  }
}

function attributionProperties(): EventProperties {
  return { ...(getAttribution() ?? {}) };
}

// ---------------------------------------------------------------------------
// Server-side events (payment_succeeded from a webhook, for example)
// ---------------------------------------------------------------------------

export interface ServerTrackerOptions {
  posthog?: { projectKey: string; host?: string };
  /** GA4 Measurement Protocol needs an API secret: keep it in `secrets`, never in the browser. */
  ga4?: { measurementId: string; apiSecret: string };
  fetch?: typeof fetch;
}

/**
 * Sends events from server code through each provider's documented ingestion
 * API (PostHog /capture, GA4 Measurement Protocol). `distinctId` is your own
 * user id - never an email address.
 */
export function createServerTracker(options: ServerTrackerOptions) {
  const doFetch = options.fetch ?? fetch;
  return async function trackServer<E extends keyof StandardEvents>(
    distinctId: string,
    event: E,
    properties?: StandardEvents[E] & EventProperties,
  ): Promise<void> {
    const props = scrubProperties(properties as EventProperties);
    const requests: Array<Promise<unknown>> = [];
    if (options.posthog) {
      const host = (options.posthog.host ?? 'https://us.i.posthog.com').replace(/\/$/, '');
      requests.push(
        doFetch(`${host}/capture/`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ api_key: options.posthog.projectKey, event, distinct_id: distinctId, properties: props }),
        }),
      );
    }
    if (options.ga4) {
      const url = `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(options.ga4.measurementId)}&api_secret=${encodeURIComponent(options.ga4.apiSecret)}`;
      requests.push(
        doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: distinctId, events: [{ name: event, params: props }] }),
        }),
      );
    }
    await Promise.allSettled(requests);
  };
}
