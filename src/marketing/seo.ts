/**
 * Discovery & SEO: framework detection, checks, and the files a safe fix may
 * create (robots, sitemap, llms.txt).
 *
 * Each framework puts metadata somewhere different, so the checks ask an
 * adapter where to look instead of assuming Next.js. A fix only ever creates
 * a file that does not exist; an existing, hand-written implementation always
 * wins.
 */
import type { MarketingCheck, WebFramework } from './types.js';
import type { ProjectFiles } from './project-files.js';

/** Route folders that are usually behind a login and must not be indexed. */
export const PRIVATE_ROUTES = ['dashboard', 'admin', 'account', 'settings', 'billing', 'app', 'api', 'auth', 'login', 'signin', 'sign-in', 'signup', 'sign-up', 'onboarding', 'checkout'];

const CODE = /\.(tsx?|jsx?|mjs|vue|svelte|astro|html?)$/i;

const LAYOUTS = ['app', 'src/app'].flatMap((dir) => ['layout.tsx', 'layout.jsx', 'layout.js', 'layout.ts'].map((file) => `${dir}/${file}`));

export function detectFramework(files: ProjectFiles): WebFramework {
  if (files.hasDependency('next')) {
    if (files.first(LAYOUTS)) return 'next-app';
    return 'next-pages';
  }
  if (files.hasDependency('astro')) return 'astro';
  if (files.hasDependency('@sveltejs/kit')) return 'sveltekit';
  if (files.hasDependency('nuxt')) return 'nuxt';
  if (files.hasDependency('@remix-run/react', '@remix-run/node', '@react-router/dev')) return 'remix';
  if (files.hasDependency('vite')) return 'vite';
  if (files.hasDependency('react-scripts')) return 'cra';
  if (files.has('index.html') || files.has('public/index.html')) return 'static';
  return 'unknown';
}

/**
 * Where the App Router lives: the folder holding the root layout (the same
 * order Next.js and the Analytics wiring use), so a stray `src/app/store.ts`
 * does not move it.
 */
function appDir(files: ProjectFiles): string {
  const layout = files.first(LAYOUTS);
  if (layout) return layout.slice(0, layout.lastIndexOf('/'));
  return !files.paths.some((path) => path.startsWith('app/')) && files.paths.some((path) => path.startsWith('src/app/')) ? 'src/app' : 'app';
}

/** Public, static page routes of a Next.js App Router app ("/", "/pricing"). */
export function nextAppRoutes(files: ProjectFiles): string[] {
  const base = appDir(files);
  const routes = new Set<string>();
  for (const path of files.matching(new RegExp(`^${base}/(.+/)?page\\.(tsx|jsx|ts|js|mdx)$`))) {
    const segments = path
      .slice(base.length + 1)
      .split('/')
      .slice(0, -1)
      // (group) folders do not appear in the URL; @slot and _private ones are not pages.
      .filter((segment) => !/^\(.*\)$/.test(segment));
    if (segments.some((segment) => segment.startsWith('[') || segment.startsWith('@') || segment.startsWith('_'))) continue;
    if (segments.some((segment) => PRIVATE_ROUTES.includes(segment.toLowerCase()))) continue;
    routes.add(`/${segments.join('/')}`);
  }
  return [...routes].sort();
}

/** Folders whose contents are URL routes. In `pages/` folders a file name is a route too. */
const ROUTE_BASES = ['app/', 'src/app/', 'pages/', 'src/pages/', 'src/routes/'];

/**
 * Routes that look private, for robots disallow rules ("/dashboard"). Only
 * route folders count - `src/components/settings` or `src/lib/auth` are not
 * pages - and route groups like `(auth)` are left out of the URL, as the
 * frameworks do.
 */
export function privateRoutes(files: ProjectFiles): string[] {
  const found = new Set<string>();
  for (const path of files.paths) {
    const base = ROUTE_BASES.find((prefix) => path.startsWith(prefix));
    if (!base) continue;
    const parts = path.slice(base.length).split('/');
    const file = parts.pop() as string;
    if (base.endsWith('pages/')) {
      const stem = file.replace(/\.[^.]+$/, '');
      if (!/^(index|_app|_document|_error)$/.test(stem)) parts.push(stem);
    }
    const url: string[] = [];
    for (const segment of parts) {
      if (/^\(.*\)$/.test(segment)) continue; // (group): not in the URL
      // Dynamic, @slot and _private folders: the rest is not a fixed address.
      if (/^[[@_]/.test(segment) || segment.startsWith('+')) break;
      url.push(segment);
      if (PRIVATE_ROUTES.includes(segment.toLowerCase())) {
        found.add(`/${url.join('/')}`);
        break;
      }
    }
  }
  return [...found].sort();
}

/**
 * Robots rules for a private route that never catch a public page by prefix:
 * "/account/" (everything below it) and "/account$" (the page itself), so
 * "/accounting" stays crawlable. Google and Bing support "$".
 */
export function disallowRules(routes: string[]): string[] {
  return routes.flatMap((route) => [`${route}/`, `${route}$`]);
}

interface Evidence {
  titleAndDescription: string | null;
  canonical: string | null;
  openGraph: string | null;
  ogImage: string | null;
  twitterCard: string | null;
  sitemap: string | null;
  robots: string | null;
  structuredData: string | null;
  favicon: string | null;
  siteUrl: string | null;
  llms: string | null;
}

/** Finds each piece of SEO evidence, adapter by adapter. */
export async function collectSeo(files: ProjectFiles, framework: WebFramework): Promise<Evidence> {
  const metadataFiles = framework === 'next-app' ? files.matching(new RegExp(`^${appDir(files)}/.*(layout|page)\\.(tsx|jsx|ts|js)$`)) : [];

  const titleAndDescription =
    framework === 'next-app'
      ? await firstWith(files, metadataFiles, /(export\s+const\s+metadata[\s\S]*description\s*:|export\s+(async\s+)?function\s+generateMetadata)/)
      : (await files.find(/<title[^>]*>[^<]+<\/title>|useSeoMeta\(|<Title>/, CODE)) && (await files.find(/name=["']description["']|description\s*:\s*['"`]|<NextSeo|DefaultSeo/, CODE));

  return {
    titleAndDescription: titleAndDescription || null,
    canonical:
      framework === 'next-app'
        ? await firstWith(files, metadataFiles, /metadataBase\s*:|alternates\s*:\s*\{[\s\S]*canonical/)
        : await files.find(/rel=["']canonical["']|canonical\s*:/, CODE),
    openGraph:
      framework === 'next-app'
        ? await firstWith(files, metadataFiles, /openGraph\s*:/)
        : await files.find(/property=["']og:title["']|openGraph\s*[:=]|ogTitle\s*:/, CODE),
    ogImage:
      files.paths.find((path) => /(^|\/)(opengraph-image|og[-_]?image)\.(png|jpe?g|tsx|jsx|ts|js)$/i.test(path)) ??
      (await files.find(/property=["']og:image["']|openGraph\s*:\s*\{[\s\S]*images\s*:|ogImage\s*:/, CODE)),
    twitterCard:
      files.paths.find((path) => /(^|\/)twitter-image\.(png|jpe?g|tsx|jsx)$/i.test(path)) ??
      (await files.find(/name=["']twitter:card["']|twitter\s*:\s*\{[\s\S]*card\s*:|twitterCard\s*:/, CODE)),
    sitemap:
      files.first([
        'app/sitemap.ts', 'app/sitemap.js', 'app/sitemap.xml', 'src/app/sitemap.ts', 'src/app/sitemap.js', 'src/app/sitemap.xml',
        'app/sitemap.xml/route.ts', 'app/sitemap.xml/route.js', 'src/app/sitemap.xml/route.ts', 'src/app/sitemap.xml/route.js',
        'public/sitemap.xml', 'static/sitemap.xml', 'sitemap.xml', 'src/routes/sitemap.xml/+server.ts', 'src/routes/sitemap.xml/+server.js',
        'src/pages/sitemap.xml.ts', 'src/pages/sitemap.xml.js',
      ]) ??
      files.hasDependency('next-sitemap', '@astrojs/sitemap', '@nuxtjs/sitemap', 'sitemap', 'vite-plugin-sitemap'),
    robots:
      files.first([
        'app/robots.ts', 'app/robots.js', 'app/robots.txt', 'src/app/robots.ts', 'src/app/robots.js', 'src/app/robots.txt',
        'app/robots.txt/route.ts', 'app/robots.txt/route.js', 'src/app/robots.txt/route.ts', 'src/app/robots.txt/route.js',
        'public/robots.txt', 'static/robots.txt', 'robots.txt', 'src/routes/robots.txt/+server.ts', 'src/routes/robots.txt/+server.js',
        'src/pages/robots.txt.ts', 'src/pages/robots.txt.js',
      ]) ?? files.hasDependency('@nuxtjs/robots', 'next-sitemap'),
    structuredData: await files.find(/application\/ld\+json|["']@context["']\s*:\s*["']https?:\/\/schema\.org|vibe-deploy\/seo/, CODE),
    favicon:
      files.paths.find((path) => /(^|\/)(favicon\.(ico|png|svg)|icon\.(png|svg|ico|tsx|jsx)|apple-icon\.\w+)$/i.test(path)) ??
      (await files.find(/rel=["'](shortcut )?icon["']/, CODE)),
    siteUrl: await files.find(/(NEXT_PUBLIC_SITE_URL|NEXT_PUBLIC_APP_URL|PUBLIC_SITE_URL|VITE_SITE_URL|SITE_URL)\b|metadataBase\s*:/, CODE),
    llms: files.first(['public/llms.txt', 'static/llms.txt', 'llms.txt']),
  };
}

async function firstWith(files: ProjectFiles, candidates: string[], pattern: RegExp): Promise<string | null> {
  for (const path of candidates) {
    const text = await files.read(path);
    if (text && pattern.test(text)) return path;
  }
  return null;
}

/** Problems inside an existing robots file that would hide the site. */
export async function robotsProblem(files: ProjectFiles, path: string | null): Promise<string | null> {
  if (!path || !files.has(path)) return null;
  const text = (await files.read(path)) ?? '';
  if (path.endsWith('.txt')) {
    // A "Disallow: /" in the catch-all group blocks the whole site.
    const groups = text.split(/\n(?=\s*user-agent\s*:)/i);
    const star = groups.find((group) => /user-agent\s*:\s*\*/i.test(group));
    if (star && /^\s*disallow\s*:\s*\/\s*$/im.test(star) && !/^\s*allow\s*:\s*\/\S/im.test(star)) {
      return 'robots.txt tells every search engine to skip the whole site (Disallow: /).';
    }
    return null;
  }
  // robots.ts: an unconditional disallow of "/" with no environment check.
  if (/disallow\s*:\s*['"`]\/['"`]/.test(text) && !/VERCEL_ENV|NODE_ENV|process\.env/.test(text)) {
    return 'robots tells every search engine to skip the whole site.';
  }
  return null;
}

/** Runs the Discovery checks. `siteUrl` is the production address, when known. */
export async function seoChecks(files: ProjectFiles, framework: WebFramework, siteUrl: string | undefined): Promise<MarketingCheck[]> {
  const found = await collectSeo(files, framework);
  const check = (id: string, label: string, ok: boolean, advice: string, extra: Partial<MarketingCheck> = {}): MarketingCheck => ({
    id: `seo.${id}`,
    area: 'discovery',
    label,
    status: ok ? 'ok' : 'missing',
    advice: ok ? undefined : advice,
    weight: 2,
    ...extra,
  });

  const fixable = framework === 'next-app' || framework === 'static' || framework === 'vite' || framework === 'astro' || framework === 'cra';
  const robotsIssue = await robotsProblem(files, typeof found.robots === 'string' ? found.robots : null);
  const hidden = privateRoutes(files);

  const checks: MarketingCheck[] = [
    check('title', 'SEO title and description', Boolean(found.titleAndDescription), 'Give every page a title and a one-sentence description - search results show them.', {
      technical: found.titleAndDescription ?? undefined,
    }),
    check('sitemap', 'Sitemap', Boolean(found.sitemap), 'A sitemap lists your public pages so search engines find them all.', {
      technical: typeof found.sitemap === 'string' ? found.sitemap : undefined,
      fix: fixable && !found.sitemap && (framework === 'next-app' || siteUrl) ? 'seo.sitemap' : undefined,
    }),
    robotsIssue
      ? { id: 'seo.robots', area: 'discovery', label: 'Robots.txt', status: 'warn', advice: robotsIssue, weight: 3, technical: String(found.robots) }
      : check('robots', 'Robots.txt', Boolean(found.robots), 'robots.txt tells search engines what they may crawl - and keeps private pages out.', {
          technical: typeof found.robots === 'string' ? found.robots : undefined,
          fix: fixable && !found.robots ? 'seo.robots' : undefined,
        }),
    check('canonical', 'Canonical URLs', Boolean(found.canonical), framework === 'next-app'
      ? 'Set `metadataBase` in your root layout so every page gets one canonical address.'
      : 'Add a <link rel="canonical"> so search engines index one address per page.'),
    check('opengraph', 'Open Graph metadata', Boolean(found.openGraph), 'Open Graph tags control how links to your site look when shared.'),
    {
      ...check('ogimage', 'Open Graph image', Boolean(found.ogImage), framework === 'next-app'
        ? 'Add app/opengraph-image.png (1200x630) - shared links then show a picture.'
        : 'Add an og:image (1200x630) - shared links then show a picture.'),
      status: found.ogImage ? 'ok' : 'warn',
    },
    {
      ...check('structured', 'Structured data', Boolean(found.structuredData), 'Schema.org data (e.g. Organization, SoftwareApplication) helps search engines understand the site. See docs/SEO_SETUP.md - vibe-deploy/seo builds it from facts you provide.'),
      status: found.structuredData ? 'ok' : 'optional',
      weight: 1,
    },
    check('favicon', 'Favicon', Boolean(found.favicon), 'Add a favicon - browsers and search results show it next to your name.', { weight: 1 }),
    {
      ...check('siteurl', 'Production URL', Boolean(siteUrl || found.siteUrl), 'Your production address must be known so canonical links and the sitemap point at it. Deploy once, or set marketing.siteUrl.'),
      technical: siteUrl ?? found.siteUrl ?? undefined,
    },
  ];

  if (hidden.length > 0 && typeof found.robots === 'string' && found.robots.endsWith('.txt')) {
    const text = (await files.read(found.robots)) ?? '';
    const listed = (route: string) => new RegExp(`^\\s*disallow\\s*:\\s*${route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/|\\$|\\s*$)`, 'im').test(text);
    const unlisted = hidden.filter((route) => !listed(route) && route !== '/api');
    if (unlisted.length > 0) {
      checks.push({
        id: 'seo.private',
        area: 'discovery',
        label: 'Private pages kept out of search',
        status: 'warn',
        advice: `These look private but robots.txt does not exclude them: ${unlisted.join(', ')}. Pages behind a login should also send noindex.`,
        weight: 1,
      });
    }
  }

  checks.push({
    id: 'seo.llms',
    area: 'discovery',
    label: 'llms.txt (AI search readiness)',
    status: found.llms ? 'ok' : 'optional',
    advice: found.llms ? undefined : 'An llms.txt summarises your product for AI assistants. Optional - it does not guarantee being cited.',
    fix: found.llms || !fixable ? undefined : 'seo.llms',
    weight: 0,
  });
  return checks;
}

// ---------------------------------------------------------------------------
// Files a fix creates
// ---------------------------------------------------------------------------

/** Where generated SEO files go for this framework, and in which language. */
export function seoFilePaths(files: ProjectFiles, framework: WebFramework): { robots: string; sitemap: string; llms: string } {
  const typescript = files.has('tsconfig.json');
  if (framework === 'next-app') {
    const base = appDir(files);
    const ext = typescript ? 'ts' : 'js';
    return { robots: `${base}/robots.${ext}`, sitemap: `${base}/sitemap.${ext}`, llms: 'public/llms.txt' };
  }
  const publicDir = framework === 'static' && !files.paths.some((path) => path.startsWith('public/')) ? '' : 'public/';
  return { robots: `${publicDir}robots.txt`, sitemap: `${publicDir}sitemap.xml`, llms: `${publicDir}llms.txt` };
}

// Vercel sets VERCEL_PROJECT_PRODUCTION_URL (a bare host) on every build, so the
// first production deploy already points at the real address.
const SITE_URL_EXPR = "(process.env.NEXT_PUBLIC_SITE_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : 'http://localhost:3000')).replace(/\\/$/, '')";

/** `routes` are the private routes; each becomes the two rules of disallowRules(). */
export function nextRobotsFile(typescript: boolean, routes: string[]): string {
  const disallow = disallowRules(routes);
  return `${typescript ? "import type { MetadataRoute } from 'next';\n\n" : ''}// Generated by vibe-deploy. Edit freely - it is never overwritten.
const siteUrl = ${SITE_URL_EXPR};

// Only the production deployment is indexed: previews, staging and local
// builds tell crawlers to stay away.
const isProduction = process.env.VERCEL_ENV
  ? process.env.VERCEL_ENV === 'production'
  : process.env.NODE_ENV === 'production';

${typescript ? '' : "/** @returns {import('next').MetadataRoute.Robots} */\n"}export default function robots()${typescript ? ': MetadataRoute.Robots' : ''} {
  if (!isProduction) return { rules: { userAgent: '*', disallow: '/' } };
  return {
    rules: { userAgent: '*', allow: '/', disallow: ${JSON.stringify(disallow)} },
    sitemap: \`\${siteUrl}/sitemap.xml\`,
  };
}
`;
}

export function nextSitemapFile(typescript: boolean, routes: string[]): string {
  return `${typescript ? "import type { MetadataRoute } from 'next';\n\n" : ''}// Generated by vibe-deploy from the public pages it found. Add dynamic pages
// (blog posts, products...) to the list below.
const siteUrl = ${SITE_URL_EXPR};

const routes = ${JSON.stringify(routes.length > 0 ? routes : ['/'])};

${typescript ? '' : "/** @returns {import('next').MetadataRoute.Sitemap} */\n"}export default function sitemap()${typescript ? ': MetadataRoute.Sitemap' : ''} {
  return routes.map((route) => ({
    url: \`\${siteUrl}\${route === '/' ? '' : route}\`,
    lastModified: new Date(),
  }));
}
`;
}

export function robotsTxt(routes: string[], siteUrl: string | undefined): string {
  const lines = ['# Generated by vibe-deploy. Edit freely - it is never overwritten.', 'User-agent: *', 'Allow: /', ...disallowRules(routes).map((rule) => `Disallow: ${rule}`)];
  if (siteUrl) lines.push('', `Sitemap: ${siteUrl.replace(/\/$/, '')}/sitemap.xml`);
  return `${lines.join('\n')}\n`;
}

export function sitemapXml(siteUrl: string, routes: string[]): string {
  const base = siteUrl.replace(/\/$/, '');
  const urls = (routes.length > 0 ? routes : ['/']).map((route) => `  <url><loc>${base}${route === '/' ? '/' : route}</loc></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

/** Static HTML pages, as routes. */
export function staticRoutes(files: ProjectFiles): string[] {
  return files
    .matching(/^(public\/)?[^/]*\.html$|^(public\/)?[^/]+\/index\.html$/)
    .filter((path) => !/(^|\/)(404|500)\.html$/.test(path))
    .map((path) => {
      const clean = path.replace(/^public\//, '').replace(/index\.html$/, '').replace(/\.html$/, '');
      return `/${clean}`.replace(/\/$/, '') || '/';
    })
    .sort();
}

/** Public Astro pages (src/pages/**\/*.astro, .md, .mdx, .html), as routes. Endpoints and dynamic pages are left out. */
export function astroRoutes(files: ProjectFiles): string[] {
  const routes = new Set<string>();
  for (const path of files.matching(/^src\/pages\/.+\.(astro|mdx?|html)$/)) {
    const segments = path.slice('src/pages/'.length).replace(/\.(astro|mdx?|html)$/, '').split('/');
    if (segments[segments.length - 1] === 'index') segments.pop();
    if (segments.some((segment) => segment.startsWith('[') || segment.startsWith('_'))) continue;
    if (segments.length === 1 && /^(404|500)$/.test(segments[0])) continue;
    if (segments.some((segment) => PRIVATE_ROUTES.includes(segment.toLowerCase()))) continue;
    routes.add(`/${segments.join('/')}`);
  }
  return [...routes].sort();
}

/** A plain-text summary for AI assistants, from what the project says about itself. */
export function llmsTxt(name: string, description: string | undefined, readmeIntro: string | undefined, siteUrl: string | undefined, routes: string[]): string {
  const lines = [`# ${name}`, ''];
  if (description) lines.push(`> ${description}`, '');
  if (readmeIntro) lines.push(readmeIntro.trim(), '');
  if (routes.length > 0) {
    lines.push('## Pages', '');
    for (const route of routes) lines.push(`- [${route === '/' ? 'Home' : route}](${siteUrl ? `${siteUrl.replace(/\/$/, '')}${route === '/' ? '/' : route}` : route})`);
    lines.push('');
  }
  lines.push('<!-- Generated by vibe-deploy from package.json and README.md. Review and edit before publishing. -->', '');
  return lines.join('\n');
}

/** The first prose paragraph of a README (skips headings, badges and code). */
export function readmeIntro(readme: string | null): string | undefined {
  if (!readme) return undefined;
  const paragraphs = readme.replace(/```[\s\S]*?```/g, '').split(/\r?\n\s*\r?\n/);
  const prose = paragraphs.map((block) => block.trim()).find((block) => block && !block.startsWith('#') && !block.startsWith('[!') && !block.startsWith('<') && !/^!\[/.test(block) && !/^[|>-]/.test(block));
  return prose ? prose.replace(/\s+/g, ' ').slice(0, 600) : undefined;
}

