#!/usr/bin/env node
/**
 * vibe-deploy CLI entry point.
 *
 * Global flags applied before any command runs:
 *   --yes      non-interactive: prompts resolve to their documented defaults
 *   --debug    include stack traces in error output
 *   --quiet    errors only
 *   --json     machine-readable output where a command supports it
 */
import { Command } from 'commander';
import { logger } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { renderError } from './errors.js';
import { VERSION } from './version.js';
import { setupCommand } from './commands/setup.js';
import { initCommand } from './commands/init.js';
import { deployCommand } from './commands/deploy.js';
import { statusCommand } from './commands/status.js';
import { doctorCommand } from './commands/doctor.js';
import { servicesCommand } from './commands/services.js';
import { envCommand, type EnvAction } from './commands/env.js';
import { credentialsCommand } from './commands/credentials.js';
import { logoutCommand } from './commands/logout.js';
import type { EnvTarget } from '../environment/manifest.js';

interface GlobalFlags {
  yes?: boolean;
  debug?: boolean;
  quiet?: boolean;
  json?: boolean;
  cwd?: string;
}

const program = new Command();

program
  .name('vibe-deploy')
  .description(
    'Local-first deployment toolkit: configure your providers once, then deploy any project with one command.',
  )
  .version(VERSION, '-v, --version', 'Print the CLI version')
  .option('-y, --yes', 'Non-interactive mode: accept defaults and never prompt')
  .option('--debug', 'Print stack traces on failure')
  .option('--quiet', 'Only print errors')
  .option('--json', 'Machine-readable output (where supported)')
  .option('--cwd <path>', 'Run as if started in <path>')
  .showHelpAfterError('(run `vibe-deploy --help` for usage)');

/** Applies global flags and returns the effective working directory. */
function prepare(command: Command): string {
  const flags = program.opts<GlobalFlags>();
  const local = command.opts<GlobalFlags>();

  const json = flags.json ?? local.json ?? false;
  const quiet = flags.quiet ?? local.quiet ?? false;

  if (json) logger.setJsonMode(true);
  else if (quiet) logger.setLevel('error');
  else if (flags.debug) logger.setLevel('debug');

  // Non-interactive when --yes is passed, when stdin is not a TTY (piped input,
  // CI), or when a CI environment variable is present.
  const nonInteractive =
    (flags.yes ?? local.yes ?? false) ||
    json ||
    !process.stdin.isTTY ||
    process.env.CI === 'true' ||
    process.env.VIBE_DEPLOY_NON_INTERACTIVE === '1';

  ui.setInteractive(!nonInteractive);

  return flags.cwd ?? local.cwd ?? process.cwd();
}

function isYes(command: Command): boolean {
  return (program.opts<GlobalFlags>().yes ?? command.opts<GlobalFlags>().yes ?? false) || !process.stdin.isTTY;
}

function isJson(command: Command): boolean {
  return program.opts<GlobalFlags>().json ?? command.opts<GlobalFlags>().json ?? false;
}

// ---------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------

program
  .command('setup')
  .description('Configure your provider credentials on this machine (run once)')
  .option('--only <providers>', 'Comma-separated provider ids to configure')
  .option('--reconfigure', 'Re-run configuration for providers that are already set up')
  .option('--offline', 'Skip live API validation')
  .action(async (options, command: Command) => {
    prepare(command);
    process.exitCode = await setupCommand({
      only: options.only ? String(options.only).split(',').map((id: string) => id.trim()) : undefined,
      reconfigure: Boolean(options.reconfigure),
      offline: Boolean(options.offline),
    });
  });

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

program
  .command('init')
  .description('Configure the current project (writes vibe.config.ts)')
  .option('-f, --force', 'Overwrite an existing vibe.config.ts')
  .action(async (options, command: Command) => {
    const cwd = prepare(command);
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
  .description('Provision services, push environment variables, build and deploy')
  .option('--dry-run', 'Print the deployment plan without making any changes')
  .option('--production', 'Deploy to production (default)')
  .option('--preview', 'Deploy a preview instead of production')
  .option('--provision-only', 'Provision services and push env vars, but do not build or deploy')
  .option('--force', 'Allow destructive migrations without an interactive confirmation')
  .action(async (options, command: Command) => {
    const cwd = prepare(command);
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
// status / doctor / services
// ---------------------------------------------------------------------------

program
  .command('status')
  .description('Show local, remote and production status for this project')
  .option('--offline', 'Skip remote API calls')
  .action(async (options, command: Command) => {
    const cwd = prepare(command);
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
    prepare(command);
    process.exitCode = await doctorCommand({ json: isJson(command) });
  });

program
  .command('services')
  .description('List supported services and their configuration state')
  .action(async (_options, command: Command) => {
    const cwd = prepare(command);
    process.exitCode = await servicesCommand({ cwd, json: isJson(command) });
  });

// ---------------------------------------------------------------------------
// env
// ---------------------------------------------------------------------------

program
  .command('env')
  .description('Inspect or materialise environment variables')
  .argument('[action]', 'list | pull | example | push', 'list')
  .option('--target <target>', 'development | preview | production', 'development')
  .action(async (action: string, options, command: Command) => {
    const cwd = prepare(command);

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
      json: isJson(command),
      yes: isYes(command),
    });
  });

// ---------------------------------------------------------------------------
// credentials / logout
// ---------------------------------------------------------------------------

program
  .command('credentials')
  .description('Show which providers are configured (never shows secret values)')
  .argument('[action]', 'show | test', 'show')
  .option('--provider <id>', 'Limit to a single provider')
  .action(async (action: string, options, command: Command) => {
    prepare(command);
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
    prepare(command);
    process.exitCode = await logoutCommand({
      providers,
      all: Boolean(options.all),
      force: Boolean(options.force),
    });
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
