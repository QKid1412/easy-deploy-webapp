/**
 * Shared shapes for the marketing readiness checks.
 *
 * Every check states exactly what was found, so the report never confuses
 * "the code uses it" with "it is configured" or "it is verified":
 *
 *   ok          present and configured
 *   warn        present but incomplete or risky - worth fixing
 *   missing     expected for this kind of app and not found
 *   unverified  configured, but only a provider could confirm it works
 *   optional    not found, and only useful if the app wants it
 */
export type Area = 'discovery' | 'analytics' | 'engagement' | 'monetization' | 'distribution';

export type CheckStatus = 'ok' | 'warn' | 'missing' | 'unverified' | 'optional';

export interface MarketingCheck {
  id: string;
  area: Area;
  /** Plain-English label, e.g. "Sitemap". */
  label: string;
  status: CheckStatus;
  /** What to do about it, in plain English. Shown for anything not ok. */
  advice?: string;
  /** Files, env names, ids - shown in Advanced Mode and JSON. */
  technical?: string;
  /** A safe automatic fix exists (see fixes.ts). */
  fix?: string;
  /** Counts toward the score. Optional checks never lower it. */
  weight?: number;
}

export interface AreaReport {
  area: Area;
  title: string;
  checks: MarketingCheck[];
}

export const AREA_TITLES: Record<Area, string> = {
  discovery: 'Discovery',
  analytics: 'Analytics',
  engagement: 'Engagement',
  monetization: 'Monetization',
  distribution: 'Distribution',
};

/** Web frameworks the SEO adapters understand. 'remix' includes React Router 7; 'cra' is Create React App (react-scripts). */
export type WebFramework = 'next-app' | 'next-pages' | 'astro' | 'sveltekit' | 'nuxt' | 'remix' | 'vite' | 'cra' | 'static' | 'unknown';
