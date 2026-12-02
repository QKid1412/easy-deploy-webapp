/**
 * Vercel Web Analytics, in the app's code.
 *
 * Switching Web Analytics on for a Vercel project is not enough: the page has
 * to load Vercel's script, which the `@vercel/analytics` package adds. This
 * module checks whether the app already does that and, when asked, wires it
 * in for the common layouts:
 *
 *   Next.js App Router    app/layout.tsx      <Analytics /> before </body>
 *   Next.js Pages Router  pages/_app.tsx      <Analytics /> after <Component />
 *   Vite / React          src/main.tsx        inject()
 *
 * The package is installed first; files are only edited once that worked, so
 * a failure never leaves the project half-changed.
 */
import { join, relative } from 'node:path';
import type { VibeConfig } from '../config/schema.js';
import { listDir, pathExists, readJson, readText, writeText } from '../utils/fs.js';
import { run } from '../utils/exec.js';

export const ANALYTICS_PACKAGE = '@vercel/analytics';
export const ANALYTICS_DOCS = 'https://vercel.com/docs/analytics/quickstart';

export type AnalyticsTarget =
  | { kind: 'next-app'; file: string }
  | { kind: 'next-pages'; file: string; create: boolean }
  | { kind: 'vite'; file: string };

export interface AnalyticsStatus {
  /** Absolute path of the website's folder. */
  webRoot: string;
  /** The package is a dependency. */
  installed: boolean;
  /** Source code imports the package - visits will be reported. */
  wired: boolean;
  /** Where it can be added automatically, or null when it cannot. */
  target: AnalyticsTarget | null;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun';
}

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const SOURCE = /\.(tsx?|jsx?|mjs|vue|svelte|astro)$/;

async function firstExisting(root: string, candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (await pathExists(join(root, candidate))) return candidate;
  }
  return null;
}

/** True when any source file imports the analytics package. */
async function importsAnalytics(webRoot: string): Promise<boolean> {
  const queue = ['app', 'src', 'pages', 'components', 'lib']
    .map((dir) => join(webRoot, dir));
  for (const entry of await listDir(webRoot)) {
    if (SOURCE.test(entry)) queue.push(join(webRoot, entry));
  }

  let visited = 0;
  while (queue.length > 0 && visited < 800) {
    const current = queue.shift() as string;
    if (SOURCE.test(current)) {
      visited += 1;
      const text = await readText(current);
      if (text?.includes(ANALYTICS_PACKAGE)) return true;
      continue;
    }
    const name = current.split(/[\\/]/).pop() ?? '';
    if (name === 'node_modules' || name.startsWith('.')) continue;
    for (const entry of await listDir(current)) queue.push(join(current, entry));
  }
  return false;
}

async function packageManager(webRoot: string, projectRoot: string): Promise<AnalyticsStatus['packageManager']> {
  for (const dir of [webRoot, projectRoot]) {
    if (await pathExists(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
    if (await pathExists(join(dir, 'yarn.lock'))) return 'yarn';
    if ((await pathExists(join(dir, 'bun.lockb'))) || (await pathExists(join(dir, 'bun.lock')))) return 'bun';
  }
  return 'npm';
}

async function findTarget(webRoot: string, deps: Record<string, string>): Promise<AnalyticsTarget | null> {
  if ('next' in deps) {
    const layout = await firstExisting(webRoot, ['app', 'src/app'].flatMap((dir) =>
      ['layout.tsx', 'layout.jsx', 'layout.js', 'layout.ts'].map((file) => `${dir}/${file}`)));
    if (layout) return { kind: 'next-app', file: layout };

    const app = await firstExisting(webRoot, ['pages', 'src/pages'].flatMap((dir) =>
      ['_app.tsx', '_app.jsx', '_app.js', '_app.ts'].map((file) => `${dir}/${file}`)));
    if (app) return { kind: 'next-pages', file: app, create: false };

    const pagesDir = await firstExisting(webRoot, ['pages', 'src/pages']);
    if (pagesDir) {
      const typescript = await pathExists(join(webRoot, 'tsconfig.json'));
      return { kind: 'next-pages', file: `${pagesDir}/_app.${typescript ? 'tsx' : 'jsx'}`, create: true };
    }
    return null;
  }

  if ('vite' in deps || 'react' in deps || 'vue' in deps || 'svelte' in deps) {
    const entry = await firstExisting(webRoot, ['src/main.tsx', 'src/main.ts', 'src/main.jsx', 'src/main.js', 'src/index.tsx', 'src/index.jsx', 'src/index.js', 'src/index.ts']);
    if (entry) return { kind: 'vite', file: entry };
  }
  return null;
}

/** Checks whether the website reports visits to Vercel Web Analytics. */
export async function inspectAnalytics(projectRoot: string, config: VibeConfig): Promise<AnalyticsStatus> {
  const webRoot = join(projectRoot, config.deployment.rootDirectory ?? '');
  const pkg = await readJson<PackageJson>(join(webRoot, 'package.json'));
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };

  return {
    webRoot,
    installed: ANALYTICS_PACKAGE in deps,
    wired: await importsAnalytics(webRoot),
    target: pkg ? await findTarget(webRoot, deps) : null,
    packageManager: await packageManager(webRoot, projectRoot),
  };
}

/** Plain-English instructions for when it cannot be added automatically. */
export function manualInstructions(manager: AnalyticsStatus['packageManager'] = 'npm'): string[] {
  return [
    `Install the package: ${manager} ${manager === 'npm' ? 'install' : 'add'} ${ANALYTICS_PACKAGE}`,
    'Next.js: add <Analytics /> from "@vercel/analytics/next" inside <body> in your root layout.',
    'Other frameworks: call inject() from "@vercel/analytics" once in your app\'s entry file.',
    `Details: ${ANALYTICS_DOCS}`,
  ];
}

// ---------------------------------------------------------------------------
// Source edits (pure, so they can be tested without touching disk)
// ---------------------------------------------------------------------------

/** Inserts `line` after the last top-level import (or after directives). */
export function addImport(source: string, line: string): string {
  if (source.includes(line)) return source;
  const imports = [...source.matchAll(/^import\s[\s\S]*?(?:from\s*)?['"][^'"\n]+['"];?[ \t]*$/gm)];
  if (imports.length > 0) {
    const last = imports[imports.length - 1];
    const end = (last.index ?? 0) + last[0].length;
    return `${source.slice(0, end)}\n${line}${source.slice(end)}`;
  }
  const directive = source.match(/^(?:\s*(['"])use (?:client|strict)\1;?[ \t]*\n)+/);
  const at = directive ? directive[0].length : 0;
  return `${source.slice(0, at)}${line}\n${at === 0 ? '\n' : ''}${source.slice(at)}`;
}

/** App Router: `<Analytics />` just before `</body>`. Null when there is no </body>. */
export function wireNextApp(source: string): string | null {
  const body = source.lastIndexOf('</body>');
  if (body === -1) return null;
  const lineStart = source.lastIndexOf('\n', body) + 1;
  const indent = source.slice(lineStart, body).match(/^\s*/)?.[0] ?? '';
  const inserted = `${source.slice(0, lineStart)}${indent}  <Analytics />\n${source.slice(lineStart)}`;
  return addImport(inserted, "import { Analytics } from '@vercel/analytics/next';");
}

/** Pages Router: `<Analytics />` next to `<Component {...pageProps} />`. */
export function wireNextPages(source: string): string | null {
  const pattern = /<Component\s+\{\s*\.\.\.pageProps\s*\}\s*\/>/;
  if (!pattern.test(source)) return null;
  const wired = source.replace(pattern, (match) => `<>\n      ${match}\n      <Analytics />\n    </>`);
  return addImport(wired, "import { Analytics } from '@vercel/analytics/next';");
}

/** A fresh pages/_app file, for a Pages Router app that has none yet. */
export function nextPagesApp(typescript: boolean): string {
  return `${typescript ? "import type { AppProps } from 'next/app';\n" : ''}import { Analytics } from '@vercel/analytics/next';

export default function App({ Component, pageProps }${typescript ? ': AppProps' : ''}) {
  return (
    <>
      <Component {...pageProps} />
      <Analytics />
    </>
  );
}
`;
}

/** Vite / React / Vue entry: `inject()` once, after the imports. */
export function wireVite(source: string): string {
  const importLine = "import { inject } from '@vercel/analytics';";
  const withImport = addImport(source, importLine);
  if (/\binject\(\s*\)/.test(source)) return withImport;
  const at = withImport.indexOf(importLine) + importLine.length;
  return `${withImport.slice(0, at)}\n\ninject();${withImport.slice(at)}`;
}

// ---------------------------------------------------------------------------
// Applying it
// ---------------------------------------------------------------------------

export type PackageInstaller = (
  cwd: string,
  manager: AnalyticsStatus['packageManager'],
  name: string,
) => Promise<{ ok: boolean; message?: string }>;

const defaultInstaller: PackageInstaller = async (cwd, manager, name) => {
  const args = manager === 'npm' ? ['install', name] : ['add', name];
  const result = await run(manager, args, { cwd, timeout: 5 * 60 * 1000 });
  return { ok: result.ok, message: result.stderr || result.stdout };
};

export interface AddResult {
  ok: boolean;
  /** Files written, relative to the project root. */
  changed: string[];
  /** Why it did not work, in plain English. */
  problem?: string;
}

/** Installs the package and wires the component in. Idempotent. */
export async function addAnalytics(
  projectRoot: string,
  status: AnalyticsStatus,
  installer: PackageInstaller = defaultInstaller,
): Promise<AddResult> {
  if (status.wired) return { ok: true, changed: [] };
  const target = status.target;
  if (!target) {
    return { ok: false, changed: [], problem: "I don't know where to add it in this kind of app." };
  }

  // Work out the edit first: nothing is installed if the file can't be changed.
  const path = join(status.webRoot, target.file);
  const source = target.kind === 'next-pages' && target.create ? null : await readText(path);
  let next: string | null;
  if (target.kind === 'next-app') next = source === null ? null : wireNextApp(source);
  else if (target.kind === 'next-pages') {
    next = target.create ? nextPagesApp(target.file.endsWith('.tsx')) : source === null ? null : wireNextPages(source);
  }
  else next = source === null ? null : wireVite(source);

  if (next === null) {
    return { ok: false, changed: [], problem: `I couldn't find where to add it in ${target.file}.` };
  }

  const changed: string[] = [];
  if (!status.installed) {
    const installed = await installer(status.webRoot, status.packageManager, ANALYTICS_PACKAGE);
    if (!installed.ok) {
      return { ok: false, changed, problem: `Installing ${ANALYTICS_PACKAGE} failed: ${installed.message ?? 'unknown error'}` };
    }
    changed.push(relative(projectRoot, join(status.webRoot, 'package.json')).replace(/\\/g, '/'));
  }

  await writeText(path, next);
  changed.push(relative(projectRoot, path).replace(/\\/g, '/'));
  return { ok: true, changed };
}
