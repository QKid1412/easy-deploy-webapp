/**
 * Interactive `vibe-deploy credentials`: one place to see, add, test,
 * reconnect and remove every connection - no files to edit. Testing and
 * removing run the same code as the flags (src/cli/commands/credentials.ts).
 *
 *   🔐 Connected Services
 *
 *   ✓ GitHub
 *   ✓ Vercel
 *   ○ Resend
 *
 *   ❯ Configure Resend
 *     Reconnect a service
 *     Test all connections
 *     Remove a connection
 *     Back
 */
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced } from '../core/mode.js';
import { getBackend } from '../credentials/store.js';
import type { ProviderId } from '../credentials/types.js';
import { VibeError } from '../utils/errors.js';
import { PROVIDER_GUIDES } from '../guide/catalog.js';
import { checkConnections } from '../credentials/connections.js';
import { removeConnections } from '../cli/commands/credentials.js';
import { explainError } from '../guide/friendly-errors.js';
import { SETUP_ORDER, connectProvider, renderChecklist } from './accounts.js';
import { bad, blank, done, say } from './shared.js';

type MenuChoice =
  | { action: 'configure'; id: ProviderId }
  | { action: 'reconnect' }
  | { action: 'test' }
  | { action: 'remove' }
  | { action: 'back' };

/** Validates every connected provider (checkConnections) and prints a friendly result. */
export async function testAllConnections(): Promise<{ ok: ProviderId[]; failed: ProviderId[] }> {
  const ok: ProviderId[] = [];
  const failed: ProviderId[] = [];

  blank();
  say(colors.bold('Testing your connections...'));
  blank();

  const checks = await checkConnections(SETUP_ORDER, { spinnerLabel: (id) => `Checking ${PROVIDER_GUIDES[id].name}` });
  for (const check of checks.filter((candidate) => candidate.configured)) {
    const guide = PROVIDER_GUIDES[check.id];
    if (check.ok) {
      ok.push(check.id);
      done(`${guide.name} is working${isAdvanced() && check.account ? colors.dim(` (${check.account})`) : ''}`);
    } else if (check.thrown !== undefined) {
      failed.push(check.id);
      bad(`${guide.name}: ${explainError(check.thrown, check.id).headline}`);
      if (isAdvanced()) say(colors.dim(`  ${check.error}`));
    } else {
      failed.push(check.id);
      const friendly = explainError(new VibeError(check.error ?? 'Validation failed', { provider: check.id, reason: check.error }), check.id);
      bad(`${guide.name}: ${friendly.headline} ${colors.dim(friendly.explanation)}`);
    }
  }

  if (ok.length + failed.length === 0) say(colors.dim('Nothing is connected yet.'));
  blank();
  return { ok, failed };
}

async function pickProvider(message: string, ids: ProviderId[]): Promise<ProviderId | null> {
  const choice = await ui.select<ProviderId | 'back'>({
    message,
    options: [
      ...ids.map((id) => ({ value: id, label: `${PROVIDER_GUIDES[id].emoji} ${PROVIDER_GUIDES[id].name}` })),
      { value: 'back' as const, label: '← Back' },
    ],
    initialValue: ids[0] ?? 'back',
    fallback: 'back',
  });
  return choice === 'back' ? null : choice;
}

/** Same removal as `credentials --remove` and `logout`. */
async function removeConnection(configured: ProviderId[]): Promise<void> {
  const id = await pickProvider('Which connection should I remove?', configured);
  if (id) await removeConnections({ providers: [id] });
}

/** The interactive credentials screen. Loops until "Back". */
export async function runCredentialsMenu(): Promise<number> {
  for (;;) {
    const configured = await renderChecklist('🔐 Connected Services');
    const missing = SETUP_ORDER.filter((id) => !configured.has(id));
    const connected = SETUP_ORDER.filter((id) => configured.has(id));

    if (isAdvanced()) {
      const backend = await getBackend();
      say(colors.dim(`Stored in: ${backend.label} (${backend.location})`));
    } else {
      say(colors.dim("Keys are kept in this computer's secure password store."));
    }
    blank();

    const options: Array<ui.SelectOption<string>> = [
      ...missing.map((id) => ({ value: `configure:${id}`, label: `Configure ${PROVIDER_GUIDES[id].name}` })),
      ...(connected.length > 0
        ? [
            { value: 'reconnect', label: 'Reconnect a service', hint: 'use a different account or a new key' },
            { value: 'test', label: 'Test all connections' },
            { value: 'remove', label: 'Remove a connection' },
          ]
        : []),
      { value: 'back', label: 'Back' },
    ];

    const raw = await ui.select<string>({
      message: 'Select:',
      options,
      initialValue: options[0].value,
      fallback: 'back',
    });
    const choice: MenuChoice = raw.startsWith('configure:')
      ? { action: 'configure', id: raw.slice('configure:'.length) as ProviderId }
      : ({ action: raw } as MenuChoice);

    switch (choice.action) {
      case 'configure':
        await connectProvider(choice.id);
        break;
      case 'reconnect': {
        const id = await pickProvider('Which service should I reconnect?', connected);
        if (id) await connectProvider(id);
        break;
      }
      case 'test':
        await testAllConnections();
        break;
      case 'remove':
        await removeConnection(connected);
        break;
      case 'back':
        blank();
        return 0;
    }
  }
}
