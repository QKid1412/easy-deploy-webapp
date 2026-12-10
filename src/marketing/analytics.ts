/**
 * Analytics & conversion tracking: which providers the code uses, which are
 * configured, and the public settings a deploy gives the website.
 *
 * Detection and configuration are separate on purpose: finding GA4 in the
 * code does not mean the project wants it switched on. A provider is only
 * configured by `vibe-deploy analytics-check` (or by editing
 * `marketing.analytics`), and only configured providers get env vars.
 */
import type { VibeConfig } from '../config/schema.js';
import type { EnvVarSpec } from '../environment/manifest.js';
import type { ProjectFiles } from './project-files.js';
import type { MarketingCheck, WebFramework } from './types.js';

export type AnalyticsProvider = 'vercel' | 'posthog' | 'ga4' | 'clarity';
export type ConfigurableProvider = Exclude<AnalyticsProvider, 'vercel'>;

export interface ProviderInfo {
  id: ConfigurableProvider;
  name: string;
  /** Plain-English purpose. */
  what: string;
  /** Official page where the id is created or shown. */
  setupUrl: string;
  /** The provider's own instructions for loading it in an app. */
  installUrl: string;
  /** Where to find the value, click by click. */
  steps: string[];
  /** The value the user pastes, e.g. "Measurement ID". */
  valueName: string;
  example: string;
  pattern: RegExp;
  /** Packages and code markers that mean the app already loads it. */
  packages: string[];
  marker: RegExp;
}

export const ANALYTICS_PROVIDERS: Record<ConfigurableProvider, ProviderInfo> = {
  posthog: {
    id: 'posthog',
    name: 'PostHog',
    what: 'product analytics: which features people use, funnels, session replays',
    setupUrl: 'https://app.posthog.com/project/settings',
    installUrl: 'https://posthog.com/docs/libraries/js',
    steps: [
      'Sign up or sign in at posthog.com (US or EU cloud).',
      'Open Project settings.',
      'Copy the "Project API key" - it starts with phc_.',
    ],
    valueName: 'project API key',
    example: 'phc_AbC123...',
    pattern: /^phc_[A-Za-z0-9]{20,}$/,
    packages: ['posthog-js', 'posthog-node', 'posthog-react-native'],
    marker: /posthog\.init\(|PostHogProvider|i\.posthog\.com|POSTHOG_(KEY|PROJECT|API_KEY|TOKEN)/,
  },
  ga4: {
    id: 'ga4',
    name: 'Google Analytics 4',
    what: 'traffic and acquisition: where visitors come from',
    setupUrl: 'https://analytics.google.com/analytics/web/#/a/admin',
    installUrl: 'https://developers.google.com/tag-platform/gtagjs/install',
    steps: [
      'Sign in at analytics.google.com and create a property (Admin -> Create).',
      'Add a Web data stream for your site address.',
      'Copy the stream\'s "Measurement ID" - it starts with G-.',
    ],
    valueName: 'Measurement ID',
    example: 'G-ABC123XYZ9',
    pattern: /^G-[A-Z0-9]{4,}$/,
    // Not @next/third-parties: it also embeds YouTube, Maps and GTM. Its GA4
    // component is caught by the <GoogleAnalytics marker instead.
    packages: ['react-ga4', 'vue-gtag', 'nuxt-gtag'],
    marker: /googletagmanager\.com\/gtag|gtag\(\s*['"]config|<GoogleAnalytics|ReactGA\.initialize|GA_MEASUREMENT_ID|GA4_ID|GOOGLE_ANALYTICS/,
  },
  clarity: {
    id: 'clarity',
    name: 'Microsoft Clarity',
    what: 'heatmaps and session recordings: how people move through pages',
    setupUrl: 'https://clarity.microsoft.com/projects',
    installUrl: 'https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-setup',
    steps: [
      'Sign in at clarity.microsoft.com and create a project for your site.',
      'Open Settings -> Setup.',
      'Copy the "Project ID" (short, lower-case letters and digits).',
    ],
    valueName: 'project ID',
    example: 'k2x9abcd1e',
    pattern: /^[a-z0-9]{6,}$/,
    packages: ['@microsoft/clarity', 'react-microsoft-clarity'],
    marker: /clarity\.ms\/tag|Clarity\.init\(|clarity\(\s*['"]|CLARITY_(PROJECT_)?ID/,
  },
};

/** Browser-visible env var prefix for each framework. */
export function publicPrefix(framework: WebFramework): string {
  switch (framework) {
    case 'next-app':
    case 'next-pages':
      return 'NEXT_PUBLIC_';
    case 'vite':
    case 'remix': // Remix (Vite) and React Router 7 expose VITE_ variables to the browser
      return 'VITE_';
    case 'cra':
      return 'REACT_APP_';
    case 'astro':
    case 'sveltekit':
      return 'PUBLIC_';
    case 'nuxt':
      return 'NUXT_PUBLIC_';
    default:
      return 'NEXT_PUBLIC_';
  }
}

/** The env var names a configured provider is published under. */
export function envNames(provider: ConfigurableProvider, prefix: string): string[] {
  switch (provider) {
    case 'posthog':
      return [`${prefix}POSTHOG_KEY`, `${prefix}POSTHOG_HOST`];
    case 'ga4':
      return [`${prefix}GA_MEASUREMENT_ID`];
    case 'clarity':
      return [`${prefix}CLARITY_PROJECT_ID`];
  }
}

/** Names the app's code already reads for this provider, which win over ours. */
export async function namesInCode(files: ProjectFiles, provider: ConfigurableProvider): Promise<string[]> {
  const pattern =
    provider === 'posthog'
      ? /\b([A-Z_]*POSTHOG_(?:KEY|PROJECT_KEY|API_KEY|TOKEN|HOST|API_HOST))\b/g
      : provider === 'ga4'
        ? /\b([A-Z_]*(?:GA_MEASUREMENT_ID|GA4_ID|GA_ID|GOOGLE_ANALYTICS_ID|GTAG_ID))\b/g
        : /\b([A-Z_]*CLARITY_(?:PROJECT_)?ID)\b/g;
  const names = new Set<string>();
  for (const path of await files.grep(new RegExp(pattern.source), /\.(tsx?|jsx?|mjs|vue|svelte|astro)$/)) {
    for (const match of ((await files.read(path)) ?? '').matchAll(pattern)) names.add(match[1]);
  }
  return [...names].sort();
}

/**
 * Public settings for the configured analytics providers, routed to the
 * website. Values are public ids, never secrets.
 */
export async function analyticsEnvSpecs(config: VibeConfig, files: ProjectFiles | null, framework: WebFramework): Promise<EnvVarSpec[]> {
  const analytics = config.marketing?.analytics;
  if (!analytics || config.deployment.provider === 'none') return [];
  const prefix = publicPrefix(framework);
  const specs: EnvVarSpec[] = [];
  const add = (key: string, value: string, description: string) =>
    specs.push({ key, value, targets: ['production', 'preview', 'development'], sensitive: false, source: 'marketing', app: 'web', description });

  const pick = async (provider: ConfigurableProvider, fallback: string, kind: RegExp) => {
    const used = files ? (await namesInCode(files, provider)).filter((name) => kind.test(name)) : [];
    return used.length > 0 ? used : [fallback];
  };

  if (analytics.posthog) {
    const [keyName, hostName] = envNames('posthog', prefix);
    for (const name of await pick('posthog', keyName, /KEY|TOKEN/)) add(name, analytics.posthog.projectKey, 'PostHog project API key (public).');
    for (const name of await pick('posthog', hostName, /HOST/)) add(name, analytics.posthog.host, 'PostHog API host.');
  }
  if (analytics.ga4) {
    for (const name of await pick('ga4', envNames('ga4', prefix)[0], /ID/)) add(name, analytics.ga4.measurementId, 'Google Analytics 4 Measurement ID (public).');
  }
  if (analytics.clarity) {
    for (const name of await pick('clarity', envNames('clarity', prefix)[0], /ID/)) add(name, analytics.clarity.projectId, 'Microsoft Clarity project ID (public).');
  }
  if (config.marketing?.siteUrl) {
    add(`${prefix}SITE_URL`, config.marketing.siteUrl.replace(/\/$/, ''), 'Canonical production address (marketing.siteUrl).');
  }
  return specs;
}

export interface AnalyticsDetection {
  inCode: Record<AnalyticsProvider, string | null>;
  events: string | null;
  attribution: string | null;
  consent: string | null;
}

export async function detectAnalytics(files: ProjectFiles): Promise<AnalyticsDetection> {
  const inCode = {} as Record<AnalyticsProvider, string | null>;
  inCode.vercel = files.hasDependency('@vercel/analytics') ?? (await files.find(/@vercel\/analytics|\/_vercel\/insights/));
  for (const provider of Object.values(ANALYTICS_PROVIDERS)) {
    inCode[provider.id] = files.hasDependency(...provider.packages) ?? (await files.find(provider.marker));
  }
  return {
    inCode,
    events: await files.find(/posthog\.capture\(|gtag\(\s*['"]event['"]|\btrack\(\s*['"]|trackEvent\(|clarity\(\s*['"]event['"]|vibe-deploy\/analytics/),
    attribution: await files.find(/utm_(source|medium|campaign)|captureAttribution\(/),
    consent: files.hasDependency('vanilla-cookieconsent', 'react-cookie-consent', 'cookieconsent', '@cookie-consent/core', 'klaro', 'tarteaucitronjs')
      ?? (await files.find(/gtag\(\s*['"]consent['"]|opt_out_capturing|cookie[-_ ]?consent|consentGiven|hasConsent/i)),
  };
}

/**
 * The Analytics checks. `vercelWired` comes from the Vercel Analytics
 * inspection; `hasWebsite` from the readiness run (without it, a project with
 * no config is assumed to be a website).
 */
export function analyticsChecks(config: VibeConfig | null, detection: AnalyticsDetection, vercelWired: boolean, hasWebsite?: boolean): MarketingCheck[] {
  const checks: MarketingCheck[] = [];
  const website = hasWebsite ?? (!config || config.deployment.provider === 'vercel');

  if (website) {
    const on = config?.deployment.analytics ?? true;
    checks.push({
      id: 'analytics.vercel',
      area: 'analytics',
      label: 'Vercel Analytics',
      status: on ? (vercelWired ? 'ok' : 'warn') : 'optional',
      advice: !on
        ? 'Switched off (deployment.analytics: false).'
        : vercelWired
          ? undefined
          : 'Analytics is on, but the app does not load @vercel/analytics, so no visits are counted.',
      fix: on && !vercelWired ? 'analytics.vercel' : undefined,
      weight: 2,
    });
  }

  const configured = config?.marketing?.analytics ?? {};
  for (const provider of Object.values(ANALYTICS_PROVIDERS)) {
    const code = detection.inCode[provider.id];
    const value = configured[provider.id];
    let status: MarketingCheck['status'];
    let advice: string | undefined;
    if (code && value) {
      status = 'ok';
    } else if (code) {
      status = 'warn';
      advice = `Your code uses ${provider.name}, but no ${provider.valueName} is configured. Run: vibe-deploy analytics-check`;
    } else if (value) {
      status = 'warn';
      advice = `${provider.name} is configured, but the app does not load it yet. Add it with ${provider.name}'s own instructions: ${provider.installUrl}`;
    } else {
      status = 'optional';
      advice = `Optional - ${provider.what}.`;
    }
    checks.push({
      id: `analytics.${provider.id}`,
      area: 'analytics',
      label: provider.name,
      status,
      advice,
      technical: [code ? `code: ${code}` : null, value ? `configured` : null].filter(Boolean).join('; ') || undefined,
      weight: status === 'optional' ? 0 : 2,
    });
  }

  const anyProvider = Object.values(detection.inCode).some(Boolean);
  checks.push({
    id: 'analytics.events',
    area: 'analytics',
    label: 'Conversion events',
    status: detection.events ? 'ok' : anyProvider ? 'warn' : 'optional',
    advice: detection.events
      ? undefined
      : 'Page views alone do not show signups or upgrades. Track key moments (signup_completed, checkout_started...) - vibe-deploy/analytics gives you a typed trackEvent().',
    technical: detection.events ?? undefined,
    weight: anyProvider ? 1 : 0,
  });
  checks.push({
    id: 'analytics.attribution',
    area: 'analytics',
    label: 'Campaign attribution (UTM)',
    status: detection.attribution ? 'ok' : 'optional',
    advice: detection.attribution ? undefined : 'Optional - keep utm_source/utm_campaign from the landing page so signups can be traced to campaigns (captureAttribution() in vibe-deploy/analytics).',
    technical: detection.attribution ?? undefined,
    weight: 0,
  });

  const tracking = detection.inCode.ga4 || detection.inCode.clarity || detection.inCode.posthog;
  if (tracking) {
    checks.push({
      id: 'analytics.consent',
      area: 'analytics',
      label: 'Visitor consent',
      status: detection.consent ? 'ok' : 'warn',
      advice: detection.consent
        ? undefined
        : 'No consent mechanism was found. If you have visitors in places with consent rules (e.g. the EU or UK), you may need to ask before loading tracking scripts. This is not legal advice.',
      technical: detection.consent ?? undefined,
      weight: 1,
    });
  }
  return checks;
}
