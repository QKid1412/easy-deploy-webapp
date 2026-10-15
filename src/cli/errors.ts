/**
 * Top-level error rendering.
 *
 * The format is fixed on purpose - WHAT failed, WHY, HOW to fix it, and
 * whether anything was changed:
 *
 *   x Neon database provisioning failed
 *
 *   Reason:
 *     Invalid Neon API key
 *
 *   Fix:
 *     Run: vibe-deploy setup
 *     Then reconfigure Neon.
 *
 *   No project changes were made.
 *
 * Every line goes to stderr so the report stays in order even when a caller
 * merges the two streams.
 */
import { logger, colors, symbols } from '../core/logger.js';
import { isBeginner } from '../core/mode.js';
import { isInteractive } from '../core/ui.js';
import { explainError } from '../guide/friendly-errors.js';
import { CancelledError, VibeError, errorMessage } from '../utils/errors.js';
import { mask } from '../utils/mask.js';

/**
 * Beginner Mode, interactive terminal: the same failure explained like a
 * human would ("❌ I couldn't connect to Neon. This usually means..."). CI and
 * scripted runs keep the precise WHAT / WHY / FIX format below.
 */
function renderFriendly(error: unknown): number {
  const write = (line = '') => logger.printError(line);
  const friendly = explainError(error);

  write();
  write(`❌ ${colors.bold(friendly.headline)}`);
  write();
  write(friendly.explanation);
  if (friendly.advice) {
    write();
    write(friendly.advice);
  }
  write();
  write(friendly.changesMade ? colors.yellow(friendly.changes) : colors.dim(friendly.changes));

  const steps: string[] = [];
  if (friendly.actions.some((action) => action.id === 'reconnect')) {
    steps.push(`Run ${colors.cyan('vibe-deploy')} and choose "🔐 Manage credentials" to reconnect.`);
  }
  if (friendly.actions.some((action) => action.id === 'retry')) {
    steps.push('Run the same command again - anything already set up is reused.');
  }
  steps.push(`For technical details, add ${colors.cyan('--advanced')} (or ${colors.cyan('--debug')}).`);

  write();
  write(colors.dim('What you can do:'));
  for (const step of steps) write(`  • ${step}`);
  write();
  return 1;
}

/** Renders an error and returns the process exit code. */
export function renderError(error: unknown, debug = false): number {
  const write = (line = '') => logger.printError(line);

  if (error instanceof CancelledError) {
    write();
    write(colors.dim('Cancelled. Nothing was changed.'));
    return 130;
  }

  if (!debug && isBeginner() && isInteractive() && !logger.isJsonMode()) {
    return renderFriendly(error);
  }

  write();

  if (error instanceof VibeError) {
    write(`${symbols.failure} ${colors.red(mask(error.message))}`);

    if (error.reason) {
      write();
      write(colors.dim('Reason:'));
      for (const line of mask(error.reason).split('\n')) {
        write(`  ${line}`);
      }
    }

    if (error.fix.length > 0) {
      write();
      write(colors.dim('Fix:'));
      for (const line of error.fix) {
        write(`  ${mask(line)}`);
      }
    }

    if (error.docs) {
      write();
      write(colors.dim(`Docs: ${error.docs}`));
    }

    write();
    write(
      error.changesMade
        ? colors.yellow(
            'Some remote resources were already created. Re-running is safe: existing resources are reused.',
          )
        : colors.dim('No project changes were made.'),
    );
  } else {
    write(`${symbols.failure} ${colors.red(mask(errorMessage(error)))}`);
    write();
    write(colors.dim('Fix:'));
    write('  Run: vibe-deploy doctor');
    write('  If the problem persists, re-run with --debug for details.');
  }

  if (debug && error instanceof Error && error.stack) {
    write();
    write(colors.dim(mask(error.stack)));
    const cause = (error as { cause?: unknown }).cause;
    if (cause) {
      write(colors.dim(`Caused by: ${mask(errorMessage(cause))}`));
    }
  }

  write();
  return 1;
}
