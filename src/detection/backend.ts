/**
 * Backend detection: Python and Docker projects.
 *
 * `detect.ts` handles the JavaScript website; this module finds the server
 * side of a project - a Python API (FastAPI, Flask, Django...) or anything
 * packaged with a Dockerfile - and proposes how Render should build and
 * start it.
 *
 * Layouts understood:
 *   ./requirements.txt                 a Python app at the repository root
 *   ./Dockerfile                       a container app (no JS website at the root)
 *   ./api/  ./backend/  ./server/      a backend next to a website at the root
 *
 * Read-only: nothing is written, nothing is run.
 */
import { join } from 'node:path';
import { listDir, pathExists, readText } from '../utils/fs.js';

export type BackendRuntime = 'python' | 'docker';

export interface DetectedBackend {
  runtime: BackendRuntime;
  /** Subdirectory holding the backend, '' for the repository root. */
  rootDirectory: string;
  /** "FastAPI", "Flask", "Django", "Python" or "Docker". */
  label: string;
  /** Python dependency manifest that was found, e.g. "requirements.txt". */
  manifest?: string;
  buildCommand?: string;
  /** Null when the start command could not be worked out. */
  startCommand?: string | null;
  dockerfilePath?: string;
  dockerContext?: string;
  /** Files that led to this conclusion, for Advanced Mode. */
  evidence: string[];
  /** Lower-cased Python package names, for requirement analysis. */
  pythonPackages: string[];
}

/** Where a backend usually lives next to a website. */
export const BACKEND_DIRS = ['api', 'backend', 'server'];

/** Where a website usually lives next to a backend at the root. */
export const FRONTEND_DIRS = ['frontend', 'web', 'client'];

const PYTHON_MANIFESTS = ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py'];

/** Python packages that mean "this backend talks to PostgreSQL". */
export const PYTHON_DATABASE_PACKAGES = ['psycopg', 'psycopg2', 'psycopg2-binary', 'asyncpg', 'sqlalchemy', 'sqlmodel', 'dj-database-url', 'databases', 'tortoise-orm', 'peewee'];
const DOCKERFILES = ['Dockerfile', 'dockerfile'];
const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

function rel(dir: string, file: string): string {
  return dir ? `${dir}/${file}` : file;
}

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
    if (match) names.add(match[1].toLowerCase().replace(/_/g, '-'));
  }
  // setup.py install_requires=["flask", ...] and pyproject inline arrays
  for (const match of text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:[<>=!~][^"']*)?["']/g)) {
    names.add(match[1].toLowerCase().replace(/_/g, '-'));
  }
  return [...names];
}

async function firstExisting(dir: string, candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (await pathExists(join(dir, candidate))) return candidate;
  }
  return null;
}

/** Finds `module:variable` for an ASGI/WSGI app object, e.g. "main:app". */
async function findAppObject(dir: string, constructor: RegExp): Promise<string | null> {
  const candidates = ['main.py', 'app.py', 'server.py', 'api.py', 'wsgi.py', 'asgi.py', 'app/main.py', 'src/main.py', 'app/__init__.py'];
  for (const file of candidates) {
    const text = await readText(join(dir, file));
    if (!text) continue;
    const match = text.match(new RegExp(`^\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*(?::[^=]+)?=\\s*${constructor.source}`, 'm'));
    if (match) {
      const module = file.replace(/\/__init__\.py$/, '').replace(/\.py$/, '').replace(/\//g, '.');
      return `${module}:${match[1]}`;
    }
  }
  return null;
}

/** The Django project package: the folder that holds wsgi.py next to manage.py. */
async function findDjangoProject(dir: string): Promise<string | null> {
  for (const entry of await listDir(dir)) {
    if (entry.startsWith('.') || entry === 'node_modules') continue;
    if (await pathExists(join(dir, entry, 'wsgi.py'))) return entry;
  }
  return null;
}

function installCommand(manifest: string, packages: string[], extras: string[]): string {
  const missing = extras.filter((name) => !packages.includes(name));
  const base =
    manifest === 'requirements.txt'
      ? 'pip install -r requirements.txt'
      : manifest === 'Pipfile'
        ? 'pip install pipenv && pipenv install --system --deploy'
        : 'pip install .';
  return missing.length > 0 ? `${base} && pip install ${missing.join(' ')}` : base;
}

/** Inspects one directory for a Python app. */
async function detectPython(projectRoot: string, dir: string): Promise<DetectedBackend | null> {
  const full = join(projectRoot, dir);
  const manifest = await firstExisting(full, PYTHON_MANIFESTS);
  const hasManage = await pathExists(join(full, 'manage.py'));
  if (!manifest && !hasManage) return null;

  const text = manifest ? ((await readText(join(full, manifest))) ?? '') : '';
  const packages = parsePythonPackages(text);
  const has = (name: string) => packages.includes(name);
  const evidence = [manifest, hasManage ? 'manage.py' : null].filter(Boolean).map((file) => rel(dir, file as string));
  const backend: DetectedBackend = {
    runtime: 'python',
    rootDirectory: dir,
    label: 'Python',
    manifest: manifest ?? undefined,
    evidence,
    pythonPackages: packages,
    startCommand: null,
  };
  const install = (extras: string[]) => (manifest ? installCommand(manifest, packages, extras) : `pip install ${extras.join(' ')}`);

  if (has('django') || hasManage) {
    const project = await findDjangoProject(full);
    backend.label = 'Django';
    backend.buildCommand = install(['gunicorn']);
    backend.startCommand = project ? `gunicorn ${project}.wsgi:application --bind 0.0.0.0:$PORT` : null;
  } else if (has('fastapi') || has('starlette')) {
    const app = (await findAppObject(full, /(?:FastAPI|Starlette)\s*\(/)) ?? 'main:app';
    backend.label = has('fastapi') ? 'FastAPI' : 'Starlette';
    backend.buildCommand = install(['uvicorn']);
    backend.startCommand = `uvicorn ${app} --host 0.0.0.0 --port $PORT`;
  } else if (has('flask')) {
    const app = (await findAppObject(full, /Flask\s*\(/)) ?? 'app:app';
    backend.label = 'Flask';
    backend.buildCommand = install(['gunicorn']);
    backend.startCommand = `gunicorn ${app} --bind 0.0.0.0:$PORT`;
  } else {
    backend.buildCommand = install([]);
    const entry = await firstExisting(full, ['main.py', 'app.py', 'server.py', 'bot.py']);
    backend.startCommand = entry ? `python ${entry}` : null;
  }
  return backend;
}

/** Inspects one directory for a Dockerfile. */
async function detectDocker(projectRoot: string, dir: string): Promise<DetectedBackend | null> {
  const full = join(projectRoot, dir);
  const dockerfile = await firstExisting(full, DOCKERFILES);
  if (!dockerfile) return null;

  const compose = await firstExisting(full, COMPOSE_FILES);
  const manifest = await firstExisting(full, PYTHON_MANIFESTS);
  const packages = manifest ? parsePythonPackages((await readText(join(full, manifest))) ?? '') : [];

  return {
    runtime: 'docker',
    rootDirectory: dir,
    label: 'Docker',
    manifest: manifest ?? undefined,
    dockerfilePath: `./${dockerfile}`,
    dockerContext: '.',
    evidence: [rel(dir, dockerfile), ...(compose ? [rel(dir, compose)] : [])],
    pythonPackages: packages,
  };
}

/**
 * A Dockerfile wins over a bare Python manifest in the same folder: whoever
 * wrote it already decided exactly how the app is built and started.
 */
async function detectIn(projectRoot: string, dir: string): Promise<DetectedBackend | null> {
  const docker = await detectDocker(projectRoot, dir);
  if (docker) {
    const python = await detectPython(projectRoot, dir);
    if (python) docker.label = `Docker (${python.label})`;
    return docker;
  }
  return detectPython(projectRoot, dir);
}

/**
 * Finds the backend. `rootHasWebsite` = a JavaScript website framework lives
 * at the repository root; then a root-level Dockerfile is for self-hosting
 * that website, not a separate backend, and only subfolders are considered.
 */
export async function detectBackend(projectRoot: string, rootHasWebsite: boolean): Promise<DetectedBackend | null> {
  if (!rootHasWebsite) {
    const atRoot = await detectIn(projectRoot, '');
    if (atRoot) return atRoot;
  }
  for (const dir of BACKEND_DIRS) {
    if (!(await pathExists(join(projectRoot, dir)))) continue;
    const found = await detectIn(projectRoot, dir);
    if (found) return found;
  }
  return null;
}
