/**
 * Requirement analysis: "what does this app NEED?"
 *
 * `detectProject()` answers "which libraries are installed". This module goes
 * further and reads the code (JavaScript and Python) - imports, environment
 * variable names, API routes, the Prisma schema and .env templates - to work out which capabilities
 * the app needs (a database, payments, file storage, email, sign-in, AI) and
 * maps each one to the Vibe Deploy default stack.
 *
 * It is read-only: nothing is provisioned and nothing is written.
 */
import { join, relative } from 'node:path';
import { listDir, pathExists, readText } from '../utils/fs.js';
import type { VibeConfig } from '../config/schema.js';
import type { ProviderId } from '../credentials/types.js';
import { PYTHON_DATABASE_PACKAGES } from './backend.js';
import { detectProject, type DetectionResult } from './detect.js';
import { isTestFile, requiredSettings, type RequiredSetting } from './python.js';
import { BUILT_IN_ENV } from './wiring.js';

export type NeedId = 'hosting' | 'database' | 'payments' | 'storage' | 'email' | 'auth' | 'ai';

export interface Need {
  id: NeedId;
  detected: boolean;
  /** Human-readable evidence, e.g. "stripe package" or "app/api/checkout". */
  evidence: string[];
}

export interface Recommendation {
  capability: 'hosting' | 'code' | 'database' | 'orm' | 'payments' | 'storage' | 'email';
  provider: ProviderId | 'drizzle' | 'prisma';
  /** Display name, e.g. "Neon PostgreSQL". */
  name: string;
  /** Why it was recommended, in plain words. */
  reason: string;
}

export interface OptionalService {
  name: string;
  /** Why it could be useful. */
  why: string;
  /** Whether Vibe Deploy can set it up (false = the user manages it). */
  managed: boolean;
}

export interface ProjectAnalysis {
  projectRoot: string;
  detection: DetectionResult;
  /** A website (package.json, index.html or a web subfolder) or a backend was found. */
  hasApp: boolean;
  frameworkLabel: string | null;
  language: 'TypeScript' | 'JavaScript' | 'Python' | null;
  /** "Detected" lines, e.g. "Next.js", "Stripe SDK". */
  detected: string[];
  needs: Record<NeedId, Need>;
  recommended: Recommendation[];
  optional: OptionalService[];
  /** Capabilities Vibe Deploy offers that the app does not appear to use. */
  notDetected: Array<'payments' | 'storage' | 'email' | 'database'>;
  /** The app appears to sell products or subscriptions. */
  sellsProducts: boolean;
  /** Every environment variable name the app mentions. */
  envVarNames: string[];
  /** Mentioned names no Vibe Deploy provider supplies (e.g. OPENAI_API_KEY). */
  unmanagedEnvVars: string[];
  /** Backend settings it cannot run safely without (no default, or an unsafe default secret). */
  requiredSettings: RequiredSetting[];
  apiRoutes: string[];
  /** Service selection to write into vibe.config.ts. */
  services: VibeConfig['services'];
}

/** Variables the providers (or the platform) supply automatically. */
export const MANAGED_ENV_VARS = new Set([
  'DATABASE_URL',
  'DATABASE_URL_UNPOOLED',
  'POSTGRES_URL',
  'NEXT_PUBLIC_APP_URL',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY',
  'R2_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
  'R2_PUBLIC_URL',
  'RESEND_API_KEY',
  'RESEND_FROM_EMAIL',
]);

const PLATFORM_ENV =
  /^(NODE_ENV|VERCEL|VERCEL_[A-Z_]+|NEXT_RUNTIME|NEXT_PHASE|PORT|CI|TZ|HOSTNAME|npm_[a-z_]+|RENDER|RENDER_[A-Z_]+|PYTHONUNBUFFERED|PYTHONPATH|DJANGO_SETTINGS_MODULE|WEB_CONCURRENCY)$/;

/**
 * Set by a provider, the host or the framework itself: never something the
 * user has to supply. Includes Vite's built-ins (import.meta.env.DEV...) and
 * development-only names (VITE_DEV_API_TARGET).
 */
export function suppliedAutomatically(name: string): boolean {
  return (
    MANAGED_ENV_VARS.has(name) ||
    PLATFORM_ENV.test(name) ||
    BUILT_IN_ENV.has(name) ||
    name.startsWith('NEXT_PUBLIC_VERCEL') ||
    name.split('_').includes('DEV')
  );
}

/**
 * Backend settings it cannot run safely without (no default, or a secret
 * whose default is written in the code), minus what the deploy supplies.
 * `where` is relative to the repository root.
 */
export function backendRequiredSettings(detection: DetectionResult): RequiredSetting[] {
  const backend = detection.backend;
  if (!backend) return [];
  const wired = new Set(Object.keys(detection.wiring.backend));
  return requiredSettings(backend.settings ?? [], backend.envReads ?? [], (name) => wired.has(name) || suppliedAutomatically(name)).map(
    (setting) => ({ ...setting, where: backend.rootDirectory ? `${backend.rootDirectory}/${setting.where}` : setting.where }),
  );
}

const AUTH_LIBRARIES: Record<string, string> = {
  'next-auth': 'NextAuth / Auth.js',
  '@auth/core': 'Auth.js',
  '@clerk/nextjs': 'Clerk',
  '@clerk/clerk-react': 'Clerk',
  'better-auth': 'Better Auth',
  lucia: 'Lucia',
  '@kinde-oss/kinde-auth-nextjs': 'Kinde',
  '@supabase/auth-helpers-nextjs': 'Supabase Auth',
  '@supabase/ssr': 'Supabase Auth',
  'firebase/auth': 'Firebase Auth',
  '@workos-inc/authkit-nextjs': 'WorkOS',
};

const AI_LIBRARIES: Record<string, string> = {
  openai: 'OpenAI',
  '@anthropic-ai/sdk': 'Anthropic',
  ai: 'Vercel AI SDK',
  '@ai-sdk/openai': 'Vercel AI SDK',
  '@ai-sdk/anthropic': 'Vercel AI SDK',
  '@google/generative-ai': 'Google Gemini',
  '@google/genai': 'Google Gemini',
  langchain: 'LangChain',
  '@langchain/core': 'LangChain',
  replicate: 'Replicate',
  groq: 'Groq',
  'groq-sdk': 'Groq',
};

/** Python packages (requirements.txt / pyproject.toml) -> capability. */
const PY_NEEDS: Array<{ need: NeedId; packages: string[] }> = [
  { need: 'database', packages: PYTHON_DATABASE_PACKAGES },
  { need: 'payments', packages: ['stripe'] },
  { need: 'storage', packages: ['boto3', 'aioboto3', 'django-storages'] },
  { need: 'email', packages: ['resend', 'sendgrid', 'postmarker', 'fastapi-mail', 'flask-mail'] },
  { need: 'auth', packages: ['django-allauth', 'authlib', 'fastapi-users', 'flask-login', 'python-jose', 'pyjwt'] },
  { need: 'ai', packages: ['openai', 'anthropic', 'google-generativeai', 'google-genai', 'langchain', 'groq', 'replicate', 'litellm'] },
];

const SOURCE_ROOTS = ['app', 'src', 'pages', 'lib', 'server', 'components', 'utils', 'api', 'routes', 'actions', 'backend', 'frontend', 'web', 'client'];
const SOURCE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|astro|py)$/;
/** Folders that never hold the app's own code. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'venv', 'env', '__pycache__', 'site-packages']);
const MAX_FILES = 600;

interface SourceScan {
  imports: Map<string, string>;
  envNames: Map<string, string>;
  apiRoutes: string[];
  /** Pattern id -> first file it matched in. */
  patterns: Map<string, string>;
}

const CODE_PATTERNS: Record<string, RegExp> = {
  checkout: /checkout\.sessions\.create|checkout\.Session\.create|createCheckoutSession|redirectToCheckout|stripe\.prices|price_[A-Za-z0-9]{8,}|priceId/,
  subscription: /subscriptions?\.(create|retrieve|update)|customer\.subscription|billing[_ ]?portal/i,
  upload: /multipart\/form-data|formData\.get\(|type=["']file["']|PutObjectCommand|getSignedUrl|createPresignedPost|upload(ed)?File|UploadFile|request\.files|FileField\(|ImageField\(|upload_fileobj|generate_presigned/,
  email: /resend\.[Ee]mails\.send|sendEmail\(|send_mail\(|nodemailer\.createTransport|@react-email/,
  sql: /pgTable\(|drizzle\(|sql`|prisma\.\w+\.(findMany|create)|new Pool\(|neon\(|create_(?:async_)?engine\(|psycopg2?\.connect|asyncpg\.connect/,
};

function normaliseImport(specifier: string): string | null {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('@/') || specifier.startsWith('~/')) {
    return null;
  }
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) return parts.slice(0, 2).join('/');
  // Keep "firebase/auth" style subpaths that identify a capability.
  if (parts[0] === 'firebase' && parts[1]) return `firebase/${parts[1]}`;
  return parts[0];
}

/** Reads source files breadth-first, collecting imports, env names and routes. */
async function scanSources(projectRoot: string): Promise<SourceScan> {
  const scan: SourceScan = { imports: new Map(), envNames: new Map(), apiRoutes: [], patterns: new Map() };
  const queue: string[] = [];

  for (const root of SOURCE_ROOTS) {
    const full = join(projectRoot, root);
    if (await pathExists(full)) queue.push(full);
  }
  // Root-level config and entry files (middleware.ts, server.js...).
  for (const entry of await listDir(projectRoot)) {
    if (SOURCE_FILE.test(entry) && !entry.startsWith('.')) queue.push(join(projectRoot, entry));
  }

  let visited = 0;
  while (queue.length > 0 && visited < MAX_FILES) {
    const current = queue.shift() as string;
    const rel = relative(projectRoot, current).replace(/\\/g, '/');

    if (SOURCE_FILE.test(current)) {
      visited += 1;
      const text = await readText(current);
      if (!text || text.length > 400_000) continue;

      for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
        const name = normaliseImport(match[1]);
        if (name && !scan.imports.has(name)) scan.imports.set(name, rel);
      }
      // Tests set variables for themselves; they say nothing about production.
      const envNames = isTestFile(rel)
        ? []
        : [
            ...text.matchAll(/(?:process\.env\.|import\.meta\.env\.|process\.env\[['"])([A-Z][A-Z0-9_]{2,})/g),
            // Python: os.environ["X"], os.environ.get("X"), os.getenv("X") - reads, not assignments
            ...text.matchAll(/os\.(?:environ(?:\.get)?|getenv)\s*[[(]\s*['"]([A-Z][A-Z0-9_]{2,})['"](?!\s*\]\s*=[^=])/g),
          ];
      for (const match of envNames) {
        if (!scan.envNames.has(match[1])) scan.envNames.set(match[1], rel);
      }
      for (const [id, pattern] of Object.entries(CODE_PATTERNS)) {
        if (!scan.patterns.has(id) && pattern.test(text)) scan.patterns.set(id, rel);
      }

      if (/(^|\/)app\/(.+\/)?api\/.+\/route\.(ts|js)$|(^|\/)app\/api\/route\.(ts|js)$/.test(rel) || /(^|\/)pages\/api\//.test(rel)) {
        scan.apiRoutes.push(
          rel.replace(/^src\//, '').replace(/\/route\.(ts|js)$/, '').replace(/\.(ts|js)$/, '').replace(/^pages\//, '').replace(/^app\//, ''),
        );
      }
      continue;
    }

    const name = current.split(/[\\/]/).pop() ?? '';
    if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
    for (const entry of await listDir(current)) {
      queue.push(join(current, entry));
    }
  }

  scan.apiRoutes.sort();
  return scan;
}

async function envFileNames(projectRoot: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const file of ['.env.example', '.env.local.example', '.env.sample', '.env.template', '.env.development']) {
    const text = await readText(join(projectRoot, file));
    if (!text) continue;
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})\s*=/);
      if (match && !names.has(match[1])) names.set(match[1], file);
    }
  }
  return names;
}

function frameworkLabel(detection: DetectionResult, deps: Record<string, string>): string | null {
  if (detection.framework === 'nextjs') return 'Next.js';
  if ('@remix-run/react' in deps) return 'Remix';
  if ('astro' in deps) return 'Astro';
  if ('@sveltejs/kit' in deps) return 'SvelteKit';
  if ('nuxt' in deps) return 'Nuxt';
  if (detection.framework === 'vite') return 'Vite';
  if (detection.framework === 'create-react-app') return 'React';
  return null;
}

/** Analyses a project and recommends a stack. Never mutates anything. */
export async function analyzeProject(projectRoot: string): Promise<ProjectAnalysis> {
  const detection = await detectProject(projectRoot);
  const deps = {
    ...(detection.packageJson?.dependencies ?? {}),
    ...(detection.packageJson?.devDependencies ?? {}),
  };
  const has = (id: string) => detection.signals.find((signal) => signal.id === id)?.present ?? false;
  const evidenceOf = (id: string) => detection.signals.find((signal) => signal.id === id)?.evidence;

  const [scan, envFromFiles] = await Promise.all([scanSources(projectRoot), envFileNames(projectRoot)]);
  const allImports = new Set([...Object.keys(deps), ...scan.imports.keys()]);

  const envVarNames = [...new Set([...envFromFiles.keys(), ...scan.envNames.keys()])].sort();
  const envHas = (pattern: RegExp) => envVarNames.find((name) => pattern.test(name));

  const needs: Record<NeedId, Need> = {
    hosting: { id: 'hosting', detected: true, evidence: [] },
    database: { id: 'database', detected: false, evidence: [] },
    payments: { id: 'payments', detected: false, evidence: [] },
    storage: { id: 'storage', detected: false, evidence: [] },
    email: { id: 'email', detected: false, evidence: [] },
    auth: { id: 'auth', detected: false, evidence: [] },
    ai: { id: 'ai', detected: false, evidence: [] },
  };
  const add = (id: NeedId, evidence: string | null | undefined) => {
    if (!evidence) return;
    needs[id].detected = true;
    if (!needs[id].evidence.includes(evidence)) needs[id].evidence.push(evidence);
  };

  // --- Database ------------------------------------------------------------
  if (has('drizzle')) add('database', `Drizzle (${evidenceOf('drizzle')})`);
  if (has('postgres')) add('database', `PostgreSQL (${evidenceOf('postgres')})`);
  if (has('prisma')) add('database', 'Prisma');
  if (await pathExists(join(projectRoot, 'prisma/schema.prisma'))) add('database', 'prisma/schema.prisma');
  const dbEnv = envHas(/^(DATABASE_URL|POSTGRES_URL|PG[A-Z]*)$/);
  if (dbEnv) add('database', `${dbEnv} setting`);
  if (scan.patterns.has('sql')) add('database', `database code in ${scan.patterns.get('sql')}`);

  // --- Payments ------------------------------------------------------------
  if (has('stripe')) add('payments', `Stripe SDK (${evidenceOf('stripe')})`);
  const stripeEnv = envHas(/^(NEXT_PUBLIC_)?STRIPE_/);
  if (stripeEnv) add('payments', `${stripeEnv} setting`);
  if (scan.patterns.has('checkout')) add('payments', `checkout code in ${scan.patterns.get('checkout')}`);
  const priceEnv = envHas(/STRIPE_PRICE|PRICE_ID/);
  const sellsProducts =
    needs.payments.detected &&
    Boolean(scan.patterns.has('checkout') || scan.patterns.has('subscription') || priceEnv);

  // --- Storage -------------------------------------------------------------
  if (has('s3')) add('storage', `S3-compatible SDK (${evidenceOf('s3')})`);
  if (has('r2')) add('storage', `Cloudflare R2 (${evidenceOf('r2')})`);
  for (const lib of ['@vercel/blob', 'uploadthing', '@uploadthing/react', 'multer', 'formidable', 'busboy']) {
    if (allImports.has(lib)) add('storage', `${lib} package`);
  }
  if (scan.patterns.has('upload')) add('storage', `file upload code in ${scan.patterns.get('upload')}`);
  const storageEnv = envHas(/^(R2_|S3_|AWS_S3|BUCKET|AWS_BUCKET)/);
  if (storageEnv) add('storage', `${storageEnv} setting`);

  // --- Email ---------------------------------------------------------------
  if (has('resend')) add('email', `Resend (${evidenceOf('resend')})`);
  if (has('nodemailer')) add('email', 'Nodemailer');
  for (const lib of ['@react-email/components', 'react-email', '@sendgrid/mail', 'postmark', 'mailgun.js']) {
    if (allImports.has(lib)) add('email', `${lib} package`);
  }
  if (scan.patterns.has('email')) add('email', `email code in ${scan.patterns.get('email')}`);
  const emailEnv = envHas(/^(RESEND_|SMTP_|EMAIL_|SENDGRID_|POSTMARK_)/);
  if (emailEnv) add('email', `${emailEnv} setting`);

  // --- Auth / AI (detected and reported, managed by the user) ---------------
  const authLibs: string[] = [];
  for (const [lib, label] of Object.entries(AUTH_LIBRARIES)) {
    if (allImports.has(lib) && !authLibs.includes(label)) authLibs.push(label);
  }
  for (const label of authLibs) add('auth', label);
  const authEnv = envHas(/^(AUTH_SECRET|NEXTAUTH_SECRET|CLERK_SECRET_KEY|NEXT_PUBLIC_CLERK_)/);
  if (authEnv) add('auth', `${authEnv} setting`);

  const aiLibs: string[] = [];
  for (const [lib, label] of Object.entries(AI_LIBRARIES)) {
    if (allImports.has(lib) && !aiLibs.includes(label)) aiLibs.push(label);
  }
  for (const label of aiLibs) add('ai', label);
  const aiEnv = envHas(/^(OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|REPLICATE_API_TOKEN|GROQ_API_KEY)$/);
  if (aiEnv) add('ai', `${aiEnv} setting`);

  // --- Python backend ------------------------------------------------------
  const backend = detection.backend;
  const python = new Set(backend?.pythonPackages ?? []);
  const where = backend ? `${backend.rootDirectory ? `${backend.rootDirectory}/` : ''}${backend.manifest ?? ''}` : '';
  for (const { need, packages } of PY_NEEDS) {
    for (const name of packages.filter((candidate) => python.has(candidate))) add(need, `${name} (${where})`);
  }
  const pyAuth = PY_NEEDS.find((entry) => entry.need === 'auth')?.packages.find((name) => python.has(name));
  const pyAi = PY_NEEDS.find((entry) => entry.need === 'ai')?.packages.find((name) => python.has(name));

  // --- Detected facts ------------------------------------------------------
  const framework = frameworkLabel(detection, deps);
  const language: ProjectAnalysis['language'] = has('typescript')
    ? 'TypeScript'
    : detection.packageJson
      ? 'JavaScript'
      : backend?.manifest
        ? 'Python'
        : null;
  const detected: string[] = [];
  if (framework) detected.push(detection.webRoot ? `${framework} (in ${detection.webRoot}/)` : framework);
  if (backend) detected.push(`${backend.label} backend${backend.rootDirectory ? ` (in ${backend.rootDirectory}/)` : ''}`);
  if (language === 'TypeScript') detected.push('TypeScript');
  if (has('tailwind')) detected.push('Tailwind CSS');
  if (has('drizzle')) detected.push('Drizzle');
  else if (has('prisma')) detected.push('Prisma');
  if (needs.database.detected && !has('drizzle') && !has('prisma')) detected.push('Database');
  if (needs.payments.detected) detected.push(has('stripe') ? 'Stripe' : 'Payments');
  if (needs.storage.detected) detected.push('File upload');
  if (needs.email.detected) detected.push(has('resend') ? 'Resend' : 'Email');
  if (pyAuth) authLibs.push(pyAuth);
  if (pyAi) aiLibs.push(pyAi);
  if (authLibs.length > 0) detected.push(`Sign-in (${authLibs.join(', ')})`);
  if (aiLibs.length > 0) detected.push(`AI (${aiLibs.join(', ')})`);

  // --- Service selection ---------------------------------------------------
  const services: VibeConfig['services'] = {
    github: true,
    database: needs.database.detected ? 'neon' : 'none',
    // An ORM is only managed when the project already uses it; otherwise
    // migrations would be skipped anyway.
    orm: needs.database.detected ? detection.suggestion.orm : 'none',
    payments: needs.payments.detected ? 'stripe' : 'none',
    storage: needs.storage.detected ? 'r2' : 'none',
    email: needs.email.detected ? 'resend' : 'none',
  };

  const recommended: Recommendation[] = [];
  if (detection.hosting === 'vercel') {
    recommended.push({ capability: 'hosting', provider: 'vercel', name: 'Vercel', reason: framework ? `Best home for ${framework} apps` : 'Hosts your website' });
  }
  if (backend) {
    recommended.push({
      capability: 'hosting',
      provider: 'render',
      name: 'Render',
      reason: backend.runtime === 'docker' ? 'Runs your Docker container' : `Runs your ${backend.label} backend`,
    });
  }
  recommended.push({ capability: 'code', provider: 'github', name: 'GitHub', reason: 'Keeps your code safe and triggers deployments' });
  if (services.database === 'neon') {
    recommended.push({ capability: 'database', provider: 'neon', name: 'Neon PostgreSQL', reason: 'Your app stores data' });
  }
  if (services.orm !== 'none') {
    const name = services.orm === 'prisma' ? 'Prisma' : 'Drizzle';
    recommended.push({ capability: 'orm', provider: services.orm, name, reason: 'Keeps your database up to date safely' });
  }
  if (services.payments === 'stripe') {
    recommended.push({ capability: 'payments', provider: 'stripe', name: 'Stripe', reason: 'Your app takes payments' });
  }
  if (services.storage === 'r2') {
    recommended.push({ capability: 'storage', provider: 'cloudflare-r2', name: 'Cloudflare R2', reason: 'Your app handles file uploads' });
  }
  if (services.email === 'resend') {
    recommended.push({ capability: 'email', provider: 'resend', name: 'Resend', reason: 'Your app sends email' });
  }

  const notDetected = (['database', 'payments', 'storage', 'email'] as const).filter((id) => !needs[id].detected);

  const optional: OptionalService[] = [];
  if (!needs.email.detected) {
    optional.push({ name: 'Resend', why: 'if you later want signup or receipt emails', managed: true });
  }
  optional.push({ name: 'Sentry', why: 'to get told when your live app has an error', managed: false });
  if (authLibs.length > 0) {
    optional.push({ name: authLibs.join(', '), why: 'your sign-in provider - you manage its keys', managed: false });
  }
  if (aiLibs.length > 0) {
    optional.push({ name: aiLibs.join(', '), why: 'your AI provider - you manage its keys', managed: false });
  }

  // Settings the deploy connects itself ({{web.url}} / {{backend.url}}) are not the user's to supply.
  const wired = new Set([...Object.keys(detection.wiring.public), ...Object.keys(detection.wiring.backend)]);
  const required = backendRequiredSettings(detection);
  const unmanagedEnvVars = [...new Set([...envVarNames, ...required.map((setting) => setting.key)])]
    .filter((name) => !suppliedAutomatically(name) && !wired.has(name))
    .sort();

  const hasApp =
    Boolean(detection.packageJson) ||
    Boolean(backend) ||
    Boolean(detection.webRoot) ||
    (await pathExists(join(projectRoot, 'index.html')));

  return {
    projectRoot,
    detection,
    hasApp,
    frameworkLabel: framework,
    language,
    detected,
    needs,
    recommended,
    optional,
    notDetected,
    sellsProducts,
    envVarNames,
    unmanagedEnvVars,
    requiredSettings: required,
    apiRoutes: scan.apiRoutes,
    services,
  };
}
