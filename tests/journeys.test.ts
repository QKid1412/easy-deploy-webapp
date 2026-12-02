/**
 * User-journey tests: the beginner experience, end to end.
 *
 * These run the real wizards and the real deployment engine against fake
 * providers (see journey-helpers.ts). Unscripted prompts are answered with
 * their default - so a journey that only scripts passwords proves that a
 * user who just presses Enter gets all the way to a live URL.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { runHome } from '../src/guided/home.js';
import { runGuidedDeploy } from '../src/guided/deploy-flow.js';
import { loadConfig } from '../src/config/load.js';
import { readState } from '../src/deployment/state.js';
import { listConfiguredProviders } from '../src/credentials/manager.js';
import { pathExists, readText } from '../src/utils/fs.js';
import { runCapture } from '../src/utils/exec.js';
import { PROVIDER_GUIDES } from '../src/guide/catalog.js';
import {
  DEPLOY_URL,
  FAKE_IDS,
  FAKE_SECRETS,
  SAAS_FILES,
  apiError,
  fakeMigrate,
  fakeVerify,
  startJourney,
  type Journey,
} from './journey-helpers.js';

// Each journey runs the whole flow (git, privacy gate, deploy): ~10s alone,
// and much longer while the suite runs other files in parallel.
vi.setConfig({ testTimeout: 60_000 });

const engine = { migrate: fakeMigrate, verify: fakeVerify };
const ALL = ['github', 'vercel', 'neon', 'stripe', 'cloudflare-r2', 'resend'] as const;

let journey: Journey | null = null;

afterEach(async () => {
  await journey?.cleanup();
  journey = null;
});

/** Every scripted password: the key a user would paste. */
const pasteKeys = { match: /API key$/, answer: FAKE_SECRETS.apiKey, always: true };
/** Git asks for a name/email only when none is configured. */
const gitIdentity = [
  { match: 'Your name', answer: 'Journey Tester', always: true },
  { match: 'Your email', answer: 'journey@example.com', always: true },
];
/** Leave the success screen. */
const finish = { match: 'What would you like to do?', answer: 'done', always: true };

function expectNoSecrets(output: string): void {
  for (const secret of Object.values(FAKE_SECRETS)) {
    expect(output).not.toContain(secret);
  }
  expect(output).not.toContain('SuperSecretPw1234');
}

describe('first-time user', () => {
  it('goes from no credentials to a live URL by pressing Enter and pasting keys', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      answers: [
        pasteKeys,
        ...gitIdentity,
        finish,
        { match: 'What do you want to do?', answer: 'deploy' },
        { match: 'What do you want to do?', answer: 'exit' },
      ],
    });

    const code = await runHome({ cwd: journey.project, deploy: { engine } });
    const output = journey.output();

    expect(code).toBe(0);

    // Welcome screen + setup wizard
    expect(output).toContain('Welcome to Vibe Deploy!');
    expect(output).toContain('You do NOT need to know');
    expect(output).toContain('Step 1 of 6');
    expect(output).toContain('Step 6 of 6');
    expect(output).toContain('6 / 6 connected');
    expect(output).toContain("You're fully configured!");
    expect(await listConfiguredProviders()).toHaveLength(6);

    // Each provider step opened the page where the key is created.
    for (const id of ALL) expect(journey.opened).toContain(PROVIDER_GUIDES[id].keyUrl);

    // Detection -> plan before anything is provisioned
    expect(output).toContain('Looking at your project');
    expect(output).toMatch(/Next\.js detected/);
    expect(output).toMatch(/Stripe detected/);
    expect(output).toMatch(/File upload detected/);
    expect(output.indexOf('Recommended')).toBeLessThan(output.indexOf('Final Check'));

    // Stripe products were offered because the app has checkout code.
    expect(journey.asked('create Stripe products automatically')).toBe(true);
    const loaded = await loadConfig(journey.project);
    expect(loaded?.config.payments?.stripe.products[0]?.prices[0]?.amount).toBe(1900);

    // Git was set up for them.
    expect(output).toContain("isn't using Git yet");
    expect(await pathExists(join(journey.project, '.git'))).toBe(true);

    // Preflight, progress, success
    expect(output).toContain('Final Check');
    expect(output).toContain('Everything looks ready.');
    expect(output).toContain('Created Neon database');
    expect(output).toContain('100%');
    expect(output).toContain("You're Live!");
    expect(output).toContain(DEPLOY_URL);
    for (const id of ALL) expect(journey.world.provisions.get(id)).toEqual(['create']);

    expectNoSecrets(output);
  });
});

describe('existing user', () => {
  it('skips the welcome and goes straight from detection to a deploy', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      gitRepo: true,
      answers: [
        finish,
        { match: 'What do you want to do?', answer: 'deploy' },
        { match: 'What do you want to do?', answer: 'exit' },
        { match: 'create Stripe products automatically', answer: 'no' },
      ],
    });
    await journey.connect(...ALL);

    const code = await runHome({ cwd: journey.project, deploy: { engine } });
    const output = journey.output();

    expect(code).toBe(0);
    expect(output).not.toContain('Welcome to Vibe Deploy');
    expect(journey.asked(/already have a .* account/)).toBe(false);
    expect(output).toContain('Recommended');
    expect(output).toContain("You're Live!");
    expect(journey.world.deployCalls).toBe(1);
    expect(journey.world.pushedEnv).toEqual(
      expect.arrayContaining(['DATABASE_URL', 'STRIPE_SECRET_KEY', 'R2_SECRET_ACCESS_KEY', 'RESEND_API_KEY']),
    );
  });

  it('redeploys an already-configured project reusing every resource', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      gitRepo: true,
      answers: [finish, { match: 'create Stripe products', answer: 'no' }],
    });
    await journey.connect(...ALL);

    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);
    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);

    // The second run found vibe.config.ts, so it asked "Ready?" instead of re-detecting.
    expect(journey.asked('Ready?')).toBe(true);
    for (const id of ALL) expect(journey.world.provisions.get(id)).toEqual(['create', 'reuse']);
  });
});

describe('missing provider', () => {
  it('offers to connect Stripe when the app needs it, then continues', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      gitRepo: true,
      answers: [pasteKeys, finish, { match: 'create Stripe products', answer: 'no' }],
    });
    await journey.connect('github', 'vercel', 'neon', 'cloudflare-r2', 'resend');

    const code = await runGuidedDeploy({ cwd: journey.project, engine });
    const output = journey.output();

    expect(code).toBe(0);
    expect(output).toContain("Your app uses Stripe, but Stripe isn't connected yet.");
    expect(output).toContain('No problem.');
    expect(journey.asked('Connect Stripe?')).toBe(true);
    expect(journey.opened).toContain(PROVIDER_GUIDES.stripe.keyUrl);
    expect(await listConfiguredProviders()).toContain('stripe');
    expect(journey.world.provisions.get('stripe')).toEqual(['create']);
    expect(output).toContain("You're Live!");
  });

  it('can skip Stripe and turn payments off instead', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      gitRepo: true,
      answers: [
        finish,
        { match: 'Connect Stripe?', answer: 'skip' },
        { match: 'create Stripe products', answer: 'no' },
      ],
    });
    await journey.connect('github', 'vercel', 'neon', 'cloudflare-r2', 'resend');

    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);

    const loaded = await loadConfig(journey.project);
    expect(loaded?.config.services.payments).toBe('none');
    expect(journey.world.provisions.has('stripe')).toBe(false);
    expect(journey.output()).toContain('Payments is off for now');
  });

  it('never lets hosting be skipped', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      gitRepo: true,
      answers: [
        { match: 'Connect Vercel?', answer: 'back' },
        { match: 'create Stripe products', answer: 'no' },
      ],
    });
    await journey.connect('github', 'neon', 'stripe', 'cloudflare-r2', 'resend');

    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);
    const prompt = journey.prompts.find((candidate) => candidate.message === 'Connect Vercel?');
    expect(prompt?.options).toEqual(['connect', 'back']);
    expect(journey.world.deployCalls).toBe(0);
  });
});

describe('the app grew a new feature', () => {
  it('notices code that needs a switched-off service and fixes it in one step', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      gitRepo: true,
      answers: [
        finish,
        // First deploy: the user said no to payments.
        { match: 'Continue with the recommended setup?', answer: 'customize' },
        { match: 'How would you like to choose?', answer: 'questions' },
        { match: 'Does your app accept payments?', answer: 'no' },
      ],
    });
    await journey.connect(...ALL);
    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);
    expect(journey.world.provisions.has('stripe')).toBe(false);

    // Second deploy: the final check points out the checkout code.
    journey.answer({ match: 'Deploy now?', answer: 'fix:0' });
    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);

    const output = journey.output();
    expect(output).toContain('Stripe is off');
    expect(output).toContain("Your app takes payments, but payments are turned off");
    expect((await loadConfig(journey.project))?.config.services.payments).toBe('stripe');
    expect(journey.world.provisions.get('stripe')).toEqual(['create']);
  });
});

describe('Vercel Analytics', () => {
  /** The SaaS fixture without @vercel/analytics in its code. */
  function withoutAnalytics(): Record<string, string> {
    const pkg = JSON.parse(SAAS_FILES['package.json']);
    delete pkg.dependencies['@vercel/analytics'];
    return {
      ...SAAS_FILES,
      'package.json': JSON.stringify(pkg, null, 2),
      'app/layout.tsx': 'export default function RootLayout({ children }) {\n  return (\n    <html>\n      <body>\n        {children}\n      </body>\n    </html>\n  );\n}\n',
    };
  }

  it('is on by default and added to the app in one step from the final check', async () => {
    journey = await startJourney({
      files: withoutAnalytics(),
      gitRepo: true,
      answers: [finish, { match: 'create Stripe products', answer: 'no' }, { match: 'Deploy now?', answer: 'fix:0' }],
    });
    await journey.connect(...ALL);
    const installs: string[] = [];

    const code = await runGuidedDeploy({
      cwd: journey.project,
      engine,
      installPackage: async (_cwd, manager, name) => {
        installs.push(`${manager} add ${name}`);
        return { ok: true };
      },
    });
    const output = journey.output();

    expect(code).toBe(0);
    expect((await loadConfig(journey.project))?.config.deployment.analytics).toBe(true);
    expect(output).toContain('Vercel Analytics not added to your app yet');
    const finalCheck = journey.prompts.find((prompt) => prompt.message === 'Deploy now?');
    expect(finalCheck?.options).toContain('fix:0');
    expect(output).toContain('Vercel Analytics added');
    expect(installs).toEqual(['npm add @vercel/analytics']);
    const layout = await readText(join(journey.project, 'app/layout.tsx'));
    expect(layout).toContain("import { Analytics } from '@vercel/analytics/next';");
    expect(layout).toContain('<Analytics />');
    // The re-run check is clean, and the deploy went ahead.
    expect(output).toContain('Everything looks ready.');
    expect(output).toContain("You're Live!");
  });

  it('can be turned off with the simple questions', async () => {
    journey = await startJourney({
      files: withoutAnalytics(),
      gitRepo: true,
      answers: [
        finish,
        { match: 'Continue with the recommended setup?', answer: 'customize' },
        { match: 'How would you like to choose?', answer: 'questions' },
        { match: 'Turn on visitor stats?', answer: 'no' },
        { match: 'create Stripe products', answer: 'no' },
      ],
    });
    await journey.connect(...ALL);

    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);
    expect((await loadConfig(journey.project))?.config.deployment.analytics).toBe(false);
    expect(journey.output()).not.toContain('Vercel Analytics not added');
  });
});

describe('deployment failure', () => {
  it('explains a half-finished deploy, retries, and reuses the database', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      gitRepo: true,
      answers: [finish, { match: 'create Stripe products', answer: 'no' }],
    });
    await journey.connect(...ALL);
    journey.world.failDeploy = { onCall: 1, error: apiError('Vercel', 500, 'Internal Server Error') };

    const code = await runGuidedDeploy({ cwd: journey.project, engine });
    const output = journey.output();

    expect(code).toBe(0);
    expect(output).toContain('Deployment stopped');
    expect(output).toContain('The database was created successfully, along with');
    expect(output).toContain('Database ready (reused - your data is kept)');
    expect(output).toContain('but the Vercel deployment failed.');
    expect(output).toContain('your database is safe');
    expect(output).toContain('Vercel is having problems right now.');
    expect(journey.asked('What should I do?')).toBe(true);

    // Retry reused what already existed - nothing was created twice.
    expect(journey.world.provisions.get('neon')).toEqual(['create', 'reuse']);
    expect(journey.world.provisions.get('vercel')).toEqual(['create', 'reuse']);
    expect(journey.world.deployCalls).toBe(2);
    expect(output).toContain("You're Live!");

    const state = await readState(journey.project);
    expect(state.neon?.projectId).toBe(FAKE_IDS.neonProject);
    expect(state.lastAttempt?.succeeded).toBe(true);
  });

  it('records the failed step and can stop without losing anything', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      gitRepo: true,
      answers: [
        { match: 'What should I do?', answer: 'stop' },
        { match: 'create Stripe products', answer: 'no' },
      ],
    });
    await journey.connect(...ALL);
    journey.world.failDeploy = { onCall: 1, error: apiError('Vercel', 500, 'boom') };

    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(1);

    const state = await readState(journey.project);
    expect(state.lastAttempt?.failedStep).toBe('deploy');
    expect(state.lastAttempt?.completedSteps).toContain('neon');
    expect(state.neon?.projectId).toBe(FAKE_IDS.neonProject);
    expect(journey.output()).toContain('Everything set up so far is saved');
  });

  it('turns an expired login into "reconnect and retry"', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      gitRepo: true,
      answers: [pasteKeys, finish, { match: 'create Stripe products', answer: 'no' }],
    });
    await journey.connect(...ALL);
    journey.world.failProvision = { provider: 'neon', error: apiError('Neon', 401, 'invalid api key'), remaining: 1 };

    const code = await runGuidedDeploy({ cwd: journey.project, engine });
    const output = journey.output();

    expect(code).toBe(0);
    expect(output).toContain("I couldn't connect to Neon.");
    expect(output).toContain('login has expired');
    const recovery = journey.prompts.find((prompt) => prompt.message === 'What should I do?');
    expect(recovery?.answer).toBe('fix');
    expect(journey.asked('How would you like to connect Neon?')).toBe(true);
    expect(output).not.toMatch(/\(401\)/);
    expect(output).toContain("You're Live!");
  });
});

describe('beginner mode', () => {
  it('hides secrets, resource ids, setting names and raw logs', async () => {
    journey = await startJourney({
      mode: 'beginner',
      files: SAAS_FILES,
      gitRepo: true,
      answers: [finish, { match: 'create Stripe products', answer: 'no' }],
    });
    await journey.connect(...ALL);

    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);
    const output = journey.output();

    expectNoSecrets(output);
    // Resource ids
    expect(output).not.toContain(FAKE_IDS.neonProject);
    expect(output).not.toContain(FAKE_IDS.vercelProject);
    expect(output).not.toContain(FAKE_IDS.webhook);
    expect(output).not.toContain('dpl_journey');
    // Environment variable names and connection strings
    for (const name of ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'R2_SECRET_ACCESS_KEY', 'RESEND_API_KEY', 'postgres://']) {
      expect(output).not.toContain(name);
    }
    // Raw provider logs and engine internals
    expect(output).not.toContain('[neon]');
    expect(output).not.toContain('Reusing resource');
    expect(output).not.toContain('environment variable(s)');
    expect(output).not.toContain('[debug]');
    // ...but the plain-English progress is there.
    expect(output).toContain('Environment configured');
    expect(output).toContain('Created Neon database');
  });
});

describe('advanced mode', () => {
  it('shows resource ids, technical step names and raw logs - but never secret values', async () => {
    journey = await startJourney({
      mode: 'advanced',
      files: SAAS_FILES,
      gitRepo: true,
      answers: [finish, { match: 'create Stripe products', answer: 'no' }],
    });
    await journey.connect(...ALL);

    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);
    const output = journey.output();

    expect(output).toContain(FAKE_IDS.neonProject);
    expect(output).toContain(FAKE_IDS.vercelProject);
    expect(output).toContain('[neon] Created resource');
    expect(output).toContain('DATABASE_URL configured');
    expect(output).toContain('Neon project, branch and connection string');
    expect(output).toContain('Wrote vibe.config.ts');
    // Masking still applies in Advanced Mode.
    expectNoSecrets(output);
  });
});

describe('git for people who do not know git', () => {
  it('stops politely when the user wants to set up git themselves', async () => {
    journey = await startJourney({
      files: SAAS_FILES,
      answers: [
        { match: 'Would you like me to set it up?', answer: 'no' },
        { match: 'create Stripe products', answer: 'no' },
      ],
    });
    await journey.connect(...ALL);

    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);
    expect(await pathExists(join(journey.project, '.git'))).toBe(false);
    expect(journey.world.deployCalls).toBe(0);
  });

  it('protects .env before the first commit', async () => {
    journey = await startJourney({
      files: { ...SAAS_FILES, '.env': 'STRIPE_SECRET_KEY=sk_test_localOnlyValue1234567890\n' },
      answers: [...gitIdentity, finish, { match: 'create Stripe products', answer: 'no' }],
    });
    await journey.connect(...ALL);

    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(0);

    const tracked = (await runCapture('git', ['ls-files'], { cwd: journey.project })) ?? '';
    expect(tracked).not.toMatch(/^\.env$/m);
    expect(tracked).toContain('.gitignore');
  });
});

describe('no app in the folder', () => {
  it('says so in plain English instead of failing', async () => {
    journey = await startJourney({ files: {} });
    expect(await runGuidedDeploy({ cwd: journey.project, engine })).toBe(1);
    expect(journey.output()).toContain("I couldn't find an app in this folder.");
  });
});
