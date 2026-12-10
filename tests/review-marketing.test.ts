/**
 * Regression tests for the marketing-readiness review findings: Analytics
 * wiring, SEO file discovery and generation, readiness without a website, the
 * runtime tracker, error classification and safe fixes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { readFile, symlink } from 'node:fs/promises';
import { addImport, wireNextApp } from '../src/analytics/vercel-analytics.js';
import { ProjectFiles } from '../src/marketing/project-files.js';
import {
  astroRoutes,
  collectSeo,
  detectFramework,
  nextAppRoutes,
  nextRobotsFile,
  nextSitemapFile,
  privateRoutes,
  robotsTxt,
  seoChecks,
  seoFilePaths,
} from '../src/marketing/seo.js';
import { publicPrefix } from '../src/marketing/analytics.js';
import { runReadiness } from '../src/marketing/readiness.js';
import { applyFix, planFix, type FixPlan } from '../src/marketing/fixes.js';
import { captureAttribution, createTracker, getAttribution, parseAttribution, redactPath, type AnalyticsAdapter } from '../src/runtime/analytics/index.js';
import { classifyError, explainError } from '../src/guide/friendly-errors.js';
import { VibeError } from '../src/utils/errors.js';
import { explainCommand } from '../src/guided/explain.js';
import { logger } from '../src/core/logger.js';
import { makeTempDir, removeDir, restoreStore, useIsolatedStore, writeProjectFile } from './helpers.js';

const globals = globalThis as unknown as Record<string, unknown>;
const dirs: string[] = [];

beforeEach(() => {
  const map = new Map<string, string>();
  globals.localStorage = { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value) };
});
afterEach(async () => {
  delete globals.localStorage;
  logger.setSink(null);
  logger.setJsonMode(false);
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir('vibe-review-');
  dirs.push(dir);
  for (const [path, contents] of Object.entries(files)) await writeProjectFile(dir, path, contents);
  return dir;
}

const NEXT = JSON.stringify({ name: 'acme', dependencies: { next: '15', react: '19' } });
const IMPORT = "import { Analytics } from '@vercel/analytics/next';";

// ---------------------------------------------------------------------------
// 1. Vercel Analytics wiring produces valid JSX
// ---------------------------------------------------------------------------

describe('wiring <Analytics /> into the App Router layout', () => {
  function expectSound(result: string | null): string {
    expect(result).not.toBeNull();
    const text = result as string;
    expect(text.match(/<Analytics \/>/g)).toHaveLength(1);
    expect(text).toMatch(/<Analytics \/>\s*<\/body>/);
    return text;
  }

  it('stops the import at a trailing comment, before a multi-line <body>', () => {
    const source = [
      "import type { Metadata } from 'next';",
      'import "./globals.css"; // tailwind',
      '',
      'export default function RootLayout({ children }) {',
      '  return (',
      '    <html lang="en">',
      '      <body',
      '        className="x"',
      '      >{children}</body>',
      '    </html>',
      '  );',
      '}',
      '',
    ].join('\n');
    const text = expectSound(wireNextApp(source));
    expect(text).toContain(`import "./globals.css"; // tailwind\n${IMPORT}\n\nexport default`);
    expect(text).toContain('        className="x"\n      >{children}<Analytics /></body>');
  });

  it('puts it right before </body> on a one-line body, not before <body', () => {
    const source = "import { Inter } from 'next/font/google';\nconst inter = Inter({});\nexport default function L({ children }) {\n  return <html><body className={inter.className}>{children}</body></html>;\n}\n";
    const text = expectSound(wireNextApp(source));
    expect(text).toContain('<body className={inter.className}>{children}<Analytics /></body>');
    expect(text).toContain(`import { Inter } from 'next/font/google';\n${IMPORT}\nconst inter`);
  });

  it('adds an indented line when </body> is on its own line', () => {
    const source = "import './globals.css';\nexport default function L({ children }) {\n  return (\n    <html>\n      <body>\n        {children}\n      </body>\n    </html>\n  );\n}\n";
    const text = expectSound(wireNextApp(source));
    expect(text).toContain('        {children}\n        <Analytics />\n      </body>');
  });

  it('leaves layouts it does not understand alone', () => {
    expect(wireNextApp('const a = "</body>"; const b = "</body>";')).toBeNull();
    expect(wireNextApp('export default function L() { return <html>{children}</html>; }')).toBeNull();
  });

  it('never runs an import on into the code below it', () => {
    expect(addImport("import 'a.css'; // c\nconst x = <div\n  className=\"y\"\n/>;\n", 'import z;')).toBe("import 'a.css'; // c\nimport z;\nconst x = <div\n  className=\"y\"\n/>;\n");
  });
});

// ---------------------------------------------------------------------------
// 2, 3. Where the App Router and SEO files are
// ---------------------------------------------------------------------------

describe('SEO file discovery', () => {
  it('uses the folder holding the root layout, not any folder named src/app', async () => {
    const files = await ProjectFiles.load(await project({ 'package.json': NEXT, 'tsconfig.json': '{}', 'app/layout.tsx': '', 'app/page.tsx': '', 'app/pricing/page.tsx': '', 'src/app/store.ts': '' }));
    expect(seoFilePaths(files, 'next-app').robots).toBe('app/robots.ts');
    expect(nextAppRoutes(files)).toEqual(['/', '/pricing']);

    const src = await ProjectFiles.load(await project({ 'package.json': NEXT, 'src/app/layout.tsx': '', 'src/app/page.tsx': '' }));
    expect(seoFilePaths(src, 'next-app').sitemap).toBe('src/app/sitemap.js');
  });

  it('finds src/app robots.txt and sitemap.xml, and does not plan a competing file', async () => {
    const dir = await project({ 'package.json': NEXT, 'src/app/layout.tsx': '', 'src/app/robots.txt': 'User-agent: *\nAllow: /\n', 'src/app/sitemap.xml': '<urlset/>' });
    const files = await ProjectFiles.load(dir);
    const seo = await collectSeo(files, detectFramework(files));
    expect(seo.robots).toBe('src/app/robots.txt');
    expect(seo.sitemap).toBe('src/app/sitemap.xml');
    expect(await planFix('seo.robots', { projectRoot: dir, webRoot: '', config: null })).toBeNull();
  });

  it('walks into route folders named like files (SvelteKit) and finds Astro endpoints', async () => {
    const kit = await ProjectFiles.load(await project({ 'package.json': JSON.stringify({ devDependencies: { '@sveltejs/kit': '2' } }), 'src/routes/sitemap.xml/+server.ts': 'export const GET = () => new Response("")', 'src/routes/robots.txt/+server.js': '' }));
    expect(kit.has('src/routes/sitemap.xml/+server.ts')).toBe(true);
    const kitSeo = await collectSeo(kit, 'sveltekit');
    expect(kitSeo.sitemap).toBe('src/routes/sitemap.xml/+server.ts');
    expect(kitSeo.robots).toBe('src/routes/robots.txt/+server.js');

    const astro = await ProjectFiles.load(await project({ 'package.json': JSON.stringify({ dependencies: { astro: '4' } }), 'src/pages/robots.txt.ts': '', 'src/pages/sitemap.xml.ts': '' }));
    const astroSeo = await collectSeo(astro, 'astro');
    expect(astroSeo.robots).toBe('src/pages/robots.txt.ts');
    expect(astroSeo.sitemap).toBe('src/pages/sitemap.xml.ts');
  });
});

// ---------------------------------------------------------------------------
// 4. No website, no website checks
// ---------------------------------------------------------------------------

describe('readiness without a website', () => {
  it('does not ask a FastAPI-only project for Vercel Analytics', async () => {
    useIsolatedStore();
    const dir = await project({ 'requirements.txt': 'fastapi\n', 'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n' });
    const report = await runReadiness(dir);
    expect(report.hasWebsite).toBe(false);
    const analytics = report.areas.find((area) => area.area === 'analytics')?.checks ?? [];
    expect(analytics.find((check) => check.id === 'analytics.vercel')).toBeUndefined();
    expect(report.score).not.toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 5. Runtime tracker
// ---------------------------------------------------------------------------

function recorder(ready: () => boolean = () => true): AnalyticsAdapter & { sent: string[] } {
  const sent: string[] = [];
  return { name: 'test', sent, isReady: ready, send: (event) => void sent.push(event) };
}

describe('runtime analytics', () => {
  it('trackOnce remembers an event only once a provider received it', () => {
    let consent = false;
    let loaded = false;
    const adapter = recorder(() => loaded);
    const tracker = createTracker({ adapters: [adapter], consent: () => consent, attribution: false });

    tracker.trackOnce('first_action_completed'); // no consent yet
    consent = true;
    tracker.trackOnce('first_action_completed'); // consent, but no provider loaded
    expect(adapter.sent).toEqual([]);

    loaded = true;
    tracker.trackOnce('first_action_completed');
    tracker.trackOnce('first_action_completed');
    expect(adapter.sent).toEqual(['first_action_completed']);
  });

  it('stores attribution only when consent allows, keeping the old call form', () => {
    const before = captureAttribution({ url: 'https://acme.dev/?utm_source=ph', referrer: '', consent: () => false });
    expect(before.utm_source).toBe('ph');
    expect(getAttribution()).toBeNull();

    captureAttribution({ url: 'https://acme.dev/?utm_source=ph', consent: () => true });
    expect(getAttribution()?.utm_source).toBe('ph');
    expect(captureAttribution('https://acme.dev/?utm_source=later', '').utm_source).toBe('ph');
  });

  it('redacts tokens and ids from the landing page', () => {
    expect(parseAttribution('https://acme.dev/invite/9f86d081884c7d659a2feaa0c55ad015').landing_page).toBe('/invite/[redacted]');
    expect(parseAttribution('https://acme.dev/reset/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123').landing_page).toBe('/reset/[redacted]');
    expect(redactPath('/u/123e4567-e89b-12d3-a456-426614174000/edit')).toBe('/u/[redacted]/edit');
    expect(redactPath('/blog/my-first-post-of-2024')).toBe('/blog/my-first-post-of-2024');
    expect(redactPath('/pricing')).toBe('/pricing');
  });
});

// ---------------------------------------------------------------------------
// 7, 8. Private routes and generated robots / sitemap
// ---------------------------------------------------------------------------

describe('private routes and robots rules', () => {
  it('only takes route folders, and drops route groups from the URL', async () => {
    const files = await ProjectFiles.load(
      await project({
        'package.json': NEXT,
        'app/layout.tsx': '',
        'app/(auth)/login/page.tsx': '',
        'app/(dash)/dashboard/page.tsx': '',
        'app/blog/admin/page.tsx': '',
        'app/accounting/page.tsx': '',
        'src/components/settings/Form.tsx': '',
        'src/lib/auth/session.ts': '',
        'pages/billing.tsx': '',
      }),
    );
    expect(privateRoutes(files)).toEqual(['/billing', '/blog/admin', '/dashboard', '/login']);
  });

  it('emits rules that do not catch public pages by prefix', () => {
    const txt = robotsTxt(['/account'], 'https://acme.dev');
    expect(txt).toContain('Disallow: /account/\nDisallow: /account$');
    expect(txt).not.toMatch(/Disallow: \/account\n/);
    expect(nextRobotsFile(true, ['/account'])).toContain('["/account/","/account$"]');
  });

  it('accepts either rule form as excluding a private route', async () => {
    const dir = await project({ 'package.json': NEXT, 'app/layout.tsx': '', 'app/robots.txt': 'User-agent: *\nDisallow: /dashboard/\nDisallow: /dashboard$\n', 'app/admin/page.tsx': '', 'app/dashboard/page.tsx': '' });
    const checks = await seoChecks(await ProjectFiles.load(dir), 'next-app', undefined);
    const hidden = checks.find((check) => check.id === 'seo.private');
    expect(hidden?.advice).toContain('/admin');
    expect(hidden?.advice).not.toContain('/dashboard');
  });

  it('points generated Next files at the Vercel production address before localhost', () => {
    for (const file of [nextRobotsFile(true, []), nextSitemapFile(true, ['/'])]) {
      expect(file).toContain("process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : 'http://localhost:3000'");
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Errors
// ---------------------------------------------------------------------------

describe('deploy timeouts', () => {
  it('are build trouble, not Wi-Fi trouble', () => {
    const vercel = new VibeError('Timed out waiting for the Vercel build', { provider: 'vercel', changesMade: true });
    expect(classifyError(vercel)).toBe('build');
    expect(classifyError(new VibeError('Timed out waiting for the Render deploy', { provider: 'render' }))).toBe('build');
    expect(explainError(vercel).headline).toMatch(/taking longer/);
    expect(classifyError(new VibeError('Neon request failed', { reason: 'Request to https://x timed out.' }))).toBe('network');
  });
});

// ---------------------------------------------------------------------------
// 11. Astro routes and browser env prefixes
// ---------------------------------------------------------------------------

describe('Astro sitemap and env prefixes', () => {
  it('lists Astro pages in the sitemap fix', async () => {
    const dir = await project({
      'package.json': JSON.stringify({ dependencies: { astro: '4' } }),
      'src/pages/index.astro': '',
      'src/pages/pricing.astro': '',
      'src/pages/blog/index.md': '',
      'src/pages/blog/[slug].astro': '',
      'src/pages/dashboard.astro': '',
      'src/pages/404.astro': '',
      'src/pages/rss.xml.ts': '',
    });
    const files = await ProjectFiles.load(dir);
    expect(astroRoutes(files)).toEqual(['/', '/blog', '/pricing']);
    const plan = await planFix('seo.sitemap', { projectRoot: dir, webRoot: '', config: null, siteUrl: 'https://acme.dev' });
    expect(plan?.changes[0].after).toContain('<loc>https://acme.dev/pricing</loc>');
    expect(plan?.changes[0].after).toContain('<loc>https://acme.dev/blog</loc>');
  });

  it('uses the browser prefix each framework really exposes', async () => {
    expect(publicPrefix('remix')).toBe('VITE_');
    expect(publicPrefix('cra')).toBe('REACT_APP_');
    const cra = await ProjectFiles.load(await project({ 'package.json': JSON.stringify({ dependencies: { 'react-scripts': '5' } }), 'public/index.html': '' }));
    expect(detectFramework(cra)).toBe('cra');
  });
});

// ---------------------------------------------------------------------------
// 12. explain --json
// ---------------------------------------------------------------------------

describe('explain --json', () => {
  it('prints the analysis as JSON', async () => {
    const dir = await project({ 'package.json': JSON.stringify({ name: 'acme', dependencies: { next: '15', stripe: '14' } }), 'app/page.tsx': '' });
    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));
    logger.setJsonMode(true);
    expect(await explainCommand(dir)).toBe(0);
    const parsed = JSON.parse(lines.join('\n'));
    expect(parsed.hasApp).toBe(true);
    expect(parsed.needs.payments.detected).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 13. Safe fixes never write through a symlink
// ---------------------------------------------------------------------------

describe('applying a fix', () => {
  it('skips a path that is a dangling symlink', async () => {
    const dir = await project({ 'index.html': '' });
    const outside = await makeTempDir('vibe-review-outside-');
    dirs.push(outside);
    try {
      await symlink(join(outside, 'target.txt'), join(dir, 'robots.txt'), 'file');
    } catch {
      return; // symlinks need extra rights on some Windows setups
    }
    const plan: FixPlan = { id: 'seo.robots', title: 'Create robots.txt', why: '', changes: [{ path: 'robots.txt', kind: 'create', after: 'User-agent: *\n' }] };
    const result = await applyFix(plan, { projectRoot: dir, webRoot: '', config: null });
    expect(result.applied).toEqual([]);
    expect(result.skipped[0].reason).toMatch(/already exists/);
    await expect(readFile(join(outside, 'target.txt'), 'utf8')).rejects.toThrow();
  });
});
