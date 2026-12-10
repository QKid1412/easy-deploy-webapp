/**
 * `vibe-deploy setup` - the one-time, per-machine configuration flow.
 *
 * Walks through every provider the user selects, validates each credential
 * against the live API, and stores it in the OS keychain. Run once; every
 * future project reuses the result.
 */
import { logger, colors } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { updateGlobalConfig } from '../../config/global.js';
import { listConfiguredProviders } from '../../credentials/manager.js';
import { getBackend, isUsingFallbackStore } from '../../credentials/store.js';
import { EncryptedFileBackend } from '../../credentials/backends/encrypted-file.js';
import type { ProviderId } from '../../credentials/types.js';
import { allProviders, getProvider } from '../../providers/registry.js';
import { CancelledError, errorMessage, isVibeError } from '../../utils/errors.js';
import { VERSION } from '../version.js';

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
    const unknown = options.only.filter(
      (id) => !providers.some((provider) => provider.id === id),
    );
    if (unknown.length > 0) {
      logger.failure(`Unknown provider(s): ${unknown.join(', ')}`);
      logger.print(`  Available: ${providers.map((provider) => provider.id).join(', ')}`);
      return 1;
    }
    selected = options.only as ProviderId[];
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

  // --- Configure each ------------------------------------------------------
  const succeeded: ProviderId[] = [];
  const failed: Array<{ id: ProviderId; message: string }> = [];

  for (const id of selected) {
    const provider = getProvider(id);

    try {
      await provider.authenticate({
        reconfigure,
        skipValidation: options.offline ?? false,
      });
      succeeded.push(id);
    } catch (error) {
      if (error instanceof CancelledError) throw error;

      logger.print('');
      logger.failure(`${provider.title} setup failed`);
      if (isVibeError(error)) {
        if (error.reason) logger.print(`  ${error.reason}`);
        for (const line of error.fix) logger.print(`  ${colors.dim(line)}`);
      } else {
        logger.print(`  ${errorMessage(error)}`);
      }

      failed.push({ id, message: errorMessage(error) });

      const keepGoing = await ui.confirm({
        message: 'Continue with the remaining providers?',
        initialValue: true,
        fallback: true,
      });
      if (!keepGoing) break;
    }
  }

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

  if (succeeded.length > 0) {
    await updateGlobalConfig((config) => {
      config.setupCompletedAt = new Date().toISOString();
      config.cliVersion = VERSION;
      config.defaults.services = [...new Set([...config.defaults.services, ...succeeded])];
      return config;
    });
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
