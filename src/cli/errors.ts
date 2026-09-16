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
import { CancelledError, VibeError, errorMessage } from '../utils/errors.js';
import { mask } from '../utils/mask.js';

/** Renders an error and returns the process exit code. */
export function renderError(error: unknown, debug = false): number {
  const write = (line = '') => logger.printError(line);

  if (error instanceof CancelledError) {
    write();
    write(colors.dim('Cancelled. Nothing was changed.'));
    return 130;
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
