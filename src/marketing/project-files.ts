/**
 * A read-only index of the project's source and public files, shared by the
 * marketing checks so each file is read once.
 *
 * Only the app's own code is indexed: dependencies, build output and virtual
 * environments are skipped, and the walk is bounded so a huge repository
 * cannot stall a check.
 */
import { join, relative } from 'node:path';
import { readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { pathExists, readJson, readText } from '../utils/fs.js';

async function entries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

const SKIP = new Set(['node_modules', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.vercel', '.vibe-deploy', 'coverage', 'venv', 'env', '__pycache__', 'site-packages', '.git']);
const TEXT = /\.(tsx?|jsx?|mjs|cjs|vue|svelte|astro|html?|py|md|mdx|txt|xml|json|ya?ml|toml)$/i;
const MAX_FILES = 1500;
const MAX_BYTES = 400_000;

interface PackageJson {
  name?: string;
  description?: string;
  homepage?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export class ProjectFiles {
  private readonly cache = new Map<string, string | null>();

  private constructor(
    readonly root: string,
    /** Relative paths, forward slashes, sorted. */
    readonly paths: string[],
    readonly packageJson: PackageJson | null,
  ) {}

  /** Indexes `root`, or `root/webRoot` when the website lives in a subfolder. */
  static async load(root: string): Promise<ProjectFiles> {
    const paths: string[] = [];
    const queue = [root];
    while (queue.length > 0 && paths.length < MAX_FILES) {
      const dir = queue.shift() as string;
      for (const dirent of await entries(dir)) {
        const entry = dirent.name;
        if (SKIP.has(entry) || (entry.startsWith('.') && entry !== '.well-known')) continue;
        const full = join(dir, entry);
        // Route folders can look like files (SvelteKit's `src/routes/sitemap.xml/`),
        // so folders are told apart by type, not by name.
        if (dirent.isDirectory() || (dirent.isSymbolicLink() && !/\.[a-z0-9]+$/i.test(entry))) {
          queue.push(full);
        } else if (TEXT.test(entry) || /^(robots\.txt|llms\.txt|favicon\.\w+|icon\.\w+|apple-icon\.\w+|opengraph-image\.\w+|twitter-image\.\w+|og[-_]?image\.\w+)$/i.test(entry)) {
          paths.push(relative(root, full).replace(/\\/g, '/'));
        }
      }
    }
    paths.sort();
    return new ProjectFiles(root, paths, await readJson<PackageJson>(join(root, 'package.json')));
  }

  /** Dependencies and devDependencies together. */
  get dependencies(): Record<string, string> {
    return { ...(this.packageJson?.dependencies ?? {}), ...(this.packageJson?.devDependencies ?? {}) };
  }

  hasDependency(...names: string[]): string | null {
    const deps = this.dependencies;
    return names.find((name) => name in deps) ?? null;
  }

  has(path: string): boolean {
    return this.paths.includes(path);
  }

  /** The first of `candidates` that exists. */
  first(candidates: string[]): string | null {
    return candidates.find((candidate) => this.has(candidate)) ?? null;
  }

  matching(pattern: RegExp): string[] {
    return this.paths.filter((path) => pattern.test(path));
  }

  async read(path: string): Promise<string | null> {
    if (!this.cache.has(path)) {
      const text = await readText(join(this.root, path));
      this.cache.set(path, text && text.length <= MAX_BYTES ? text : null);
    }
    return this.cache.get(path) ?? null;
  }

  /** Source files (code and markup) whose content matches `pattern`. */
  async grep(pattern: RegExp, scope: RegExp = /\.(tsx?|jsx?|mjs|cjs|vue|svelte|astro|html?|py)$/i): Promise<string[]> {
    const hits: string[] = [];
    for (const path of this.paths) {
      if (!scope.test(path)) continue;
      const text = await this.read(path);
      if (text && pattern.test(text)) hits.push(path);
    }
    return hits;
  }

  /** The first source file matching `pattern`, or null. */
  async find(pattern: RegExp, scope?: RegExp): Promise<string | null> {
    return (await this.grep(pattern, scope))[0] ?? null;
  }

  async exists(path: string): Promise<boolean> {
    return this.has(path) || pathExists(join(this.root, path));
  }
}
