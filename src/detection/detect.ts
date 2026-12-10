/**
 * Project detection.
 *
 * Inspects an existing project to propose a sensible configuration instead of
 * asking the user to describe a codebase the CLI can read for itself. Covers
 * the JavaScript website (package.json at the root or in frontend/, web/,
 * client/) and, via `backend.ts`, a Python or Docker backend.
 *
 * Detection NEVER provisions anything and never writes to the project - it
 * only produces a suggestion that `vibe-deploy init` presents for approval.
 */
import { join } from 'node:path';
import { listDir, pathExists, readJson, readText } from '../utils/fs.js';
import { slugify } from '../utils/slug.js';
import type { VibeConfig } from '../config/schema.js';
import { parseDatasource } from '../migrations/prisma.js';
import { FRONTEND_DIRS, PYTHON_DATABASE_PACKAGES, detectBackend, type DetectedBackend } from './backend.js';
import { detectWiring, websiteHealthPath, type EnvWiring } from './wiring.js';

export interface PackageJson {
  name?: string;
  version?: string;
  private?: boolean;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export type SignalId =
  | 'nextjs'
  | 'react'
  | 'vite'
  | 'typescript'
  | 'tailwind'
  | 'drizzle'
  | 'prisma'
  | 'postgres'
  | 'neon'
  | 'stripe'
  | 'r2'
  | 's3'
  | 'upload'
  | 'resend'
  | 'nodemailer'
  | 'git'
  | 'vercel'
  | 'python'
  | 'docker';

export interface DetectionSignal {
  id: SignalId;
  label: string;
  present: boolean;
  /** Where the evidence came from, shown with `--verbose`. */
  evidence?: string;
}

export interface DetectionResult {
  projectRoot: string;
  packageJson: PackageJson | null;
  /** Name suggested for the project (package.json name, else folder name). */
  suggestedName: string;
  signals: DetectionSignal[];
  /** Framework preset understood by Vercel, e.g. 'nextjs'. */
  framework: string | null;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  hasGitRepo: boolean;
  /** Suggested service selection derived from the signals. */
  suggestion: VibeConfig['services'];
  /** A Python or Docker backend, hosted on Render. */
  backend: DetectedBackend | null;
  /** 'none' when the project is only a backend (no JavaScript website). */
  hosting: 'vercel' | 'none';
  /** Folder holding the website when it is not the repository root, e.g. 'frontend'. */
  webRoot: string | null;
  /** Which deployed app talks to the database. */
  databaseApp: 'web' | 'backend' | 'both';
  /** Which deployed app uses each service, from where its package was found. */
  serviceApps: Record<'payments' | 'storage' | 'email', 'web' | 'backend' | 'both'>;
  /** The path probed after a website deploy ("/" for a static site). */
  webHealthCheckPath: string;
  /** Website <-> backend address settings, when the project has both. */
  wiring: EnvWiring;
}

function allDependencies(packageJson: PackageJson | null): Record<string, string> {
  if (!packageJson) return {};
  return {
    ...(packageJson.dependencies ?? {}),
    ...(packageJson.devDependencies ?? {}),
  };
}

function hasDependency(deps: Record<string, string>, ...names: string[]): string | null {
  for (const name of names) {
    if (name in deps) return name;
  }
  return null;
}

async function detectPackageManager(projectRoot: string): Promise<DetectionResult['packageManager']> {
  if (await pathExists(join(projectRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (await pathExists(join(projectRoot, 'yarn.lock'))) return 'yarn';
  if (await pathExists(join(projectRoot, 'bun.lockb'))) return 'bun';
  return 'npm';
}

/** Searches a shallow set of source directories for a text pattern. */
async function sourceContains(projectRoot: string, pattern: RegExp): Promise<string | null> {
  const roots = ['app', 'src', 'pages', 'lib', 'server'];
  const queue: string[] = [];

  for (const root of roots) {
    const full = join(projectRoot, root);
    if (await pathExists(full)) queue.push(full);
  }

  let visited = 0;
  while (queue.length > 0 && visited < 400) {
    const current = queue.shift() as string;
    const entries = await listDir(current);

    for (const entry of entries) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const full = join(current, entry);

      if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry)) {
        visited += 1;
        const text = await readText(full);
        if (text && pattern.test(text)) {
          return full.slice(projectRoot.length + 1);
        }
      } else if (!entry.includes('.')) {
        queue.push(full);
      }
    }
  }

  return null;
}

/** Dependencies that mean "this package.json is a website", not just tooling. */
const WEBSITE_DEPS = ['next', 'vite', 'react', 'astro', '@sveltejs/kit', 'nuxt', '@remix-run/react', 'vue', 'svelte', 'gatsby'];

/** Inspects a project directory and proposes a configuration. */
export async function detectProject(projectRoot: string, options: { nested?: boolean } = {}): Promise<DetectionResult> {
  const packageJson = await readJson<PackageJson>(join(projectRoot, 'package.json'));
  const deps = allDependencies(packageJson);
  const signals: DetectionSignal[] = [];

  const push = (id: SignalId, label: string, evidence: string | null) => {
    signals.push({ id, label, present: Boolean(evidence), evidence: evidence ?? undefined });
  };

  // --- Framework -----------------------------------------------------------
  const nextDep = hasDependency(deps, 'next');
  const nextConfig = (await pathExists(join(projectRoot, 'next.config.js')))
    ? 'next.config.js'
    : (await pathExists(join(projectRoot, 'next.config.mjs')))
      ? 'next.config.mjs'
      : (await pathExists(join(projectRoot, 'next.config.ts')))
        ? 'next.config.ts'
        : null;
  push('nextjs', 'Next.js', nextDep ? `package.json (${nextDep})` : nextConfig);

  push('react', 'React', hasDependency(deps, 'react') ? 'package.json (react)' : null);
  push(
    'vite',
    'Vite',
    hasDependency(deps, 'vite')
      ? 'package.json (vite)'
      : (await pathExists(join(projectRoot, 'vite.config.ts')))
        ? 'vite.config.ts'
        : null,
  );

  const tsconfig = (await pathExists(join(projectRoot, 'tsconfig.json'))) ? 'tsconfig.json' : null;
  push('typescript', 'TypeScript', tsconfig ?? (hasDependency(deps, 'typescript') ? 'package.json' : null));
  push('tailwind', 'Tailwind CSS', hasDependency(deps, 'tailwindcss') ? 'package.json' : null);

  // --- Database / ORM ------------------------------------------------------
  const drizzleDep = hasDependency(deps, 'drizzle-orm', 'drizzle-kit');
  const drizzleConfig = (await pathExists(join(projectRoot, 'drizzle.config.ts')))
    ? 'drizzle.config.ts'
    : (await pathExists(join(projectRoot, 'drizzle.config.js')))
      ? 'drizzle.config.js'
      : (await pathExists(join(projectRoot, 'drizzle')))
        ? 'drizzle/'
        : null;
  push('drizzle', 'Drizzle ORM', drizzleDep ? `package.json (${drizzleDep})` : drizzleConfig);
  const prismaDep = hasDependency(deps, 'prisma', '@prisma/client');
  const prismaSchema = (await pathExists(join(projectRoot, 'prisma/schema.prisma')))
    ? 'prisma/schema.prisma'
    : (await pathExists(join(projectRoot, 'schema.prisma')))
      ? 'schema.prisma'
      : null;
  push('prisma', 'Prisma', prismaDep ? `package.json (${prismaDep})` : prismaSchema);
  // A schema for another database (SQLite, MySQL...) cannot be migrated on Neon.
  const prismaProvider = prismaSchema ? parseDatasource((await readText(join(projectRoot, prismaSchema))) ?? '')?.provider : null;
  const prismaOnPostgres = !prismaProvider || prismaProvider === 'postgresql' || prismaProvider === 'postgres';
  // With both ORMs present, the one with committed migrations is the one in use.
  const drizzleMigrations = (await listDir(join(projectRoot, 'drizzle'))).some((name) => name.endsWith('.sql'));
  const prismaMigrations = (await listDir(join(projectRoot, 'prisma', 'migrations'))).length > 0;

  const neonDep = hasDependency(deps, '@neondatabase/serverless', 'neon');
  push('neon', 'Neon driver', neonDep ? `package.json (${neonDep})` : null);

  const pgDep = hasDependency(deps, 'pg', 'postgres', 'postgres.js', '@vercel/postgres');
  const envMentionsPostgres = await (async () => {
    for (const file of ['.env.example', '.env.local.example', '.env']) {
      const text = await readText(join(projectRoot, file));
      if (text && /DATABASE_URL|POSTGRES_URL/.test(text)) return file;
    }
    return null;
  })();
  push('postgres', 'PostgreSQL', neonDep ?? pgDep ?? envMentionsPostgres);

  // --- Payments ------------------------------------------------------------
  const stripeDep = hasDependency(deps, 'stripe', '@stripe/stripe-js', '@stripe/react-stripe-js');
  const stripeSource = stripeDep ? null : await sourceContains(projectRoot, /\bstripe\b/i);
  push('stripe', 'Stripe SDK', stripeDep ? `package.json (${stripeDep})` : stripeSource);

  // --- Storage -------------------------------------------------------------
  const s3Dep = hasDependency(deps, '@aws-sdk/client-s3', 'aws-sdk', '@aws-sdk/s3-request-presigner');
  const r2Mention = await (async () => {
    for (const file of ['.env.example', '.env.local.example', '.env']) {
      const text = await readText(join(projectRoot, file));
      if (text && /R2_|CLOUDFLARE_/.test(text)) return file;
    }
    return null;
  })();
  push('s3', 'S3-compatible SDK', s3Dep ? `package.json (${s3Dep})` : null);
  push('r2', 'Cloudflare R2', r2Mention);

  const uploadSource = await sourceContains(projectRoot, /multipart\/form-data|formData\.get\(|<input[^>]*type=["']file/i);
  push('upload', 'File upload', s3Dep ?? r2Mention ?? uploadSource);

  // --- Email ---------------------------------------------------------------
  const resendDep = hasDependency(deps, 'resend');
  const resendMention = resendDep ? null : await sourceContains(projectRoot, /\bresend\b/i);
  push('resend', 'Resend', resendDep ? `package.json (${resendDep})` : resendMention);
  push('nodemailer', 'Nodemailer', hasDependency(deps, 'nodemailer') ? 'package.json' : null);

  // --- Repo / hosting ------------------------------------------------------
  const hasGitRepo = await pathExists(join(projectRoot, '.git'));
  push('git', 'Git repository', hasGitRepo ? '.git/' : null);
  push(
    'vercel',
    'Vercel link',
    (await pathExists(join(projectRoot, '.vercel/project.json'))) ? '.vercel/project.json' : null,
  );

  const signal = (id: SignalId) => signals.find((candidate) => candidate.id === id);
  const has = (id: SignalId) => signal(id)?.present ?? false;
  /** Marks a signal present (keeping the first evidence found). */
  const mark = (id: SignalId, evidence: string) => {
    const found = signal(id);
    if (found && !found.present) {
      found.present = true;
      found.evidence = evidence;
    }
  };

  let framework = has('nextjs') ? 'nextjs' : has('vite') ? 'vite' : has('react') ? 'create-react-app' : null;
  const rootHasWebsite = framework !== null || WEBSITE_DEPS.some((name) => name in deps);
  const jsDatabase = has('postgres') || has('neon') || has('drizzle') || has('prisma');

  // --- Website in a subfolder (frontend/, web/, client/) --------------------
  let webRoot: string | null = null;
  let webUsesDatabase = jsDatabase;
  let webOrm: VibeConfig['services']['orm'] = 'none';
  if (!rootHasWebsite && !options.nested) {
    for (const dir of FRONTEND_DIRS) {
      if (!(await pathExists(join(projectRoot, dir, 'package.json')))) continue;
      const web = await detectProject(join(projectRoot, dir), { nested: true });
      const webDeps = allDependencies(web.packageJson);
      if (!web.framework && !WEBSITE_DEPS.some((name) => name in webDeps)) continue;

      webRoot = dir;
      framework = web.framework;
      for (const found of web.signals) {
        if (found.present && found.id !== 'git') mark(found.id, `${dir}/${found.evidence ?? ''}`);
      }
      webUsesDatabase = ['postgres', 'neon', 'drizzle', 'prisma'].some((id) => web.signals.find((s) => s.id === id)?.present);
      webOrm = web.suggestion.orm;
      break;
    }
  }

  // --- Backend: Python / Docker ----------------------------------------------
  const backend = options.nested ? null : await detectBackend(projectRoot, rootHasWebsite);
  signals.push(
    {
      id: 'python',
      label: 'Python',
      present: Boolean(backend?.manifest),
      evidence: backend?.manifest ? (backend.rootDirectory ? `${backend.rootDirectory}/${backend.manifest}` : backend.manifest) : undefined,
    },
    {
      id: 'docker',
      label: 'Docker',
      present: backend?.runtime === 'docker',
      evidence: backend?.runtime === 'docker' ? backend.evidence[0] : undefined,
    },
  );

  // What the website's own code uses, before backend packages are added.
  const webUses = { stripe: has('stripe'), s3: has('s3'), resend: has('resend') };
  const python = new Set(backend?.pythonPackages ?? []);
  const pyEvidence = (name: string) => `${backend?.rootDirectory ? `${backend.rootDirectory}/` : ''}${backend?.manifest} (${name})`;
  const pyDatabase = PYTHON_DATABASE_PACKAGES.find((name) => python.has(name));
  if (pyDatabase) mark('postgres', pyEvidence(pyDatabase));
  if (python.has('stripe')) mark('stripe', pyEvidence('stripe'));
  if (python.has('boto3')) {
    mark('s3', pyEvidence('boto3'));
    mark('upload', pyEvidence('boto3'));
  }
  if (python.has('resend')) mark('resend', pyEvidence('resend'));

  const hosting: DetectionResult['hosting'] = rootHasWebsite || webRoot || !backend ? 'vercel' : 'none';
  const databaseApp: DetectionResult['databaseApp'] =
    hosting === 'none' ? 'backend' : pyDatabase && webUsesDatabase ? 'both' : pyDatabase ? 'backend' : 'web';
  const appFor = (inBackend: boolean, inWeb: boolean): 'web' | 'backend' | 'both' =>
    hosting === 'none' ? 'backend' : inBackend && inWeb ? 'both' : inBackend ? 'backend' : 'web';
  const serviceApps: DetectionResult['serviceApps'] = {
    payments: appFor(python.has('stripe'), webUses.stripe),
    storage: appFor(python.has('boto3'), webUses.s3),
    email: appFor(python.has('resend'), webUses.resend),
  };

  const folderName = projectRoot.split(/[\\/]/).filter(Boolean).pop() ?? 'app';
  const suggestedName = slugify(packageJson?.name?.replace(/^@[^/]+\//, '') ?? folderName);

  // Both ORMs present: Prisma only when it alone has committed migrations.
  const orm: VibeConfig['services']['orm'] =
    webOrm !== 'none'
      ? webOrm
      : has('drizzle') && has('prisma')
        ? prismaMigrations && !drizzleMigrations && prismaOnPostgres
          ? 'prisma'
          : 'drizzle'
        : has('drizzle')
          ? 'drizzle'
          : has('prisma') && prismaOnPostgres
            ? 'prisma'
            : 'none';

  const suggestion: VibeConfig['services'] = {
    github: true,
    // An ORM implies a database: an ORM without one fails validateConsistency.
    database: has('postgres') || has('neon') || orm !== 'none' ? 'neon' : 'none',
    orm,
    payments: has('stripe') ? 'stripe' : 'none',
    storage: has('r2') || has('s3') || has('upload') ? 'r2' : 'none',
    email: has('resend') ? 'resend' : 'none',
  };

  const webDir = webRoot ? join(projectRoot, webRoot) : projectRoot;
  const wiring: EnvWiring =
    !options.nested && hosting === 'vercel' && backend ? await detectWiring(webDir, backend) : { public: {}, backend: {} };

  return {
    projectRoot,
    packageJson,
    suggestedName,
    signals,
    framework,
    packageManager: await detectPackageManager(webDir),
    hasGitRepo,
    suggestion,
    backend,
    hosting,
    webRoot,
    databaseApp,
    serviceApps,
    webHealthCheckPath: options.nested ? '/' : await websiteHealthPath(webDir, framework),
    wiring,
  };
}

/** Signals worth showing in the "Detected Project" summary, in order. */
export const DISPLAY_SIGNALS: SignalId[] = [
  'nextjs',
  'react',
  'vite',
  'typescript',
  'tailwind',
  'drizzle',
  'postgres',
  'stripe',
  'upload',
  'resend',
  'python',
  'docker',
  'git',
];
