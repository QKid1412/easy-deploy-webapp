/**
 * A Vite website + FastAPI backend, as a real project lays it out: the
 * backend health route, the requirements file that has the PostgreSQL
 * driver, the SQLAlchemy URL scheme, the website <-> backend addresses, the
 * Neon region next to Render, and the settings only the user can provide.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectProject } from '../src/detection/detect.js';
import { analyzeProject } from '../src/detection/requirements.js';
import { findHealthRoute, parseSettings, packagesInstalledBy } from '../src/detection/python.js';
import { looksLikeBackendUrl, looksLikeWebOrigin } from '../src/detection/wiring.js';
import { buildConfig } from '../src/cli/commands/init.js';
import { parseConfig, validateConsistency, type VibeConfig } from '../src/config/schema.js';
import { buildPlan } from '../src/deployment/plan.js';
import { buildManifest, deploy } from '../src/deployment/engine.js';
import { backendProbe, verifyDeployment } from '../src/deployment/verify.js';
import { neonProvider } from '../src/providers/neon/index.js';
import { NeonClient } from '../src/providers/neon/client.js';
import { standardPostgresUrl, withUrlScheme } from '../src/providers/neon/url.js';
import { saveCredentials } from '../src/credentials/manager.js';
import { logger } from '../src/core/logger.js';
import * as ui from '../src/core/ui.js';
import { valueFor } from '../src/environment/manifest.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore, writeProjectFile } from './helpers.js';

const dirs: string[] = [];

beforeEach(() => {
  useIsolatedStore();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir('vibe-python-backend-');
  dirs.push(dir);
  for (const [path, contents] of Object.entries(files)) await writeProjectFile(dir, path, contents);
  return dir;
}

const SETTINGS = `"""Application configuration."""
from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore", case_sensitive=False
    )

    app_name: str = "Clawverse API"
    debug: bool = True

    database_url: str = "sqlite:///./app.db"

    auth_secret: str = "dev-secret-change-me-before-deploying"
    auth_algorithm: str = "HS256"

    cors_origins: list[str] = Field(
        default_factory=lambda: ["http://localhost:5173", "http://127.0.0.1:5173"]
    )

    daily_free_plays: int = 3  # economy

    @field_validator("cors_origins", mode="before")
    @classmethod
    def _split_origins(cls, value: object) -> object:
        if isinstance(value, str):
            return [origin.strip() for origin in value.split(",") if origin.strip()]
        return value

    @property
    def is_sqlite(self) -> bool:
        return self.database_url.startswith("sqlite")


settings = Settings()
`;

const MAIN = `from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.router import api_router
from app.core.config import settings

app = FastAPI(title=settings.app_name)
app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins)
app.include_router(api_router)


@app.get("/api/health", tags=["meta"])
def health() -> dict:
    return {"status": "ok"}
`;

/** Mirrors a real Vite + FastAPI app (SQLite locally, Postgres in production). */
const APP: Record<string, string> = {
  'README.md': '# Claw\n',
  'frontend/package.json': JSON.stringify({
    name: 'claw-frontend',
    scripts: { build: 'tsc -b && vite build' },
    dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
    devDependencies: { vite: '^6.1.0', typescript: '^5.7.3' },
  }),
  'frontend/src/services/api.ts': "const BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\\/$/, '')\nexport const api = (path: string) => fetch(BASE_URL + path)\n",
  'frontend/src/components/ErrorBoundary.tsx': 'export const debug = import.meta.env.DEV\n',
  'frontend/vite.config.ts': "export default { server: { proxy: { '/api': { target: process.env.VITE_DEV_API_TARGET ?? 'http://127.0.0.1:8000' } } } }\n",
  'frontend/.env.example': 'VITE_API_BASE_URL=\nVITE_DEV_API_TARGET=http://127.0.0.1:8000\n',
  'backend/requirements.txt':
    '# Core (SQLite friendly). For PostgreSQL also install requirements-postgres.txt\nfastapi==0.115.6\nuvicorn[standard]==0.34.0\nsqlalchemy==2.0.36\npydantic-settings==2.7.0\nPyJWT==2.10.1\nbcrypt==4.2.1\n',
  'backend/requirements-postgres.txt': '-r requirements.txt\npsycopg[binary]==3.2.3\n',
  'backend/requirements-dev.txt': '-r requirements.txt\npytest==8.3.4\n',
  'backend/.env.example': 'DATABASE_URL=sqlite:///./app.db\nAUTH_SECRET=dev-secret-change-me-before-deploying\nCORS_ORIGINS=http://localhost:5173\nDAILY_FREE_PLAYS=3\n',
  'backend/app/__init__.py': '',
  'backend/app/core/config.py': SETTINGS,
  'backend/app/main.py': MAIN,
  'backend/app/api/router.py': 'from fastapi import APIRouter\nfrom app.api.routes import auth\n\napi_router = APIRouter(prefix="/api")\napi_router.include_router(auth.router)\n',
  'backend/app/api/routes/auth.py': 'from fastapi import APIRouter\n\nrouter = APIRouter(prefix="/auth", tags=["auth"])\n\n\n@router.post("/guest")\ndef guest():\n    return {}\n',
  'backend/app/database.py': 'from sqlalchemy import create_engine\nfrom app.core.config import settings\n\nengine = create_engine(settings.database_url, pool_pre_ping=True)\n',
  'backend/tests/conftest.py': 'import os\nos.environ["DAILY_FREE_PLAYS"] = "3"\nos.environ["AUTH_SECRET"] = "test-secret"\n',
};

async function initConfig(dir: string): Promise<VibeConfig> {
  const detection = await detectProject(dir);
  return buildConfig(dir, detection, detection.suggestion, { interactive: false });
}

async function planWarnings(dir: string, config: VibeConfig): Promise<string[]> {
  return (await buildPlan(makeContext(dir, config))).warnings;
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

describe('Render plan', () => {
  afterEach(() => ui.setPromptDriver(null));

  it('is free without asking in a non-interactive init, and when left out of the config', async () => {
    const dir = await project(APP);
    expect((await initConfig(dir)).backend?.render?.plan).toBe('free');
    const parsed = parseConfig({ projectName: 'a', deployment: { provider: 'none' }, backend: { render: { runtime: 'docker' } } });
    expect(parsed.config?.backend?.render?.plan).toBe('free');
    // Paid-only features keep a hand-written config without a plan working.
    const withDisk = parseConfig({ projectName: 'a', deployment: { provider: 'none' }, backend: { render: { runtime: 'docker', disk: { mountPath: '/data' } } } });
    expect(withDisk.config?.backend?.render?.plan).toBe('starter');
  });

  it('is asked in an interactive init, free first, and the answer is written', async () => {
    const dir = await project(APP);
    const asked: Array<{ initialValue: unknown; values: unknown[] }> = [];
    ui.setPromptDriver((request) => {
      if (request.message.startsWith('Render plan')) {
        asked.push({ initialValue: request.initialValue, values: (request.options ?? []).map((option) => option.value) });
        return 'starter';
      }
      return request.initialValue ?? '';
    });
    const detection = await detectProject(dir);
    const config = await buildConfig(dir, detection, detection.suggestion, { interactive: true });
    expect(asked).toEqual([{ initialValue: 'free', values: ['free', 'starter'] }]);
    expect(config.backend?.render?.plan).toBe('starter');
  });

  it('says in the deploy plan that a free backend sleeps', async () => {
    const dir = await project(APP);
    const plan = await buildPlan(makeContext(dir, await initConfig(dir)));
    const render = plan.actions.find((action) => action.provider === 'render' && /Render service/.test(action.title));
    expect(render?.detail).toMatch(/free plan \(sleeps after 15 minutes idle/);
  });
});

describe('init for a Vite website + FastAPI backend', () => {
  it('writes a configuration that deploys', async () => {
    const dir = await project(APP);
    const config = await initConfig(dir);

    expect(config.deployment).toMatchObject({ provider: 'vercel', framework: 'vite', rootDirectory: 'frontend' });
    // A static site has no /api/health: the website probe asks for "/".
    expect(config.healthCheckPath).toBe('/');
    expect(config.backend?.render).toMatchObject({
      rootDirectory: 'backend',
      runtime: 'python',
      // The driver lives in requirements-postgres.txt, which includes requirements.txt.
      buildCommand: 'pip install -r requirements-postgres.txt',
      startCommand: 'uvicorn app.main:app --host 0.0.0.0 --port $PORT',
      healthCheckPath: '/api/health',
      region: 'oregon',
    });
    expect(config.database?.neon).toMatchObject({
      app: 'backend',
      urlScheme: 'postgresql+psycopg',
      // Next to Render's Oregon region.
      region: 'aws-us-west-2',
    });
    expect(config.env?.public).toEqual({ VITE_API_BASE_URL: '{{backend.url}}' });
    // pydantic-settings decodes list[str] as JSON before the validator runs.
    expect(config.env?.backend).toEqual({ CORS_ORIGINS: '["{{web.url}}"]' });
    expect(config.secrets).toEqual([expect.objectContaining({ key: 'AUTH_SECRET', app: 'backend', optional: false })]);
    expect(validateConsistency(config)).toEqual([]);
  });

  it('keeps an existing configuration’s region, scheme and settings', async () => {
    const dir = await project(APP);
    const current = parseConfig({
      projectName: 'claw',
      deployment: { provider: 'vercel', rootDirectory: 'frontend' },
      services: { github: true, database: 'neon' },
      backend: { render: { rootDirectory: 'backend', runtime: 'python', buildCommand: 'b', startCommand: 's', region: 'frankfurt' } },
      database: { neon: { region: 'aws-us-east-2', app: 'backend' } },
    }).config!;
    const config = await buildConfig(dir, await detectProject(dir), current.services, { interactive: false, current });
    expect(config.database?.neon.region).toBe('aws-us-east-2');
    expect(config.database?.neon.urlScheme).toBeUndefined();
    expect(config.backend?.render.healthCheckPath).toBeUndefined();
    expect(config.secrets).toEqual([]);
  });

  it('puts a new database next to the Render region, and only when the backend uses it', async () => {
    const dir = await project(APP);
    const detection = await detectProject(dir);
    const frankfurt = parseConfig({
      projectName: 'claw',
      deployment: { provider: 'vercel', rootDirectory: 'frontend' },
      services: { github: true },
      backend: { render: { rootDirectory: 'backend', runtime: 'python', buildCommand: 'b', startCommand: 's', region: 'frankfurt' } },
    }).config!;
    const config = await buildConfig(dir, detection, { ...frankfurt.services, database: 'neon' }, { interactive: false, current: frankfurt });
    expect(config.database?.neon.region).toBe('aws-eu-central-1');

    const web = await project({ 'package.json': JSON.stringify({ dependencies: { next: '15', pg: '8' } }) });
    const webOnly = await initConfig(web);
    expect(webOnly.database?.neon.region).toBe('aws-us-east-2');
  });

  it('reports only the settings the user really has to provide', async () => {
    const dir = await project(APP);
    const analysis = await analyzeProject(dir);
    // Vite built-ins, dev-only names, wired addresses and test-only variables are not the user's job.
    for (const name of ['DEV', 'VITE_DEV_API_TARGET', 'VITE_API_BASE_URL', 'CORS_ORIGINS', 'DAILY_FREE_PLAYS']) {
      expect(analysis.unmanagedEnvVars).not.toContain(name);
    }
    expect(analysis.unmanagedEnvVars).toContain('AUTH_SECRET');
    expect(analysis.requiredSettings).toEqual([{ key: 'AUTH_SECRET', reason: 'insecure-default', where: 'backend/app/core/config.py' }]);
  });
});

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

describe('deploy --dry-run for a Python backend', () => {
  it('names the secret to set, with the exact command', async () => {
    const dir = await project(APP);
    const config = await initConfig(dir);
    await writeProjectFile(dir, 'vibe.config.json', JSON.stringify(config));

    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));
    try {
      await deploy({ projectRoot: dir, target: 'production', dryRun: true, assumeYes: true, force: false });
    } finally {
      logger.setSink(null);
    }
    const output = lines.join('\n');
    expect(output).toContain('Secrets not set on this machine: AUTH_SECRET. Run: vibe-deploy secrets set AUTH_SECRET');
    // init's configuration needs nothing else.
    expect(output).not.toContain('urlScheme');
    expect(output).not.toContain('PostgreSQL driver');
    expect(output).not.toContain('VITE_API_BASE_URL');
  });

  it('explains what an older configuration is missing', async () => {
    const dir = await project(APP);
    const config = makeConfig({
      projectName: 'claw',
      deployment: { provider: 'vercel', framework: 'vite', rootDirectory: 'frontend' },
      services: { github: true, database: 'neon' },
      payments: undefined,
      storage: undefined,
      email: undefined,
      backend: { render: { rootDirectory: 'backend', runtime: 'python', buildCommand: 'pip install -r requirements.txt', startCommand: 'uvicorn app.main:app' } },
      database: { neon: { app: 'backend' } },
    });
    const warnings = (await planWarnings(dir, config)).join('\n');

    expect(warnings).toContain('installs no PostgreSQL driver');
    expect(warnings).toContain('backend.render.buildCommand to "pip install -r requirements-postgres.txt"');
    expect(warnings).toContain('urlScheme: "postgresql+psycopg"');
    expect(warnings).toContain('AUTH_SECRET is not set');
    expect(warnings).toContain('vibe-deploy secrets set AUTH_SECRET');
    expect(warnings).toContain(`CORS_ORIGINS: '["{{web.url}}"]'`);
    expect(warnings).toContain('VITE_API_BASE_URL: "{{backend.url}}"');
    expect(warnings).not.toMatch(/\bDEV\b/);
  });
});

// ---------------------------------------------------------------------------
// Variants
// ---------------------------------------------------------------------------

describe('Python database drivers', () => {
  const backend = (requirements: string, extra: Record<string, string> = {}) =>
    project({
      'requirements.txt': requirements,
      'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/healthz")\ndef ok():\n    return {}\n',
      'db.py': 'from sqlalchemy import create_engine\nengine = create_engine("x")\n',
      ...extra,
    });

  it('psycopg already in requirements.txt: installed as is', async () => {
    const config = await initConfig(await backend('fastapi\nuvicorn\nsqlalchemy\npsycopg[binary]\n'));
    expect(config.backend?.render.buildCommand).toBe('pip install -r requirements.txt');
    expect(config.backend?.render.healthCheckPath).toBe('/healthz');
    expect(config.database?.neon).toMatchObject({ app: 'backend', urlScheme: 'postgresql+psycopg' });
  });

  it('psycopg2: the URL keeps libpq parameters and names psycopg2', async () => {
    const config = await initConfig(await backend('fastapi\nuvicorn\nsqlalchemy\npsycopg2-binary\n'));
    expect(config.backend?.render.buildCommand).toBe('pip install -r requirements.txt');
    expect(config.database?.neon.urlScheme).toBe('postgresql+psycopg2');
    expect(withUrlScheme('postgresql://u:p@h/db?sslmode=require&channel_binding=require', 'postgresql+psycopg2')).toBe(
      'postgresql+psycopg2://u:p@h/db?sslmode=require&channel_binding=require',
    );
  });

  it('asyncpg with an async engine: postgresql+asyncpg with ssl=require', async () => {
    const dir = await backend('fastapi\nuvicorn\nsqlalchemy[asyncio]\nasyncpg\n', {
      'db.py': 'from sqlalchemy.ext.asyncio import create_async_engine\nengine = create_async_engine(URL)\n',
    });
    const config = await initConfig(dir);
    expect(config.database?.neon.urlScheme).toBe('postgresql+asyncpg');
    expect(withUrlScheme('postgresql://u:p@h/db?sslmode=require&channel_binding=require', 'postgresql+asyncpg')).toBe(
      'postgresql+asyncpg://u:p@h/db?ssl=require',
    );
  });

  it('no driver anywhere: init, the dry run and the final check say which to add', async () => {
    const dir = await backend('fastapi\nuvicorn\nsqlalchemy\n');
    const detection = await detectProject(dir);
    expect(detection.backend?.notes?.[0]).toContain('Add "psycopg[binary]" to requirements.txt');
    const config = await initConfig(dir);
    expect(config.database?.neon.urlScheme).toBeUndefined();
    expect((await planWarnings(dir, config)).join('\n')).toContain('Add "psycopg[binary]" to requirements.txt');
  });

  it('pyproject extras: installs the extra that has the driver', async () => {
    const dir = await project({
      'pyproject.toml': '[project]\nname = "api"\ndependencies = [\n  "fastapi>=0.110",\n  "uvicorn[standard]",\n  "sqlalchemy>=2",\n]\n\n[project.optional-dependencies]\ndev = ["pytest"]\npostgres = ["psycopg[binary]>=3.2"]\n',
      'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    });
    const config = await initConfig(dir);
    expect(config.backend?.render.buildCommand).toBe("pip install '.[postgres]'");
    expect(config.database?.neon.urlScheme).toBe('postgresql+psycopg');
    expect(await packagesInstalledBy(dir, "pip install '.[postgres]'")).toEqual(expect.arrayContaining(['psycopg', 'sqlalchemy']));
  });
});

describe('backend health route', () => {
  it('no health route and no "/" route: Render checks the port instead', async () => {
    const config = await initConfig(
      await project({ 'requirements.txt': 'fastapi\nuvicorn\n', 'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.post("/items")\ndef create():\n    return {}\n' }),
    );
    expect(config.backend?.render.healthCheckPath).toBeUndefined();
    expect(backendProbe(config)).toEqual({ path: '/', options: { anyResponse: true } });
  });

  it('follows APIRouter prefixes and include_router chains', () => {
    expect(
      findHealthRoute([
        { file: 'app/main.py', text: 'from app.api import api\napp = FastAPI()\napp.include_router(api.router, prefix="/api")\n' },
        { file: 'app/api/api.py', text: 'from app.api.routes import meta\nrouter = APIRouter(prefix="/v1")\nrouter.include_router(meta.router)\n' },
        { file: 'app/api/routes/meta.py', text: 'router = APIRouter()\n\n@router.get("/health")\ndef health():\n    return {}\n' },
      ]),
    ).toEqual({ path: '/api/v1/health', root: false });
    // Flask, and a "/" route when there is no health route.
    expect(findHealthRoute([{ file: 'app.py', text: 'app = Flask(__name__)\n\n@app.route("/")\ndef index():\n    return "hi"\n' }])).toEqual({ path: null, root: true });
    // A router nobody includes is not guessed at.
    expect(findHealthRoute([{ file: 'x.py', text: 'router = APIRouter()\n@router.get("/health")\ndef h(): ...\n' }]).path).toBeNull();
  });

  it('a backend with no health route that answers 404 at "/" counts as up', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"detail":"Not Found"}', { status: 404, statusText: 'Not Found' })));
    expect((await verifyDeployment('https://api.example.com', '/', { anyResponse: true })).reachable).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 502, statusText: 'Bad Gateway' })));
    const down = await verifyDeployment('https://api.example.com', '/', { anyResponse: true });
    expect(down.reachable).toBe(false);
  }, 30_000);
});

describe('settings and addresses', () => {
  it('reads pydantic-settings fields: required, defaults, aliases, prefixes, JSON lists', () => {
    const settings = parseSettings([
      {
        file: 'config.py',
        text: [
          'class Settings(BaseSettings):',
          '    model_config = SettingsConfigDict(env_prefix="APP_")',
          '    secret_key: str',
          '    origins: Annotated[list[str], NoDecode] = []',
          '    hosts: List[str] = Field(default=["x"])',
          '    token: str = Field(..., alias="API_TOKEN")',
          '    name: str = "x"',
        ].join('\n'),
      },
    ]);
    expect(settings.map((setting) => [setting.env, setting.required, setting.json])).toEqual([
      ['APP_SECRET_KEY', true, false],
      ['APP_ORIGINS', false, false],
      ['APP_HOSTS', false, true],
      ['API_TOKEN', true, false],
      ['APP_NAME', false, false],
    ]);
  });

  it('recognises backend-address and website-origin names', () => {
    for (const name of ['VITE_API_BASE_URL', 'VITE_API_URL', 'NEXT_PUBLIC_API_URL', 'PUBLIC_API_BASE_URL', 'REACT_APP_BACKEND_URL']) {
      expect(looksLikeBackendUrl(name)).toBe(true);
    }
    for (const name of ['VITE_DEV_API_TARGET', 'VITE_API_KEY', 'NEXT_PUBLIC_APP_URL', 'API_URL', 'VITE_ANALYTICS_KEY']) {
      expect(looksLikeBackendUrl(name)).toBe(false);
    }
    for (const name of ['CORS_ORIGINS', 'ALLOWED_ORIGINS', 'CORS_ALLOW_ORIGINS', 'BACKEND_CORS_ORIGINS', 'FRONTEND_URL', 'cors_origins']) {
      expect(looksLikeWebOrigin(name)).toBe(true);
    }
    expect(looksLikeWebOrigin('DATABASE_URL')).toBe(false);
  });

  it('fills the placeholders, inside a JSON array too', () => {
    const config = makeConfig({ backend: { render: { runtime: 'docker' } } });
    const context = makeContext('.', config);
    context.deploymentUrl = 'https://claw.vercel.app/';
    context.backendUrl = 'https://claw-api.onrender.com';
    const backend = buildManifest('backend', [], [], { CORS_ORIGINS: '["{{web.url}}"]' }, context);
    expect(backend.get('CORS_ORIGINS')?.value).toBe('["https://claw.vercel.app"]');
    const web = buildManifest('web', [], [], { VITE_API_BASE_URL: '{{backend.url}}' }, context);
    expect(web.get('VITE_API_BASE_URL')?.value).toBe('https://claw-api.onrender.com');
  });
});

// ---------------------------------------------------------------------------
// Neon: the scheme goes to the backend only
// ---------------------------------------------------------------------------

describe('Neon connection strings for a SQLAlchemy backend', () => {
  function fakeNeon(): void {
    vi.spyOn(NeonClient.prototype, 'findBranchByName').mockResolvedValue({ id: 'br-preview', name: 'preview' });
    vi.spyOn(NeonClient.prototype, 'getConnectionUri').mockImplementation(
      async (input) =>
        `postgresql://neondb_owner:pwSecret99@${input.branchId}${input.pooled ? '-pooler' : ''}.neon.tech/neondb?sslmode=require&channel_binding=require`,
    );
  }

  async function specs(neon: Record<string, unknown>) {
    await saveCredentials('neon', { method: 'apiKey', apiKey: 'neon_test_api_key_0123456789abcdef', orgId: null, orgName: 'Personal', defaultRegion: 'aws-us-east-2' });
    fakeNeon();
    const config = makeConfig({
      backend: { render: { runtime: 'docker' } },
      database: { neon },
    });
    const context = makeContext('.', config, {
      version: 1,
      neon: { projectId: 'p', branchId: 'br-main', branchName: 'main', databaseName: 'neondb', roleName: 'neondb_owner', previewBranchId: 'br-preview', previewBranchName: 'preview' },
    });
    return neonProvider.configureEnvironment(context);
  }

  it('gives the backend the scheme, preview values included', async () => {
    const result = await specs({ app: 'backend', urlScheme: 'postgresql+psycopg' });
    expect(result.map((spec) => [spec.key, spec.app])).toEqual([
      ['DATABASE_URL', 'backend'],
      ['DATABASE_URL_UNPOOLED', 'backend'],
    ]);
    for (const spec of result) {
      expect(spec.value).toMatch(/^postgresql\+psycopg:\/\/.*br-main/);
      expect(valueFor(spec, 'preview')).toMatch(/^postgresql\+psycopg:\/\/.*br-preview/);
      expect(valueFor(spec, 'development')).toMatch(/^postgresql\+psycopg:\/\//);
    }
  });

  it('with app "both", the website keeps postgresql://', async () => {
    const result = await specs({ app: 'both', urlScheme: 'postgresql+asyncpg' });
    const pooled = result.filter((spec) => spec.key === 'DATABASE_URL');
    expect(pooled.map((spec) => spec.app)).toEqual(['web', 'backend']);
    expect(pooled[0].value).toMatch(/^postgresql:\/\/.*sslmode=require&channel_binding=require$/);
    expect(pooled[1].value).toMatch(/^postgresql\+asyncpg:\/\/.*\?ssl=require$/);
    expect(valueFor(pooled[1], 'preview')).toMatch(/^postgresql\+asyncpg:\/\/.*br-preview.*\?ssl=require$/);
  });

  it('without a scheme nothing changes', async () => {
    const result = await specs({ app: 'backend' });
    expect(result.every((spec) => spec.value.startsWith('postgresql://'))).toBe(true);
  });

  it('migrations get a plain libpq URL back', () => {
    expect(standardPostgresUrl('postgresql+asyncpg://u:p@h/db?ssl=require')).toBe('postgresql://u:p@h/db?sslmode=require');
    expect(standardPostgresUrl('postgresql+psycopg://u:p@h/db?sslmode=require')).toBe('postgresql://u:p@h/db?sslmode=require');
    expect(standardPostgresUrl('postgres://u:p@h/db')).toBe('postgres://u:p@h/db');
  });

  it('rejects a scheme the backend would not get', () => {
    const config = makeConfig({ database: { neon: { app: 'web', urlScheme: 'postgresql+psycopg' } } });
    expect(validateConsistency(config).map((issue) => issue.path)).toContain('database.neon.urlScheme');
    expect(parseConfig({ projectName: 'x', database: { neon: { urlScheme: 'postgresql+psycopg://' } } }).success).toBe(false);
  });
});
