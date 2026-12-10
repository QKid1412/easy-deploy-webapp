/**
 * The credential bundle `vibe-deploy ci` uploads as the VIBE_DEPLOY_CREDENTIALS
 * Actions secret: exactly what one project's deploy needs, nothing more.
 *
 *  - only the providers the project enables;
 *  - GitHub without its token: in Actions the commit is already on GitHub, so
 *    nothing is pushed and no GitHub API call is made;
 *  - Stripe with only the project's environment (test or live) and only this
 *    project's webhook signing secret and endpoint id;
 *  - only the project secrets vibe.config.ts declares.
 *
 * The read side is src/credentials/backends/environment.ts.
 */
import { createHash } from 'node:crypto';
import type { VibeConfig } from '../config/schema.js';
import { logger } from '../core/logger.js';
import { getCredentials } from '../credentials/manager.js';
import { getProjectSecrets } from '../credentials/project-secrets.js';
import { isReadOnlyStore } from '../credentials/store.js';
import { secretFieldPaths } from '../credentials/secret-fields.js';
import type { CredentialBundle } from '../credentials/backends/environment.js';
import type { ProviderId, StripeCredentials } from '../credentials/types.js';
import type { ProjectState } from '../deployment/state.js';
import { enabledProviders } from '../providers/registry.js';
import { webhookSecretKey } from '../providers/stripe/index.js';
import { VibeError } from '../utils/errors.js';

export interface BundleSummaryLine {
  /** Provider title, or "Project secrets". */
  label: string;
  /** Field or variable names - never values. */
  names: string[];
}

export interface BuiltBundle {
  bundle: CredentialBundle;
  summary: BundleSummaryLine[];
  /** Things CI will not be able to do with this bundle. */
  warnings: string[];
}

/** Builds the bundle from this computer's credential store. Throws when something is missing. */
export async function buildCredentialBundle(config: VibeConfig): Promise<BuiltBundle> {
  const bundle: CredentialBundle = { version: 1, project: config.projectName, providers: {}, secrets: {} };
  const summary: BundleSummaryLine[] = [];
  const warnings: string[] = [];
  const missing: string[] = [];
  const missingIds: ProviderId[] = [];
  const problems: string[] = [];

  for (const provider of enabledProviders(config)) {
    const record = await getCredentials(provider.id);
    if (!record) {
      missing.push(provider.title);
      missingIds.push(provider.id);
      continue;
    }
    const trimmed = trimRecord(provider.id, record as unknown as Record<string, unknown>, config, warnings, problems);
    if (!trimmed) continue;
    bundle.providers[provider.id] = trimmed;
    const names = secretFieldPaths(trimmed);
    summary.push({ label: provider.title, names: names.length > 0 ? names : ['account settings only (no secret)'] });
  }

  if (missing.length > 0) {
    throw new VibeError('Some accounts are not connected on this computer', {
      reason: `Not configured: ${missing.join(', ')}. GitHub Actions gets its credentials from this computer.`,
      fix: [`Run: vibe-deploy credentials --add ${missingIds.join(',')}`, 'Then re-run: vibe-deploy ci'],
      changesMade: false,
    });
  }
  if (problems.length > 0) {
    throw new VibeError('Some credentials cannot be used from GitHub Actions', {
      reason: problems.join('\n'),
      fix: ['Fix the items above, then re-run: vibe-deploy ci'],
      changesMade: false,
    });
  }

  if (config.secrets.length > 0) {
    const stored = await getProjectSecrets(config.projectName);
    const unset = config.secrets.filter((secret) => !secret.optional && !stored[secret.key]);
    if (unset.length > 0) {
      throw new VibeError('Some secrets for this project are not set on this computer', {
        reason: unset.map((secret) => secret.key).join(', '),
        fix: unset.map((secret) => `Run: vibe-deploy secrets set ${secret.key}`),
        changesMade: false,
      });
    }
    for (const secret of config.secrets) {
      if (stored[secret.key]) bundle.secrets[secret.key] = stored[secret.key];
    }
    if (Object.keys(bundle.secrets).length > 0) {
      summary.push({ label: 'Project secrets', names: Object.keys(bundle.secrets).sort() });
    }
  }

  return { bundle, summary, warnings };
}

/** The part of a provider's record CI needs, or null (with a problem recorded). */
function trimRecord(
  id: ProviderId,
  record: Record<string, unknown>,
  config: VibeConfig,
  warnings: string[],
  problems: string[],
): Record<string, unknown> | null {
  switch (id) {
    case 'github': {
      // No token: the job deploys the commit that is already on GitHub.
      const { token: _token, ...rest } = record;
      return rest;
    }
    case 'vercel': {
      if (!record.token) {
        problems.push(
          'Vercel is connected through the Vercel CLI login, which only works on this computer. ' +
            'Reconnect it with an access token instead: vibe-deploy credentials --add vercel (choose "Access Token").',
        );
        return null;
      }
      return { ...record, method: 'token' };
    }
    case 'stripe': {
      const stripe = record as unknown as StripeCredentials;
      const environment = config.payments?.stripe.environment ?? 'test';
      const keys = stripe[environment];
      if (!keys) {
        problems.push(`Stripe ${environment} mode is not configured: vibe-deploy credentials --add stripe`);
        return null;
      }
      const key = webhookSecretKey(config.projectName, environment);
      const secret = stripe.webhookSecrets?.[key];
      const endpointId = stripe.webhookEndpointIds?.[key];
      if (config.payments?.stripe.webhook.enabled && !secret) {
        warnings.push(
          'There is no Stripe webhook signing secret for this project yet, and CI never creates the webhook. ' +
            'Deploy once from this computer (vibe-deploy deploy), then run: vibe-deploy ci --refresh',
        );
      }
      return {
        defaultEnvironment: environment,
        [environment]: keys,
        ...(stripe.accountId ? { accountId: stripe.accountId } : {}),
        ...(stripe.accountName ? { accountName: stripe.accountName } : {}),
        ...(secret ? { webhookSecrets: { [key]: secret } } : {}),
        ...(secret && endpointId ? { webhookEndpointIds: { [key]: endpointId } } : {}),
      };
    }
    default:
      return record;
  }
}

/** JSON with sorted keys, so the same content always hashes the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Identifies a bundle's content without revealing it (first 16 hex of sha256). */
export function bundleHash(bundle: CredentialBundle): string {
  return createHash('sha256').update(canonical(bundle)).digest('hex').slice(0, 16);
}

/** The bundle as uploaded: compact JSON. */
export function serializeBundle(bundle: CredentialBundle): string {
  return JSON.stringify(bundle);
}

/**
 * After a deploy on a computer: warns when a value GitHub Actions holds a copy
 * of has changed since `vibe-deploy ci` uploaded it (a recreated Stripe
 * webhook, a reconnected account, a new project secret). Never throws.
 */
export async function warnIfCiBundleStale(config: VibeConfig, state: ProjectState): Promise<boolean> {
  const uploaded = state.ci?.bundleHash;
  if (!uploaded) return false;
  try {
    if (await isReadOnlyStore()) return false;
    const { bundle } = await buildCredentialBundle(config);
    if (bundleHash(bundle) === uploaded) return false;
  } catch {
    // Something is missing now (an account disconnected): CI's copy is stale too.
  }
  logger.warn(
    `The credentials GitHub Actions uses for ${state.ci?.repository ?? 'this repository'} are out of date: ` +
      'they changed on this computer after they were uploaded. Update them: vibe-deploy ci --refresh',
  );
  return true;
}
