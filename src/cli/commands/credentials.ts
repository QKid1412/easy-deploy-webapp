/**
 * `vibe-deploy credentials` and `vibe-deploy credentials test`.
 *
 * Shows WHICH providers are configured and WHERE the secrets live.
 * It never prints a secret value - not even a partial one that could be
 * combined with another leak.
 */
import { logger, colors } from '../../core/logger.js';
import { getBackend } from '../../credentials/store.js';
import { listConfiguredProviders, readIndex } from '../../credentials/manager.js';
import { allProviders, getProvider, hasProvider } from '../../providers/registry.js';
import { errorMessage } from '../../utils/errors.js';

export interface CredentialsOptions {
  /** Run a live validation call against each configured provider. */
  test?: boolean;
  /** Limit to a single provider. */
  provider?: string;
  json?: boolean;
}

export async function credentialsCommand(options: CredentialsOptions = {}): Promise<number> {
  const backend = await getBackend();
  const index = await readIndex();
  const configured = new Set(await listConfiguredProviders());

  let providers = allProviders();
  if (options.provider) {
    if (!hasProvider(options.provider)) {
      logger.failure(`Unknown provider: ${options.provider}`);
      logger.print(`  Available: ${providers.map((provider) => provider.id).join(', ')}`);
      return 1;
    }
    providers = [getProvider(options.provider)];
  }

  if (options.test) {
    return testCredentials(providers, configured, options.json ?? false);
  }

  if (options.json) {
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

    if (configured.has(provider.id)) {
      const account = entry?.account ? colors.dim(` (${entry.account})`) : '';
      logger.success(`${provider.title}${account}`);

      if (entry?.details) {
        for (const [key, value] of Object.entries(entry.details)) {
          logger.print(`      ${colors.dim(`${key}: ${value}`)}`);
        }
      }
    } else {
      logger.skipped(`${provider.title} ${colors.dim('- not configured')}`);
    }
  }

  logger.print('');
  logger.print(colors.dim('Secrets are stored securely on this machine.'));
  logger.keyValue('Backend', backend.label);
  logger.keyValue('Location', backend.location);
  logger.print('');
  logger.print(colors.dim('Secret values are never displayed. To verify them, run:'));
  logger.print(`  ${colors.cyan('vibe-deploy credentials test')}`);
  logger.print('');

  return 0;
}

async function testCredentials(
  providers: ReturnType<typeof allProviders>,
  configured: Set<string>,
  json: boolean,
): Promise<number> {
  logger.heading('Credential Test');

  const results: Array<{ id: string; ok: boolean; detail: string }> = [];

  for (const provider of providers) {
    if (!configured.has(provider.id)) {
      results.push({ id: provider.id, ok: false, detail: 'not configured' });
      if (!json) logger.skipped(`${provider.title} - not configured`);
      continue;
    }

    try {
      const validation = await provider.validate();
      results.push({
        id: provider.id,
        ok: validation.ok,
        detail: validation.ok ? (validation.account ?? 'ok') : (validation.error ?? 'failed'),
      });

      if (!json) {
        if (validation.ok) {
          logger.success(`${provider.title}${validation.account ? ` (${validation.account})` : ''}`);
          for (const warning of validation.warnings) logger.warn(`  ${warning}`);
        } else {
          logger.failure(`${provider.title}: ${validation.error}`);
          for (const line of validation.fix ?? []) logger.print(`    ${colors.dim(line)}`);
        }
      }
    } catch (error) {
      results.push({ id: provider.id, ok: false, detail: errorMessage(error) });
      if (!json) logger.failure(`${provider.title}: ${errorMessage(error)}`);
    }
  }

  if (json) {
    logger.json({ results });
  } else {
    logger.print('');
  }

  return results.some((result) => !result.ok && result.detail !== 'not configured') ? 1 : 0;
}
