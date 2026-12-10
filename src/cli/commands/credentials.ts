/**
 * `vibe-deploy credentials`: the one place that shows, adds, tests and
 * removes provider connections.
 *
 *   credentials                    interactive menu (src/guided/credentials-menu.ts)
 *   credentials show | test        list / validate (--provider <id> for one)
 *   credentials --add <ids>        connect or reconnect
 *   credentials --remove <ids>     remove (typed REMOVE, or --force)
 *   credentials --remove-all       remove everything
 *
 * The functions here are shared: `setup` connects through addConnections(),
 * `logout` and the menu remove through removeConnections(). The test is
 * checkConnections() (src/credentials/connections.ts), which `doctor`,
 * `status` and the menu run too.
 *
 * Nothing here prints a secret value - not even a partial one that could be
 * combined with another leak.
 */
import { logger, colors } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { updateGlobalConfig } from '../../config/global.js';
import { assertWritableStore, getBackend } from '../../credentials/store.js';
import {
  clearCredentialCache,
  deleteCredentials,
  listConfiguredProviders,
  readIndex,
} from '../../credentials/manager.js';
import { checkConnections } from '../../credentials/connections.js';
import type { ProviderId } from '../../credentials/types.js';
import { allProviders, getProvider, hasProvider } from '../../providers/registry.js';
import { CancelledError, errorMessage, isVibeError } from '../../utils/errors.js';
import { VERSION } from '../version.js';

/** "stripe, resend" -> ['stripe', 'resend']. */
export function splitList(value: string): string[] {
  return String(value)
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

/** The ids as providers, or null (after saying which ones exist) when any is unknown. */
export function knownProviders(ids: string[]): ProviderId[] | null {
  const unknown = ids.filter((id) => !hasProvider(id));
  if (unknown.length === 0) return ids as ProviderId[];
  logger.failure(`Unknown provider(s): ${unknown.join(', ')}`);
  logger.print(`  Available: ${allProviders().map((provider) => provider.id).join(', ')}`);
  return null;
}

// ---------------------------------------------------------------------------
// Add
// ---------------------------------------------------------------------------

/** Remembers that these providers are connected (and that setup has run). */
export async function recordConnected(ids: ProviderId[]): Promise<void> {
  if (ids.length === 0) return;
  await updateGlobalConfig((config) => {
    config.setupCompletedAt = config.setupCompletedAt ?? new Date().toISOString();
    config.cliVersion = VERSION;
    config.defaults.services = [...new Set([...config.defaults.services, ...ids])];
    return config;
  });
}

export interface AddResult {
  succeeded: ProviderId[];
  failed: Array<{ id: ProviderId; message: string }>;
}

/**
 * Runs each provider's own authenticate() (prompts, or environment variables
 * when non-interactive), one after another. A failure asks whether to go on.
 */
export async function addConnections(
  ids: ProviderId[],
  options: { reconfigure: boolean; offline?: boolean },
): Promise<AddResult> {
  const result: AddResult = { succeeded: [], failed: [] };

  for (const id of ids) {
    const provider = getProvider(id);
    try {
      await provider.authenticate({ reconfigure: options.reconfigure, skipValidation: options.offline ?? false });
      result.succeeded.push(id);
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
      result.failed.push({ id, message: errorMessage(error) });

      if (id === ids[ids.length - 1]) break;
      const keepGoing = await ui.confirm({
        message: 'Continue with the remaining providers?',
        initialValue: true,
        fallback: true,
      });
      if (!keepGoing) break;
    }
  }

  await recordConnected(result.succeeded);
  return result;
}

// ---------------------------------------------------------------------------
// Remove
// ---------------------------------------------------------------------------

export interface RemoveOptions {
  /** Provider ids to remove. Omitted with `all` unset: pick from a list. */
  providers?: string[];
  /** Remove every configured provider. */
  all?: boolean;
  /** Skip the typed confirmation. */
  force?: boolean;
}

/**
 * Project secrets (`vibe-deploy secrets`) live in the same store under one
 * entry per project and cannot be listed without the project, so removal
 * leaves them - and says so.
 */
const PROJECT_SECRETS_NOTE =
  'Project secrets set with `vibe-deploy secrets` are kept separately and were not removed. In each project, run: vibe-deploy secrets remove KEY';

/**
 * Deletes stored credentials. Irreversible (the secrets are not recoverable
 * from anywhere else), so it needs the typed REMOVE or `force`; `--yes`
 * alone is not enough.
 */
export async function removeConnections(options: RemoveOptions = {}): Promise<number> {
  const named = !options.all && options.providers && options.providers.length > 0 ? knownProviders(options.providers) : undefined;
  if (named === null) return 1;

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
  } else if (named) {
    selected = named;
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
  for (const id of selected.filter((candidate) => !configured.includes(candidate))) {
    logger.skipped(`${getProvider(id).title} - no credentials stored`);
  }
  if (present.length === 0) {
    logger.info('Nothing to remove.');
    return 0;
  }

  // --- Confirm -------------------------------------------------------------
  const names = present.map((id) => getProvider(id).title);
  logger.print('');
  logger.warn(`This removes ${names.join(', ')} from this computer.`);
  logger.print(`  ${colors.dim('Your accounts and everything in them are not touched.')}`);
  logger.print(`  ${colors.dim('It does not revoke the keys - do that in each provider dashboard.')}`);
  logger.print(`  ${colors.dim('Reconnect any time: vibe-deploy credentials --add <provider>')}`);

  const approved = await ui.confirmDangerous({
    message: present.length === 1 ? `Remove the ${names[0]} connection from this computer?` : `Remove ${present.length} connections from this computer?`,
    force: options.force,
    phrase: 'REMOVE',
  });
  if (!approved) {
    logger.info('Nothing was removed.');
    return 0;
  }

  // --- Remove --------------------------------------------------------------
  logger.print('');
  for (const id of present) {
    await deleteCredentials(id);
    logger.success(`${getProvider(id).title} connection removed`);
  }
  clearCredentialCache();

  const remaining = await listConfiguredProviders();
  logger.print('');
  logger.print(
    remaining.length > 0
      ? colors.dim(`Still connected: ${remaining.map((id) => getProvider(id).title).join(', ')}`)
      : colors.dim('No provider credentials remain on this machine.'),
  );
  logger.print(colors.dim(PROJECT_SECRETS_NOTE));
  logger.print('');
  return 0;
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

export interface CredentialsOptions {
  /** Run a live validation call against each configured provider. */
  test?: boolean;
  /** Limit show/test to a single provider. */
  provider?: string;
  /** Connect (or reconnect) these providers. */
  add?: string[];
  /** Remove these providers. */
  remove?: string[];
  /** Remove every provider. */
  removeAll?: boolean;
  /** With remove: skip the typed confirmation. */
  force?: boolean;
  /** With add: skip live validation. */
  offline?: boolean;
  json?: boolean;
}

export async function credentialsCommand(options: CredentialsOptions = {}): Promise<number> {
  const modes = [options.add, options.remove, options.removeAll || undefined, options.test || undefined].filter(Boolean);
  if (modes.length > 1) {
    logger.failure('Use one of --add, --remove, --remove-all or --test at a time.');
    return 1;
  }

  if (options.add || options.remove || options.removeAll) {
    await assertWritableStore('the stored connections');
  }
  if (options.add) {
    const ids = knownProviders(options.add);
    if (!ids) return 1;
    // Naming a provider that is already connected means "reconnect it".
    const { failed } = await addConnections(ids, { reconfigure: true, offline: options.offline });
    return failed.length > 0 ? 1 : 0;
  }
  if (options.remove || options.removeAll) {
    return removeConnections({ providers: options.remove, all: options.removeAll, force: options.force });
  }

  let ids: ProviderId[] | undefined;
  if (options.provider) {
    const known = knownProviders([options.provider]);
    if (!known) return 1;
    ids = known;
  }
  return options.test ? testCredentials(ids, options.json ?? false) : showCredentials(ids, options.json ?? false);
}

async function showCredentials(ids: ProviderId[] | undefined, json: boolean): Promise<number> {
  const backend = await getBackend();
  const index = await readIndex();
  const configured = new Set(await listConfiguredProviders());
  const providers = ids ? ids.map((id) => getProvider(id)) : allProviders();

  if (json) {
    logger.json({
      backend: { id: backend.id, label: backend.label, location: backend.location },
      providers: providers.map((provider) => ({
        id: provider.id,
        title: provider.title,
        configured: configured.has(provider.id),
        updatedAt: index.entries[provider.id]?.updatedAt ?? null,
        account: index.entries[provider.id]?.account ?? null,
        details: index.entries[provider.id]?.details ?? null,
      })),
    });
    return 0;
  }

  logger.heading('Configured Providers');
  for (const provider of providers) {
    const entry = index.entries[provider.id];
    if (!configured.has(provider.id)) {
      logger.skipped(`${provider.title} ${colors.dim('- not configured')}`);
      continue;
    }
    logger.success(`${provider.title}${entry?.account ? colors.dim(` (${entry.account})`) : ''}`);
    for (const [key, value] of Object.entries(entry?.details ?? {})) {
      logger.print(`      ${colors.dim(`${key}: ${value}`)}`);
    }
  }

  logger.print('');
  logger.print(colors.dim('Secrets are stored securely on this machine.'));
  logger.keyValue('Backend', backend.label);
  logger.keyValue('Location', backend.location);
  logger.print('');
  logger.print(colors.dim('Secret values are never displayed. To verify them, run:'));
  logger.print(`  ${colors.cyan('vibe-deploy credentials --test')}`);
  logger.print('');
  return 0;
}

async function testCredentials(ids: ProviderId[] | undefined, json: boolean): Promise<number> {
  if (!json) logger.heading('Credential Test');
  const checks = await checkConnections(ids);

  if (json) {
    logger.json({
      results: checks.map((check) => ({
        id: check.id,
        ok: check.ok,
        detail: !check.configured ? 'not configured' : check.ok ? (check.account ?? 'ok') : (check.error ?? 'failed'),
      })),
    });
  } else {
    for (const check of checks) {
      if (!check.configured) logger.skipped(`${check.title} - not configured`);
      else if (check.ok) {
        logger.success(`${check.title}${check.account ? ` (${check.account})` : ''}`);
        for (const warning of check.warnings) logger.warn(`  ${warning}`);
      } else {
        logger.failure(`${check.title}: ${check.error}`);
        for (const line of check.fix ?? []) logger.print(`    ${colors.dim(line)}`);
      }
    }
    logger.print('');
  }

  return checks.some((check) => check.configured && !check.ok) ? 1 : 0;
}
