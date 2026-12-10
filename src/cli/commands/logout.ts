/**
 * `vibe-deploy logout` - removes stored credentials.
 *
 * Deleting credentials is irreversible (the secrets are not recoverable from
 * anywhere else), so removal needs a typed confirmation or `--force`; `--yes`
 * alone is not enough. Removing everything without the menu requires `--all`.
 */
import { logger, colors } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import {
  clearCredentialCache,
  deleteCredentials,
  listConfiguredProviders,
} from '../../credentials/manager.js';
import type { ProviderId } from '../../credentials/types.js';
import { allProviders, getProvider, hasProvider } from '../../providers/registry.js';

export interface LogoutOptions {
  /** Provider ids passed on the command line. */
  providers?: string[];
  /** Remove every configured provider. */
  all?: boolean;
  /** Skip the confirmation prompt. */
  force?: boolean;
}

/**
 * Project secrets (`vibe-deploy secrets`) live in the same store under one
 * entry per project and cannot be listed without the project, so logout
 * leaves them - and says so.
 */
const PROJECT_SECRETS_NOTE =
  "Project secrets set with `vibe-deploy secrets` are kept separately and were not removed. In each project, run: vibe-deploy secrets remove KEY";

export async function logoutCommand(options: LogoutOptions = {}): Promise<number> {
  const configured = await listConfiguredProviders();

  if (configured.length === 0) {
    logger.info('No provider credentials are stored on this machine.');
    logger.print(`  ${colors.dim(PROJECT_SECRETS_NOTE)}`);
    return 0;
  }

  // --- Which providers -----------------------------------------------------
  let selected: ProviderId[];

  if (options.all) {
    selected = configured;
  } else if (options.providers && options.providers.length > 0) {
    const unknown = options.providers.filter((id) => !hasProvider(id));
    if (unknown.length > 0) {
      logger.failure(`Unknown provider(s): ${unknown.join(', ')}`);
      logger.print(`  Available: ${allProviders().map((provider) => provider.id).join(', ')}`);
      return 1;
    }
    selected = options.providers as ProviderId[];
  } else {
    ui.banner('Remove Credentials');

    selected = await ui.multiselect<ProviderId>({
      message: 'Select provider',
      options: configured.map((id) => {
        const provider = getProvider(id);
        return { value: id, label: provider.title, hint: provider.summary };
      }),
      initialValues: [],
      required: true,
      fallback: [],
    });
  }

  const present = selected.filter((id) => configured.includes(id));
  const absent = selected.filter((id) => !configured.includes(id));

  for (const id of absent) {
    logger.skipped(`${getProvider(id).title} - no credentials stored`);
  }

  if (present.length === 0) {
    logger.info('Nothing to remove.');
    return 0;
  }

  // --- Confirm -------------------------------------------------------------
  logger.print('');
  logger.warn('This removes the stored secrets from this machine.');
  logger.print(`  ${colors.dim('Affected:')} ${present.map((id) => getProvider(id).title).join(', ')}`);
  logger.print(`  ${colors.dim('It does not revoke the tokens - do that in each provider dashboard.')}`);
  logger.print(`  ${colors.dim('You will need to run `vibe-deploy setup` again to redeploy.')}`);

  const approved = await ui.confirmDangerous({
    message: `Remove credentials for ${present.length} provider(s)?`,
    force: options.force,
    phrase: 'REMOVE',
  });

  if (!approved) {
    logger.info('Cancelled. Nothing was removed.');
    return 0;
  }

  // --- Remove --------------------------------------------------------------
  logger.print('');
  for (const id of present) {
    await deleteCredentials(id);
    logger.success(`${getProvider(id).title} credentials removed`);
  }
  clearCredentialCache();

  const remaining = await listConfiguredProviders();
  logger.print('');
  logger.print(
    remaining.length > 0
      ? colors.dim(`Still configured: ${remaining.map((id) => getProvider(id).title).join(', ')}`)
      : colors.dim('No provider credentials remain on this machine.'),
  );
  logger.print(colors.dim(PROJECT_SECRETS_NOTE));
  logger.print('');

  return 0;
}
