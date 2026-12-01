/**
 * Unit tests for the beginner-experience building blocks: friendly errors,
 * requirement detection, prompts and modes, the browser opener, preflight,
 * engine progress, the plain-English catalog, and individual wizard steps.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { classifyError, explainError, normaliseProvider } from '../src/guide/friendly-errors.js';
import { CONCEPTS, PROVIDER_GUIDES, findTopic } from '../src/guide/catalog.js';
import { analyzeProject } from '../src/detection/requirements.js';
import * as ui from '../src/core/ui.js';
import { getMode, loadMode, resetMode, saveMode, setModeOverride } from '../src/core/mode.js';
import { isSafeUrl, openUrl, setBrowserOpener } from '../src/core/browser.js';
import { logger } from '../src/core/logger.js';
import { mask } from '../src/utils/mask.js';
import { AuthError, CancelledError, NonInteractiveError, VibeError } from '../src/utils/errors.js';
import { deploy, deploymentSteps, type ProgressEvent } from '../src/deployment/engine.js';
import { readState } from '../src/deployment/state.js';
import { writeConfigFile } from '../src/config/generate.js';
import { describeAttempt } from '../src/guided/recovery.js';
import { applyFix, findCommittedSecrets, trackedEnvFiles } from '../src/guided/preflight.js';
import { connectProvider } from '../src/guided/accounts.js';
import { runCredentialsMenu } from '../src/guided/credentials-menu.js';
import { askServices } from '../src/guided/configure.js';
import { explainCommand } from '../src/guided/explain.js';
import { helpCommand } from '../src/guided/help.js';
import { runHome } from '../src/guided/home.js';
import { timeAgo } from '../src/guided/status-view.js';
import { renderError } from '../src/cli/errors.js';
import { listConfiguredProviders } from '../src/credentials/manager.js';
import { run, runCapture } from '../src/utils/exec.js';
import { makeConfig, makeTempDir, removeDir, writeProjectFile } from './helpers.js';
import {
  FAKE_SECRETS,
  SAAS_FILES,
  apiError,
  fakeMigrate,
  fakeVerify,
  startJourney,
  type Journey,
} from './journey-helpers.js';

let journey: Journey | null = null;
const dirs: string[] = [];

afterEach(async () => {
  await journey?.cleanup();
  journey = null;
  await Promise.all(dirs.splice(0).map(removeDir));
  ui.setPromptDriver(null);
  logger.setSink(null);
  setBrowserOpener(null);
  resetMode();
  delete process.env.VIBE_DEPLOY_MODE;
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir('vibe-guided-');
  dirs.push(dir);
  for (const [path, contents] of Object.entries(files)) await writeProjectFile(dir, path, contents);
  return dir;
}

function capture(): () => string {
  const lines: string[] = [];
  logger.setSink((line) => lines.push(line));
  return () => lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

// ---------------------------------------------------------------------------
// Friendly errors
// ---------------------------------------------------------------------------

describe('friendly errors', () => {
  it('turns a 401 into "I couldn\'t connect" with a reconnect action', () => {
    const friendly = explainError(apiError('Neon', 401, 'invalid key'));
    expect(friendly.kind).toBe('auth');
    expect(friendly.provider).toBe('neon');
    expect(friendly.headline).toBe("I couldn't connect to Neon.");
    expect(friendly.explanation).toContain('login has expired');
    expect(friendly.changes).toBe('Nothing was changed.');
    expect(friendly.actions.map((action) => action.id)).toEqual(['reconnect', 'retry', 'skip', 'exit']);
  });

  it('classifies every common failure', () => {
    expect(classifyError(apiError('Vercel', 403, 'forbidden'))).toBe('permission');
    expect(classifyError(apiError('Vercel', 429, 'slow down'))).toBe('rate-limit');
    expect(classifyError(apiError('Stripe', 503, 'unavailable'))).toBe('outage');
    expect(classifyError(apiError('Neon', 402, 'project limit'))).toBe('plan-limit');
    expect(classifyError(apiError('Vercel', 404, 'missing'))).toBe('not-found');
    expect(classifyError(new VibeError('Neon request failed', { reason: 'Could not reach https://x: ENOTFOUND' }))).toBe('network');
    expect(classifyError(new VibeError('Build failed', { provider: 'vercel' }))).toBe('build');
    expect(classifyError(new VibeError('git push failed'))).toBe('git-push');
    expect(classifyError(new VibeError('Git is not installed'))).toBe('git-missing');
    expect(classifyError(new VibeError('Missing credentials'))).toBe('missing-credentials');
    expect(classifyError(new AuthError('stripe', 'No stripe credentials found on this machine.'))).toBe('missing-credentials');
    expect(classifyError(new VibeError('Deployment stopped before the database was modified'))).toBe('migration-declined');
    expect(classifyError(new CancelledError())).toBe('cancelled');
    expect(classifyError(new NonInteractiveError('x'))).toBe('non-interactive');
    expect(classifyError(new Error('???'))).toBe('unknown');
  });

  it('never says "nothing changed" when resources were created', () => {
    const friendly = explainError(new VibeError('Build failed', { provider: 'vercel', changesMade: true }));
    expect(friendly.changesMade).toBe(true);
    expect(friendly.changes).toContain('safe');
    expect(friendly.headline).toBe("Your app didn't build.");
  });

  it('does not offer to skip hosting', () => {
    const friendly = explainError(apiError('Vercel', 401, 'expired'));
    expect(friendly.actions.some((action) => action.id === 'skip')).toBe(false);
  });

  it('keeps secrets out of the technical detail', () => {
    const friendly = explainError(new VibeError('Neon API error (500)', { reason: `leaked ${FAKE_SECRETS.stripeSecret}` }));
    expect(friendly.technical).not.toContain(FAKE_SECRETS.stripeSecret);
  });

  it('maps provider labels onto ids', () => {
    expect(normaliseProvider('Cloudflare R2')).toBe('cloudflare-r2');
    expect(normaliseProvider('Neon PostgreSQL')).toBe('neon');
    expect(normaliseProvider('vercel')).toBe('vercel');
    expect(normaliseProvider('drizzle')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Requirement detection
// ---------------------------------------------------------------------------

describe('analyzeProject', () => {
  it('works out needs from code, env names and routes', async () => {
    const dir = await project(SAAS_FILES);
    const analysis = await analyzeProject(dir);

    expect(analysis.hasApp).toBe(true);
    expect(analysis.frameworkLabel).toBe('Next.js');
    expect(analysis.needs.database.detected).toBe(true);
    expect(analysis.needs.payments.detected).toBe(true);
    expect(analysis.needs.storage.detected).toBe(true);
    expect(analysis.needs.email.detected).toBe(true);
    expect(analysis.sellsProducts).toBe(true);
    expect(analysis.apiRoutes).toEqual(['api/checkout', 'api/email', 'api/uploads']);
    expect(analysis.services).toEqual({
      github: true,
      database: 'neon',
      orm: 'drizzle',
      payments: 'stripe',
      storage: 'r2',
      email: 'resend',
    });
    expect(analysis.recommended.map((item) => item.name)).toEqual([
      'Vercel',
      'GitHub',
      'Neon PostgreSQL',
      'Drizzle',
      'Stripe',
      'Cloudflare R2',
      'Resend',
    ]);
    expect(analysis.unmanagedEnvVars).toEqual([]);
  });

  it('detects sign-in and AI libraries and the keys it cannot create', async () => {
    const dir = await project({
      'package.json': JSON.stringify({ dependencies: { next: '15', 'next-auth': '5', openai: '4' } }),
      'app/api/chat/route.ts': 'import OpenAI from "openai";\nconst ai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });\n',
      'auth.ts': 'import NextAuth from "next-auth";\nexport const { handlers } = NextAuth({ secret: process.env.AUTH_SECRET });\n',
    });
    const analysis = await analyzeProject(dir);

    expect(analysis.needs.auth.detected).toBe(true);
    expect(analysis.needs.ai.detected).toBe(true);
    expect(analysis.detected).toContain('Sign-in (NextAuth / Auth.js)');
    expect(analysis.detected).toContain('AI (OpenAI)');
    expect(analysis.unmanagedEnvVars).toEqual(['AUTH_SECRET', 'OPENAI_API_KEY']);
    expect(analysis.services.database).toBe('none');
    expect(analysis.optional.map((item) => item.name)).toContain('OpenAI');
  });

  it('finds uploads and email from code alone, without the SDKs', async () => {
    const dir = await project({
      'package.json': JSON.stringify({ dependencies: { react: '19', vite: '5', nodemailer: '6' } }),
      'src/Upload.tsx': 'export const Upload = () => <input type="file" name="avatar" />;\n',
    });
    const analysis = await analyzeProject(dir);
    expect(analysis.needs.storage.detected).toBe(true);
    expect(analysis.needs.email.detected).toBe(true);
    expect(analysis.needs.payments.detected).toBe(false);
    expect(analysis.notDetected).toEqual(['database', 'payments']);
  });

  it('reports that there is no app in an empty folder', async () => {
    const analysis = await analyzeProject(await project({}));
    expect(analysis.hasApp).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Prompts and modes
// ---------------------------------------------------------------------------

describe('prompts', () => {
  beforeEach(() => ui.setInteractive(true));

  it('answers advanced questions with the recommended default in Beginner Mode', async () => {
    const asked: string[] = [];
    ui.setPromptDriver((request) => {
      asked.push(request.message);
      return 'eu';
    });

    const region = await ui.select({
      message: 'Region',
      advanced: true,
      options: [
        { value: 'us', label: 'US' },
        { value: 'eu', label: 'EU' },
      ],
      initialValue: 'us',
    });
    expect(region).toBe('us');
    expect(asked).toEqual([]);

    setModeOverride('advanced');
    const chosen = await ui.select({
      message: 'Region',
      advanced: true,
      options: [
        { value: 'us', label: 'US' },
        { value: 'eu', label: 'EU' },
      ],
      initialValue: 'us',
    });
    expect(chosen).toBe('eu');
    expect(asked).toEqual(['Region']);
  });

  it('never skips a required secret, even when marked advanced', async () => {
    ui.setPromptDriver(() => 'typed-secret-value');
    expect(await ui.password({ message: 'Key', advanced: true })).toBe('typed-secret-value');
    expect(await ui.password({ message: 'Optional key', advanced: true, optional: true })).toBe('');
  });

  it('requires the exact phrase for irreversible actions', async () => {
    const out = capture();
    ui.setPromptDriver(() => 'yes');
    expect(await ui.confirmDangerous({ message: 'Delete the database', phrase: 'DELETE PRODUCTION DATABASE' })).toBe(false);
    expect(out()).toContain('DELETE PRODUCTION DATABASE');
    expect(out()).toContain('This cannot be undone.');

    ui.setPromptDriver(() => 'delete production database');
    expect(await ui.confirmDangerous({ message: 'x', phrase: 'DELETE PRODUCTION DATABASE' })).toBe(false);

    ui.setPromptDriver(() => 'DELETE PRODUCTION DATABASE');
    expect(await ui.confirmDangerous({ message: 'x', phrase: 'DELETE PRODUCTION DATABASE' })).toBe(true);
  });

  it('refuses destructive actions without a keyboard', async () => {
    capture();
    ui.setInteractive(false);
    expect(await ui.confirmDangerous({ message: 'x', phrase: 'DELETE' })).toBe(false);
  });

  it('rejects scripted answers that are not options', async () => {
    ui.setPromptDriver(() => 'nope');
    await expect(
      ui.select({ message: 'Pick', options: [{ value: 'a', label: 'A' }], initialValue: 'a' }),
    ).rejects.toThrow(/not an option/);
  });
});

describe('modes', () => {
  it('defaults to beginner, honours env, flags, and the saved preference', async () => {
    const home = await makeTempDir('vibe-mode-');
    dirs.push(home);
    const previousHome = process.env.VIBE_DEPLOY_HOME;
    process.env.VIBE_DEPLOY_HOME = home;
    try {
      expect(await loadMode()).toBe('beginner');

      await saveMode('advanced');
      resetMode();
      expect(await loadMode()).toBe('advanced');

      process.env.VIBE_DEPLOY_MODE = 'beginner';
      expect(await loadMode()).toBe('beginner');

      setModeOverride('advanced');
      expect(await loadMode()).toBe('advanced');
      expect(getMode()).toBe('advanced');
    } finally {
      process.env.VIBE_DEPLOY_HOME = previousHome;
    }
  });
});

// ---------------------------------------------------------------------------
// Browser
// ---------------------------------------------------------------------------

describe('browser actions', () => {
  it('only opens http(s) URLs', () => {
    expect(isSafeUrl('https://vercel.com/account/tokens')).toBe(true);
    expect(isSafeUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeUrl('https://x.com/"; rm -rf /')).toBe(false);
  });

  it('always prints the URL, and says so when no browser opened', async () => {
    const out = capture();
    setBrowserOpener(async () => false);
    expect(await openUrl('https://neon.tech', 'Neon')).toBe(false);
    expect(out()).toContain('Open this link in your browser:');
    expect(out()).toContain('https://neon.tech');

    const opened: string[] = [];
    setBrowserOpener(async (url) => {
      opened.push(url);
      return true;
    });
    await openUrl('https://stripe.com', 'Stripe');
    expect(opened).toEqual(['https://stripe.com']);
    expect(out()).toContain('Opened Stripe in your browser.');
  });
});

// ---------------------------------------------------------------------------
// Masking regression
// ---------------------------------------------------------------------------

describe('masking', () => {
  it('does not treat a bold "token:" heading as a secret', () => {
    expect(mask('\x1b[1mYour access token:\x1b[22m')).toBe('\x1b[1mYour access token:\x1b[22m');
  });

  it('still masks a real assignment next to colour codes', () => {
    expect(mask('API_TOKEN=abc123secretvalue\x1b[0m')).not.toContain('abc123secretvalue');
  });
});

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

describe('preflight security checks', () => {
  async function gitProject(files: Record<string, string>): Promise<string> {
    const dir = await project(files);
    await run('git', ['init'], { cwd: dir });
    await run('git', ['config', 'user.name', 'T'], { cwd: dir });
    await run('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
    await run('git', ['add', '-A'], { cwd: dir });
    await run('git', ['commit', '-m', 'init'], { cwd: dir });
    return dir;
  }

  it('finds a committed .env and fixes it without deleting the file', async () => {
    const dir = await gitProject({ '.env': 'X=1\n', '.env.example': 'X=\n', 'index.ts': 'export {}\n' });
    expect(await trackedEnvFiles(dir)).toEqual(['.env']);

    expect(await applyFix(dir, { kind: 'untrack-env', files: ['.env'] })).toBe(true);
    const tracked = (await runCapture('git', ['ls-files', '--cached'], { cwd: dir })) ?? '';
    expect(tracked).not.toMatch(/^\.env$/m);
    const { pathExists } = await import('../src/utils/fs.js');
    expect(await pathExists(join(dir, '.env'))).toBe(true);
  });

  it('reports the kind of secret and the file, never the value', async () => {
    const dir = await gitProject({
      'src/pay.ts': `const key = "${FAKE_SECRETS.stripeSecret}";\n`,
      'src/db.ts': 'const url = "postgres://user:pass@localhost:5432/dev";\n',
    });
    const findings = await findCommittedSecrets(dir);
    expect(findings).toEqual([{ file: 'src/pay.ts', kind: 'Stripe test key' }]);
    expect(JSON.stringify(findings)).not.toContain(FAKE_SECRETS.stripeSecret);
  });
});

// ---------------------------------------------------------------------------
// Engine progress + attempt state
// ---------------------------------------------------------------------------

describe('engine progress', () => {
  it('reports each stage and records the attempt', async () => {
    journey = await startJourney({ files: SAAS_FILES });
    await journey.connect('github', 'vercel', 'neon', 'stripe', 'cloudflare-r2', 'resend');
    const config = makeConfig({ projectName: 'journey-app' });
    await writeConfigFile(journey.project, config);

    expect(deploymentSteps(config)).toEqual([
      'check', 'github', 'vercel', 'neon', 'stripe', 'cloudflare-r2', 'resend', 'environment', 'migrations', 'deploy', 'verify',
    ]);

    const events: ProgressEvent[] = [];
    await deploy({
      projectRoot: journey.project,
      target: 'production',
      dryRun: false,
      assumeYes: true,
      force: false,
      migrate: fakeMigrate,
      verify: fakeVerify,
      onProgress: (event) => events.push(event),
    });

    const done = events.filter((event) => event.type === 'done').map((event) => event.step);
    expect(done).toEqual(deploymentSteps(config));
    const state = await readState(journey.project);
    expect(state.lastAttempt?.succeeded).toBe(true);
    expect(state.lastAttempt?.completedSteps).toEqual(deploymentSteps(config));
  });

  it('records which step failed and keeps what finished', async () => {
    journey = await startJourney({ files: SAAS_FILES });
    await journey.connect('github', 'vercel', 'neon', 'stripe', 'cloudflare-r2', 'resend');
    await writeConfigFile(journey.project, makeConfig({ projectName: 'journey-app' }));
    journey.world.failProvision = { provider: 'stripe', error: apiError('Stripe', 401, `bad ${FAKE_SECRETS.stripeSecret}`), remaining: 1 };

    const events: ProgressEvent[] = [];
    await expect(
      deploy({
        projectRoot: journey.project,
        target: 'production',
        dryRun: false,
        assumeYes: true,
        force: false,
        migrate: fakeMigrate,
        verify: fakeVerify,
        onProgress: (event) => events.push(event),
      }),
    ).rejects.toThrow(/Stripe API error/);

    expect(events.at(-1)).toMatchObject({ type: 'fail', step: 'stripe' });
    const state = await readState(journey.project);
    expect(state.lastAttempt?.failedStep).toBe('stripe');
    expect(state.lastAttempt?.completedSteps).toEqual(['check', 'github', 'vercel', 'neon']);
    // The stored error is masked - state.json never holds a secret.
    expect(state.lastAttempt?.error).not.toContain(FAKE_SECRETS.stripeSecret);
  });
});

describe('describeAttempt', () => {
  it('leads with the most reassuring success', () => {
    expect(
      describeAttempt({ startedAt: '', target: 'production', completedSteps: ['check', 'vercel', 'neon'], failedStep: 'deploy' }),
    ).toEqual(['The database was created successfully, along with 1 other step,', 'but the Vercel deployment failed.']);
    expect(
      describeAttempt({ startedAt: '', target: 'production', completedSteps: ['check'], failedStep: 'github' }),
    ).toEqual(['It stopped at uploading your code to GitHub, before anything was set up.']);
  });
});

// ---------------------------------------------------------------------------
// Catalog + help
// ---------------------------------------------------------------------------

describe('plain-English catalog', () => {
  it('answers the seven credential questions for every provider', () => {
    for (const guide of Object.values(PROVIDER_GUIDES)) {
      expect(guide.whatIsIt.length).toBeGreaterThan(20); // what it is
      expect(guide.whyConnect.length).toBeGreaterThan(20); // why it is needed
      expect(guide.keySteps.length).toBeGreaterThanOrEqual(3); // where to get it
      expect(isSafeUrl(guide.keyUrl)).toBe(true); // a URL
      expect(isSafeUrl(guide.signupUrl)).toBe(true);
      expect(isSafeUrl(guide.dashboardUrl)).toBe(true);
      expect(guide.permissions.length).toBeGreaterThan(5); // permissions
      expect(guide.automates.length).toBeGreaterThan(0);
    }
  });

  it('finds topics by provider, concept or loose wording', () => {
    expect(findTopic('stripe')?.kind).toBe('provider');
    expect(findTopic("What's Neon?")?.kind).toBe('provider');
    expect(findTopic('r2')?.kind).toBe('provider');
    expect(findTopic('api key')?.kind).toBe('concept');
    expect(findTopic('.env')?.kind).toBe('concept');
    expect(findTopic('uploads')?.kind).toBe('capability');
    expect(findTopic('postgres')?.kind).toBe('provider');
    expect(findTopic('quantum flux')).toBeNull();
    expect(CONCEPTS.every((concept) => concept.answer.length > 30)).toBe(true);
  });

  it('prints contextual help', async () => {
    const out = capture();
    expect(await helpCommand('stripe')).toBe(0);
    expect(out()).toContain('Why do I need Stripe?');
    expect(await helpCommand('webhooks')).toBe(0);
    expect(out()).toContain('What is a webhook?');
    expect(await helpCommand()).toBe(0);
    expect(out()).toContain('The easiest way to use Vibe Deploy');
    expect(await helpCommand('nonsense-topic')).toBe(1);
  });
});

describe('timeAgo', () => {
  it('speaks human', () => {
    const now = Date.parse('2026-01-01T12:00:00Z');
    expect(timeAgo('2026-01-01T11:59:30Z', now)).toBe('just now');
    expect(timeAgo('2026-01-01T11:55:00Z', now)).toBe('5 minutes ago');
    expect(timeAgo('2026-01-01T09:00:00Z', now)).toBe('3 hours ago');
    expect(timeAgo('2025-12-25T12:00:00Z', now)).toBe('7 days ago');
  });
});

// ---------------------------------------------------------------------------
// Wizard steps
// ---------------------------------------------------------------------------

describe('connecting one provider', () => {
  it('opens the signup page for users without an account and explains on request', async () => {
    journey = await startJourney({
      answers: [
        { match: 'Do you already have a Neon account?', answer: 'what' },
        { match: 'Do you already have a Neon account?', answer: 'no' },
        { match: 'Created your account?', answer: 'ready' },
        { match: 'How would you like to connect Neon?', answer: 'what' },
        { match: 'How would you like to connect Neon?', answer: 'have' },
        { match: /API key$/, answer: FAKE_SECRETS.apiKey },
      ],
    });

    expect(await connectProvider('neon')).toBe('connected');
    const output = journey.output();
    expect(output).toContain("What's Neon?");
    expect(output).toContain(PROVIDER_GUIDES.neon.whatIsIt);
    expect(output).toContain("Come back when you're done.");
    expect(journey.opened).toEqual([PROVIDER_GUIDES.neon.signupUrl]);
    expect(output).toContain("I'll automatically:");
    expect(await listConfiguredProviders()).toEqual(['neon']);
  });

  it('can go back or skip without saving anything', async () => {
    journey = await startJourney({ answers: [{ match: 'Do you already have a Stripe account?', answer: 'back' }] });
    expect(await connectProvider('stripe')).toBe('back');
    journey.answer({ match: 'Do you already have a Stripe account?', answer: 'skip' });
    expect(await connectProvider('stripe')).toBe('skipped');
    expect(await listConfiguredProviders()).toEqual([]);
  });

  it('explains a rejected key and lets the user try again', async () => {
    journey = await startJourney({
      answers: [
        { match: /API key$/, answer: 'first-attempt-key-000000000' },
        { match: 'What would you like to do?', answer: 'retry' },
        { match: /API key$/, answer: FAKE_SECRETS.apiKey },
      ],
    });
    const { getProvider } = await import('../src/providers/registry.js');
    const provider = getProvider('resend');
    const original = provider.authenticate.bind(provider);
    let calls = 0;
    provider.authenticate = async (options) => {
      calls += 1;
      await original(options);
      if (calls === 1) throw apiError('Resend', 401, 'API key is invalid');
    };

    expect(await connectProvider('resend')).toBe('connected');
    expect(journey.output()).toContain("I couldn't connect to Resend.");
    expect(calls).toBe(2);
  });
});

describe('credentials menu', () => {
  it('lists connections and requires typing REMOVE to delete one', async () => {
    journey = await startJourney({
      answers: [
        { match: 'Select:', answer: 'remove' },
        { match: 'Which connection should I remove?', answer: 'stripe' },
        { match: 'Confirmation', answer: 'remove' },
        { match: 'Select:', answer: 'remove' },
        { match: 'Which connection should I remove?', answer: 'stripe' },
        { match: 'Confirmation', answer: 'REMOVE' },
        { match: 'Select:', answer: 'test' },
        { match: 'Select:', answer: 'back' },
      ],
    });
    await journey.connect('vercel', 'stripe');

    expect(await runCredentialsMenu()).toBe(0);
    const output = journey.output();
    expect(output).toContain('Connected Services');
    expect(output).toContain('2 / 6 connected');
    expect(output).toContain('That did not match - nothing was changed.');
    expect(output).toContain('Stripe connection removed');
    expect(output).toContain('Vercel is working');
    expect(await listConfiguredProviders()).toEqual(['vercel']);
    // Missing services get a "Configure X" entry.
    const menu = journey.prompts.find((prompt) => prompt.message === 'Select:');
    expect(menu?.options).toContain('configure:resend');
  });
});

describe('simple questions', () => {
  it('"I don\'t know" answers from what the code actually uses', async () => {
    journey = await startJourney({
      answers: [
        { match: 'Does your app need to save data?', answer: 'idk' },
        { match: 'Does your app accept payments?', answer: 'idk' },
        { match: 'Does your app let users upload files?', answer: 'idk' },
        { match: 'Does your app need to send emails?', answer: 'no' },
        { match: 'Keep a safe copy of your code on GitHub?', answer: 'idk' },
      ],
    });
    const dir = await project({
      'package.json': JSON.stringify({ dependencies: { next: '15', '@neondatabase/serverless': '0.10' } }),
    });
    const services = await askServices(await analyzeProject(dir));
    const output = journey.output();

    expect(services).toEqual({ github: true, database: 'neon', orm: 'none', payments: 'none', storage: 'none', email: 'none' });
    expect(output).toContain("I found database code in your app, so I'll set it up.");
    expect(output).toContain("I didn't find any payments code, so I'll leave it off.");
    expect(output).toContain('No connection string required');
  });
});

describe('explain', () => {
  it('describes what the app needs in plain English', async () => {
    const out = capture();
    const dir = await project(SAAS_FILES);
    expect(await explainCommand(dir)).toBe(0);
    const output = out();
    expect(output).toContain('Your app appears to need:');
    expect(output).toContain('🗄️ Database');
    expect(output).toContain('Neon PostgreSQL');
    expect(output).toContain("You don't need to configure these manually.");
    expect(output).not.toContain('found:');
  });
});

describe('lazy mode', () => {
  it('prints a short guide when the terminal cannot show menus', async () => {
    const out = capture();
    ui.setInteractive(false);
    expect(await runHome({ cwd: await project({}) })).toBe(0);
    expect(out()).toContain("This terminal can't show menus");
    expect(out()).toContain('vibe-deploy deploy --dry-run');
  });

  it('shows the first-run welcome only when nothing is connected', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      answers: [
        { match: 'Ready?', answer: 'later' },
        { match: 'What do you want to do?', answer: 'exit' },
      ],
    });
    await runHome({ cwd: journey.project, deploy: { engine: { migrate: fakeMigrate, verify: fakeVerify } } });
    expect(journey.output()).toContain('Welcome to Vibe Deploy!');
    const menu = journey.prompts.find((prompt) => prompt.message === 'What do you want to do?');
    expect(menu?.options).toEqual([
      'deploy', 'accounts', 'check', 'configure', 'status', 'credentials', 'justcode', 'help', 'settings', 'exit',
    ]);
  });

  it('returns to the menu when a sub-flow is cancelled with Esc', async () => {
    journey = await startJourney({
      answers: [
        { match: 'Ready?', answer: 'later' },
        { match: 'What do you want to do?', answer: 'help' },
        { match: 'What would you like to know?', answer: ui.CANCEL },
        { match: 'What do you want to do?', answer: 'exit' },
      ],
    });
    expect(await runHome({ cwd: journey.project })).toBe(0);
    expect(journey.prompts.filter((prompt) => prompt.message === 'What do you want to do?')).toHaveLength(2);
  });
});

describe('top-level errors', () => {
  it('are explained like a human in an interactive beginner session', () => {
    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));
    ui.setInteractive(true);
    ui.setPromptDriver(() => undefined);

    renderError(apiError('Neon', 401, 'bad key'));
    const output = lines.join('\n');
    expect(output).toContain("I couldn't connect to Neon.");
    expect(output).toContain('Manage credentials');
    expect(output).not.toContain('Neon API error (401)');
  });

  it('keep the precise WHAT / WHY / FIX format for CI', () => {
    const lines: string[] = [];
    logger.setSink((line) => lines.push(line));
    ui.setInteractive(false);

    renderError(apiError('Neon', 401, 'bad key'));
    const output = lines.join('\n');
    expect(output).toContain('Neon API error (401)');
    expect(output).toContain('Reason:');
  });
});

describe('.gitignore safety net', () => {
  it('writes .env protections before the wizard commits anything', async () => {
    const dir = await project({ 'package.json': '{}' });
    await applyFix(dir, { kind: 'gitignore' });
    const { readText } = await import('../src/utils/fs.js');
    const gitignore = (await readText(join(dir, '.gitignore'))) ?? '';
    expect(gitignore).toContain('.env');
    expect(gitignore).toContain('.env.local');
    await writeFile(join(dir, 'unused'), '');
  });
});
