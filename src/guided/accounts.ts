/**
 * Account setup, presented as an installation wizard.
 *
 *   Step 2 of 6
 *
 *   ☁️ Vercel
 *   Vercel is where your website will be hosted.
 *
 *   Do you already have a Vercel account?
 *   ❯ Yes / No / ❓ What's Vercel? / Skip for now / ← Back
 *
 * Every credential step answers the same seven questions: what it is, why it
 * is needed, where to get it, a link (opened in the browser), what
 * permissions it needs, a validation step, and a way back. The provider's own
 * `authenticate()` still does the actual work - this module only guides.
 */
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced } from '../core/mode.js';
import { openUrl } from '../core/browser.js';
import { updateGlobalConfig } from '../config/global.js';
import { listConfiguredProviders, readIndex } from '../credentials/manager.js';
import { isUsingFallbackStore } from '../credentials/store.js';
import { printFallbackStoreNotice } from '../cli/commands/setup.js';
import type { ProviderId } from '../credentials/types.js';
import { allProviders, getProvider } from '../providers/registry.js';
import { CancelledError } from '../utils/errors.js';
import { PROVIDER_GUIDES } from '../guide/catalog.js';
import { explainError } from '../guide/friendly-errors.js';
import { VERSION } from '../cli/version.js';
import { blank, done, renderFriendlyError, rule, say, todo } from './shared.js';

/** The order accounts are set up in: code, hosting, then the extras. */
export const SETUP_ORDER: ProviderId[] = ['github', 'vercel', 'render', 'neon', 'stripe', 'cloudflare-r2', 'resend'];

export type ConnectOutcome = 'connected' | 'skipped' | 'back';

export interface ConnectOptions {
  /** "Step 2 of 6" - omitted for a one-off connection. */
  step?: { index: number; total: number };
  /** Why we are here, e.g. "Your app uses Stripe, but Stripe isn't connected yet." */
  reason?: string;
  /** Offer "Skip for now". Hosting cannot be skipped during a deploy. */
  allowSkip?: boolean;
}

function orderedProviders(): ProviderId[] {
  const registered = new Set(allProviders().map((provider) => provider.id));
  return SETUP_ORDER.filter((id) => registered.has(id));
}

// ---------------------------------------------------------------------------
// Checklist
// ---------------------------------------------------------------------------

/** "✓ GitHub / ○ Resend / 5 / 6 connected". Returns the connected set. */
export async function renderChecklist(title = 'Vibe Deploy Setup'): Promise<Set<ProviderId>> {
  const configured = new Set(await listConfiguredProviders());
  const index = isAdvanced() ? await readIndex() : null;
  const ids = orderedProviders();

  blank();
  say(colors.bold(title));
  rule();
  blank();
  for (const id of ids) {
    const guide = PROVIDER_GUIDES[id];
    const account = index?.entries[id]?.account ? colors.dim(` (${index.entries[id]?.account})`) : '';
    if (configured.has(id)) done(`${guide.name}${account}`);
    else todo(colors.dim(guide.name));
  }
  blank();
  const count = ids.filter((id) => configured.has(id)).length;
  say(`${count} / ${ids.length} connected`);
  return configured;
}

// ---------------------------------------------------------------------------
// One provider
// ---------------------------------------------------------------------------

function renderIntro(id: ProviderId, options: ConnectOptions): void {
  const guide = PROVIDER_GUIDES[id];
  blank();
  say(colors.dim('━'.repeat(40)));
  if (options.step) say(colors.dim(`Step ${options.step.index} of ${options.step.total}`), '');
  say(colors.bold(`${guide.emoji} ${guide.name}`));
  blank();
  if (options.reason) {
    say(options.reason);
    blank();
    say('No problem - let\'s connect it now.');
    blank();
  }
  say(`${guide.name} is ${guide.role}.`);
  say(colors.dim(guide.whyConnect));
  say(colors.dim('━'.repeat(40)));
}

function explainWhatItIs(id: ProviderId): void {
  const guide = PROVIDER_GUIDES[id];
  blank();
  say(colors.bold(`What's ${guide.name}?`));
  say(guide.whatIsIt);
  say(colors.dim(guide.freeTier));
  blank();
}

async function explainWhatWeDo(id: ProviderId): Promise<void> {
  const guide = PROVIDER_GUIDES[id];
  blank();
  say(colors.bold(`With your ${guide.name} connection, I'll automatically:`));
  for (const item of guide.automates) say(`  • ${item}`);
  blank();
  say(
    colors.dim(
      (await isUsingFallbackStore())
        ? 'Your key is kept in an encrypted file in your home folder (this computer has no password store),'
        : "Your key is kept in this computer's secure password store,",
    ),
  );
  say(colors.dim('never in your project, and never shown on screen.'));
  blank();
}

let storageNoticeShown = false;

/** The "no OS keychain" warning `vibe-deploy setup` prints, shown once before the first key is asked for. */
async function showStorageNoticeOnce(): Promise<void> {
  if (storageNoticeShown) return;
  storageNoticeShown = true;
  await printFallbackStoreNotice();
}

/** "Where do I get it?" - click-by-click, with the page opened for them. */
async function showKeyInstructions(id: ProviderId): Promise<void> {
  const guide = PROVIDER_GUIDES[id];
  blank();
  say(colors.bold(`Here's how to get your ${guide.name} ${guide.credentialName}, step by step`));
  blank();
  guide.keySteps.forEach((step, index) => say(`  ${index + 1}. ${step}`));
  blank();
  say(`${colors.dim('Permissions it needs:')} ${guide.permissions}`);
  blank();
  await openUrl(guide.keyUrl, guide.name);
  blank();
  say(colors.dim('When you have copied it, come back here and paste it in.'));
  say(colors.dim('(Pasting shows dots instead of the key - that is normal.)'));
}

/** Runs the provider's own authenticate(), with friendly failure handling. */
async function authenticateWithRetry(id: ProviderId, options: ConnectOptions): Promise<ConnectOutcome> {
  const provider = getProvider(id);
  const guide = PROVIDER_GUIDES[id];

  for (;;) {
    try {
      await provider.authenticate({ reconfigure: true });
      blank();
      done(colors.bold(`${guide.name} connected`));
      return 'connected';
    } catch (error) {
      // Esc inside a prompt means "go back", not "quit the whole wizard".
      if (error instanceof CancelledError) return 'back';

      renderFriendlyError(explainError(error, id));
      const next = await ui.select<'retry' | 'instructions' | 'skip' | 'back'>({
        message: 'What would you like to do?',
        options: [
          { value: 'retry', label: '🔄 Try again' },
          { value: 'instructions', label: `🌐 Show me where to get the key again` },
          ...(options.allowSkip !== false ? [{ value: 'skip' as const, label: 'Skip for now' }] : []),
          { value: 'back', label: '← Back' },
        ],
        initialValue: 'retry',
        fallback: 'back',
      });
      if (next === 'skip') return 'skipped';
      if (next === 'back') return 'back';
      if (next === 'instructions') await showKeyInstructions(id);
    }
  }
}

/**
 * Guides the user through connecting one provider.
 * Never throws for a provider failure - the user decides what happens next.
 */
export async function connectProvider(id: ProviderId, options: ConnectOptions = {}): Promise<ConnectOutcome> {
  const guide = PROVIDER_GUIDES[id];
  renderIntro(id, options);

  // --- Do they have an account? -------------------------------------------
  for (;;) {
    const answer = await ui.select<'yes' | 'no' | 'what' | 'skip' | 'back'>({
      message: `Do you already have a ${guide.name} account?`,
      options: [
        { value: 'yes', label: 'Yes' },
        { value: 'no', label: 'No', hint: "I'll open the signup page" },
        { value: 'what', label: `❓ What's ${guide.name}?` },
        ...(options.allowSkip !== false ? [{ value: 'skip' as const, label: 'Skip for now' }] : []),
        { value: 'back', label: '← Back' },
      ],
      initialValue: 'yes',
      fallback: 'yes',
    });

    if (answer === 'what') {
      explainWhatItIs(id);
      continue;
    }
    if (answer === 'skip') return 'skipped';
    if (answer === 'back') return 'back';

    if (answer === 'no') {
      blank();
      say('No problem.');
      blank();
      say(`I'll open the ${guide.name} signup page for you.`);
      say(colors.dim(guide.freeTier));
      blank();
      await openUrl(guide.signupUrl, `the ${guide.name} signup page`);
      blank();
      say("Come back when you're done.");
      const ready = await ui.buttons<'ready' | 'back'>('Created your account?', [
        { value: 'ready', label: "I'm ready →" },
        { value: 'back', label: '← Back' },
      ]);
      if (ready === 'back') continue;
    }
    break;
  }

  // --- How do they want to connect? ---------------------------------------
  for (;;) {
    const how = await ui.select<'open' | 'have' | 'what' | 'back'>({
      message: `How would you like to connect ${guide.name}?`,
      options: [
        { value: 'open', label: `🌐 Open ${guide.name} and connect`, hint: "I'll show you exactly where to click" },
        { value: 'have', label: `🔑 I already have a ${guide.name} ${guide.credentialName}` },
        { value: 'what', label: '❓ What will Vibe Deploy do with it?' },
        { value: 'back', label: '← Back' },
      ],
      initialValue: 'open',
      fallback: 'have',
    });

    if (how === 'what') {
      await explainWhatWeDo(id);
      continue;
    }
    if (how === 'back') return 'back';
    if (how === 'open') await showKeyInstructions(id);
    break;
  }

  await showStorageNoticeOnce();
  return authenticateWithRetry(id, options);
}

// ---------------------------------------------------------------------------
// The whole wizard
// ---------------------------------------------------------------------------

export interface AccountSetupOptions {
  /** Only these providers (e.g. what the current project needs). */
  only?: ProviderId[];
  /** Skip the "what would you like to set up?" question. */
  skipScopeQuestion?: boolean;
  /** Providers the current project needs, offered as a scope option. */
  projectNeeds?: ProviderId[];
}

export interface AccountSetupResult {
  connected: ProviderId[];
  skipped: ProviderId[];
  complete: boolean;
}

/**
 * Walks through every provider that is not connected yet, one step at a time,
 * then shows the checklist. Safe to run repeatedly.
 */
export async function runAccountSetup(options: AccountSetupOptions = {}): Promise<AccountSetupResult> {
  const configured = await renderChecklist();
  const all = orderedProviders();

  if (all.every((id) => configured.has(id)) && !options.only) {
    await celebrate();
    return { connected: [], skipped: [], complete: true };
  }

  let targets = (options.only ?? all).filter((id) => !configured.has(id));

  if (!options.only && !options.skipScopeQuestion) {
    const needed = (options.projectNeeds ?? []).filter((id) => !configured.has(id));
    const scope = await ui.select<'all' | 'project' | 'pick' | 'back'>({
      message: 'What would you like to set up?',
      options: [
        { value: 'all', label: '✨ Everything (Recommended)', hint: 'set up once, deploy any future app' },
        ...(needed.length > 0 && needed.length < targets.length
          ? [{ value: 'project' as const, label: '🎯 Only what this project needs', hint: needed.map((id) => PROVIDER_GUIDES[id].name).join(', ') }]
          : []),
        { value: 'pick', label: 'Let me choose' },
        { value: 'back', label: '← Back' },
      ],
      initialValue: 'all',
      fallback: 'all',
    });

    if (scope === 'back') return { connected: [], skipped: targets, complete: false };
    if (scope === 'project') targets = needed;
    if (scope === 'pick') {
      targets = await ui.multiselect<ProviderId>({
        message: 'Which services? (space to select, enter to confirm)',
        options: targets.map((id) => ({ value: id, label: PROVIDER_GUIDES[id].name, hint: PROVIDER_GUIDES[id].role })),
        initialValues: targets,
        fallback: targets,
      });
    }
  }

  if (targets.length > 0) await showStorageNoticeOnce();

  // Outcome per step; "← Back" revisits the previous step and overwrites it.
  const outcomes = new Map<ProviderId, 'connected' | 'skipped'>();

  let index = 0;
  while (index < targets.length) {
    const id = targets[index];
    const outcome = await connectProvider(id, { step: { index: index + 1, total: targets.length } });

    if (outcome === 'back') {
      if (index === 0) break;
      index -= 1;
      continue;
    }
    outcomes.set(id, outcome);
    index += 1;
  }

  const connected = targets.filter((id) => outcomes.get(id) === 'connected');
  const skipped = targets.filter((id) => outcomes.get(id) !== 'connected');

  if (connected.length > 0) {
    await updateGlobalConfig((config) => {
      config.setupCompletedAt = config.setupCompletedAt ?? new Date().toISOString();
      config.cliVersion = VERSION;
      config.defaults.services = [...new Set([...config.defaults.services, ...connected])];
      return config;
    });
  }

  const after = await renderChecklist();
  const complete = all.every((id) => after.has(id));

  if (complete) {
    await celebrate();
  } else if (skipped.length > 0 || index < targets.length) {
    blank();
    say(colors.dim('You can finish the rest any time: run `vibe-deploy` and choose "🔧 Set up my accounts".'));
  }

  return { connected, skipped, complete };
}

async function celebrate(): Promise<void> {
  blank();
  say(colors.bold("🎉 You're fully configured!"));
  blank();
  say('You can now deploy future Vibe Coding projects');
  say('without configuring these services again.');
  blank();
}
