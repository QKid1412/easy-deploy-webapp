/**
 * Interactive `vibe-deploy credentials`: one place to see, add, test,
 * reconnect and remove every connection - no files to edit.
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
import { logger, colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced } from '../core/mode.js';
import { getBackend } from '../credentials/store.js';
import { clearCredentialCache, deleteCredentials, listConfiguredProviders } from '../credentials/manager.js';
import type { ProviderId } from '../credentials/types.js';
import { getProvider } from '../providers/registry.js';
import { VibeError, errorMessage } from '../utils/errors.js';
import { PROVIDER_GUIDES } from '../guide/catalog.js';
import { explainError } from '../guide/friendly-errors.js';
import { SETUP_ORDER, connectProvider, renderChecklist } from './accounts.js';
import { bad, blank, done, say } from './shared.js';

type MenuChoice =
  | { action: 'configure'; id: ProviderId }
  | { action: 'reconnect' }
  | { action: 'test' }
  | { action: 'remove' }
  | { action: 'back' };

/** Validates every connected provider and prints a friendly result. */
export async function testAllConnections(): Promise<{ ok: ProviderId[]; failed: ProviderId[] }> {
  const configured = await listConfiguredProviders();
  const ok: ProviderId[] = [];
  const failed: ProviderId[] = [];

  blank();
  say(colors.bold('Testing your connections...'));
  blank();

  for (const id of SETUP_ORDER.filter((candidate) => configured.includes(candidate))) {
    const guide = PROVIDER_GUIDES[id];
    try {
      const result = await ui.withSpinner(`Checking ${guide.name}`, () => getProvider(id).validate());
      if (result.ok) {
        ok.push(id);
        done(`${guide.name} is working${isAdvanced() && result.account ? colors.dim(` (${result.account})`) : ''}`);
      } else {
        failed.push(id);
        const friendly = explainError(
          new VibeError(result.error ?? 'Validation failed', { provider: id, reason: result.error }),
          id,
        );
        bad(`${guide.name}: ${friendly.headline} ${colors.dim(friendly.explanation)}`);
      }
    } catch (error) {
      failed.push(id);
      bad(`${guide.name}: ${explainError(error, id).headline}`);
      if (isAdvanced()) say(colors.dim(`  ${errorMessage(error)}`));
    }
  }

  if (configured.length === 0) say(colors.dim('Nothing is connected yet.'));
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

async function removeConnection(configured: ProviderId[]): Promise<void> {
  const id = await pickProvider('Which connection should I remove?', configured);
  if (!id) return;

  const guide = PROVIDER_GUIDES[id];
  blank();
  say(`This removes ${guide.name} from this computer.`);
  say(colors.dim(`Your ${guide.name} account and everything in it are not touched.`));
  say(colors.dim('You can reconnect any time.'));

  const approved = await ui.confirmDangerous({
    message: `Remove the ${guide.name} connection from this computer?`,
    phrase: 'REMOVE',
  });
  if (!approved) return;

  await deleteCredentials(id);
  clearCredentialCache();
  done(`${guide.name} connection removed`);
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
        logger.print('');
        return 0;
    }
  }
}
