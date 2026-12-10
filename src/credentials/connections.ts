/**
 * The connection test: `credentials --test`, the credentials menu, `doctor`
 * and `status` all validate stored credentials through checkConnections().
 */
import * as ui from '../core/ui.js';
import { allProviders, getProvider, hasProvider } from '../providers/registry.js';
import { errorMessage } from '../utils/errors.js';
import { listConfiguredProviders } from './manager.js';
import type { ProviderId } from './types.js';

export interface ConnectionCheck {
  id: ProviderId;
  title: string;
  /** Credentials are stored on this machine. */
  configured: boolean;
  /** The provider's API accepted them. */
  ok: boolean;
  account?: string;
  /** Why the check failed (already masked). */
  error?: string;
  /** The error validate() threw, when it threw. */
  thrown?: unknown;
  warnings: string[];
  fix?: string[];
}

/**
 * Validates each configured provider against its live API, in the order
 * given (default: every registered provider). Unconfigured providers are
 * reported, not checked. Never throws for a provider failure.
 */
export async function checkConnections(
  ids?: ProviderId[],
  options: { spinnerLabel?: (id: ProviderId) => string } = {},
): Promise<ConnectionCheck[]> {
  const configured = new Set(await listConfiguredProviders());
  const targets = (ids ?? allProviders().map((provider) => provider.id)).filter((id) => hasProvider(id));
  const results: ConnectionCheck[] = [];

  for (const id of targets) {
    const provider = getProvider(id);
    const base: ConnectionCheck = { id, title: provider.title, configured: configured.has(id), ok: false, warnings: [] };
    if (!base.configured) {
      results.push(base);
      continue;
    }
    try {
      const validate = () => provider.validate();
      const result = options.spinnerLabel ? await ui.withSpinner(options.spinnerLabel(id), validate) : await validate();
      results.push({
        ...base,
        ok: result.ok,
        account: result.account,
        error: result.ok ? undefined : (result.error ?? 'Validation failed'),
        warnings: result.warnings ?? [],
        fix: result.fix,
      });
    } catch (error) {
      results.push({ ...base, error: errorMessage(error), thrown: error });
    }
  }
  return results;
}
