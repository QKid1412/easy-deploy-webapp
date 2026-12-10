/**
 * The commander program: every command, its flags, and which function runs it.
 *
 * Kept apart from the entry point (index.ts) so tests can build the program,
 * read its help and parse arguments without starting the CLI.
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
 *
 * Old command names keep working as hidden aliases (not in --help):
 *   seo-check  -> marketing-check --only seo
 *   services   -> the Services section of status
 */
import { Command, Option } from 'commander';
import { logger } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced, loadMode, setModeOverride } from '../core/mode.js';
import { VERSION } from './version.js';
import { setupCommand } from './commands/setup.js';
import { initCommand } from './commands/init.js';
import { deployCommand } from './commands/deploy.js';
import { rollbackCommand } from './commands/rollback.js';
import { servicesCommand, statusCommand } from './commands/status.js';
import { doctorCommand } from './commands/doctor.js';
import { envCommand, type EnvAction } from './commands/env.js';
import { credentialsCommand, removeConnections, splitList } from './commands/credentials.js';
import { secretsCommand, type SecretsAction } from './commands/secrets.js';
import { privacyCommand } from './commands/privacy.js';
import { ciCommand } from './commands/ci.js';
import { runHome } from '../guided/home.js';
import { runAccountSetup } from '../guided/accounts.js';
import { runCredentialsMenu } from '../guided/credentials-menu.js';
import { runGuidedDeploy } from '../guided/deploy-flow.js';
import { runConfigureFlow } from '../guided/configure.js';
import { explainCommand } from '../guided/explain.js';
import { analyticsSetupCommand, marketingCheckCommand } from '../guided/marketing-check.js';
import { commandAlias, helpCommand } from '../guided/help.js';
import { modeCommand } from '../guided/mode-command.js';
import { friendlyStatus } from '../guided/status-view.js';
import { loadConfig } from '../config/load.js';
import { enabledProviders } from '../providers/registry.js';
import type { EnvTarget } from '../environment/manifest.js';

export interface GlobalFlags {
  yes?: boolean;
  debug?: boolean;
  quiet?: boolean;
  json?: boolean;
  cwd?: string;
  advanced?: boolean;
  beginner?: boolean;
}

export function createProgram(): Command {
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

  /** An explicit --yes (not merely a run that cannot ask). */
  function explicitYes(command: Command): boolean {
    return Boolean(program.opts<GlobalFlags>().yes ?? command.opts<GlobalFlags>().yes);
  }

  /**
   * Prompts resolve to their defaults: --yes, or any non-interactive run
   * (--json, CI, no TTY), exactly as prepare() decided. Call after prepare().
   */
  function isYes(command: Command): boolean {
    return explicitYes(command) || !ui.isInteractive();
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
  // setup: the first-run shortcut into credentials
  // ---------------------------------------------------------------------------

  program
    .command('setup')
    .description('Connect your accounts on this computer (run once; then use `credentials`)')
    .option('--only <providers>', 'Comma-separated provider ids to configure')
    .option('--reconfigure', 'Re-run configuration for providers that are already set up')
    .option('--offline', 'Skip live API validation')
    // Superseded by Advanced Mode (`--advanced setup`), which runs the same compact flow.
    .addOption(new Option('--classic', 'Use the compact provider-by-provider setup').hideHelp())
    .action(async (options, command: Command) => {
      const cwd = await prepare(command);
      const only = options.only ? splitList(options.only) : undefined;

      if (guided(command) && !only && !options.classic && !options.reconfigure && !options.offline) {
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
  // init / deploy / rollback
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
        yes: explicitYes(command),
        json: isJson(command),
      });
    });

  // ---------------------------------------------------------------------------
  // explain / marketing readiness
  // ---------------------------------------------------------------------------

  program
    .command('explain')
    .description('What does my app need? (reads your code, changes nothing)')
    .action(async (_options, command: Command) => {
      const cwd = await prepare(command);
      process.exitCode = await explainCommand(cwd);
    });

  program
    .command('marketing-check')
    .description('How ready is this app to be found, measured, email people and take payments? (changes nothing)')
    .option('--only <areas>', 'Comma-separated: seo, analytics, email, payments, launch')
    .option('--fix', 'Show safe fixes and apply the ones you accept')
    .option('--verify', 'Also check your live site and email domain (network)')
    .action(async (options, command: Command) => {
      const cwd = await prepare(command);
      process.exitCode = await marketingCheckCommand({
        cwd,
        only: options.only,
        fix: Boolean(options.fix),
        verify: Boolean(options.verify),
        json: isJson(command),
        yes: explicitYes(command),
      });
    });

  // Alias: marketing-check --only seo.
  program
    .command('seo-check', { hidden: true })
    .description('Same as: marketing-check --only seo')
    .option('--fix', 'Show safe fixes and apply the ones you accept')
    .action(async (options, command: Command) => {
      const cwd = await prepare(command);
      process.exitCode = await marketingCheckCommand({
        cwd,
        only: 'seo',
        fix: Boolean(options.fix),
        json: isJson(command),
        yes: explicitYes(command),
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

  // ---------------------------------------------------------------------------
  // status / doctor
  // ---------------------------------------------------------------------------

  program
    .command('status')
    .description('Is my app live? Local, services and production status')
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

  // Alias: the Services section of status, for every supported service.
  program
    .command('services', { hidden: true })
    .description('Same as the Services section of: status')
    .action(async (_options, command: Command) => {
      const cwd = await prepare(command);
      process.exitCode = await servicesCommand({ cwd, json: isJson(command) });
    });

  program
    .command('doctor')
    .description('Diagnose the toolchain and test every connection')
    .action(async (_options, command: Command) => {
      await prepare(command);
      process.exitCode = await doctorCommand({ json: isJson(command) });
    });

  // ---------------------------------------------------------------------------
  // env / secrets / privacy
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
  // ci
  // ---------------------------------------------------------------------------

  program
    .command('ci')
    .description('Deploy from GitHub Actions on every push to the production branch')
    .option('--no-secret', 'Write the workflow only; do not upload the credentials')
    .option('--refresh', 'Upload the credentials again (after they changed on this computer)')
    .option('--remove', 'Delete the credentials secret and the workflow file')
    .option('--tool-source <spec>', 'Where the workflow installs vibe-deploy from (npm spec, pinned: ...#<commit>)')
    .option('-f, --force', 'Replace a different existing workflow file')
    .action(async (options, command: Command) => {
      const cwd = await prepare(command);
      process.exitCode = await ciCommand({
        cwd,
        // Uploading credentials needs an explicit yes: a run that merely cannot ask is refused.
        yes: explicitYes(command),
        force: Boolean(options.force),
        secret: options.secret !== false,
        refresh: Boolean(options.refresh),
        remove: Boolean(options.remove),
        toolSource: options.toolSource,
        json: isJson(command),
      });
    });

  // ---------------------------------------------------------------------------
  // credentials (and its logout shortcut)
  // ---------------------------------------------------------------------------

  program
    .command('credentials')
    .description('See, add, test, reconnect or remove connections (never shows secret values)')
    .argument('[action]', 'show | test (omit for the interactive menu)')
    .option('--provider <id>', 'Limit show/test to a single provider')
    .option('--add <providers>', 'Connect these providers (comma-separated); reconnects ones already connected')
    .option('--test', 'Check every connection against its API (same as `credentials test`)')
    .option('--remove <providers>', 'Remove these connections (comma-separated; asks you to type REMOVE)')
    .option('--remove-all', 'Remove every connection (asks you to type REMOVE)')
    .option('--force', 'With --remove or --remove-all: skip the typed confirmation')
    .option('--offline', 'With --add: skip live API validation')
    .action(async (action: string | undefined, options, command: Command) => {
      await prepare(command);
      if (action !== undefined && action !== 'show' && action !== 'test') {
        logger.failure(`Unknown action "${action}". Expected show or test.`);
        process.exitCode = 1;
        return;
      }
      const flagged = options.provider || options.add || options.test || options.remove || options.removeAll;
      if (!action && !flagged && ui.isInteractive() && !isJson(command)) {
        process.exitCode = await runCredentialsMenu();
        return;
      }
      process.exitCode = await credentialsCommand({
        test: action === 'test' || Boolean(options.test),
        provider: options.provider,
        add: options.add ? splitList(options.add) : undefined,
        remove: options.remove ? splitList(options.remove) : undefined,
        removeAll: Boolean(options.removeAll),
        force: Boolean(options.force),
        offline: Boolean(options.offline),
        json: isJson(command),
      });
    });

  program
    .command('logout')
    .description('Shortcut for credentials --remove / --remove-all')
    .argument('[providers...]', 'Provider ids to remove')
    .option('--all', 'Remove credentials for every configured provider')
    .option('--force', 'Skip the confirmation prompt')
    .action(async (providers: string[], options, command: Command) => {
      await prepare(command);
      process.exitCode = await removeConnections({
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
      // An old name explains its new form, then shows that command's flags.
      const alias = commandAlias(query);
      if (alias) await helpCommand(query);
      const name = alias?.command ?? query;
      const sub = program.commands.find((candidate) => candidate.name() === name);
      if (sub && name !== 'help') {
        sub.outputHelp();
        process.exitCode = 0;
        return;
      }
      process.exitCode = await helpCommand(query || undefined);
    });

  return program;
}
