/**
 * Harness for user-journey tests.
 *
 * A journey runs the REAL wizards and the REAL deployment engine, with three
 * things swapped out:
 *
 *  - prompts are answered by a script (`answers`), and any prompt the script
 *    does not mention is answered with its default - i.e. a user who just
 *    presses Enter;
 *  - providers are fakes that behave like the real ones (they persist ids to
 *    state, reuse them on the next run, log technical lines, contribute
 *    secrets) without touching the network;
 *  - output and opened URLs are captured for assertions.
 */
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { logger } from '../src/core/logger.js';
import * as ui from '../src/core/ui.js';
import { resetMode, setModeOverride } from '../src/core/mode.js';
import { setBrowserOpener } from '../src/core/browser.js';
import { saveCredentials } from '../src/credentials/manager.js';
import type { ProviderId } from '../src/credentials/types.js';
import { useProviders, type HostingProvider } from '../src/providers/registry.js';
import type { DeploymentContext, Provider } from '../src/providers/types.js';
import type { VibeConfig } from '../src/config/schema.js';
import type { MigrationRunResult } from '../src/migrations/drizzle.js';
import type { VerificationResult } from '../src/deployment/verify.js';
import { VibeError } from '../src/utils/errors.js';
import { registerSecret } from '../src/utils/mask.js';
import { run } from '../src/utils/exec.js';
import { makeTempDir, removeDir, restoreStore, useIsolatedStore } from './helpers.js';

// ---------------------------------------------------------------------------
// Scripted prompts
// ---------------------------------------------------------------------------

export interface ScriptedAnswer {
  /** Matched against the prompt message. */
  match: string | RegExp;
  answer: unknown;
  /** Reuse for every matching prompt instead of consuming it once. */
  always?: boolean;
}

export interface PromptRecord {
  kind: ui.PromptKind;
  message: string;
  answer: unknown;
  scripted: boolean;
  /** Option values offered, for select prompts. */
  options?: unknown[];
}

// ---------------------------------------------------------------------------
// Fake providers
// ---------------------------------------------------------------------------

/** Secret values the fakes hand out. None of them may ever be printed. */
export const FAKE_SECRETS = {
  apiKey: 'fake_api_key_0123456789abcdefghij',
  databaseUrl: 'postgres://app_owner:SuperSecretPw1234@ep-cool-dew.neon.tech/neondb?sslmode=require',
  stripeSecret: 'sk_test_51FakeSecretKeyForJourneyTests000',
  r2Secret: 'r2SecretAccessKeyForJourneyTests99999',
  resendKey: 're_FakeResendKeyForJourneyTests123',
};

export const FAKE_IDS = {
  neonProject: 'neon-proj-journey-123',
  vercelProject: 'prj_journeyVercel456',
  webhook: 'we_journeyWebhook789',
};

export const DEPLOY_URL = 'https://journey-app.vercel.app';

export interface FakeWorld {
  /** Provider id -> ordered list of 'create' | 'reuse'. */
  provisions: Map<ProviderId, Array<'create' | 'reuse'>>;
  deployCalls: number;
  /** Throw this from the Nth deploy call (1-based). */
  failDeploy?: { onCall: number; error: Error };
  /** Throw this from a provider's provision() once. */
  failProvision?: { provider: ProviderId; error: Error; remaining: number };
  pushedEnv: string[];
}

const TITLES: Record<ProviderId, string> = {
  github: 'GitHub',
  vercel: 'Vercel',
  neon: 'Neon PostgreSQL',
  stripe: 'Stripe',
  'cloudflare-r2': 'Cloudflare R2',
  resend: 'Resend',
  render: 'Render',
};

function isEnabledFor(id: ProviderId, config: VibeConfig): boolean {
  switch (id) {
    case 'github':
      return config.services.github;
    case 'vercel':
      return config.deployment.provider === 'vercel';
    case 'render':
      return Boolean(config.backend);
    case 'neon':
      return config.services.database === 'neon';
    case 'stripe':
      return config.services.payments === 'stripe';
    case 'cloudflare-r2':
      return config.services.storage === 'r2';
    case 'resend':
      return config.services.email === 'resend';
  }
}

function envFor(id: ProviderId): Array<{ key: string; value: string }> {
  switch (id) {
    case 'neon':
      return [{ key: 'DATABASE_URL', value: FAKE_SECRETS.databaseUrl }];
    case 'stripe':
      return [{ key: 'STRIPE_SECRET_KEY', value: FAKE_SECRETS.stripeSecret }];
    case 'cloudflare-r2':
      return [
        { key: 'R2_ACCESS_KEY_ID', value: 'r2AccessKeyIdJourney' },
        { key: 'R2_SECRET_ACCESS_KEY', value: FAKE_SECRETS.r2Secret },
      ];
    case 'resend':
      return [{ key: 'RESEND_API_KEY', value: FAKE_SECRETS.resendKey }];
    default:
      return [];
  }
}

/** Reads/writes the state slot where the real provider keeps its resource id. */
function existingId(id: ProviderId, context: DeploymentContext): string | undefined {
  switch (id) {
    case 'github':
      return context.state.github?.fullName;
    case 'vercel':
      return context.state.vercel?.projectId;
    case 'neon':
      return context.state.neon?.projectId;
    case 'stripe':
      return context.state.stripe?.test?.webhookEndpointId;
    case 'cloudflare-r2':
      return context.state.r2?.bucket;
    case 'resend':
      return context.state.resend?.fromEmail;
  }
}

async function recordId(id: ProviderId, context: DeploymentContext): Promise<void> {
  await context.saveState((state) => {
    switch (id) {
      case 'github':
        state.github = { fullName: 'journey/journey-app', owner: 'journey', repo: 'journey-app' };
        break;
      case 'vercel':
        state.vercel = { ...state.vercel, projectId: FAKE_IDS.vercelProject, projectName: 'journey-app' };
        break;
      case 'neon':
        state.neon = { projectId: FAKE_IDS.neonProject, branchId: 'br-journey' };
        break;
      case 'stripe':
        state.stripe = { test: { webhookEndpointId: FAKE_IDS.webhook } };
        break;
      case 'cloudflare-r2':
        state.r2 = { bucket: 'journey-app-files' };
        break;
      case 'resend':
        state.resend = { fromEmail: 'onboarding@resend.dev' };
        break;
    }
  });
}

function fakeProvider(id: ProviderId, world: FakeWorld): Provider {
  const title = TITLES[id];
  return {
    id,
    title,
    category: 'hosting',
    docsUrl: 'https://example.com',
    summary: `${title} (fake)`,
    isEnabled: (config) => isEnabledFor(id, config),
    async authenticate() {
      const key = await ui.password({ message: `${title} API key` });
      registerSecret(key);
      await saveCredentials(id, { apiKey: key } as never, { account: `${id}-account` });
    },
    async validate() {
      return { ok: true, checks: [], warnings: [], account: `${id}-account` };
    },
    async plan() {
      return [];
    },
    async provision(context) {
      if (world.failProvision?.provider === id && world.failProvision.remaining > 0) {
        world.failProvision.remaining -= 1;
        throw world.failProvision.error;
      }
      const list = world.provisions.get(id) ?? [];
      const reuse = Boolean(existingId(id, context));
      list.push(reuse ? 'reuse' : 'create');
      world.provisions.set(id, list);
      if (!reuse) await recordId(id, context);
      // The real providers log technical detail like this; Beginner Mode must hide it.
      logger.info(`[${id}] ${reuse ? 'Reusing' : 'Created'} resource ${existingId(id, context) ?? ''}`);
      for (const variable of envFor(id)) logger.step(`${variable.key} configured`);
    },
    async configureEnvironment() {
      return envFor(id).map((variable) => ({
        ...variable,
        targets: ['production', 'preview', 'development'],
        sensitive: true,
        source: id,
      }));
    },
  } as Provider;
}

function fakeHosting(world: FakeWorld): HostingProvider {
  const base = fakeProvider('vercel', world);
  return Object.assign(base, {
    async pushEnvironment(_context: DeploymentContext, specs: Array<{ key: string }>) {
      world.pushedEnv = specs.map((spec) => spec.key);
      return { pushed: specs.length, unchanged: 0 };
    },
    async deploy() {
      world.deployCalls += 1;
      if (world.failDeploy && world.failDeploy.onCall === world.deployCalls) throw world.failDeploy.error;
      logger.info(`Deployment dpl_journey${world.deployCalls} ready`);
      return { url: DEPLOY_URL, deploymentId: `dpl_journey${world.deployCalls}` };
    },
  }) as HostingProvider;
}

export const fakeMigrate = async (): Promise<MigrationRunResult> => ({ status: 'applied', hash: 'journeyhash' });
export const fakeVerify = async (): Promise<VerificationResult> => ({
  reachable: true,
  status: 200,
  durationMs: 12,
  url: DEPLOY_URL,
  message: 'ok',
});

// ---------------------------------------------------------------------------
// Journey
// ---------------------------------------------------------------------------

export interface Journey {
  project: string;
  home: string;
  world: FakeWorld;
  prompts: PromptRecord[];
  opened: string[];
  /** All output so far, ANSI codes stripped. */
  output(): string;
  /** Adds more scripted answers. */
  answer(...answers: ScriptedAnswer[]): void;
  /** Saves fake credentials, as if `setup` had already been run. */
  connect(...ids: ProviderId[]): Promise<void>;
  /** True when a prompt matching `match` was shown. */
  asked(match: string | RegExp): boolean;
  cleanup(): Promise<void>;
}

const created: string[] = [];

export interface JourneyOptions {
  mode?: 'beginner' | 'advanced';
  answers?: ScriptedAnswer[];
  /** Project files to write. */
  files?: Record<string, string>;
  /** Initialise a git repository with one commit. */
  gitRepo?: boolean;
}

function matches(pattern: string | RegExp, message: string): boolean {
  return typeof pattern === 'string' ? message.includes(pattern) : pattern.test(message);
}

export async function startJourney(options: JourneyOptions = {}): Promise<Journey> {
  const home = await makeTempDir('vibe-journey-home-');
  const project = await makeTempDir('vibe-journey-app-');
  created.push(home, project);

  const previousHome = process.env.VIBE_DEPLOY_HOME;
  process.env.VIBE_DEPLOY_HOME = home;
  useIsolatedStore();
  resetMode();
  if (options.mode) setModeOverride(options.mode);
  ui.setInteractive(true);

  for (const [path, contents] of Object.entries(options.files ?? {})) {
    const target = join(project, path);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, contents, 'utf8');
  }

  if (options.gitRepo) {
    await run('git', ['init'], { cwd: project });
    await run('git', ['checkout', '-B', 'main'], { cwd: project });
    await run('git', ['config', 'user.name', 'Journey Tester'], { cwd: project });
    await run('git', ['config', 'user.email', 'journey@example.com'], { cwd: project });
    await writeFile(join(project, '.gitignore'), 'node_modules/\n.env\n.env.local\n.env.*.local\n.env.production\n.vibe-deploy/\n', 'utf8');
    await run('git', ['add', '-A'], { cwd: project });
    await run('git', ['commit', '-m', 'Initial commit'], { cwd: project });
  }

  const world: FakeWorld = { provisions: new Map(), deployCalls: 0, pushedEnv: [] };
  const ids: ProviderId[] = ['github', 'vercel', 'neon', 'stripe', 'cloudflare-r2', 'resend'];
  useProviders(ids.map((id) => (id === 'vercel' ? fakeHosting(world) : fakeProvider(id, world))));

  const lines: string[] = [];
  logger.setSink((line) => lines.push(line));

  const opened: string[] = [];
  setBrowserOpener(async (url) => {
    opened.push(url);
    return true;
  });

  const script: Array<ScriptedAnswer & { used?: boolean }> = [...(options.answers ?? [])];
  const prompts: PromptRecord[] = [];
  const autoCount = new Map<string, number>();

  ui.setPromptDriver((request) => {
    const entry = script.find((candidate) => (candidate.always || !candidate.used) && matches(candidate.match, request.message));
    if (entry) {
      if (!entry.always) entry.used = true;
      prompts.push({ kind: request.kind, message: request.message, answer: entry.answer, scripted: true, options: request.options?.map((option) => option.value) });
      lines.push(`? ${request.message} » ${String(request.kind === 'password' ? '••••' : entry.answer)}`);
      return entry.answer;
    }

    // Unscripted: behave like a user pressing Enter.
    const count = (autoCount.get(request.message) ?? 0) + 1;
    autoCount.set(request.message, count);
    if (count > 25) throw new Error(`Journey looped on the prompt "${request.message}"`);
    if (request.initialValue === undefined) {
      throw new Error(`Journey has no answer for the ${request.kind} prompt "${request.message}"`);
    }
    prompts.push({ kind: request.kind, message: request.message, answer: request.initialValue, scripted: false, options: request.options?.map((option) => option.value) });
    lines.push(`? ${request.message} » ${String(request.initialValue)}`);
    return request.initialValue;
  });

  const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

  return {
    project,
    home,
    world,
    prompts,
    opened,
    output: () => strip(lines.join('\n')),
    answer: (...answers) => script.push(...answers),
    async connect(...providerIds) {
      for (const id of providerIds) {
        await saveCredentials(id, { apiKey: FAKE_SECRETS.apiKey } as never, { account: `${id}-account` });
      }
    },
    asked: (match) => prompts.some((prompt) => matches(match, prompt.message)),
    async cleanup() {
      ui.setPromptDriver(null);
      logger.setSink(null);
      logger.setConsoleSuppressed(false);
      setBrowserOpener(null);
      useProviders(null);
      resetMode();
      restoreStore();
      process.env.VIBE_DEPLOY_HOME = previousHome;
      await Promise.all(created.splice(0).map(removeDir));
    },
  };
}

/** A realistic SaaS: Next.js + Drizzle + Stripe checkout + uploads + Resend. */
export const SAAS_FILES: Record<string, string> = {
  'package.json': JSON.stringify(
    {
      name: 'journey-app',
      private: true,
      scripts: { build: 'next build', dev: 'next dev' },
      dependencies: {
        next: '15.0.0',
        react: '19.0.0',
        'drizzle-orm': '0.38.0',
        '@neondatabase/serverless': '0.10.0',
        stripe: '17.0.0',
        '@aws-sdk/client-s3': '3.700.0',
        resend: '4.0.0',
        '@vercel/analytics': '1.5.0',
      },
      devDependencies: { typescript: '5.7.0', 'drizzle-kit': '0.30.0' },
    },
    null,
    2,
  ),
  'tsconfig.json': '{}',
  'drizzle.config.ts': 'export default { schema: "./src/db/schema.ts", out: "./drizzle", dialect: "postgresql" };\n',
  'drizzle/0000_init.sql': 'CREATE TABLE "notes" ("id" serial PRIMARY KEY, "body" text NOT NULL);\n',
  'src/db/schema.ts': 'import { pgTable, serial, text } from "drizzle-orm/pg-core";\nexport const notes = pgTable("notes", { id: serial("id").primaryKey(), body: text("body").notNull() });\n',
  'app/page.tsx': 'export default function Page() { return <main>Hello</main>; }\n',
  'app/layout.tsx': [
    "import { Analytics } from '@vercel/analytics/next';",
    '',
    'export default function RootLayout({ children }: { children: React.ReactNode }) {',
    '  return (',
    '    <html lang="en">',
    '      <body>',
    '        {children}',
    '        <Analytics />',
    '      </body>',
    '    </html>',
    '  );',
    '}',
    '',
  ].join('\n'),
  'app/api/checkout/route.ts':
    'import Stripe from "stripe";\nconst stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);\nexport async function POST() { const session = await stripe.checkout.sessions.create({ mode: "subscription", line_items: [] }); return Response.json({ url: session.url }); }\n',
  'app/api/uploads/route.ts':
    'import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";\nexport async function POST(request: Request) { const form = await request.formData(); const file = form.get("file"); return Response.json({ ok: Boolean(file), bucket: process.env.R2_BUCKET_NAME }); }\n',
  'app/api/email/route.ts':
    'import { Resend } from "resend";\nconst resend = new Resend(process.env.RESEND_API_KEY);\nexport async function POST() { await resend.emails.send({ from: "a@b.c", to: "d@e.f", subject: "hi", html: "hi" }); return Response.json({}); }\n',
};

/** Errors shaped exactly like the real HTTP client produces. */
export function apiError(provider: string, status: number, reason: string): VibeError {
  return new VibeError(`${provider} API error (${status})`, { provider, status, reason, changesMade: false });
}
