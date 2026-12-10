/**
 * `vibe-deploy setup` - the one-time, per-machine configuration flow: a
 * first-run shortcut into `credentials`. The guided wizard is in
 * src/guided/accounts.ts; this is the compact flow (flags, Advanced Mode, CI).
 *
 * Walks through every provider the user selects; each is validated against
 * the live API and stored in the OS keychain by addConnections(), the same
 * code `credentials --add` runs. Run once; every future project reuses it.
 */
import { logger, colors } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { listConfiguredProviders } from '../../credentials/manager.js';
import { getBackend, isUsingFallbackStore } from '../../credentials/store.js';
import { EncryptedFileBackend } from '../../credentials/backends/encrypted-file.js';
import type { ProviderId } from '../../credentials/types.js';
import { allProviders } from '../../providers/registry.js';
import { addConnections, knownProviders } from './credentials.js';

export interface SetupOptions {
  /** Configure only these providers. */
  only?: string[];
  /** Re-run configuration even for providers that already have credentials. */
  reconfigure?: boolean;
  /** Skip live API validation (offline). */
  offline?: boolean;
}

/**
 * When there is no OS keychain, says where secrets will go instead and how to
 * protect them better. Shared by `setup --only` and the guided account setup.
 */
export async function printFallbackStoreNotice(): Promise<void> {
  if (!(await isUsingFallbackStore())) return;
  logger.print('');
  if (EncryptedFileBackend.usingPassphrase()) {
    logger.info('Using the encrypted file store with your VIBE_DEPLOY_PASSPHRASE.');
  } else {
    logger.warn('No OS keychain was found on this machine.');
    logger.print('  Secrets will be encrypted with a machine-bound key instead.');
    logger.print('  For stronger protection set VIBE_DEPLOY_PASSPHRASE before running setup.');
    logger.print(`  ${colors.dim('See docs/SECURITY.md for the trade-offs.')}`);
  }
}

export async function setupCommand(options: SetupOptions = {}): Promise<number> {
  ui.banner('Vibe Deploy Setup', 'Configure your deployment providers');

  // --- Where secrets will live --------------------------------------------
  const backend = await getBackend();
  logger.print(`  ${colors.dim('Credential storage:')} ${backend.label}`);
  logger.print(`  ${colors.dim('Location:')}           ${backend.location}`);

  await printFallbackStoreNotice();

  logger.print('');

  // --- Which providers -----------------------------------------------------
  const configured = new Set(await listConfiguredProviders());
  const providers = allProviders();

  let selected: ProviderId[];

  if (options.only && options.only.length > 0) {
    const known = knownProviders(options.only);
    if (!known) return 1;
    selected = known;
  } else {
    selected = await ui.multiselect<ProviderId>({
      message: 'Select providers',
      options: providers.map((provider) => ({
        value: provider.id,
        label: provider.title,
        hint: configured.has(provider.id) ? 'configured' : provider.summary,
      })),
      initialValues: configured.size > 0 ? [...configured] : providers.map((provider) => provider.id),
      required: true,
      fallback: providers.map((provider) => provider.id),
    });
  }

  if (selected.length === 0) {
    logger.warn('No providers selected - nothing to do.');
    return 0;
  }

  // --- Reconfigure policy --------------------------------------------------
  let reconfigure = options.reconfigure ?? false;
  const alreadyConfigured = selected.filter((id) => configured.has(id));

  if (!reconfigure && alreadyConfigured.length > 0) {
    logger.print('');
    reconfigure = await ui.confirm({
      message: `${alreadyConfigured.length} provider(s) are already configured. Reconfigure them?`,
      initialValue: false,
      fallback: false,
    });
  }

  // --- Configure each (the same code as `credentials --add`) ---------------
  const { succeeded, failed } = await addConnections(selected, { reconfigure, offline: options.offline });

  // --- Summary -------------------------------------------------------------
  logger.heading('Setup Summary');

  for (const provider of providers) {
    if (succeeded.includes(provider.id)) {
      logger.success(provider.title);
    } else if (failed.some((entry) => entry.id === provider.id)) {
      logger.failure(`${provider.title} - not configured`);
    } else if (configured.has(provider.id)) {
      logger.success(`${provider.title} ${colors.dim('(unchanged)')}`);
    } else {
      logger.skipped(`${provider.title} ${colors.dim('(skipped)')}`);
    }
  }

  logger.print('');
  logger.print(colors.dim('Secrets are stored securely on this machine.'));
  logger.print(colors.dim('They are never written to your project directory.'));
  logger.print('');
  logger.print(colors.bold('Next steps:'));
  logger.print(`  cd your-project`);
  logger.print(`  vibe-deploy init`);
  logger.print(`  vibe-deploy deploy`);
  logger.print('');

  return failed.length > 0 ? 1 : 0;
}
