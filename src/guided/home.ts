/**
 * Lazy Mode: `vibe-deploy` with no command.
 *
 * Detects the current project and the state of this computer, then offers a
 * menu so nobody has to remember a command. On the very first run (nothing
 * connected yet) it shows the welcome screen and starts the setup wizard.
 */
import { basename } from 'node:path';
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced } from '../core/mode.js';
import { readGlobalConfig, updateGlobalConfig } from '../config/global.js';
import { loadConfig } from '../config/load.js';
import { listConfiguredProviders } from '../credentials/manager.js';
import type { ProviderId } from '../credentials/types.js';
import { analyzeProject } from '../detection/requirements.js';
import { enabledProviders } from '../providers/registry.js';
import { statusCommand } from '../cli/commands/status.js';
import { SETUP_ORDER, runAccountSetup } from './accounts.js';
import { runConfigureFlow, saveProjectConfig } from './configure.js';
import { runCredentialsMenu } from './credentials-menu.js';
import { runGuidedDeploy, type GuidedDeployOptions } from './deploy-flow.js';
import { explainCommand } from './explain.js';
import { runHelpMenu } from './help.js';
import { runSettings } from './mode-command.js';
import { CancelledError } from '../utils/errors.js';
import { explainError } from '../guide/friendly-errors.js';
import { blank, done, gotIt, renderFriendlyError, say } from './shared.js';
import { friendlyStatus } from './status-view.js';
import { runMarketingMenu } from './marketing-check.js';

export interface HomeOptions {
  cwd: string;
  /** Passed through to the deploy flow (tests). */
  deploy?: Omit<GuidedDeployOptions, 'cwd'>;
}

type MenuChoice =
  | 'deploy'
  | 'accounts'
  | 'check'
  | 'marketing'
  | 'configure'
  | 'status'
  | 'credentials'
  | 'justcode'
  | 'help'
  | 'settings'
  | 'exit';

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

export function renderBanner(): void {
  ui.banner('🚀 Vibe Deploy', 'Deploy your app without the DevOps');
}

/** The first-run welcome. Returns true when the user wants to start setup. */
export async function showWelcome(): Promise<boolean> {
  say('👋 Welcome to Vibe Deploy!');
  blank();
  say('It looks like this is your first time using Vibe Deploy.');
  blank();
  say("Don't worry — I'll walk you through everything.");
  blank();
  say('You do NOT need to know:');
  blank();
  for (const item of ['API keys', 'environment variables', 'DNS', 'databases', 'webhooks', 'deployment configuration']) {
    say(`  • ${item}`);
  }
  blank();
  say("I'll explain each step in plain English.");
  blank();
  say("Let's get your computer ready.");
  blank();

  await updateGlobalConfig((config) => {
    config.welcomedAt = config.welcomedAt ?? new Date().toISOString();
    return config;
  });

  const choice = await ui.buttons<'go' | 'later'>('Ready?', [
    { value: 'go', label: "Let's Go →" },
    { value: 'later', label: 'Not now - show me the menu' },
  ]);
  return choice === 'go';
}

/** "✨ I'm just here to code" - commit to the defaults, deal with infra later. */
async function justCode(cwd: string): Promise<void> {
  blank();
  say(colors.bold("✨ I'm just here to code"));
  blank();
  say("Don't worry about deployment details.");
  blank();
  say("I'll use the recommended Vibe Deploy stack");
  say('and handle the infrastructure when you deploy.');
  blank();
  const go = await ui.buttons<'go' | 'back'>('Sound good?', [
    { value: 'go', label: 'Continue' },
    { value: 'back', label: '← Back' },
  ]);
  if (go === 'back') return;

  const analysis = await analyzeProject(cwd);
  const existing = await loadConfig(cwd).catch(() => null);
  if (analysis.hasApp && !existing) {
    await saveProjectConfig(cwd, analysis, analysis.services);
  }
  blank();
  done('All set.');
  blank();
  say('Keep building. When you want your app online, run:');
  blank();
  say(`  ${colors.cyan('vibe-deploy')}`);
  blank();
  say('and choose 🚀 Deploy this app. I will re-check your code then,');
  say('so anything you add (payments, uploads, email) is picked up automatically.');
  blank();
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------

async function menuHints(cwd: string): Promise<{ project: string; accounts: string; projectNeeds: ProviderId[] }> {
  const configured = new Set(await listConfiguredProviders());
  const count = SETUP_ORDER.filter((id) => configured.has(id)).length;
  const loaded = await loadConfig(cwd).catch(() => null);
  const projectNeeds = loaded ? enabledProviders(loaded.config).map((provider) => provider.id) : [];

  return {
    project: loaded ? loaded.config.projectName : basename(cwd),
    accounts: `${count} / ${SETUP_ORDER.length} connected`,
    projectNeeds,
  };
}

async function mainMenu(cwd: string): Promise<MenuChoice> {
  const hints = await menuHints(cwd);
  blank();
  return ui.select<MenuChoice>({
    message: 'What do you want to do?',
    options: [
      { value: 'deploy', label: '🚀 Deploy this app', hint: hints.project },
      { value: 'accounts', label: '🔧 Set up my accounts', hint: hints.accounts },
      { value: 'check', label: '🔍 Check my project', hint: 'what does my app need?' },
      { value: 'marketing', label: '📈 Marketing readiness', hint: 'found, measured, emailing, paid' },
      { value: 'configure', label: '⚙️  Configure this project' },
      { value: 'status', label: '📊 Show deployment status' },
      { value: 'credentials', label: '🔐 Manage credentials' },
      { value: 'justcode', label: "✨ I'm just here to code" },
      { value: 'help', label: '❓ Help', hint: 'plain-English answers' },
      { value: 'settings', label: '🎚  Settings', hint: isAdvanced() ? 'Advanced Mode' : 'Beginner Mode' },
      { value: 'exit', label: '👋 Exit' },
    ],
    initialValue: 'deploy',
    fallback: 'exit',
  });
}

function printNonInteractiveGuide(): void {
  say("This terminal can't show menus (it isn't interactive).");
  blank();
  say('Run one of these instead:');
  say(`  ${colors.cyan('vibe-deploy explain')}          what does my app need?`);
  say(`  ${colors.cyan('vibe-deploy deploy --dry-run')} preview a deployment`);
  say(`  ${colors.cyan('vibe-deploy deploy')}           deploy`);
  say(`  ${colors.cyan('vibe-deploy help')}             everything else`);
  blank();
}

export async function runHome(options: HomeOptions): Promise<number> {
  const { cwd } = options;
  renderBanner();

  if (!ui.isInteractive()) {
    printNonInteractiveGuide();
    return 0;
  }

  // --- First run -------------------------------------------------------------
  const configured = await listConfiguredProviders();
  const global = await readGlobalConfig();
  if (configured.length === 0 && !global.setupCompletedAt) {
    if (await showWelcome()) {
      const needs = await menuHints(cwd);
      await runAccountSetup({ projectNeeds: needs.projectNeeds });
      blank();
      say(`Next: choose ${colors.bold('🚀 Deploy this app')} to put this project online.`);
    }
  }

  // --- Menu loop -------------------------------------------------------------
  for (;;) {
    const choice = await mainMenu(cwd);
    if (choice === 'exit') {
      blank();
      say('👋 See you next time. Run vibe-deploy whenever you want to deploy.');
      blank();
      return 0;
    }
    try {
      await runMenuChoice(choice, options);
    } catch (error) {
      // Esc inside a sub-flow returns to the menu instead of quitting.
      if (error instanceof CancelledError) continue;
      renderFriendlyError(explainError(error));
    }
  }
}

async function runMenuChoice(choice: Exclude<MenuChoice, 'exit'>, options: HomeOptions): Promise<void> {
  const { cwd } = options;
  switch (choice) {
    case 'deploy':
      await runGuidedDeploy({ cwd, ...options.deploy });
      break;
    case 'accounts': {
      const needs = await menuHints(cwd);
      await runAccountSetup({ projectNeeds: needs.projectNeeds });
      break;
    }
    case 'check':
      await explainCommand(cwd);
      await gotIt();
      break;
    case 'configure':
      await runConfigureFlow(cwd);
      break;
    case 'status':
      if (isAdvanced()) await statusCommand({ cwd }).catch(() => friendlyStatus(cwd));
      else await friendlyStatus(cwd);
      break;
    case 'credentials':
      await runCredentialsMenu();
      break;
    case 'marketing':
      await runMarketingMenu(cwd);
      break;
    case 'justcode':
      await justCode(cwd);
      break;
    case 'help':
      await runHelpMenu();
      break;
    case 'settings':
      await runSettings();
      break;
  }
}
