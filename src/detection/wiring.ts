/**
 * Cross-app wiring: the settings that connect a website to its backend.
 *
 * A website that calls a separate API reads the API's address from a public
 * variable (VITE_API_BASE_URL, NEXT_PUBLIC_API_URL...), and the API only
 * answers browsers from origins it allows (CORS_ORIGINS, FRONTEND_URL...).
 * Neither address exists before the first deploy, so `init` writes them as
 * `{{backend.url}}` / `{{web.url}}` placeholders the deploy fills in.
 *
 * Read-only.
 */
import { join } from 'node:path';
import { listDir, pathExists, readText } from '../utils/fs.js';
import type { DetectedBackend } from './backend.js';
import { isTestFile } from './python.js';

export interface EnvWiring {
  /** Website variables -> value, e.g. VITE_API_BASE_URL -> "{{backend.url}}". */
  public: Record<string, string>;
  /** Backend variables -> value, e.g. CORS_ORIGINS -> '["{{web.url}}"]'. */
  backend: Record<string, string>;
}

/** Prefixes a framework builds into the browser bundle. */
const PUBLIC_PREFIX = /^(NEXT_PUBLIC_|NUXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_|VUE_APP_|EXPO_PUBLIC_|GATSBY_|NG_APP_)/;

/** Values the browser reads that are built in, never set by anyone (Vite's import.meta.env.DEV...). */
export const BUILT_IN_ENV = new Set(['DEV', 'PROD', 'MODE', 'BASE_URL', 'SSR', 'NODE_ENV']);

/** A public variable holding the backend's address: VITE_API_BASE_URL, NEXT_PUBLIC_BACKEND_URL... */
export function looksLikeBackendUrl(name: string): boolean {
  const prefix = name.match(PUBLIC_PREFIX);
  if (!prefix) return false;
  const words = name.slice(prefix[0].length).split('_').filter(Boolean);
  if (words.length < 2) return false;
  // A dev proxy target, a websocket, a key: not the address the live site calls.
  if (words.some((word) => /^(DEV|LOCAL|LOCALHOST|MOCK|TEST|PROXY|WS|WSS|SOCKET|DOCS|KEY|TOKEN|SECRET|STAGING)$/.test(word))) return false;
  return /^(URL|URI|ORIGIN|HOST|ENDPOINT|BASE|ROOT)$/.test(words[words.length - 1]) && words.slice(0, -1).some((word) => /^(API|BACKEND|SERVER)$/.test(word));
}

/** A backend setting holding the website's address: CORS_ORIGINS, ALLOWED_ORIGINS, FRONTEND_URL... */
export function looksLikeWebOrigin(name: string): boolean {
  return /^(?:BACKEND_)?CORS_(?:ALLOW(?:ED)?_)?ORIGINS?$|^ALLOWED_ORIGINS?$|^(?:FRONTEND|WEB|WEBSITE|CLIENT)_(?:URL|ORIGINS?|BASE_URL)$/.test(name.toUpperCase());
}

const WEB_SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|astro)$/;
const WEB_SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '__tests__']);
/** Backend folders next to a website at the repository root. */
const TOP_LEVEL_SKIP = new Set(['public', 'api', 'backend', 'server', 'venv']);

/** Environment variable names the website's code and .env templates mention. */
export async function websiteEnvNames(webDir: string): Promise<string[]> {
  const names = new Set<string>();
  for (const file of ['.env.example', '.env.sample', '.env.template', '.env.local.example', '.env.development', '.env.production']) {
    for (const line of ((await readText(join(webDir, file))) ?? '').split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})\s*=/);
      if (match) names.add(match[1]);
    }
  }

  const queue = [''];
  let visited = 0;
  while (queue.length > 0 && visited < 600) {
    const current = queue.shift() as string;
    for (const entry of await listDir(join(webDir, current))) {
      if (entry.startsWith('.') || WEB_SKIP.has(entry) || (!current && TOP_LEVEL_SKIP.has(entry))) continue;
      const rel = current ? `${current}/${entry}` : entry;
      if (WEB_SOURCE.test(entry)) {
        if (isTestFile(rel)) continue;
        visited += 1;
        const text = (await readText(join(webDir, rel))) ?? '';
        for (const match of text.matchAll(/(?:import\.meta\.env|process\.env)(?:\.|\[\s*['"])([A-Z][A-Z0-9_]*)/g)) names.add(match[1]);
        // SvelteKit: import { PUBLIC_API_URL } from '$env/static/public'
        for (const match of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]\$env\/(?:static|dynamic)\/public['"]/g)) {
          for (const name of match[1].split(',')) if (/^\s*[A-Z][A-Z0-9_]*\s*$/.test(name)) names.add(name.trim());
        }
      } else if (!entry.includes('.')) {
        queue.push(rel);
      }
    }
  }
  return [...names].filter((name) => !BUILT_IN_ENV.has(name)).sort();
}

/**
 * The placeholders to write for a website + backend project. A backend list
 * setting read by pydantic-settings (`cors_origins: list[str]`) is decoded as
 * JSON before any validator runs, so it gets a JSON array.
 */
export async function detectWiring(webDir: string, backend: DetectedBackend): Promise<EnvWiring> {
  const wiring: EnvWiring = { public: {}, backend: {} };
  for (const name of await websiteEnvNames(webDir)) {
    if (looksLikeBackendUrl(name)) wiring.public[name] = '{{backend.url}}';
  }

  const settings = new Map((backend.settings ?? []).map((setting) => [setting.env, setting]));
  const names = new Set([...settings.keys(), ...(backend.envReads ?? []).map((read) => read.name), ...(backend.envTemplate ?? [])]);
  for (const name of [...names].sort()) {
    if (!looksLikeWebOrigin(name)) continue;
    wiring.backend[name] = settings.get(name)?.json ? '["{{web.url}}"]' : '{{web.url}}';
  }
  return wiring;
}

/**
 * The path the website's health probe asks for. Static sites (Vite, Create
 * React App, Astro, plain HTML) have no server route, so "/"; Next.js keeps
 * /api/health only when the app has that route.
 */
export async function websiteHealthPath(webDir: string, framework: string | null): Promise<string> {
  if (framework !== 'nextjs') return '/';
  for (const base of ['', 'src/']) {
    for (const name of ['health', 'healthz']) {
      for (const file of [`${base}app/api/${name}/route`, `${base}pages/api/${name}`, `${base}pages/api/${name}/index`]) {
        for (const extension of ['ts', 'js', 'tsx', 'jsx', 'mjs']) {
          if (await pathExists(join(webDir, `${file}.${extension}`))) return `/api/${name}`;
        }
      }
    }
  }
  return '/';
}
