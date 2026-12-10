/**
 * Safe automatic fixes for `marketing-check --fix`.
 *
 * A fix is planned first (every file it would create or change, with the
 * exact content) and only applied after the user has seen that plan. The
 * rules that keep it safe:
 *
 *  - creating a file never replaces one: if it exists by the time we write,
 *    the fix is skipped;
 *  - the only edit to an existing file is the Vercel Analytics wiring, which
 *    shows the changed lines and installs the package before touching code;
 *  - anything that depends on how the app is built (metadata, structured
 *    data, business logic) is advice, never an automatic change.
 */
import { dirname, join } from 'node:path';
import { lstat, mkdir } from 'node:fs/promises';
import type { VibeConfig } from '../config/schema.js';
import { readText, writeText } from '../utils/fs.js';
import {
  addAnalytics,
  inspectAnalytics,
  nextPagesApp,
  wireNextApp,
  wireNextPages,
  wireVite,
  type PackageInstaller,
} from '../analytics/vercel-analytics.js';
import { ProjectFiles } from './project-files.js';
import {
  astroRoutes,
  collectSeo,
  detectFramework,
  llmsTxt,
  nextAppRoutes,
  nextRobotsFile,
  nextSitemapFile,
  privateRoutes,
  readmeIntro,
  robotsTxt,
  seoFilePaths,
  sitemapXml,
  staticRoutes,
} from './seo.js';
import { LAUNCH_KIT_PATH, launchKit } from './distribution.js';

export interface FileChange {
  /** Relative to the project root. */
  path: string;
  kind: 'create' | 'edit';
  before?: string;
  after: string;
}

export interface FixPlan {
  id: string;
  title: string;
  why: string;
  changes: FileChange[];
  /** A package the fix installs first, e.g. "@vercel/analytics". */
  install?: string;
}

export interface FixContext {
  projectRoot: string;
  webRoot: string;
  config: VibeConfig | null;
  siteUrl?: string;
}

/** Plans the fix, or returns null when it no longer applies. */
export async function planFix(id: string, context: FixContext): Promise<FixPlan | null> {
  const webDir = join(context.projectRoot, context.webRoot);
  const files = await ProjectFiles.load(webDir);
  const framework = detectFramework(files);
  const paths = seoFilePaths(files, framework);
  const typescript = files.has('tsconfig.json');
  const rel = (path: string) => (context.webRoot ? `${context.webRoot.replace(/\/$/, '')}/${path}` : path);
  const create = async (path: string, content: string): Promise<FileChange[]> =>
    (await entryExists(join(context.projectRoot, path))) ? [] : [{ path, kind: 'create', after: content }];

  switch (id) {
    case 'seo.robots': {
      // Any existing robots (robots.txt, a route handler, a package) wins.
      if ((await collectSeo(files, framework)).robots) return null;
      const disallow = privateRoutes(files);
      const content = framework === 'next-app' ? nextRobotsFile(typescript, disallow) : robotsTxt(disallow, context.siteUrl);
      const changes = await create(rel(paths.robots), content);
      return changes.length === 0 ? null : {
        id,
        title: `Create ${rel(paths.robots)}`,
        why: framework === 'next-app'
          ? 'Lets search engines crawl the production site, keeps private pages out, and blocks previews and staging.'
          : 'Lets search engines crawl the site and keeps private pages out.',
        changes,
      };
    }
    case 'seo.sitemap': {
      if ((await collectSeo(files, framework)).sitemap) return null;
      if (framework === 'next-app') {
        const changes = await create(rel(paths.sitemap), nextSitemapFile(typescript, nextAppRoutes(files)));
        return changes.length === 0 ? null : { id, title: `Create ${rel(paths.sitemap)}`, why: 'Lists your public pages for search engines (dynamic pages can be added to it).', changes };
      }
      if (!context.siteUrl) return null; // A static sitemap needs absolute URLs.
      const changes = await create(rel(paths.sitemap), sitemapXml(context.siteUrl, framework === 'astro' ? astroRoutes(files) : staticRoutes(files)));
      return changes.length === 0 ? null : { id, title: `Create ${rel(paths.sitemap)}`, why: 'Lists your public pages for search engines.', changes };
    }
    case 'seo.llms': {
      const readme = (await readText(join(context.projectRoot, 'README.md'))) ?? (await readText(join(webDir, 'README.md')));
      const name = files.packageJson?.name ?? context.config?.projectName ?? 'My app';
      const routes = framework === 'next-app' ? nextAppRoutes(files) : framework === 'astro' ? astroRoutes(files) : staticRoutes(files);
      const changes = await create(rel(paths.llms), llmsTxt(name, files.packageJson?.description, readmeIntro(readme), context.siteUrl, routes));
      return changes.length === 0 ? null : { id, title: `Create ${rel(paths.llms)}`, why: 'A plain summary of the product for AI assistants. Review it - it is drafted from your README.', changes };
    }
    case 'dist.launchkit': {
      const readme = await readText(join(context.projectRoot, 'README.md'));
      const name = files.packageJson?.name ?? context.config?.projectName ?? 'My app';
      const changes = await create(LAUNCH_KIT_PATH, launchKit({ name, description: files.packageJson?.description, readme, siteUrl: context.siteUrl }));
      return changes.length === 0 ? null : { id, title: `Create ${LAUNCH_KIT_PATH}`, why: 'Drafts for Product Hunt, Hacker News, Indie Hackers and BetaList. Nothing is posted anywhere.', changes };
    }
    case 'analytics.vercel': {
      const status = await inspectAnalytics(context.projectRoot, (context.config ?? { deployment: { rootDirectory: context.webRoot } }) as VibeConfig);
      if (status.wired || !status.target) return null;
      const path = join(status.webRoot, status.target.file);
      const before = status.target.kind === 'next-pages' && status.target.create ? undefined : ((await readText(path)) ?? undefined);
      const after =
        status.target.kind === 'next-app'
          ? before && wireNextApp(before)
          : status.target.kind === 'next-pages'
            ? status.target.create
              ? nextPagesApp(status.target.file.endsWith('.tsx'))
              : before && wireNextPages(before)
            : before && wireVite(before);
      if (!after) return null;
      return {
        id,
        title: 'Add Vercel Analytics to the app',
        why: 'Vercel Analytics is on, but visits are only counted once the page loads @vercel/analytics.',
        install: status.installed ? undefined : '@vercel/analytics',
        changes: [{ path: rel(status.target.file), kind: before === undefined ? 'create' : 'edit', before, after }],
      };
    }
    default:
      return null;
  }
}

export interface ApplyResult {
  applied: string[];
  skipped: Array<{ path: string; reason: string }>;
}

/**
 * True for anything at `target`, including a symlink whose target is missing
 * (pathExists follows links and would call a dangling one absent - and
 * writing would then go through it).
 */
async function entryExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** Writes a planned fix. Re-checks that a file to create still does not exist. */
export async function applyFix(plan: FixPlan, context: FixContext, installer?: PackageInstaller): Promise<ApplyResult> {
  if (plan.id === 'analytics.vercel') {
    const status = await inspectAnalytics(context.projectRoot, (context.config ?? { deployment: { rootDirectory: context.webRoot } }) as VibeConfig);
    const result = await addAnalytics(context.projectRoot, status, installer);
    return result.ok
      ? { applied: result.changed, skipped: [] }
      : { applied: [], skipped: [{ path: plan.changes[0]?.path ?? '', reason: result.problem ?? 'not applied' }] };
  }

  const result: ApplyResult = { applied: [], skipped: [] };
  for (const change of plan.changes) {
    const target = join(context.projectRoot, change.path);
    if (change.kind === 'create' && (await entryExists(target))) {
      result.skipped.push({ path: change.path, reason: 'it already exists - left untouched' });
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeText(target, change.after);
    result.applied.push(change.path);
  }
  return result;
}

/**
 * A compact line diff: "+" added, "-" removed, unchanged lines omitted except
 * one line of context around each change.
 */
export function lineDiff(before: string | undefined, after: string): string[] {
  if (before === undefined) return after.replace(/\n$/, '').split('\n').map((line) => `+ ${line}`);
  const a = before.split('\n');
  const b = after.split('\n');
  // Longest common subsequence table - files here are small.
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const ops: Array<{ sign: ' ' | '+' | '-'; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ sign: ' ', line: a[i] });
      i += 1;
      j += 1;
    } else if (j < b.length && (i >= a.length || lcs[i][j + 1] >= lcs[i + 1][j])) {
      ops.push({ sign: '+', line: b[j] });
      j += 1;
    } else {
      ops.push({ sign: '-', line: a[i] });
      i += 1;
    }
  }
  const keep = new Set<number>();
  ops.forEach((op, index) => {
    if (op.sign !== ' ') for (const near of [index - 1, index, index + 1]) keep.add(near);
  });
  return ops.filter((_op, index) => keep.has(index)).map((op) => `${op.sign} ${op.line}`);
}
