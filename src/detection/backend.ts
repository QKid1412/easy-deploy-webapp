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
import {
  environmentReads,
  envTemplateNames,
  findHealthRoute,
  missingDriverMessage,
  parsePythonPackages,
  parseSettings,
  planPythonInstall,
  pythonSources,
  sqlalchemyUrlScheme,
  usesAsyncEngine,
  type EnvRead,
  type PostgresDriver,
  type PythonSetting,
} from './python.js';

export { parsePythonPackages };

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
  /** The route Render should probe; undefined when none was found for sure (Render then checks the port). */
  healthCheckPath?: string;
  /** PostgreSQL drivers the build installs. */
  postgresDrivers?: PostgresDriver[];
  /** The requirements file (or extra) installed to get a PostgreSQL driver. */
  requirementsFile?: string;
  /** The SQLAlchemy URL scheme for that driver, e.g. "postgresql+psycopg". */
  databaseUrlScheme?: string;
  /** Problems the first deploy would hit, in plain words. */
  notes?: string[];
  /** pydantic-settings fields. */
  settings?: PythonSetting[];
  /** os.environ / os.getenv reads. */
  envReads?: EnvRead[];
  /** Names in the backend's .env.example. */
  envTemplate?: string[];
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

function installCommand(base: string, packages: string[], extras: string[]): string {
  const missing = extras.filter((name) => !packages.includes(name));
  return missing.length > 0 ? `${base} && pip install ${missing.join(' ')}` : base;
}

/**
 * What the code says beyond the framework: health route, database driver and
 * URL scheme, settings. `checkDriver` is false for Docker, whose Dockerfile
 * decides what is installed.
 */
async function inspectCode(
  full: string,
  backend: DetectedBackend,
  manifest: string | null,
  checkDriver: boolean,
): Promise<{ installBase: string; installed: string[] }> {
  const sources = await pythonSources(full);
  const install = await planPythonInstall(full, manifest, backend.pythonPackages);
  const health = findHealthRoute(sources);
  const scheme = sqlalchemyUrlScheme(install.packages, install.drivers, usesAsyncEngine(sources));

  backend.healthCheckPath = health.path ?? (health.root ? '/' : undefined);
  backend.postgresDrivers = install.drivers;
  backend.requirementsFile = install.requirementsFile;
  backend.databaseUrlScheme = scheme.scheme;
  backend.notes = [
    ...(checkDriver && install.missingDriver ? [missingDriverMessage(manifest ?? undefined)] : []),
    ...(scheme.note ? [scheme.note] : []),
  ];
  backend.settings = parseSettings(sources);
  backend.envReads = environmentReads(sources);
  backend.envTemplate = await envTemplateNames(full);
  if (install.requirementsFile) backend.evidence.push(rel(backend.rootDirectory, install.requirementsFile.replace(/ .*$/, '')));
  return { installBase: install.base, installed: install.packages };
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
  const { installBase, installed } = await inspectCode(full, backend, manifest, true);
  const install = (extras: string[]) =>
    manifest ? installCommand(installBase, installed, extras) : `pip install ${extras.join(' ')}`;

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

  const backend: DetectedBackend = {
    runtime: 'docker',
    rootDirectory: dir,
    label: 'Docker',
    manifest: manifest ?? undefined,
    dockerfilePath: `./${dockerfile}`,
    dockerContext: '.',
    evidence: [rel(dir, dockerfile), ...(compose ? [rel(dir, compose)] : [])],
    pythonPackages: packages,
  };
  // Python inside the container: the routes, URL scheme and settings still apply.
  if (manifest || (await pathExists(join(full, 'manage.py')))) await inspectCode(full, backend, manifest, false);
  return backend;
}

/**
 * A Dockerfile wins over a bare Python manifest in the same folder: whoever
 * wrote it already decided exactly how the app is built and started.
 */
export async function detectIn(projectRoot: string, dir: string): Promise<DetectedBackend | null> {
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
