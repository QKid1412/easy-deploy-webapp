/**
 * Marketing readiness: detection per area, scoring, safe fixes, the CLI
 * report, connecting analytics, and how configured ids reach a deploy.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { ProjectFiles } from '../src/marketing/project-files.js';
import { detectFramework, nextAppRoutes, privateRoutes, robotsProblem, seoChecks } from '../src/marketing/seo.js';
import { analyticsChecks, analyticsEnvSpecs, detectAnalytics } from '../src/marketing/analytics.js';
import { detectEngagement, engagementChecks } from '../src/marketing/engagement.js';
import { detectMonetization, monetizationChecks } from '../src/marketing/monetization.js';
import { detectDistribution, distributionChecks, launchKit, readmeFeatures } from '../src/marketing/distribution.js';
import { recommendations, runReadiness, score } from '../src/marketing/readiness.js';
import { applyFix, lineDiff, planFix } from '../src/marketing/fixes.js';
import { marketingEnvSpecs } from '../src/marketing/integrations.js';
import { analyticsSetupCommand, marketingCheckCommand } from '../src/guided/marketing-check.js';
import { parseConfig } from '../src/config/schema.js';
import { loadConfig } from '../src/config/load.js';
import { buildPlan } from '../src/deployment/plan.js';
import { writeState } from '../src/deployment/state.js';
import { logger } from '../src/core/logger.js';
import * as ui from '../src/core/ui.js';
import { resetMode, setModeOverride } from '../src/core/mode.js';
import { setBrowserOpener } from '../src/core/browser.js';
import { pathExists, readText } from '../src/utils/fs.js';
import type { MarketingCheck } from '../src/marketing/types.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore, writeProjectFile } from './helpers.js';

const dirs: string[] = [];
afterEach(async () => {
  ui.setPromptDriver(null);
  ui.setInteractive(true);
  logger.setSink(null);
  setBrowserOpener(null);
  resetMode();
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir('vibe-marketing-');
  dirs.push(dir);
  for (const [path, contents] of Object.entries(files)) await writeProjectFile(dir, path, contents);
  return dir;
}

const NEXT = JSON.stringify({ name: 'acme', description: 'Invoices that chase themselves.', dependencies: { next: '15', react: '19' } });
const LAYOUT = `export const metadata = { title: 'Acme', description: 'Invoices that chase themselves.', metadataBase: new URL('https://acme.dev'), openGraph: { title: 'Acme' }, twitter: { card: 'summary_large_image' } };\nexport default function RootLayout({ children }) { return <html><body>{children}</body></html>; }\n`;

function capture(): () => string {
  const lines: string[] = [];
  logger.setSink((line) => lines.push(line));
  return () => lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

describe('SEO detection', () => {
  it('detects the framework before choosing an implementation', async () => {
    expect(detectFramework(await ProjectFiles.load(await project({ 'package.json': NEXT, 'app/layout.tsx': LAYOUT })))).toBe('next-app');
    expect(detectFramework(await ProjectFiles.load(await project({ 'package.json': NEXT, 'pages/index.tsx': '' })))).toBe('next-pages');
    expect(detectFramework(await ProjectFiles.load(await project({ 'package.json': JSON.stringify({ dependencies: { astro: '4' } }) })))).toBe('astro');
    expect(detectFramework(await ProjectFiles.load(await project({ 'package.json': JSON.stringify({ devDependencies: { vite: '5' } }) })))).toBe('vite');
    expect(detectFramework(await ProjectFiles.load(await project({ 'index.html': '<html></html>' })))).toBe('static');
  });

  it('finds metadata, sitemap, robots, canonical, Open Graph and structured data in a Next.js app', async () => {
    const dir = await project({
      'package.json': NEXT,
      'app/layout.tsx': LAYOUT,
      'app/sitemap.ts': 'export default function sitemap() { return []; }',
      'app/robots.ts': "export default function robots() { return { rules: { userAgent: '*', allow: '/' } }; }",
      'app/opengraph-image.png': 'png',
      'app/icon.png': 'png',
      'app/page.tsx': '<script type="application/ld+json">{"@context":"https://schema.org"}</script>',
    });
    const files = await ProjectFiles.load(dir);
    const checks = await seoChecks(files, 'next-app', 'https://acme.dev');
    const status = Object.fromEntries(checks.map((check) => [check.id, check.status]));
    expect(status).toMatchObject({
      'seo.title': 'ok',
      'seo.sitemap': 'ok',
      'seo.robots': 'ok',
      'seo.canonical': 'ok',
      'seo.opengraph': 'ok',
      'seo.ogimage': 'ok',
      'seo.structured': 'ok',
      'seo.favicon': 'ok',
      'seo.siteurl': 'ok',
    });
  });

  it('reports what is missing in a static site, with fixes where they are safe', async () => {
    const dir = await project({ 'index.html': '<html><head><title>Hi</title></head></html>' });
    const checks = await seoChecks(await ProjectFiles.load(dir), 'static', undefined);
    const byId = Object.fromEntries(checks.map((check) => [check.id, check]));
    expect(byId['seo.title'].status).toBe('missing'); // no description
    expect(byId['seo.robots'].fix).toBe('seo.robots');
    // A static sitemap needs absolute URLs, so without a site address it is advice only.
    expect(byId['seo.sitemap'].fix).toBeUndefined();
    expect(byId['seo.structured'].status).toBe('optional');
  });

  it('flags a robots file that hides the whole site', async () => {
    const dir = await project({ 'public/robots.txt': 'User-agent: *\nDisallow: /\n' });
    const files = await ProjectFiles.load(dir);
    expect(await robotsProblem(files, 'public/robots.txt')).toMatch(/skip the whole site/);
    const ok = await project({ 'public/robots.txt': 'User-agent: *\nDisallow: /admin\n' });
    expect(await robotsProblem(await ProjectFiles.load(ok), 'public/robots.txt')).toBeNull();
  });

  it('lists public static routes and leaves private and dynamic ones out', async () => {
    const files = await ProjectFiles.load(
      await project({
        'package.json': NEXT,
        'app/layout.tsx': LAYOUT,
        'app/page.tsx': '',
        'app/pricing/page.tsx': '',
        'app/(marketing)/about/page.tsx': '',
        'app/blog/[slug]/page.tsx': '',
        'app/dashboard/page.tsx': '',
        'app/admin/users/page.tsx': '',
      }),
    );
    expect(nextAppRoutes(files)).toEqual(['/', '/about', '/pricing']);
    expect(privateRoutes(files)).toEqual(['/admin', '/dashboard']);
  });
});

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

describe('analytics', () => {
  it('detects providers in code, separately from configuration', async () => {
    const dir = await project({
      'package.json': JSON.stringify({ dependencies: { next: '15', 'posthog-js': '1' } }),
      'app/layout.tsx': `<Script src="https://www.googletagmanager.com/gtag/js?id=G-ABCDE12345" />`,
      'app/track.ts': "posthog.capture('signup_completed');",
    });
    const detection = await detectAnalytics(await ProjectFiles.load(dir));
    expect(detection.inCode.posthog).toBe('posthog-js');
    expect(detection.inCode.ga4).toBe('app/layout.tsx');
    expect(detection.inCode.clarity).toBeNull();

    const config = makeConfig({ marketing: { analytics: { posthog: { projectKey: 'phc_abcdefghijklmnopqrstuvwxyz' } } } });
    const checks = Object.fromEntries(analyticsChecks(config, detection, true).map((check) => [check.id, check]));
    expect(checks['analytics.posthog'].status).toBe('ok');
    expect(checks['analytics.ga4'].status).toBe('warn'); // in code, not configured
    expect(checks['analytics.clarity'].status).toBe('optional');
    expect(checks['analytics.events'].status).toBe('ok');
    expect(checks['analytics.consent'].status).toBe('warn');
    expect(checks['analytics.consent'].advice).toMatch(/not legal advice/);
  });

  it('gives configured ids to the website, using the framework prefix or the names the code reads', async () => {
    const config = makeConfig({
      marketing: { siteUrl: 'https://acme.dev/', analytics: { ga4: { measurementId: 'G-ABCDE12345' }, clarity: { projectId: 'k2x9abcd1e' } } },
    });
    const plain = await analyticsEnvSpecs(config, await ProjectFiles.load(await project({ 'package.json': '{}' })), 'vite');
    expect(plain.map((spec) => [spec.key, spec.value, spec.sensitive, spec.app])).toEqual([
      ['VITE_GA_MEASUREMENT_ID', 'G-ABCDE12345', false, 'web'],
      ['VITE_CLARITY_PROJECT_ID', 'k2x9abcd1e', false, 'web'],
      ['VITE_SITE_URL', 'https://acme.dev', false, 'web'],
    ]);

    const custom = await ProjectFiles.load(await project({ 'lib/ga.ts': 'gtag("config", process.env.NEXT_PUBLIC_GA4_ID)' }));
    const named = await analyticsEnvSpecs(config, custom, 'next-app');
    expect(named[0].key).toBe('NEXT_PUBLIC_GA4_ID');
  });

  it('configures nothing it was not asked to, and nothing without a website', async () => {
    expect(await analyticsEnvSpecs(makeConfig(), null, 'next-app')).toEqual([]);
    const backendOnly = makeConfig({ deployment: { provider: 'none' }, backend: { render: { runtime: 'docker' } }, marketing: { analytics: { ga4: { measurementId: 'G-ABCDE12345' } } } });
    expect(await analyticsEnvSpecs(backendOnly, null, 'unknown')).toEqual([]);
  });

  it('rejects ids that are not in the provider format', () => {
    expect(parseConfig({ projectName: 'a', marketing: { analytics: { ga4: { measurementId: 'UA-1234' } } } }).success).toBe(false);
    expect(parseConfig({ projectName: 'a', marketing: { analytics: { posthog: { projectKey: 'sk_live_nope' } } } }).success).toBe(false);
    expect(parseConfig({ projectName: 'a', marketing: { analytics: { posthog: { projectKey: 'phc_abcdefghijklmnopqrstuvwxyz' } } } }).config?.marketing?.analytics.posthog?.host).toBe('https://us.i.posthog.com');
  });
});

// ---------------------------------------------------------------------------
// Engagement
// ---------------------------------------------------------------------------

describe('email and engagement', () => {
  const resendConfig = (resend: Record<string, unknown>) => makeConfig({ email: { resend } });

  it('never calls email ready without a verified sending domain', async () => {
    const detection = await detectEngagement(await ProjectFiles.load(await project({ 'lib/mail.ts': "resend.emails.send({ subject: 'Welcome!' })" })));
    const label = (config: ReturnType<typeof makeConfig>, state = {}) =>
      engagementChecks(config, { version: 1, ...state }, detection, true).find((check) => check.id === 'email.domain');

    expect(label(resendConfig({ fromEmail: 'onboarding@resend.dev' }))?.status).toBe('warn');
    expect(label(resendConfig({ fromEmail: 'hi@acme.dev' }))?.advice).toMatch(/email\.resend\.domain to "acme\.dev"/);
    expect(label(resendConfig({ fromEmail: 'hi@acme.dev', domain: 'acme.dev' }))?.status).toBe('unverified');
    expect(label(resendConfig({ fromEmail: 'hi@acme.dev', domain: 'acme.dev' }), { resend: { domain: 'acme.dev', domainVerified: true } })?.status).toBe('ok');
  });

  it('flags a missing sender and a sender on another domain', async () => {
    const detection = await detectEngagement(await ProjectFiles.load(await project({})));
    const noSender = engagementChecks(resendConfig({}), { version: 1 }, detection, true);
    expect(noSender.find((check) => check.id === 'email.sender')?.status).toBe('missing');
    const mismatch = engagementChecks(resendConfig({ fromEmail: 'hi@other.com', domain: 'acme.dev' }), { version: 1 }, detection, true);
    expect(mismatch.find((check) => check.id === 'email.sender')?.status).toBe('warn');
  });

  it('detects email kinds and newsletters, and never invents a newsletter', async () => {
    const withNewsletter = await detectEngagement(
      await ProjectFiles.load(await project({ 'app/api/newsletter/route.ts': 'await resend.contacts.create({ email })', 'emails/reset-password.tsx': '' })),
    );
    expect(withNewsletter.kinds.reset).toBe('emails/reset-password.tsx');
    const checks = engagementChecks(makeConfig(), { version: 1 }, withNewsletter, true);
    expect(checks.find((check) => check.id === 'email.newsletter')?.status).toBe('warn'); // no unsubscribe

    const none = engagementChecks(makeConfig(), { version: 1 }, await detectEngagement(await ProjectFiles.load(await project({}))), true);
    const newsletter = none.find((check) => check.id === 'email.newsletter');
    expect(newsletter?.status).toBe('optional');
    expect(newsletter?.advice).toMatch(/does not create one/);
  });
});

// ---------------------------------------------------------------------------
// Monetization
// ---------------------------------------------------------------------------

describe('monetization and payment safety', () => {
  const STRIPE_PKG = JSON.stringify({ dependencies: { next: '15', stripe: '17' } });

  it('finds the paid flow and verified webhooks, even through a helper', async () => {
    const dir = await project({
      'package.json': STRIPE_PKG,
      'app/pricing/page.tsx': '',
      'app/api/checkout/route.ts': "stripe.checkout.sessions.create({ mode: 'subscription', line_items: [{ price: process.env.PRICE_ID }] })",
      'app/api/stripe/webhook/route.ts': "import { verify } from '@/lib/stripe'; if (event.type === 'customer.subscription.deleted') {}",
      'lib/stripe.ts': 'export const verify = (b, s) => stripe.webhooks.constructEvent(b, s, secret); // record event.id',
      'app/api/portal/route.ts': 'stripe.billingPortal.sessions.create({ customer })',
      'lib/access.ts': 'export const isPro = (user) => user.subscriptionStatus === "active";',
    });
    const detection = await detectMonetization(await ProjectFiles.load(dir));
    expect(detection.models).toEqual(['subscription']);
    const checks = Object.fromEntries(monetizationChecks(makeConfig(), detection, true).map((check) => [check.id, check.status]));
    expect(checks).toMatchObject({
      'pay.provider': 'ok',
      'pay.checkout': 'ok',
      'pay.pricing': 'ok',
      'pay.webhook': 'ok',
      'pay.signature': 'ok',
      'pay.idempotent': 'ok',
      'pay.sync': 'ok',
      'pay.portal': 'ok',
      'pay.entitlements': 'unverified',
    });
    expect(checks['pay.price']).toBeUndefined();
  });

  it('flags unverified webhooks, client prices, exposed keys and URL-trusted success pages', async () => {
    const dir = await project({
      'package.json': STRIPE_PKG,
      'app/api/checkout/route.ts': 'const body = await request.json(); stripe.checkout.sessions.create({ line_items: [{ price_data: { unit_amount: body.amount } }] })',
      'app/api/webhooks/stripe/route.ts': 'const event = JSON.parse(await request.text()); // stripe',
      'app/components/buy.tsx': "'use client';\nconst key = process.env.STRIPE_SECRET_KEY;",
      'app/checkout/success/page.tsx': 'const id = searchParams.session_id; await db.update(users).set({ plan: "pro" });',
    });
    const checks = Object.fromEntries(monetizationChecks(makeConfig(), await detectMonetization(await ProjectFiles.load(dir)), true).map((check) => [check.id, check.status]));
    expect(checks).toMatchObject({ 'pay.signature': 'warn', 'pay.price': 'warn', 'pay.secret': 'warn', 'pay.trust': 'warn' });
  });

  it('treats payments as optional when nothing uses them', async () => {
    const checks = monetizationChecks(makeConfig({ services: { github: true } }), await detectMonetization(await ProjectFiles.load(await project({}))), false);
    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe('optional');
  });
});

// ---------------------------------------------------------------------------
// Distribution
// ---------------------------------------------------------------------------

describe('distribution', () => {
  it('detects sharing and referrals without claiming a referral system', async () => {
    const detection = await detectDistribution(
      await ProjectFiles.load(await project({ 'components/share.tsx': 'navigator.share({ url })', 'app/invite/page.tsx': 'const code = searchParams.get("ref")' })),
    );
    const checks = Object.fromEntries(distributionChecks(detection, { ogImage: true, twitter: false }).map((check) => [check.id, check]));
    expect(checks['dist.share'].status).toBe('ok');
    expect(checks['dist.referral'].status).toBe('warn'); // codes, but no conversion tracking
    expect(checks['dist.social'].status).toBe('warn');
    expect(checks['dist.launchkit'].fix).toBe('dist.launchkit');
  });

  it('drafts a launch kit from the README, marked for review', () => {
    const readme = '# Acme\n\nAcme chases unpaid invoices for you. It sends polite reminders.\n\n## Features\n\n- Automatic reminders\n- Stripe payment links\n';
    expect(readmeFeatures(readme)).toEqual(['Automatic reminders', 'Stripe payment links']);
    const kit = launchKit({ name: 'Acme', description: 'Invoices that chase themselves.', readme, siteUrl: 'https://acme.dev' });
    expect(kit).toContain('Show HN: Acme - Invoices that chase themselves');
    expect(kit).toContain('- Automatic reminders');
    expect(kit).toContain('nothing here has been published or\n> submitted anywhere');
    expect(kit).toContain('## Product Hunt');
    expect(kit).toContain('## BetaList');
  });
});

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

describe('readiness score', () => {
  const c = (status: MarketingCheck['status'], weight = 1, fix?: string): MarketingCheck => ({ id: `x.${status}.${weight}`, area: 'discovery', label: status, status, weight, advice: 'do it', fix });

  it('counts only applicable checks, unverified as half', () => {
    expect(score([c('ok', 2), c('warn', 2)])).toBe(50);
    expect(score([c('ok'), c('unverified')])).toBe(75);
    expect(score([c('ok'), c('optional', 5)])).toBe(100);
    expect(score([c('optional')])).toBeNull();
  });

  it('puts problems first and keeps optional advice only when it can be fixed', () => {
    const order = recommendations([c('optional', 0), c('unverified', 3), c('warn', 1), c('missing', 2), c('optional', 0, 'fix.me')]);
    expect(order.map((check) => check.status)).toEqual(['missing', 'warn', 'unverified', 'optional']);
  });

  it('skips website checks for a backend-only project', async () => {
    useIsolatedStore();
    const dir = await project({ 'requirements.txt': 'fastapi\n', 'main.py': 'app = FastAPI()' });
    const report = await runReadiness(dir);
    expect(report.hasWebsite).toBe(false);
    expect(report.areas.find((area) => area.area === 'discovery')?.checks[0].status).toBe('optional');
  });

  it('checks the live site and the email domain only with verify, through the given fetchers', async () => {
    useIsolatedStore();
    const dir = await project({ 'package.json': NEXT, 'app/layout.tsx': LAYOUT, 'lib/ga.ts': 'gtag("config", id)' });
    await writeFile(join(dir, 'vibe.config.json'), JSON.stringify({ projectName: 'acme', deployment: { analytics: false }, marketing: { analytics: { ga4: { measurementId: 'G-ABCDE12345' } } } }));
    await writeState(dir, { version: 1, vercel: { productionUrl: 'https://acme.dev' } });
    const fetched: string[] = [];

    const local = await runReadiness(dir, { fetchPage: async (url) => (fetched.push(url), '') });
    expect(fetched).toEqual([]);
    expect(local.areas.find((area) => area.area === 'analytics')?.checks.find((check) => check.id === 'analytics.ga4')?.status).toBe('ok');

    const missing = await runReadiness(dir, { verify: true, fetchPage: async (url) => (fetched.push(url), '<html></html>') });
    expect(fetched).toEqual(['https://acme.dev']);
    expect(missing.areas.find((area) => area.area === 'analytics')?.checks.find((check) => check.id === 'analytics.ga4')?.status).toBe('unverified');

    const seen = await runReadiness(dir, { verify: true, fetchPage: async () => '<script src="https://www.googletagmanager.com/gtag/js?id=G-ABCDE12345"></script>' });
    expect(seen.areas.find((area) => area.area === 'analytics')?.checks.find((check) => check.id === 'analytics.ga4')?.technical).toContain('seen on https://acme.dev');
  });
});

// ---------------------------------------------------------------------------
// Fixes
// ---------------------------------------------------------------------------

describe('safe fixes', () => {
  it('plans robots and sitemap for a Next.js app without touching existing files', async () => {
    const dir = await project({ 'package.json': NEXT, 'tsconfig.json': '{}', 'app/layout.tsx': LAYOUT, 'app/page.tsx': '', 'app/dashboard/page.tsx': '' });
    const context = { projectRoot: dir, webRoot: '', config: null };
    const robots = await planFix('seo.robots', context);
    expect(robots?.changes[0]).toMatchObject({ path: 'app/robots.ts', kind: 'create' });
    expect(robots?.changes[0].after).toContain("VERCEL_ENV === 'production'");
    expect(robots?.changes[0].after).toContain('"/dashboard/","/dashboard$"');

    const sitemap = await planFix('seo.sitemap', context);
    expect(sitemap?.changes[0].after).toContain('const routes = ["/"]');

    await applyFix(robots!, context);
    expect(await pathExists(join(dir, 'app/robots.ts'))).toBe(true);
    // Once it exists the fix no longer applies - and applying again skips.
    expect(await planFix('seo.robots', context)).toBeNull();
    await writeFile(join(dir, 'app/robots.ts'), '// mine');
    const again = await applyFix(robots!, context);
    expect(again.skipped[0].reason).toMatch(/already exists/);
    expect(await readText(join(dir, 'app/robots.ts'))).toBe('// mine');
  });

  it('shows changed lines as a diff', () => {
    expect(lineDiff('a\nb\nc', 'a\nb\nX\nc')).toEqual(['  b', '+ X', '  c']);
    expect(lineDiff(undefined, 'new\nfile\n')).toEqual(['+ new', '+ file']);
  });
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

describe('marketing-check command', () => {
  async function staticSite(): Promise<string> {
    return project({ 'index.html': '<html><head><title>Acme</title><meta name="description" content="x"></head></html>', 'README.md': '# Acme\n\nAcme does things.\n' });
  }

  it('reports in plain English, with details only in Advanced Mode', async () => {
    useIsolatedStore();
    const dir = await project({ 'package.json': NEXT, 'app/layout.tsx': LAYOUT });
    let out = capture();
    await marketingCheckCommand({ cwd: dir });
    expect(out()).toContain('VIBE DEPLOY — MARKETING READINESS');
    expect(out()).toContain('DISCOVERY');
    expect(out()).toContain('Can search engines and AI assistants find');
    expect(out()).not.toContain('framework: next-app');

    setModeOverride('advanced');
    out = capture();
    await marketingCheckCommand({ cwd: dir });
    expect(out()).toContain('framework: next-app');
    expect(out()).toContain('app/layout.tsx');
  });

  it('prints JSON for scripts', async () => {
    useIsolatedStore();
    const out = capture();
    await marketingCheckCommand({ cwd: await staticSite(), json: true, areas: ['discovery'] });
    const report = JSON.parse(out());
    expect(report.areas[0].area).toBe('discovery');
    expect(typeof report.score).toBe('number');
  });

  it('changes nothing without a keyboard unless --yes is given', async () => {
    useIsolatedStore();
    const dir = await staticSite();
    capture();
    ui.setInteractive(false);
    await marketingCheckCommand({ cwd: dir, fix: true, areas: ['discovery'] });
    expect(await pathExists(join(dir, 'robots.txt'))).toBe(false);
    await marketingCheckCommand({ cwd: dir, fix: true, yes: true, areas: ['discovery'] });
    expect(await pathExists(join(dir, 'robots.txt'))).toBe(true);
  });

  it('lets the user skip or cancel each fix', async () => {
    useIsolatedStore();
    const dir = await staticSite();
    capture();
    ui.setInteractive(true);
    ui.setPromptDriver(() => 'cancel');
    await marketingCheckCommand({ cwd: dir, fix: true, areas: ['discovery'] });
    expect(await pathExists(join(dir, 'robots.txt'))).toBe(false);
    expect(await pathExists(join(dir, 'llms.txt'))).toBe(false);

    const answers = ['skip', 'apply'];
    ui.setPromptDriver(() => answers.shift());
    await marketingCheckCommand({ cwd: dir, fix: true, areas: ['discovery'] });
    expect(await pathExists(join(dir, 'robots.txt'))).toBe(false);
    expect(await readText(join(dir, 'llms.txt'))).toContain('Acme does things.');
  });

  it('connects an analytics provider by saving its public id', async () => {
    useIsolatedStore();
    const dir = await project({ 'package.json': NEXT, 'app/layout.tsx': LAYOUT });
    await writeFile(join(dir, 'vibe.config.json'), JSON.stringify({ projectName: 'acme' }));
    const opened: string[] = [];
    setBrowserOpener(async (url) => (opened.push(url), true));
    capture();
    ui.setInteractive(true);
    ui.setPromptDriver((request) => (request.kind === 'multiselect' ? ['ga4'] : request.kind === 'text' ? 'G-ABCDE12345' : request.initialValue));

    await analyticsSetupCommand({ cwd: dir });
    const loaded = await loadConfig(dir);
    expect(loaded?.config.marketing?.analytics.ga4?.measurementId).toBe('G-ABCDE12345');
    expect(opened).toEqual(['https://analytics.google.com/analytics/web/#/a/admin']);
  });
});

// ---------------------------------------------------------------------------
// Deploy integration
// ---------------------------------------------------------------------------

describe('growth settings in a deploy', () => {
  it('appear in the dry-run plan and in the website settings', async () => {
    useIsolatedStore();
    const dir = await project({ 'package.json': NEXT, 'app/layout.tsx': LAYOUT });
    const config = makeConfig({ marketing: { analytics: { posthog: { projectKey: 'phc_abcdefghijklmnopqrstuvwxyz' } } } });
    const specs = await marketingEnvSpecs(dir, config);
    expect(specs.map((spec) => spec.key)).toEqual(['NEXT_PUBLIC_POSTHOG_KEY', 'NEXT_PUBLIC_POSTHOG_HOST']);

    const plan = await buildPlan(makeContext(dir, config));
    expect(plan.actions.find((action) => action.title === 'Give the website its analytics settings')?.detail).toBe('NEXT_PUBLIC_POSTHOG_KEY, NEXT_PUBLIC_POSTHOG_HOST');
    expect(await marketingEnvSpecs(dir, makeConfig())).toEqual([]);
  });
});
