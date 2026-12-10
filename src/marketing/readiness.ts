/**
 * Marketing readiness: runs every area's checks and scores the result.
 *
 * Local by default - it reads files, vibe.config.ts and .vibe-deploy/state.json
 * and nothing else. `verify: true` adds network checks the user asked for:
 * fetching the app's OWN live site to see which analytics ids it serves, and
 * asking Resend whether the sending domain is verified. Nothing is ever sent
 * anywhere else; there is no telemetry.
 *
 * The score is a diagnostic: the share of applicable checks that pass. It says
 * nothing about how well the marketing will work.
 */
import { join } from 'node:path';
import { loadConfig } from '../config/load.js';
import type { VibeConfig } from '../config/schema.js';
import { listConfiguredProviders, getCredentials } from '../credentials/manager.js';
import { readState, type ProjectState } from '../deployment/state.js';
import { detectProject } from '../detection/detect.js';
import { inspectAnalytics } from '../analytics/vercel-analytics.js';
import { ProjectFiles } from './project-files.js';
import { collectSeo, detectFramework, seoChecks } from './seo.js';
import { ANALYTICS_PROVIDERS, analyticsChecks, detectAnalytics } from './analytics.js';
import { detectEngagement, engagementChecks } from './engagement.js';
import { detectMonetization, monetizationChecks } from './monetization.js';
import { detectDistribution, distributionChecks } from './distribution.js';
import { AREA_TITLES, type Area, type AreaReport, type MarketingCheck, type WebFramework } from './types.js';

export interface ReadinessOptions {
  /** Only these areas (e.g. `marketing-check --only seo` runs discovery). */
  areas?: Area[];
  /** Allow the network checks described above. */
  verify?: boolean;
  /** Replaces fetch for the live-site check (tests). */
  fetchPage?: (url: string) => Promise<string | null>;
  /** Replaces the Resend domain lookup (tests). */
  domainStatus?: (domain: string) => Promise<string | null>;
}

export interface ReadinessReport {
  projectRoot: string;
  /** Folder holding the website, relative to the project. */
  webRoot: string;
  framework: WebFramework;
  hasWebsite: boolean;
  siteUrl?: string;
  areas: AreaReport[];
  /** 0-100, or null when nothing applicable was checked. */
  score: number | null;
  /** Most important first. */
  recommendations: MarketingCheck[];
  verified: boolean;
}

const CREDIT: Record<MarketingCheck['status'], number> = { ok: 1, unverified: 0.5, warn: 0, missing: 0, optional: 0 };

/** Share of the weighted, applicable checks that pass. Optional ones never count. */
export function score(checks: MarketingCheck[]): number | null {
  const applicable = checks.filter((check) => check.status !== 'optional' && (check.weight ?? 1) > 0);
  const total = applicable.reduce((sum, check) => sum + (check.weight ?? 1), 0);
  if (total === 0) return null;
  const earned = applicable.reduce((sum, check) => sum + (check.weight ?? 1) * CREDIT[check.status], 0);
  return Math.round((earned / total) * 100);
}

export function recommendations(checks: MarketingCheck[]): MarketingCheck[] {
  const rank: Record<MarketingCheck['status'], number> = { warn: 0, missing: 0, unverified: 1, optional: 3, ok: 9 };
  return checks
    .filter((check) => check.status !== 'ok' && check.advice && (check.status !== 'optional' || check.fix))
    .sort((a, b) => rank[a.status] - rank[b.status] || (b.weight ?? 1) - (a.weight ?? 1));
}

async function defaultFetchPage(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15_000) });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

async function defaultDomainStatus(domain: string): Promise<string | null> {
  const credentials = await getCredentials('resend');
  if (!credentials) return null;
  const { resendDomainStatus } = await import('../providers/resend/index.js');
  return resendDomainStatus(credentials.apiKey, domain);
}

/** Inspects a project. Never writes anything. */
export async function runReadiness(projectRoot: string, options: ReadinessOptions = {}): Promise<ReadinessReport> {
  const loaded = await loadConfig(projectRoot).catch(() => null);
  const config: VibeConfig | null = loaded?.config ?? null;
  const state: ProjectState = await readState(projectRoot);
  const detection = await detectProject(projectRoot);

  const webRoot = config?.deployment.rootDirectory ?? detection.webRoot ?? '';
  const hasWebsite = config ? config.deployment.provider === 'vercel' : detection.hosting === 'vercel';
  const files = await ProjectFiles.load(join(projectRoot, webRoot));
  // A backend lives elsewhere: its code matters for email and payments.
  const backendFiles = detection.backend?.rootDirectory ? await ProjectFiles.load(join(projectRoot, detection.backend.rootDirectory)) : null;
  const framework = detectFramework(files);
  const siteUrl = config?.marketing?.siteUrl ?? state.vercel?.productionUrl;
  const connected = new Set(await listConfiguredProviders());
  const wanted = new Set(options.areas ?? (Object.keys(AREA_TITLES) as Area[]));

  const areas: AreaReport[] = [];
  const area = (id: Area, checks: MarketingCheck[]) => {
    if (wanted.has(id)) areas.push({ area: id, title: AREA_TITLES[id], checks });
  };
  const noWebsite = (id: Area, label: string): MarketingCheck[] => [
    { id: `${id}.none`, area: id, label, status: 'optional', advice: 'This project has no website, so these checks do not apply.', weight: 0 },
  ];

  // --- Discovery -----------------------------------------------------------
  const seo = await collectSeo(files, framework);
  area('discovery', hasWebsite ? await seoChecks(files, framework, siteUrl) : noWebsite('discovery', 'Search and AI discovery'));

  // --- Analytics -------------------------------------------------------------
  if (wanted.has('analytics')) {
    const analytics = await detectAnalytics(files);
    const vercel = hasWebsite
      ? await inspectAnalytics(projectRoot, (config ?? { deployment: { rootDirectory: webRoot } }) as VibeConfig)
      : null;
    const checks = analyticsChecks(config, analytics, Boolean(vercel?.wired), hasWebsite);
    if (options.verify && siteUrl && hasWebsite) await verifyLiveSite(checks, config, siteUrl, options.fetchPage ?? defaultFetchPage);
    area('analytics', checks);
  }

  // --- Engagement ------------------------------------------------------------
  if (wanted.has('engagement')) {
    const engagement = await detectEngagement(files);
    if (backendFiles) mergeDetected(engagement, await detectEngagement(backendFiles));
    const checks = engagementChecks(config, state, engagement, connected.has('resend'));
    const domain = config?.email?.resend.domain;
    if (options.verify && domain && connected.has('resend')) {
      const status = await (options.domainStatus ?? defaultDomainStatus)(domain);
      const check = checks.find((candidate) => candidate.id === 'email.domain');
      if (check && status) {
        check.status = status === 'verified' ? 'ok' : 'warn';
        check.label = status === 'verified' ? 'Sending domain verified' : 'Sending domain not verified';
        check.technical = `${domain} (${status}, checked with Resend)`;
        if (status === 'verified') check.advice = undefined;
      }
    }
    area('engagement', checks);
  }

  // --- Monetization ----------------------------------------------------------
  if (wanted.has('monetization')) {
    const money = await detectMonetization(files);
    if (backendFiles) mergeDetected(money, await detectMonetization(backendFiles));
    area('monetization', monetizationChecks(config, money, connected.has('stripe')));
  }

  // --- Distribution ----------------------------------------------------------
  if (wanted.has('distribution')) {
    area(
      'distribution',
      hasWebsite
        ? distributionChecks(await detectDistribution(await ProjectFiles.load(projectRoot)), { ogImage: Boolean(seo.ogImage), twitter: Boolean(seo.twitterCard) })
        : noWebsite('distribution', 'Social sharing'),
    );
  }

  const all = areas.flatMap((report) => report.checks);
  return {
    projectRoot,
    webRoot,
    framework,
    hasWebsite,
    siteUrl,
    areas,
    score: score(all),
    recommendations: recommendations(all),
    verified: Boolean(options.verify),
  };
}

/** Fills detection gaps from a second folder (the backend). */
function mergeDetected<T extends object>(target: T, extra: T): void {
  for (const [key, value] of Object.entries(extra)) {
    const current = (target as Record<string, unknown>)[key];
    if (Array.isArray(current) && Array.isArray(value)) (target as Record<string, unknown>)[key] = [...new Set([...current, ...value])];
    else if (current && typeof current === 'object' && value && typeof value === 'object') mergeDetected(current as object, value as object);
    else if (!current && value) (target as Record<string, unknown>)[key] = value;
  }
}

/**
 * Fetches the app's own live page and checks that each configured provider's
 * id is in it. A provider initialised only in client JavaScript may not show
 * in the HTML, so a miss is "unverified", never a failure.
 */
async function verifyLiveSite(checks: MarketingCheck[], config: VibeConfig | null, siteUrl: string, fetchPage: (url: string) => Promise<string | null>): Promise<void> {
  const html = await fetchPage(siteUrl);
  if (html === null) return;
  const analytics = config?.marketing?.analytics ?? {};
  const markers: Array<[string, string | undefined]> = [
    ['analytics.vercel', config?.deployment.analytics === false ? undefined : '/_vercel/insights'],
    ['analytics.posthog', analytics.posthog?.projectKey],
    ['analytics.ga4', analytics.ga4?.measurementId],
    ['analytics.clarity', analytics.clarity?.projectId],
  ];
  for (const [id, marker] of markers) {
    const check = checks.find((candidate) => candidate.id === id);
    if (!check || !marker || check.status !== 'ok') continue;
    if (!html.includes(marker)) {
      check.status = 'unverified';
      check.advice = `Configured, but ${siteUrl} does not mention it in its HTML. If it loads only from client JavaScript this is fine - check the ${id === 'analytics.vercel' ? 'Vercel' : ANALYTICS_PROVIDERS[id.split('.')[1] as 'posthog'].name} dashboard for your visit.`;
    } else {
      check.technical = `${check.technical ? `${check.technical}; ` : ''}seen on ${siteUrl}`;
    }
  }
}
