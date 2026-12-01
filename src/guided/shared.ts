/**
 * Small view helpers shared by the guided flows.
 */
import { logger, colors } from '../core/logger.js';
import { isAdvanced } from '../core/mode.js';
import * as ui from '../core/ui.js';
import type { ProviderId } from '../credentials/types.js';
import type { FriendlyError } from '../guide/friendly-errors.js';
import { PROVIDER_GUIDES, capabilityFor } from '../guide/catalog.js';

export const BACK = '__back__' as const;

export function say(...lines: string[]): void {
  for (const line of lines) logger.print(line);
}

export function blank(): void {
  logger.print('');
}

export function done(text: string): void {
  logger.print(`${colors.green('✓')} ${text}`);
}

export function todo(text: string): void {
  logger.print(`${colors.dim('○')} ${text}`);
}

export function bad(text: string): void {
  logger.print(`${colors.red('✗')} ${text}`);
}

export function caution(text: string): void {
  logger.print(`${colors.yellow('⚠')} ${text}`);
}

export function rule(): void {
  logger.print(colors.dim('─'.repeat(40)));
}

/** "🗄️ Database" style title for a provider step. */
export function providerTitle(id: ProviderId): string {
  const guide = PROVIDER_GUIDES[id];
  return `${guide.emoji} ${guide.name}`;
}

/** Friendly name of what a provider does for the app, e.g. "File storage". */
export function capabilityName(id: ProviderId): string {
  return capabilityFor(id).name;
}

/** Only printed in Advanced Mode (ids, keys' names, raw values...). */
export function technical(line: string): void {
  if (isAdvanced()) logger.print(colors.dim(line));
}

/** Prints a friendly error in the standard ❌ / explanation / changes shape. */
export function renderFriendlyError(
  error: FriendlyError,
  options: { showTechnical?: boolean; showChanges?: boolean } = {},
): void {
  blank();
  say(`❌ ${colors.bold(error.headline)}`);
  blank();
  say(error.explanation);
  if (error.advice) {
    blank();
    say(error.advice);
  }
  if (options.showChanges ?? true) {
    blank();
    say(error.changesMade ? colors.yellow(error.changes) : colors.dim(error.changes));
  }

  if (options.showTechnical ?? isAdvanced()) {
    blank();
    say(colors.dim('Technical details:'));
    for (const line of error.technical.split('\n')) say(colors.dim(`  ${line}`));
  }
}

/** A "[Got it]" pause so an explanation is read before the flow continues. */
export async function gotIt(label = 'Got it'): Promise<void> {
  await ui.buttons('Press Enter to continue', [{ value: 'ok', label }]);
}
