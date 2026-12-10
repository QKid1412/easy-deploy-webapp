#!/usr/bin/env node
/**
 * vibe-deploy CLI entry point.
 *
 * `vibe-deploy` with no command starts Lazy Mode: a guided menu that detects
 * the project and walks through setup and deployment. Every classic command
 * still exists for scripts, CI and Advanced Mode.
 *
 * Global flags applied before any command runs (see `prepare()`):
 *   --yes        non-interactive: prompts resolve to their documented defaults
 *   --advanced   show technical details (keys' names, ids, raw logs)
 *   --beginner   plain-English mode (the default)
 *   --debug      include stack traces in error output
 *   --quiet      errors only
 *   --json       machine-readable output where a command supports it
 *   --cwd        run as if started in another directory
 */
import { Command } from 'commander';
import { logger } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced, loadMode, setModeOverride } from '../core/mode.js';
import { renderError } from './errors.js';
import { VERSION } from './version.js';
import { setupCommand } from './commands/setup.js';
import { initCommand } from './commands/init.js';
import { deployCommand } from './commands/deploy.js';
import { rollbackCommand } from './commands/rollback.js';
import { statusCommand } from './commands/status.js';
import { doctorCommand } from './commands/doctor.js';
import { servicesCommand } from './commands/services.js';
import { envCommand, type EnvAction } from './commands/env.js';
import { credentialsCommand } from './commands/credentials.js';
import { logoutCommand } from './commands/logout.js';
import { secretsCommand, type SecretsAction } from './commands/secrets.js';
import { privacyCommand } from './commands/privacy.js';
import { runHome } from '../guided/home.js';
import { runAccountSetup } from '../guided/accounts.js';
import { runCredentialsMenu } from '../guided/credentials-menu.js';
import { runGuidedDeploy } from '../guided/deploy-flow.js';
import { runConfigureFlow } from '../guided/configure.js';
import { explainCommand } from '../guided/explain.js';
import { analyticsSetupCommand, marketingCheckCommand } from '../guided/marketing-check.js';
import { helpCommand } from '../guided/help.js';
import { modeCommand } from '../guided/mode-command.js';
import { friendlyStatus } from '../guided/status-view.js';
import { loadConfig } from '../config/load.js';
import { enabledProviders } from '../providers/registry.js';
import type { EnvTarget } from '../environment/manifest.js';

interface GlobalFlags {
  yes?: boolean;
  debug?: boolean;
  quiet?: boolean;
  json?: boolean;
  cwd?: string;
  advanced?: boolean;
  beginner?: boolean;
}

const program = new Command();

program
  .name('vibe-deploy')
  .description(
    'Deploy your Vibe Coded app without learning DevOps. Run `vibe-deploy` with no command for a guided menu.',
  )
  .version(VERSION, '-v, --version', 'Print the CLI version')
  .option('-y, --yes', 'Non-interactive mode: accept defaults and never prompt')
  .option('--advanced', 'Advanced Mode: show technical details, ids and raw logs')
  .option('--beginner', 'Beginner Mode: plain English, technical details hidden (default)')
  .option('--debug', 'Print stack traces on failure')
  .option('--quiet', 'Only print errors')
  .option('--json', 'Machine-readable output (where supported)')
  .option('--cwd <path>', 'Run as if started in <path>')
  // `help` is our own command: it explains concepts, not just flags.
  .helpCommand(false)
  .showHelpAfterError('(run `vibe-deploy help` for plain-English help)');

/** Applies global flags and returns the effective working directory. */
async function prepare(command: Command): Promise<string> {
  const flags = program.opts<GlobalFlags>();
  const local = command.opts<GlobalFlags>();

  const json = flags.json ?? local.json ?? false;
  const quiet = flags.quiet ?? local.quiet ?? false;

  if (json) logger.setJsonMode(true);
  else if (quiet) logger.setLevel('error');
  else if (flags.debug) logger.setLevel('debug');

  if (flags.advanced) setModeOverride('advanced');
  else if (flags.beginner) setModeOverride('beginner');
  await loadMode();

  // Non-interactive with --yes or --json, when stdin is not a TTY (piped input,
  // CI), or when CI=true / VIBE_DEPLOY_NON_INTERACTIVE=1 is set.
  const nonInteractive =
    (flags.yes ?? local.yes ?? false) ||
    json ||
    !process.stdin.isTTY ||
    process.env.CI === 'true' ||
    process.env.VIBE_DEPLOY_NON_INTERACTIVE === '1';

  ui.setInteractive(!nonInteractive);

  return flags.cwd ?? local.cwd ?? process.cwd();
}

/**
 * Prompts resolve to their defaults: --yes, or any non-interactive run
 * (--json, CI, no TTY), exactly as prepare() decided. Call after prepare().
 */
function isYes(command: Command): boolean {
  return (program.opts<GlobalFlags>().yes ?? command.opts<GlobalFlags>().yes ?? false) || !ui.isInteractive();
}

function isJson(command: Command): boolean {
  return program.opts<GlobalFlags>().json ?? command.opts<GlobalFlags>().json ?? false;
}

/** Guided flows run for a person at a keyboard in Beginner Mode. */
function guided(command: Command): boolean {
  return ui.isInteractive() && !isJson(command) && !isAdvanced();
}

// ---------------------------------------------------------------------------
// Lazy Mode: no command at all
// ---------------------------------------------------------------------------

program.action(async (_options, command: Command) => {
  const cwd = await prepare(command);
  if (command.args.length > 0) {
    logger.failure(`Unknown command "${command.args[0]}".`);
    logger.print('  Run `vibe-deploy` on its own for the menu, or `vibe-deploy help` for everything else.');
    process.exitCode = 1;
    return;
  }
  process.exitCode = await runHome({ cwd });
});

// ---------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------

program
  .command('setup')
  .description('Connect your accounts on this computer (run once)')
  .option('--only <providers>', 'Comma-separated provider ids to configure')
  .option('--reconfigure', 'Re-run configuration for providers that are already set up')
  .option('--offline', 'Skip live API validation')
  .option('--classic', 'Use the compact provider-by-provider setup instead of the wizard')
  .action(async (options, command: Command) => {
    const cwd = await prepare(command);
    const only = options.only ? String(options.only).split(',').map((id: string) => id.trim()) : undefined;

    if (ui.isInteractive() && !only && !options.classic && !options.reconfigure && !options.offline) {
      // Inside a configured project, offer "only what this project needs".
      const loaded = await loadConfig(cwd).catch(() => null);
      const projectNeeds = loaded ? enabledProviders(loaded.config).map((provider) => provider.id) : [];
      await runAccountSetup({ projectNeeds });
      process.exitCode = 0;
      return;
    }

    process.exitCode = await setupCommand({
      only,
      reconfigure: Boolean(options.reconfigure),
      offline: Boolean(options.offline),
    });
  });

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

program
  .command('init')
  .description('Choose what this project uses (writes vibe.config.ts)')
  .option('-f, --force', 'Overwrite an existing vibe.config.ts')
  .action(async (options, command: Command) => {
    const cwd = await prepare(command);
    if (guided(command) && !options.force) {
      process.exitCode = await runConfigureFlow(cwd);
      return;
    }
    process.exitCode = await initCommand({
      cwd,
      force: Boolean(options.force),
      yes: isYes(command),
    });
  });

// ---------------------------------------------------------------------------
// deploy
// ---------------------------------------------------------------------------

program
  .command('deploy')
  .description('Put this app online (guided in Beginner Mode)')
  .option('--dry-run', 'Print the deployment plan without making any changes')
  .option('--production', 'Deploy to production (default)')
  .option('--preview', 'Deploy a preview instead of production')
  .option('--provision-only', 'Provision services and push env vars, but do not build or deploy')
  .option('--force', 'Allow destructive migrations without an interactive confirmation')
  .action(async (options, command: Command) => {
    const cwd = await prepare(command);

    if (guided(command) && !options.dryRun && !options.provisionOnly && !options.force) {
      process.exitCode = await runGuidedDeploy({ cwd, target: options.preview ? 'preview' : 'production' });
      return;
    }

    process.exitCode = await deployCommand({
      cwd,
      dryRun: Boolean(options.dryRun),
      production: Boolean(options.production),
      preview: Boolean(options.preview),
      provisionOnly: Boolean(options.provisionOnly),
      force: Boolean(options.force),
      yes: isYes(command),
      json: isJson(command),
    });
  });

// ---------------------------------------------------------------------------
// rollback
// ---------------------------------------------------------------------------

program
  .command('rollback')
  .description('Put the app back to the previous working version')
  .option('--to <deployment>', 'Go back to this Vercel deployment (id or URL) or Render deploy (dep-...)')
  .option('--database', 'Also restore the production database from the latest backup (asks you to type a confirmation)')
  .option('--confirm-database-restore', 'With --yes --database: approve the database restore without typing')
  .option('--dry-run', 'Show what would go back, change nothing')
  .action(async (options, command: Command) => {
    const cwd = await prepare(command);
    process.exitCode = await rollbackCommand({
      cwd,
      to: options.to,
      database: Boolean(options.database),
      confirmDatabaseRestore: Boolean(options.confirmDatabaseRestore),
      dryRun: Boolean(options.dryRun),
      // Only an explicit --yes approves: a run that merely cannot ask is refused.
      yes: Boolean(program.opts<GlobalFlags>().yes ?? command.opts<GlobalFlags>().yes),
      json: isJson(command),
    });
  });

// ---------------------------------------------------------------------------
// explain / status / doctor / services
// ---------------------------------------------------------------------------

program
  .command('explain')
  .description('What does my app need? (reads your code, changes nothing)')
  .action(async (_options, command: Command) => {
    const cwd = await prepare(command);
    process.exitCode = await explainCommand(cwd);
  });

// ---------------------------------------------------------------------------
// Marketing readiness (local checks; --verify for the network ones)
// ---------------------------------------------------------------------------

program
  .command('marketing-check')
  .description('How ready is this app to be found, measured, email people and take payments? (changes nothing)')
  .option('--fix', 'Show safe fixes and apply the ones you accept')
  .option('--verify', 'Also check your live site and email domain (network)')
  .action(async (options, command: Command) => {
    const cwd = await prepare(command);
    process.exitCode = await marketingCheckCommand({
      cwd,
      fix: Boolean(options.fix),
      verify: Boolean(options.verify),
      json: isJson(command),
      yes: Boolean(program.opts<GlobalFlags>().yes ?? command.opts<GlobalFlags>().yes),
    });
  });

program
  .command('seo-check')
  .description('Search and AI discovery checks only (sitemap, robots, metadata...)')
  .option('--fix', 'Show safe fixes and apply the ones you accept')
  .action(async (options, command: Command) => {
    const cwd = await prepare(command);
    process.exitCode = await marketingCheckCommand({
      cwd,
      areas: ['discovery'],
      title: 'SEO READINESS',
      fix: Boolean(options.fix),
      json: isJson(command),
      yes: Boolean(program.opts<GlobalFlags>().yes ?? command.opts<GlobalFlags>().yes),
    });
  });

program
  .command('analytics-check')
  .description('Analytics checks, and connect PostHog, Google Analytics 4 or Microsoft Clarity')
  .option('--verify', 'Also check that your live site serves the analytics ids (network)')
  .action(async (options, command: Command) => {
    const cwd = await prepare(command);
    process.exitCode = await analyticsSetupCommand({ cwd, verify: Boolean(options.verify), json: isJson(command) });
  });

program
  .command('status')
  .description('Is my app live? Local, remote and production status')
  .option('--offline', 'Skip remote API calls')
  .action(async (options, command: Command) => {
    const cwd = await prepare(command);
    if (guided(command)) {
      process.exitCode = await friendlyStatus(cwd, { offline: Boolean(options.offline) });
      return;
    }
    process.exitCode = await statusCommand({
      cwd,
      offline: Boolean(options.offline),
      json: isJson(command),
    });
  });

program
  .command('doctor')
  .description('Diagnose the toolchain and every configured provider')
  .action(async (_options, command: Command) => {
    await prepare(command);
    process.exitCode = await doctorCommand({ json: isJson(command) });
  });

program
  .command('services')
  .description('List supported services and their configuration state')
  .action(async (_options, command: Command) => {
    const cwd = await prepare(command);
    process.exitCode = await servicesCommand({ cwd, json: isJson(command) });
  });

// ---------------------------------------------------------------------------
// env
// ---------------------------------------------------------------------------

program
  .command('env')
  .description('Inspect or materialise environment variables (advanced)')
  .argument('[action]', 'list | pull | example | push', 'list')
  .option('--target <target>', 'development | preview | production', 'development')
  .option('--app <app>', 'web | backend (default: the website, or the backend when there is none)')
  .action(async (action: string, options, command: Command) => {
    const cwd = await prepare(command);

    if (options.app !== undefined && options.app !== 'web' && options.app !== 'backend') {
      logger.failure(`Unknown app "${options.app}". Expected web or backend.`);
      process.exitCode = 1;
      return;
    }
    const allowed: EnvAction[] = ['list', 'pull', 'example', 'push'];
    if (!allowed.includes(action as EnvAction)) {
      logger.failure(`Unknown action "${action}". Expected one of: ${allowed.join(', ')}`);
      process.exitCode = 1;
      return;
    }

    process.exitCode = await envCommand({
      cwd,
      action: action as EnvAction,
      target: options.target as EnvTarget,
      app: options.app,
      json: isJson(command),
      yes: isYes(command),
    });
  });

// ---------------------------------------------------------------------------
// secrets / privacy
// ---------------------------------------------------------------------------

program
  .command('secrets')
  .description("Values your app needs that no provider supplies (kept in this computer's keychain)")
  .argument('[action]', 'list | set | remove', 'list')
  .argument('[key]', 'Variable name, e.g. CLERK_SECRET_KEY')
  .action(async (action: string, key: string | undefined, _options, command: Command) => {
    const cwd = await prepare(command);
    const allowed: SecretsAction[] = ['list', 'set', 'remove'];
    if (!allowed.includes(action as SecretsAction)) {
      logger.failure(`Unknown action "${action}". Expected one of: ${allowed.join(', ')}`);
      process.exitCode = 1;
      return;
    }
    process.exitCode = await secretsCommand({ cwd, action: action as SecretsAction, key, json: isJson(command) });
  });

program
  .command('privacy')
  .description('Check what a push to GitHub would publish (files and history) - pushes nothing')
  .action(async (_options, command: Command) => {
    const cwd = await prepare(command);
    process.exitCode = await privacyCommand({ cwd, json: isJson(command) });
  });

// ---------------------------------------------------------------------------
// credentials / logout
// ---------------------------------------------------------------------------

program
  .command('credentials')
  .description('See, test, add, reconnect or remove connections (never shows secret values)')
  .argument('[action]', 'show | test (omit for the interactive menu)')
  .option('--provider <id>', 'Limit to a single provider')
  .action(async (action: string | undefined, options, command: Command) => {
    await prepare(command);
    if (!action && !options.provider && ui.isInteractive() && !isJson(command)) {
      process.exitCode = await runCredentialsMenu();
      return;
    }
    process.exitCode = await credentialsCommand({
      test: action === 'test',
      provider: options.provider,
      json: isJson(command),
    });
  });

program
  .command('logout')
  .description('Remove stored credentials from this machine')
  .argument('[providers...]', 'Provider ids to remove')
  .option('--all', 'Remove credentials for every configured provider')
  .option('--force', 'Skip the confirmation prompt')
  .action(async (providers: string[], options, command: Command) => {
    await prepare(command);
    process.exitCode = await logoutCommand({
      providers,
      all: Boolean(options.all),
      force: Boolean(options.force),
    });
  });

// ---------------------------------------------------------------------------
// mode / help
// ---------------------------------------------------------------------------

program
  .command('mode')
  .description('Switch between Beginner Mode and Advanced Mode')
  .argument('[mode]', 'beginner | advanced (omit to choose interactively)')
  .action(async (mode: string | undefined, _options, command: Command) => {
    await prepare(command);
    process.exitCode = await modeCommand(mode);
  });

program
  .command('help')
  .description('Plain-English help: vibe-deploy help [topic or command]')
  .argument('[topic...]', 'e.g. stripe, database, "api key", deploy')
  .action(async (topic: string[], _options, command: Command) => {
    await prepare(command);
    const query = topic.join(' ').trim();
    const sub = program.commands.find((candidate) => candidate.name() === query);
    if (sub && query !== 'help') {
      sub.outputHelp();
      process.exitCode = 0;
      return;
    }
    process.exitCode = await helpCommand(query || undefined);
  });

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    const debug = program.opts<GlobalFlags>().debug ?? process.env.VIBE_DEPLOY_DEBUG === '1';
    process.exitCode = renderError(error, debug);
  }
}

process.on('unhandledRejection', (reason) => {
  process.exitCode = renderError(reason, process.env.VIBE_DEPLOY_DEBUG === '1');
});

// Ctrl+C during a prompt should exit quietly, not dump a stack trace.
process.on('SIGINT', () => {
  logger.print('');
  logger.print('Cancelled.');
  process.exit(130);
});

void main();
