/**
 * A closer look at a Python backend: what `backend.ts` needs beyond "which
 * framework is this" to produce a Render service that actually starts.
 *
 *   - the requirements file to install, so a PostgreSQL driver is installed
 *     (a project may keep it in requirements-postgres.txt, or an extra);
 *   - the SQLAlchemy URL scheme for that driver (Neon hands out
 *     `postgresql://`, which SQLAlchemy maps to a driver that may be missing);
 *   - the health route, so Render probes a path that exists;
 *   - the settings the code reads (pydantic-settings fields, os.environ),
 *     which ones it cannot start without, and which have an unsafe default.
 *
 * Deliberately conservative: when something cannot be worked out for sure
 * the answer is "unknown" (no health path, no scheme, a warning), never a
 * guess that would make the deploy fail.
 *
 * Read-only: nothing is written, nothing is run.
 */
import { join, posix } from 'node:path';
import { listDir, readText } from '../utils/fs.js';
import { looksSecret } from '../environment/manifest.js';

// ---------------------------------------------------------------------------
// Package names
// ---------------------------------------------------------------------------

/**
 * Extracts package names from requirements.txt / pyproject.toml / Pipfile /
 * setup.py text. Deliberately forgiving: a missed package only costs a
 * suggestion, never a wrong deploy.
 */
export function parsePythonPackages(text: string): string[] {
  const names = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line || line.startsWith('-') || line.startsWith('[')) continue;
    // requirements.txt: "fastapi[standard]>=0.110"; Pipfile: fastapi = "*";
    // pyproject: "fastapi>=0.110", (inside a dependencies array)
    const match = line.match(/^["']?([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:[<>=!~;,"'\s]|$)/);
    if (match) names.add(normalise(match[1]));
  }
  // setup.py install_requires=["flask", ...] and pyproject inline arrays
  for (const match of text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:[<>=!~][^"']*)?["']/g)) {
    names.add(normalise(match[1]));
  }
  return [...names];
}

function normalise(name: string): string {
  return name.toLowerCase().replace(/_/g, '-');
}

export type PostgresDriver = 'psycopg' | 'psycopg2' | 'asyncpg' | 'pg8000';

const DRIVER_PACKAGES: Record<string, PostgresDriver> = {
  psycopg: 'psycopg',
  'psycopg-binary': 'psycopg',
  'psycopg-c': 'psycopg',
  psycopg2: 'psycopg2',
  'psycopg2-binary': 'psycopg2',
  asyncpg: 'asyncpg',
  pg8000: 'pg8000',
};

/** The PostgreSQL drivers a package list installs. */
export function postgresDrivers(packages: Iterable<string>): PostgresDriver[] {
  const found = new Set<PostgresDriver>();
  for (const name of packages) {
    const driver = DRIVER_PACKAGES[name];
    if (driver) found.add(driver);
  }
  return [...found];
}

/** Packages that reach PostgreSQL only through a driver installed next to them. */
const NEEDS_DRIVER = ['sqlalchemy', 'sqlmodel', 'flask-sqlalchemy', 'alembic', 'dj-database-url', 'databases', 'tortoise-orm', 'peewee'];
/** Packages that mean SQLAlchemy builds the engine from the URL. */
const SQLALCHEMY_PACKAGES = ['sqlalchemy', 'sqlmodel', 'flask-sqlalchemy', 'alembic'];

/** The driver to name when none is installed. */
export const DRIVER_TO_ADD = 'psycopg[binary]';

// ---------------------------------------------------------------------------
// Requirements files
// ---------------------------------------------------------------------------

interface RequirementsRead {
  packages: string[];
  /** Every file read, following `-r` includes (posix, relative to the backend). */
  files: string[];
}

async function readRequirements(dir: string, file: string, seen = new Set<string>()): Promise<RequirementsRead> {
  const key = posix.normalize(file);
  if (seen.has(key)) return { packages: [], files: [] };
  seen.add(key);
  const text = await readText(join(dir, key));
  if (text === null) return { packages: [], files: [] };

  const packages = new Set(parsePythonPackages(text));
  const files = [key];
  for (const match of text.matchAll(/^\s*(?:-r|--requirement)(?:\s+|=)(\S+)/gm)) {
    const inner = await readRequirements(dir, posix.join(posix.dirname(key), match[1]), seen);
    for (const name of inner.packages) packages.add(name);
    files.push(...inner.files);
  }
  return { packages: [...packages], files };
}

/** Files that are never what production installs (by a word in their name). */
const NOT_PRODUCTION = /^(dev|develop|development|test|tests|testing|lint|doc|docs|ci|local|typing|mypy|optional|extra|extras)$/i;

function productionFile(name: string): boolean {
  const words = name.replace(/^requirements/i, '').replace(/\.txt$/i, '').split(/[-_./]+/).filter(Boolean);
  return !words.some((word) => NOT_PRODUCTION.test(word));
}

/** Other requirements files in the backend root, most production-like first. */
async function requirementCandidates(dir: string): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await listDir(dir)) {
    if (/^requirements[-_.].+\.txt$/i.test(entry)) names.push(entry);
  }
  for (const entry of await listDir(join(dir, 'requirements'))) {
    if (entry.endsWith('.txt')) names.push(`requirements/${entry}`);
  }
  const rank = (name: string) =>
    /postgres|psql|pg\b|[-_]pg/i.test(name) ? 0 : /prod/i.test(name) ? 1 : /base|common/i.test(name) ? 3 : 2;
  return names
    .filter(productionFile)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

// --- pyproject.toml / Pipfile ---------------------------------------------

/** `[section]` -> its text. */
function tomlSections(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  let current = '';
  let body: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/);
    if (header) {
      sections.set(current, `${sections.get(current) ?? ''}${body.join('\n')}\n`);
      current = header[1];
      body = [];
    } else {
      body.push(line);
    }
  }
  sections.set(current, `${sections.get(current) ?? ''}${body.join('\n')}\n`);
  return sections;
}

/** The strings of a TOML array `key = [ ... ]` (brackets inside strings, like "psycopg[binary]", are fine). */
function tomlArray(body: string, key: string): string[] | null {
  const start = body.match(new RegExp(`^\\s*["']?${key.replace(/[.-]/g, '\\$&')}["']?\\s*=\\s*\\[`, 'm'));
  if (!start || start.index === undefined) return null;
  const values: string[] = [];
  let quote: string | null = null;
  let current = '';
  for (let index = start.index + start[0].length; index < body.length; index += 1) {
    const char = body[index];
    if (quote) {
      if (char === quote) {
        values.push(current);
        current = '';
        quote = null;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '#') {
      while (index < body.length && body[index] !== '\n') index += 1;
    } else if (char === ']') {
      break;
    }
  }
  return values;
}

function requirementName(spec: string): string | null {
  const match = spec.match(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/);
  return match ? normalise(match[1]) : null;
}

/** Keys of a TOML table like `[tool.poetry.dependencies]`. */
function tomlKeys(body: string): string[] {
  const keys: string[] = [];
  for (const match of body.matchAll(/^\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*=/gm)) keys.push(normalise(match[1]));
  return keys;
}

interface DependencyGroups {
  /** What a plain install gets. Null when the file could not be read that precisely. */
  main: string[] | null;
  /** Optional extras (`pip install ".[name]"`). */
  extras: Record<string, string[]>;
}

function pyprojectGroups(text: string): DependencyGroups {
  const sections = tomlSections(text);
  const project = tomlArray(sections.get('project') ?? '', 'dependencies');
  const poetry = sections.get('tool.poetry.dependencies');
  const main =
    project || poetry
      ? [
          ...(project ?? []).map(requirementName),
          ...(poetry ? tomlKeys(poetry).filter((name) => name !== 'python') : []),
        ].filter((name): name is string => Boolean(name))
      : null;

  const extras: Record<string, string[]> = {};
  const optional = sections.get('project.optional-dependencies') ?? '';
  for (const match of optional.matchAll(/^\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*=\s*\[/gm)) {
    extras[match[1]] = (tomlArray(optional, match[1]) ?? []).map(requirementName).filter((name): name is string => Boolean(name));
  }
  return { main, extras };
}

function pipfileMain(text: string): string[] | null {
  const packages = tomlSections(text).get('packages');
  return packages === undefined ? null : tomlKeys(packages);
}

// --- The install command ---------------------------------------------------

export interface PythonInstall {
  /** The pip command before any framework extras, e.g. "pip install -r requirements-postgres.txt". */
  base: string;
  /** What that command installs, as far as the files say. */
  packages: string[];
  drivers: PostgresDriver[];
  /** The requirements file installed instead of (or with) requirements.txt to get a driver. */
  requirementsFile?: string;
  /** The code uses a database library but nothing installed provides a PostgreSQL driver. */
  missingDriver: boolean;
}

/**
 * How Render should install the backend's dependencies. When the database
 * library is in the main file but the driver only in another one (a common
 * "SQLite locally, Postgres in production" layout), that file is installed.
 */
export async function planPythonInstall(dir: string, manifest: string | null, allPackages: string[]): Promise<PythonInstall> {
  const needsDriver = (packages: string[]) => NEEDS_DRIVER.some((name) => packages.includes(name));
  const result = (base: string, packages: string[], extra: Partial<PythonInstall> = {}): PythonInstall => {
    const drivers = postgresDrivers(packages);
    return { base, packages, drivers, missingDriver: needsDriver(allPackages) && drivers.length === 0, ...extra };
  };

  if (manifest === 'requirements.txt') {
    const main = await readRequirements(dir, 'requirements.txt');
    const packages = [...new Set([...main.packages, ...allPackages])];
    if (!needsDriver(packages) || postgresDrivers(packages).length > 0) return result('pip install -r requirements.txt', packages);

    for (const candidate of await requirementCandidates(dir)) {
      const other = await readRequirements(dir, candidate);
      if (postgresDrivers(other.packages).length === 0) continue;
      const includesMain = other.files.includes('requirements.txt');
      return result(
        includesMain ? `pip install -r ${candidate}` : `pip install -r requirements.txt -r ${candidate}`,
        [...new Set([...packages, ...other.packages])],
        { requirementsFile: candidate },
      );
    }
    return result('pip install -r requirements.txt', packages);
  }

  if (manifest === 'Pipfile') {
    const text = (await readText(join(dir, 'Pipfile'))) ?? '';
    return result('pip install pipenv && pipenv install --system --deploy', pipfileMain(text) ?? allPackages);
  }

  if (manifest === 'pyproject.toml') {
    const groups = pyprojectGroups((await readText(join(dir, 'pyproject.toml'))) ?? '');
    const main = groups.main ?? allPackages;
    if (needsDriver(allPackages) && postgresDrivers(main).length === 0) {
      const extra = Object.entries(groups.extras).find(([, names]) => postgresDrivers(names).length > 0);
      if (extra) return result(`pip install '.[${extra[0]}]'`, [...new Set([...main, ...extra[1]])], { requirementsFile: `pyproject.toml [${extra[0]}]` });
    }
    return result('pip install .', main);
  }

  if (manifest) return result('pip install .', allPackages);
  return result('pip install', []);
}

/**
 * What a Render build command installs: `-r` files (with their includes),
 * packages named after `pip install`, `pip install .` / `.[extra]`, pipenv,
 * poetry and uv. Null when the command says nothing recognisable.
 */
export async function packagesInstalledBy(dir: string, buildCommand: string): Promise<string[] | null> {
  const packages = new Set<string>();
  let known = false;
  const add = (names: Iterable<string>) => {
    known = true;
    for (const name of names) packages.add(name);
  };
  const pyproject = async () => pyprojectGroups((await readText(join(dir, 'pyproject.toml'))) ?? '');

  for (const command of buildCommand.split(/&&|;|\|\|/)) {
    const pip = command.match(/\bpip3?\s+install\s+(.*)$/);
    if (pip) {
      const tokens = pip[1].trim().split(/\s+/).map((token) => token.replace(/^['"]|['"]$/g, ''));
      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token === '-r' || token === '--requirement') {
          const file = tokens[(index += 1)];
          if (file) add((await readRequirements(dir, file)).packages);
        } else if (/^(-c|--constraint|-e|--editable|-i|--index-url|--extra-index-url|-f|--find-links)$/.test(token)) {
          index += 1;
        } else if (token.startsWith('--requirement=') || /^-r\S/.test(token)) {
          add((await readRequirements(dir, token.replace(/^(--requirement=|-r)/, ''))).packages);
        } else if (token === '.' || token.startsWith('.[')) {
          const groups = await pyproject();
          const extras = token.match(/^\.\[([^\]]*)\]/)?.[1].split(',').map((name) => name.trim()) ?? [];
          add([...(groups.main ?? []), ...extras.flatMap((name) => groups.extras[name] ?? [])]);
        } else if (/^[A-Za-z0-9]/.test(token)) {
          const name = requirementName(token);
          if (name) add([name]);
        }
      }
    } else if (/\bpipenv\s+(install|sync)\b/.test(command)) {
      add(pipfileMain((await readText(join(dir, 'Pipfile'))) ?? '') ?? []);
    } else if (/\b(poetry\s+install|uv\s+sync|uv\s+pip\s+install)\b/.test(command)) {
      add((await pyproject()).main ?? []);
    }
  }
  return known ? [...packages] : null;
}

/** True when the packages reach PostgreSQL through a driver that must be installed. */
export function needsPostgresDriver(packages: string[]): boolean {
  return NEEDS_DRIVER.some((name) => packages.includes(name));
}

/** The pip command to add to requirements.txt (or the manifest in use). */
export function missingDriverMessage(manifest: string | undefined): string {
  return `Your backend uses a database library but installs no PostgreSQL driver, so it will crash when it connects to Neon. Add "${DRIVER_TO_ADD}" to ${manifest ?? 'requirements.txt'}.`;
}

// ---------------------------------------------------------------------------
// Source files
// ---------------------------------------------------------------------------

export interface PythonSource {
  /** Relative to the backend folder, with forward slashes. */
  file: string;
  text: string;
}

const SKIP_DIRS = new Set(['venv', 'env', 'node_modules', '__pycache__', 'site-packages', 'build', 'dist', 'tests', 'test']);
/** A website next to a backend at the repository root. */
const TOP_LEVEL_SKIP = new Set(['frontend', 'web', 'client']);
const MAX_FILES = 400;

/** Test files set variables rather than read them. */
export function isTestFile(file: string): boolean {
  return /(^|\/)(tests?|__tests__)\//.test(file) || /(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/.test(file) || /\.(test|spec)\.[jt]sx?$/.test(file);
}

/** The backend's own Python files, breadth-first, without virtualenvs or tests. */
export async function pythonSources(dir: string): Promise<PythonSource[]> {
  const sources: PythonSource[] = [];
  const queue: string[] = [''];
  while (queue.length > 0 && sources.length < MAX_FILES) {
    const current = queue.shift() as string;
    for (const entry of (await listDir(join(dir, current))).sort()) {
      if (entry.startsWith('.')) continue;
      const rel = current ? `${current}/${entry}` : entry;
      if (entry.endsWith('.py')) {
        if (isTestFile(rel)) continue;
        const text = await readText(join(dir, rel));
        if (text !== null && text.length < 400_000) sources.push({ file: rel, text });
        if (sources.length >= MAX_FILES) break;
      } else if (!entry.includes('.') && !SKIP_DIRS.has(entry) && !(current === '' && TOP_LEVEL_SKIP.has(entry))) {
        queue.push(rel);
      }
    }
  }
  return sources;
}

// ---------------------------------------------------------------------------
// Health route
// ---------------------------------------------------------------------------

/** Last path segment of a health route, best first. */
const HEALTH_NAMES = [/^_?health$/, /^healthz$/, /^_?health[-_]?check$/, /^livez$/, /^readyz$/, /^status$/, /^ping$/];

function healthRank(path: string): number | null {
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 0 || segments.length > 3) return null;
  const leading = segments.slice(0, -1);
  if (!leading.every((segment) => segment === 'api' || /^v\d+$/.test(segment))) return null;
  const index = HEALTH_NAMES.findIndex((pattern) => pattern.test(segments[segments.length - 1].toLowerCase()));
  return index === -1 ? null : index;
}

interface RouterDef {
  file: string;
  name: string;
  /** The router's own prefix ('' for the app itself). */
  prefix: string;
  /** The application object: routes on it are served as written. */
  root: boolean;
}

interface Include {
  file: string;
  parent: string;
  child: string;
  prefix: string;
}

interface Route {
  file: string;
  owner: string;
  path: string;
}

/** Joins route parts; a trailing slash written in the last part (Django "health/") is kept. */
function joinPaths(...parts: string[]): string {
  return `/${parts.filter(Boolean).join('/')}`.replace(/\/{2,}/g, '/');
}

const PREFIX_ARG = /\b(?:url_)?prefix\s*=\s*["']([^"']*)["']/;

/** `from x.y import a as b, c` -> local name -> { module: "y", original }. */
function importedNames(text: string): Map<string, { module: string; original: string }> {
  const names = new Map<string, { module: string; original: string }>();
  for (const match of text.matchAll(/^\s*from\s+([\w.]+)\s+import\s+(?:\(([^)]*)\)|([^\n]+))/gm)) {
    const module = match[1].split('.').filter(Boolean).pop() ?? '';
    for (const part of (match[2] ?? match[3]).split(',')) {
      const [original, alias] = part.replace(/#.*$/, '').trim().split(/\s+as\s+/);
      if (original && /^\w+$/.test(original)) names.set((alias ?? original).trim(), { module, original });
    }
  }
  return names;
}

function moduleOf(file: string): string {
  const parts = file.replace(/\.py$/, '').split('/');
  const last = parts.pop() ?? '';
  return last === '__init__' ? (parts.pop() ?? '') : last;
}

/**
 * The backend's health route, `null` when there is none it can be sure of.
 * `root` tells whether "/" answers. Understands FastAPI (APIRouter prefixes
 * and include_router chains), Flask (Blueprints), Starlette `Route`s and a
 * Django project's urls.py.
 */
export function findHealthRoute(sources: PythonSource[]): { path: string | null; root: boolean } {
  const defs: RouterDef[] = [];
  const includes: Include[] = [];
  const routes: Route[] = [];
  const texts = new Map(sources.map((source) => [source.file, source.text]));

  for (const { file, text } of sources) {
    for (const match of text.matchAll(/^\s*(\w+)\s*(?::[^=\n]+)?=\s*(?:[\w.]+\.)?(FastAPI|Flask|Starlette|Quart)\(/gm)) {
      defs.push({ file, name: match[1], prefix: '', root: true });
    }
    for (const match of text.matchAll(/^\s*(\w+)\s*(?::[^=\n]+)?=\s*(?:[\w.]+\.)?(APIRouter|Blueprint)\(([^)]*)\)/gm)) {
      defs.push({ file, name: match[1], prefix: match[3].match(PREFIX_ARG)?.[1] ?? '', root: false });
    }
    for (const match of text.matchAll(/(\w+)\.(?:include_router|register_blueprint)\(\s*([\w.]+)([^)]*)\)/g)) {
      includes.push({ file, parent: match[1], child: match[2], prefix: match[3].match(PREFIX_ARG)?.[1] ?? '' });
    }
    for (const match of text.matchAll(/@\s*(\w+)\.(get|api_route|route)\(\s*(?:(?:path|rule)\s*=\s*)?[rbu]?["']([^"']*)["']([^\n]*)/g)) {
      const methods = match[4].match(/methods\s*=\s*[[(]([^\])]*)/)?.[1];
      if (methods && !/["']GET["']/i.test(methods)) continue;
      routes.push({ file, owner: match[1], path: match[3] });
    }
    // Starlette: Route("/health", endpoint) in the app's route list.
    if (/\bStarlette\(/.test(text)) {
      const app = defs.find((def) => def.file === file && def.root);
      for (const match of text.matchAll(/\bRoute\(\s*["']([^"']*)["']/g)) {
        if (app) routes.push({ file, owner: app.name, path: match[1] });
      }
    }
  }

  // Django: the project's own urls.py (next to settings.py / wsgi.py).
  const djangoProjects = new Set(
    sources.filter((source) => /(^|\/)(settings|wsgi)\.py$/.test(source.file)).map((source) => source.file.replace(/[^/]*$/, '')),
  );
  const djangoPaths: string[] = [];
  for (const { file, text } of sources) {
    if (!/(^|\/)urls\.py$/.test(file) || !djangoProjects.has(file.replace(/[^/]*$/, ''))) continue;
    for (const match of text.matchAll(/\bpath\(\s*[rbu]?["']([^"']*)["']\s*,\s*(?!include\()/g)) djangoPaths.push(joinPaths(match[1]));
  }

  const resolveName = (name: string, file: string, module: string | null): RouterDef[] => {
    if (module !== null) return defs.filter((def) => def.name === name && moduleOf(def.file) === module);
    const local = defs.filter((def) => def.file === file && def.name === name);
    if (local.length > 0) return local;
    const imported = importedNames(texts.get(file) ?? '').get(name);
    if (imported) return defs.filter((def) => def.name === imported.original && moduleOf(def.file) === imported.module);
    const anywhere = defs.filter((def) => def.name === name);
    return anywhere.length === 1 ? anywhere : [];
  };

  /** Every full prefix a router is served under; [] when unknown. */
  const prefixes = (def: RouterDef, depth: number): string[] => {
    if (def.root) return [''];
    if (depth > 6) return [];
    const found: string[] = [];
    for (const include of includes) {
      const parts = include.child.split('.');
      const children = resolveName(parts[parts.length - 1], include.file, parts.length > 1 ? parts[parts.length - 2] : null);
      if (!children.includes(def)) continue;
      for (const parent of resolveName(include.parent, include.file, null)) {
        for (const above of prefixes(parent, depth + 1)) found.push(joinPaths(above, include.prefix, def.prefix));
      }
    }
    return found;
  };

  const paths: string[] = [...djangoPaths];
  for (const route of routes) {
    for (const owner of resolveName(route.owner, route.file, null)) {
      for (const prefix of prefixes(owner, 0)) paths.push(joinPaths(prefix, route.path));
    }
  }

  let best: { path: string; rank: number } | null = null;
  for (const path of paths) {
    const rank = healthRank(path);
    if (rank !== null && (!best || rank < best.rank)) best = { path, rank };
  }
  return { path: best?.path ?? null, root: paths.some((path) => path === '/') };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface PythonSetting {
  /** Environment variable name, e.g. "CORS_ORIGINS". */
  env: string;
  /** The annotation as written, e.g. "list[str]". */
  type: string;
  /** No default: the app does not start without it. */
  required: boolean;
  /** The default when it is a string literal. */
  defaultValue?: string;
  /** pydantic-settings parses the value as JSON (list, set, dict...). */
  json: boolean;
  where: string;
}

/** Splits at the first `separator` outside brackets and quotes. */
function splitTopLevel(text: string, separator: string): [string, string | undefined] {
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if ('([{'.includes(char)) {
      depth += 1;
    } else if (')]}'.includes(char)) {
      depth -= 1;
    } else if (depth === 0 && char === separator && text[index + 1] !== '=' && text[index - 1] !== '=') {
      return [text.slice(0, index), text.slice(index + 1)];
    }
  }
  return [text, undefined];
}

/** The rest of a bracketed expression starting on `lines[start]`, joined. */
function balanced(lines: string[], start: number): string {
  let text = '';
  let depth = 0;
  for (let index = start; index < lines.length; index += 1) {
    text += `${lines[index]}\n`;
    for (const char of lines[index].replace(/(["'])(?:\\.|(?!\1).)*\1/g, '')) {
      if ('([{'.includes(char)) depth += 1;
      else if (')]}'.includes(char)) depth -= 1;
    }
    if (depth <= 0) break;
  }
  return text;
}

const STRING_LITERAL = /^\s*[rbuRBU]?(["'])((?:\\.|(?!\1).)*)\1/;

/** Fields of every `class X(BaseSettings)` in the sources. */
export function parseSettings(sources: PythonSource[]): PythonSetting[] {
  const settings: PythonSetting[] = [];
  for (const { file, text } of sources) {
    const lines = text.split(/\r?\n/);
    lines.forEach((line, classIndex) => {
      const header = line.match(/^(\s*)class\s+\w+\s*\(([^)]*\bBaseSettings\b[^)]*)\)\s*:/);
      if (!header) return;
      const classIndent = header[1].length;

      // The body: lines indented deeper than the class.
      const body: Array<{ index: number; indent: number; text: string }> = [];
      for (let index = classIndex + 1; index < lines.length; index += 1) {
        const current = lines[index];
        if (!current.trim() || current.trim().startsWith('#')) continue;
        const indent = current.length - current.trimStart().length;
        if (indent <= classIndent) break;
        body.push({ index, indent, text: current.trim() });
      }
      if (body.length === 0) return;
      const fieldIndent = body[0].indent;

      let prefix = '';
      let caseSensitive = false;
      const configText = body
        .filter((entry) => entry.indent === fieldIndent && /^(model_config\s*=|class\s+Config\b)/.test(entry.text))
        .map((entry) => (entry.text.startsWith('class') ? body.filter((inner) => inner.index > entry.index && inner.indent > fieldIndent).map((inner) => inner.text).join('\n') : balanced(lines, entry.index)))
        .join('\n');
      prefix = configText.match(/env_prefix\s*[=:]\s*["']([^"']*)["']/)?.[1] ?? '';
      caseSensitive = /case_sensitive\s*[=:]\s*True/.test(configText);

      for (const entry of body.filter((candidate) => candidate.indent === fieldIndent)) {
        const field = entry.text.match(/^([A-Za-z]\w*)\s*:\s*(.+)$/);
        if (!field || field[1] === 'model_config') continue;
        const statement = balanced(lines, entry.index)
          .replace(/\s+#[^"'\n]*$/gm, '')
          .trim()
          .replace(/^[A-Za-z]\w*\s*:\s*/, '');
        const [annotation, defaultText] = splitTopLevel(statement, '=');
        const type = annotation.trim();
        if (/^ClassVar\b/.test(type)) continue;

        let required = defaultText === undefined;
        let defaultValue: string | undefined;
        let alias: string | undefined;
        const value = (defaultText ?? '').replace(/\s+#[^"'\n]*$/, '').trim();
        const fieldCall = value.match(/^(?:pydantic\.)?Field\(([\s\S]*)\)\s*$/);
        if (fieldCall) {
          const args = fieldCall[1].trim();
          const [first] = splitTopLevel(args, ',');
          const positional = first.trim() && splitTopLevel(first, '=')[1] === undefined ? first.trim() : undefined;
          const keyword = args.match(/\bdefault\s*=\s*([^,)]+)/)?.[1]?.trim();
          const defaultExpr = positional ?? keyword;
          required = defaultExpr === undefined ? !/\bdefault_factory\s*=/.test(args) : defaultExpr === '...';
          if (defaultExpr) defaultValue = defaultExpr.match(STRING_LITERAL)?.[2];
          alias = args.match(/\b(?:validation_)?alias\s*=\s*["']([^"']+)["']/)?.[1];
        } else if (value) {
          required = value === '...';
          defaultValue = value.match(STRING_LITERAL)?.[2];
        }
        alias ??= type.match(/\bField\([^)]*\b(?:validation_)?alias\s*=\s*["']([^"']+)["']/)?.[1];

        const env = alias ?? `${prefix}${field[1]}`;
        const name = caseSensitive ? env : env.toUpperCase();
        // A case-sensitive lower-case name cannot be set from vibe.config.ts (UPPER_SNAKE only).
        if (!/^[A-Z][A-Z0-9_]*$/.test(name)) continue;
        const inner = type.replace(/^Annotated\[\s*/, '');
        settings.push({
          env: name,
          type,
          required,
          defaultValue,
          json: !/\bNoDecode\b/.test(type) && /^(?:Optional\[\s*)?(?:list|List|set|Set|frozenset|FrozenSet|tuple|Tuple|Sequence|dict|Dict|Mapping)\b/.test(inner),
          where: file,
        });
      }
    });
  }
  return settings;
}

export interface EnvRead {
  name: string;
  /** `os.environ["X"]`: a KeyError without it. */
  required: boolean;
  where: string;
}

/** `os.environ["X"]`, `os.environ.get("X")`, `os.getenv("X")` reads (not assignments). */
export function environmentReads(sources: PythonSource[]): EnvRead[] {
  const reads = new Map<string, EnvRead>();
  for (const { file, text } of sources) {
    for (const match of text.matchAll(/os\.environ\s*\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\](?!\s*=[^=])/g)) {
      reads.set(match[1], { name: match[1], required: true, where: file });
    }
    for (const match of text.matchAll(/os\.(?:environ\.get|getenv)\s*\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g)) {
      if (!reads.has(match[1])) reads.set(match[1], { name: match[1], required: false, where: file });
    }
  }
  return [...reads.values()];
}

/** Variable names in the backend's .env template. */
export async function envTemplateNames(dir: string): Promise<string[]> {
  const names = new Set<string>();
  for (const file of ['.env.example', '.env.sample', '.env.template', '.env.dist']) {
    const text = await readText(join(dir, file));
    for (const line of (text ?? '').split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})\s*=/);
      if (match) names.add(match[1]);
    }
  }
  return [...names];
}

/** A name that holds a secret: a token, a password, a signing key. */
export function secretSetting(name: string): boolean {
  return looksSecret(name) || /(^|_)(KEY|SALT|PEPPER)$/.test(name);
}

export interface RequiredSetting {
  key: string;
  reason: 'no-default' | 'insecure-default';
  where: string;
}

/**
 * Settings the backend cannot run safely without: no default (it does not
 * start), or a secret whose default is written in the code (anyone reading
 * the code could forge sessions). `skip` holds names something else supplies.
 */
export function requiredSettings(settings: PythonSetting[], reads: EnvRead[], skip: (name: string) => boolean): RequiredSetting[] {
  const found = new Map<string, RequiredSetting>();
  for (const setting of settings) {
    if (skip(setting.env)) continue;
    if (setting.required) found.set(setting.env, { key: setting.env, reason: 'no-default', where: setting.where });
    else if (secretSetting(setting.env) && setting.defaultValue) found.set(setting.env, { key: setting.env, reason: 'insecure-default', where: setting.where });
  }
  for (const read of reads) {
    if (read.required && !skip(read.name) && !found.has(read.name)) found.set(read.name, { key: read.name, reason: 'no-default', where: read.where });
  }
  return [...found.values()].sort((a, b) => a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// SQLAlchemy URL scheme
// ---------------------------------------------------------------------------

export interface UrlSchemeChoice {
  /** e.g. "postgresql+psycopg"; undefined = leave Neon's URL alone. */
  scheme?: string;
  /** Why no scheme could be chosen, when the app needs one. */
  note?: string;
}

/**
 * The URL scheme SQLAlchemy needs for the installed driver. `postgresql://`
 * means psycopg2 in SQLAlchemy 2.0 and psycopg 3 in 2.1, so the driver is
 * always named.
 */
export function sqlalchemyUrlScheme(packages: string[], drivers: PostgresDriver[], asyncEngine: boolean): UrlSchemeChoice {
  if (!SQLALCHEMY_PACKAGES.some((name) => packages.includes(name)) || drivers.length === 0) return {};
  const has = (driver: PostgresDriver) => drivers.includes(driver);
  if (asyncEngine) {
    if (has('asyncpg')) return { scheme: 'postgresql+asyncpg' };
    if (has('psycopg')) return { scheme: 'postgresql+psycopg' };
    return { note: `The code creates an async SQLAlchemy engine, which needs asyncpg or psycopg 3: add "asyncpg" or "${DRIVER_TO_ADD}" to your requirements.` };
  }
  if (has('psycopg2')) return { scheme: 'postgresql+psycopg2' };
  if (has('psycopg')) return { scheme: 'postgresql+psycopg' };
  if (has('pg8000')) {
    return { note: 'pg8000 does not accept the sslmode setting in Neon\'s address. Set database.neon.urlScheme to "postgresql+pg8000" and pass an SSL context in connect_args, or use psycopg.' };
  }
  return { note: `asyncpg only works with create_async_engine; the code uses a regular engine. Add "${DRIVER_TO_ADD}" to your requirements.` };
}

/** True when the code builds an async SQLAlchemy engine. */
export function usesAsyncEngine(sources: PythonSource[]): boolean {
  return sources.some((source) => /\bcreate_async_engine\s*\(/.test(source.text));
}
