/**
 * Python / Docker detection, the dry-run summary for every hosting layout,
 * and Vercel Web Analytics.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { detectProject } from '../src/detection/detect.js';
import { parsePythonPackages } from '../src/detection/backend.js';
import { analyzeProject } from '../src/detection/requirements.js';
import { buildConfig } from '../src/cli/commands/init.js';
import { parseConfig, validateConsistency } from '../src/config/schema.js';
import { buildPlan, buildSteps } from '../src/deployment/plan.js';
import {
  addAnalytics,
  addImport,
  inspectAnalytics,
  manualInstructions,
  wireNextApp,
  wireNextPages,
  wireVite,
  type PackageInstaller,
} from '../src/analytics/vercel-analytics.js';
import * as ui from '../src/core/ui.js';
import { logger } from '../src/core/logger.js';
import { readText } from '../src/utils/fs.js';
import { VibeError } from '../src/utils/errors.js';
import { serviceNames } from '../src/guide/stack.js';
import { explainError } from '../src/guide/friendly-errors.js';
import { describeAttempt, hostsOf } from '../src/guided/recovery.js';
import { showSuccess } from '../src/guided/success.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore, writeProjectFile } from './helpers.js';

const dirs: string[] = [];
afterEach(async () => {
  ui.setPromptDriver(null);
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir('vibe-stack-');
  dirs.push(dir);
  for (const [path, contents] of Object.entries(files)) await writeProjectFile(dir, path, contents);
  return dir;
}

const NEXT_PKG = JSON.stringify({ name: 'web', scripts: { build: 'next build' }, dependencies: { next: '15', react: '19' } });

// ---------------------------------------------------------------------------
// Python + Docker detection
// ---------------------------------------------------------------------------

describe('Python and Docker detection', () => {
  it('recognises a FastAPI app and works out how to start it', async () => {
    const dir = await project({
      'requirements.txt': 'fastapi[standard]>=0.110\npsycopg[binary]\nstripe==9.0\n',
      'app/main.py': 'from fastapi import FastAPI\n\napi = FastAPI(title="x")\n',
    });
    const result = await detectProject(dir);

    expect(result.backend).toMatchObject({
      runtime: 'python',
      rootDirectory: '',
      label: 'FastAPI',
      buildCommand: 'pip install -r requirements.txt && pip install uvicorn',
      startCommand: 'uvicorn app.main:api --host 0.0.0.0 --port $PORT',
    });
    expect(result.hosting).toBe('none');
    expect(result.databaseApp).toBe('backend');
    expect(result.suggestion).toMatchObject({ database: 'neon', payments: 'stripe' });
    expect(result.signals.find((signal) => signal.id === 'python')?.present).toBe(true);
  });

  it('recognises Flask and Django, adding the server they need', async () => {
    const flask = await detectProject(
      await project({ 'requirements.txt': 'flask\n', 'app.py': 'from flask import Flask\napp = Flask(__name__)\n' }),
    );
    expect(flask.backend).toMatchObject({
      label: 'Flask',
      buildCommand: 'pip install -r requirements.txt && pip install gunicorn',
      startCommand: 'gunicorn app:app --bind 0.0.0.0:$PORT',
    });

    const django = await detectProject(
      await project({ 'requirements.txt': 'Django>=5\ngunicorn\n', 'manage.py': '', 'mysite/wsgi.py': '' }),
    );
    expect(django.backend).toMatchObject({
      label: 'Django',
      buildCommand: 'pip install -r requirements.txt',
      startCommand: 'gunicorn mysite.wsgi:application --bind 0.0.0.0:$PORT',
    });
  });

  it('reads pyproject.toml and Pipfile dependencies', async () => {
    expect(parsePythonPackages('[project]\ndependencies = [\n  "fastapi>=0.110",\n  "SQLAlchemy[asyncio]",\n]\n')).toEqual(
      expect.arrayContaining(['fastapi', 'sqlalchemy']),
    );
    expect(parsePythonPackages('[packages]\nflask = "*"\nboto3 = ">=1.34"\n')).toEqual(expect.arrayContaining(['flask', 'boto3']));

    const pipenv = await detectProject(await project({ Pipfile: '[packages]\nflask = "*"\n', 'app.py': 'app = Flask(__name__)\n' }));
    expect(pipenv.backend?.buildCommand).toBe('pip install pipenv && pipenv install --system --deploy && pip install gunicorn');
  });

  it('leaves the start command open when it cannot be inferred', async () => {
    const result = await detectProject(await project({ 'requirements.txt': 'requests\n', 'worker/run.py': '' }));
    expect(result.backend?.label).toBe('Python');
    expect(result.backend?.startCommand).toBeNull();
  });

  it('prefers a Dockerfile, which already says how to build and start', async () => {
    const result = await detectProject(
      await project({ Dockerfile: 'FROM python:3.12\n', 'requirements.txt': 'fastapi\n', 'docker-compose.yml': '' }),
    );
    expect(result.backend).toMatchObject({ runtime: 'docker', label: 'Docker (FastAPI)', dockerfilePath: './Dockerfile' });
    expect(result.backend?.evidence).toEqual(['Dockerfile', 'docker-compose.yml']);
    expect(result.hosting).toBe('none');
    expect(result.signals.find((signal) => signal.id === 'docker')?.present).toBe(true);
  });

  it('treats a Dockerfile next to a Next.js site as self-hosting, not a backend', async () => {
    const result = await detectProject(await project({ 'package.json': NEXT_PKG, Dockerfile: 'FROM node:22\n' }));
    expect(result.backend).toBeNull();
    expect(result.hosting).toBe('vercel');
  });

  it('finds an API folder next to a website', async () => {
    const result = await detectProject(
      await project({
        'package.json': NEXT_PKG,
        'api/requirements.txt': 'fastapi\nasyncpg\n',
        'api/main.py': 'app = FastAPI()\n',
      }),
    );
    expect(result.hosting).toBe('vercel');
    expect(result.backend).toMatchObject({ rootDirectory: 'api', startCommand: 'uvicorn main:app --host 0.0.0.0 --port $PORT' });
    expect(result.databaseApp).toBe('backend');
  });

  it('finds a website folder next to a backend at the root', async () => {
    const result = await detectProject(
      await project({
        'requirements.txt': 'flask\n',
        'app.py': 'app = Flask(__name__)\n',
        'frontend/package.json': JSON.stringify({ dependencies: { vite: '5', react: '19', stripe: '17' } }),
      }),
    );
    expect(result.webRoot).toBe('frontend');
    expect(result.framework).toBe('vite');
    expect(result.hosting).toBe('vercel');
    expect(result.backend?.label).toBe('Flask');
    expect(result.signals.find((signal) => signal.id === 'stripe')?.evidence).toBe('frontend/package.json (stripe)');
  });

  it('still treats plain JavaScript projects exactly as before', async () => {
    const result = await detectProject(await project({ 'package.json': NEXT_PKG }));
    expect(result.backend).toBeNull();
    expect(result.hosting).toBe('vercel');
    expect(result.webRoot).toBeNull();
    expect(result.databaseApp).toBe('web');
  });
});

describe('requirement analysis for Python apps', () => {
  it('reads needs from packages and code, and recommends Render', async () => {
    const dir = await project({
      'requirements.txt': 'fastapi\nsqlmodel\nboto3\nopenai\nresend\n',
      'main.py': [
        'import os',
        'from fastapi import FastAPI, UploadFile',
        'app = FastAPI()',
        'KEY = os.environ["OPENAI_API_KEY"]',
        'SECRET = os.getenv("SESSION_SECRET")',
        'BUCKET = os.environ.get("R2_BUCKET_NAME")',
      ].join('\n'),
    });
    const analysis = await analyzeProject(dir);

    expect(analysis.hasApp).toBe(true);
    expect(analysis.language).toBe('Python');
    expect(analysis.detected).toContain('FastAPI backend');
    expect(analysis.needs.database.detected).toBe(true);
    expect(analysis.needs.storage.detected).toBe(true);
    expect(analysis.needs.email.detected).toBe(true);
    expect(analysis.needs.ai.detected).toBe(true);
    expect(analysis.recommended.map((item) => item.name)).toEqual([
      'Render',
      'GitHub',
      'Neon PostgreSQL',
      'Cloudflare R2',
      'Resend',
    ]);
    expect(analysis.unmanagedEnvVars).toEqual(['OPENAI_API_KEY', 'SESSION_SECRET']);
  });
});

// ---------------------------------------------------------------------------
// Config generation
// ---------------------------------------------------------------------------

describe('config for detected backends', () => {
  it('writes a valid backend-only config', async () => {
    useIsolatedStore();
    const dir = await project({ 'requirements.txt': 'fastapi\npsycopg\n', 'main.py': 'app = FastAPI()\n' });
    const detection = await detectProject(dir);
    const config = await buildConfig(dir, detection, detection.suggestion, { interactive: false });

    expect(config.deployment.provider).toBe('none');
    expect(config.backend?.render).toMatchObject({
      runtime: 'python',
      rootDirectory: '',
      startCommand: 'uvicorn main:app --host 0.0.0.0 --port $PORT',
    });
    expect(config.database?.neon.app).toBe('backend');
    expect(validateConsistency(config)).toEqual([]);
  });

  it('asks for the start command when it cannot be inferred', async () => {
    useIsolatedStore();
    ui.setInteractive(true);
    const asked: string[] = [];
    ui.setPromptDriver((request) => {
      asked.push(request.message);
      return 'python worker.py';
    });
    const dir = await project({ 'requirements.txt': 'requests\n' });
    const detection = await detectProject(dir);
    const config = await buildConfig(dir, detection, detection.suggestion, { interactive: false });

    expect(asked).toEqual(['How does your Python app start? (the command you run locally)']);
    expect(config.backend?.render.startCommand).toBe('python worker.py');
  });

  it('keeps a hand-written backend, secrets and settings when re-saving', async () => {
    useIsolatedStore();
    const dir = await project({ 'package.json': NEXT_PKG });
    const current = parseConfig({
      projectName: 'keep',
      deployment: { provider: 'vercel', rootDirectory: 'web', analytics: false },
      services: { github: true, database: 'neon' },
      database: { neon: { app: 'both', variables: { pooled: 'DB_URL', direct: 'DB_DIRECT' } } },
      backend: { render: { runtime: 'docker', rootDirectory: 'api' } },
      secrets: [{ key: 'CLERK_SECRET_KEY', app: 'both' }],
      env: { public: { NEXT_PUBLIC_FLAG: 'on' } },
    }).config;
    const config = await buildConfig(dir, await detectProject(dir), current!.services, { interactive: false, current });

    expect(config.backend).toEqual(current!.backend);
    expect(config.secrets).toEqual(current!.secrets);
    expect(config.env?.public).toEqual({ NEXT_PUBLIC_FLAG: 'on' });
    expect(config.deployment).toMatchObject({ rootDirectory: 'web', analytics: false });
    expect(config.database?.neon).toMatchObject({ app: 'both', variables: { pooled: 'DB_URL', direct: 'DB_DIRECT' } });
  });

  it('turns analytics on by default', () => {
    expect(parseConfig({ projectName: 'a' }).config?.deployment.analytics).toBe(true);
    expect(parseConfig({ projectName: 'a', deployment: { provider: 'vercel' } }).config?.deployment.analytics).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Dry-run summary
// ---------------------------------------------------------------------------

describe('dry-run summary', () => {
  const backend = { render: { runtime: 'docker', healthCheckPath: '/' } };

  it('has no Vercel steps when there is no website host', () => {
    const config = makeConfig({
      deployment: { provider: 'none' },
      services: { github: true },
      database: undefined,
      payments: undefined,
      storage: undefined,
      email: undefined,
      backend,
    });
    const steps = buildSteps(config, true);
    expect(steps.join(' | ')).not.toMatch(/Vercel/);
    expect(steps).toEqual([
      'Link/create GitHub repository',
      'Link/create Render backend service',
      'Configure environment variables',
      'Build and deploy the backend (on Render, docker)',
      'Verify deployment',
    ]);
  });

  it('lists both hosts, in engine order, for a website + backend', () => {
    const steps = buildSteps(makeConfig({ backend }), false);
    expect(steps.indexOf('Link/create Vercel project')).toBeGreaterThan(-1);
    expect(steps.indexOf('Link/create Render backend service')).toBeGreaterThan(steps.indexOf('Link/create Vercel project'));
    expect(steps.indexOf('Build and deploy the backend (on Render, docker)')).toBeLessThan(steps.indexOf('Build (on Vercel)'));
  });

  it('includes the analytics step only when analytics is on', () => {
    expect(buildSteps(makeConfig(), false)).toContain('Enable Vercel Web Analytics');
    expect(buildSteps(makeConfig({ deployment: { provider: 'vercel', analytics: false } }), false)).not.toContain(
      'Enable Vercel Web Analytics',
    );
  });

  it('warns in the dry run when the app does not load the analytics package', async () => {
    useIsolatedStore();
    const dir = await project({ 'package.json': NEXT_PKG, 'app/layout.tsx': '<html><body>{children}</body></html>' });
    const plan = await buildPlan(makeContext(dir, makeConfig()));
    expect(plan.warnings.some((warning) => warning.includes('no visits will be counted'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Vercel Analytics in code
// ---------------------------------------------------------------------------

const LAYOUT = [
  "import type { Metadata } from 'next';",
  "import './globals.css';",
  '',
  'export default function RootLayout({ children }: { children: React.ReactNode }) {',
  '  return (',
  '    <html lang="en">',
  '      <body>{children}',
  '      </body>',
  '    </html>',
  '  );',
  '}',
  '',
].join('\n');

describe('adding Vercel Analytics to an app', () => {
  it('wires the App Router layout', () => {
    const wired = wireNextApp(LAYOUT) as string;
    expect(wired).toContain("import './globals.css';\nimport { Analytics } from '@vercel/analytics/next';");
    expect(wired).toContain('        <Analytics />\n      </body>');
    expect(wireNextApp('export default function X() { return null; }')).toBeNull();
  });

  it('wires the Pages Router _app and a Vite entry', () => {
    const pages = wireNextPages(
      "import type { AppProps } from 'next/app';\nexport default function App({ Component, pageProps }: AppProps) {\n  return <Component {...pageProps} />;\n}\n",
    ) as string;
    expect(pages).toContain('<Component {...pageProps} />\n      <Analytics />');
    expect(pages).toContain("import { Analytics } from '@vercel/analytics/next';");

    const vite = wireVite("import React from 'react';\nimport { createRoot } from 'react-dom/client';\n\ncreateRoot(el).render(<App />);\n");
    expect(vite).toContain("import { createRoot } from 'react-dom/client';\nimport { inject } from '@vercel/analytics';\n\ninject();");
  });

  it('adds imports after multi-line imports and "use client"', () => {
    expect(addImport("import {\n  a,\n  b,\n} from 'x';\nconst y = 1;\n", 'import z;')).toBe("import {\n  a,\n  b,\n} from 'x';\nimport z;\nconst y = 1;\n");
    expect(addImport("'use client';\nconst y = 1;\n", 'import z;')).toBe("'use client';\nimport z;\nconst y = 1;\n");
  });

  it('installs the package first, then edits the layout - once', async () => {
    const dir = await project({ 'package.json': NEXT_PKG, 'app/layout.tsx': LAYOUT });
    const config = makeConfig();
    const installs: string[] = [];
    const installer: PackageInstaller = async (_cwd, manager, name) => {
      installs.push(`${manager} ${name}`);
      return { ok: true };
    };

    const status = await inspectAnalytics(dir, config);
    expect(status).toMatchObject({ installed: false, wired: false, target: { kind: 'next-app', file: 'app/layout.tsx' } });

    const result = await addAnalytics(dir, status, installer);
    expect(result).toEqual({ ok: true, changed: ['package.json', 'app/layout.tsx'] });
    expect(installs).toEqual(['npm @vercel/analytics']);
    expect(await readText(join(dir, 'app/layout.tsx'))).toContain('<Analytics />');

    // Second time: already wired, nothing to do.
    const again = await addAnalytics(dir, await inspectAnalytics(dir, config), installer);
    expect(again.changed).toEqual([]);
    expect(installs).toHaveLength(1);
  });

  it('changes nothing when the install fails', async () => {
    const dir = await project({ 'package.json': NEXT_PKG, 'app/layout.tsx': LAYOUT });
    const status = await inspectAnalytics(dir, makeConfig());
    const result = await addAnalytics(dir, status, async () => ({ ok: false, message: 'offline' }));
    expect(result.ok).toBe(false);
    expect(result.problem).toContain('offline');
    expect(await readText(join(dir, 'app/layout.tsx'))).toBe(LAYOUT);
  });

  it('creates pages/_app for a Pages Router app that has none, in the right language', async () => {
    const dir = await project({ 'package.json': NEXT_PKG, 'pages/index.jsx': 'export default () => null;' });
    const status = await inspectAnalytics(dir, makeConfig());
    expect(status.target).toEqual({ kind: 'next-pages', file: 'pages/_app.jsx', create: true });
    await addAnalytics(dir, status, async () => ({ ok: true }));
    const created = (await readText(join(dir, 'pages/_app.jsx'))) as string;
    expect(created).not.toContain('AppProps');
    expect(created).toContain('<Analytics />');
  });

  it('looks in the website folder of a monorepo', async () => {
    const dir = await project({ 'web/package.json': NEXT_PKG, 'web/app/layout.tsx': LAYOUT });
    const status = await inspectAnalytics(dir, makeConfig({ deployment: { provider: 'vercel', rootDirectory: 'web' } }));
    expect(status.target?.file).toBe('app/layout.tsx');
    expect(status.webRoot).toBe(join(dir, 'web'));
  });

  it('gives manual instructions for the project\'s package manager', () => {
    expect(manualInstructions('pnpm')[0]).toBe('Install the package: pnpm add @vercel/analytics');
    expect(manualInstructions()[0]).toBe('Install the package: npm install @vercel/analytics');
  });
});

// ---------------------------------------------------------------------------
// Guided screens for a backend-only project
// ---------------------------------------------------------------------------

describe('guided screens without a website', () => {
  const backendOnly = () =>
    makeConfig({
      deployment: { provider: 'none' },
      services: { github: true, database: 'neon' },
      database: { neon: { app: 'backend' } },
      payments: undefined,
      storage: undefined,
      email: undefined,
      backend: { render: { runtime: 'docker' } },
    });

  it('lists Render instead of Vercel', () => {
    expect(serviceNames(backendOnly())).toEqual(['Render', 'GitHub', 'Neon PostgreSQL']);
    expect(serviceNames(makeConfig())[0]).toBe('Vercel');
  });

  it('blames the right host when a deploy stops', () => {
    const attempt = { startedAt: '', target: 'production' as const, completedSteps: ['check', 'render', 'neon'], failedStep: 'deploy' };
    expect(describeAttempt(attempt, hostsOf(backendOnly()))).toEqual([
      'The database was created successfully, along with 1 other step,',
      'but the Render deployment failed.',
    ]);
    expect(describeAttempt(attempt, hostsOf(makeConfig({ backend: { render: { runtime: 'docker' } } })))[1]).toBe(
      'but the deployment failed.',
    );
  });

  it('never offers to skip a host', () => {
    expect(explainError(new VibeError('Render API error (401)', { provider: 'render', status: 401 })).actions.map((a) => a.id)).not.toContain('skip');
  });

  it('shows the backend, and Render rather than Vercel, on the success screen', async () => {
    useIsolatedStore();
    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));
    ui.setInteractive(true);
    let menu: unknown[] = [];
    ui.setPromptDriver((request) => {
      menu = request.options?.map((option) => option.value) ?? [];
      return 'done';
    });
    try {
      await showSuccess(await project({}), backendOnly(), { version: 1 }, {
        url: 'https://api.onrender.com',
        backendUrl: 'https://api.onrender.com',
        target: 'production',
        dryRun: false,
        envVarCount: 1,
      });
    } finally {
      logger.setSink(null);
    }
    const output = lines.join('\n');
    expect(output).toContain('Backend deployed');
    expect(output).not.toContain('Website deployed');
    expect(menu).toContain('render');
    expect(menu).not.toContain('vercel');
  });
});
