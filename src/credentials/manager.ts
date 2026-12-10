/**
 * Typed credential access.
 *
 * This is the only module the rest of the toolkit uses to read or write
 * secrets. It guarantees three things:
 *
 *  1. Every secret value read out of the store is registered with the masker,
 *     so it can never be printed later - even by an accident in a provider
 *     error message.
 *  2. Credentials are cached per-process, so a deploy unlocks the keychain once
 *     instead of once per provider call.
 *  3. The non-secret index stays in sync with the store.
 */
import { AuthError } from '../utils/errors.js';
import { registerSecret } from '../utils/mask.js';
import {
  getBackend,
  readIndex,
  readSecret,
  removeIndexEntry,
  removeSecret,
  writeIndexEntry,
  writeSecret,
} from './store.js';
import type {
  CredentialIndexEntry,
  CredentialMap,
  ProviderId,
} from './types.js';
import { PROVIDER_IDS } from './types.js';

const cache = new Map<ProviderId, unknown>();

/** Clears the per-process credential cache (tests, and after removing credentials). */
export function clearCredentialCache(): void {
  cache.clear();
}

/** Registers every string in a credential record with the secret masker. */
function registerRecordSecrets(record: unknown): void {
  if (typeof record === 'string') {
    registerSecret(record);
    return;
  }
  if (Array.isArray(record)) {
    for (const item of record) registerRecordSecrets(item);
    return;
  }
  if (record && typeof record === 'object') {
    for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
      // Publishable keys, emails, regions, names, ids and display settings are
      // not secret. Registering them would mask harmless output, and the privacy
      // gate would block a push that contains one (an account id in wrangler.toml).
      if (/^(publishableKey|fromEmail|defaultRegion|method|orgName|accountName|accountId|teamId|orgId|ownerId|ownerName|login|username|teamSlug|defaultVisibility|defaultEnvironment|defaultPublicAccess|publicUrlBase|webhookEndpointIds)$/.test(key)) {
        continue;
      }
      registerRecordSecrets(value);
    }
  }
}

/** Reads a provider's credentials, or null when it has not been configured. */
export async function getCredentials<P extends ProviderId>(
  provider: P,
): Promise<CredentialMap[P] | null> {
  if (cache.has(provider)) {
    return cache.get(provider) as CredentialMap[P];
  }

  const raw = await readSecret(provider);
  if (!raw) {
    cache.set(provider, null);
    return null;
  }

  let parsed: CredentialMap[P];
  try {
    parsed = JSON.parse(raw) as CredentialMap[P];
  } catch {
    // Corrupted record - treat as missing rather than crashing the CLI.
    cache.set(provider, null);
    return null;
  }

  registerRecordSecrets(parsed);
  cache.set(provider, parsed);
  return parsed;
}

/**
 * Reads credentials, throwing an actionable `AuthError` when absent.
 * Used by every code path that cannot proceed without them.
 */
export async function requireCredentials<P extends ProviderId>(
  provider: P,
): Promise<CredentialMap[P]> {
  const credentials = await getCredentials(provider);
  if (!credentials) {
    throw new AuthError(provider, `No ${provider} credentials found on this machine.`, {
      fix: [`Run: vibe-deploy setup`, `Select ${provider} and complete the configuration.`],
      changesMade: false,
    });
  }
  return credentials;
}

export interface SaveOptions {
  /** Display-only account hint stored in the non-secret index. */
  account?: string;
  /** Extra non-secret flags for `vibe-deploy credentials`. */
  details?: Record<string, string>;
}

export async function saveCredentials<P extends ProviderId>(
  provider: P,
  record: CredentialMap[P],
  options: SaveOptions = {},
): Promise<void> {
  const backend = await getBackend();
  await writeSecret(provider, JSON.stringify(record));

  const entry: CredentialIndexEntry = {
    provider,
    backend: backend.id,
    updatedAt: new Date().toISOString(),
    account: options.account,
    details: options.details,
  };
  await writeIndexEntry(entry);

  registerRecordSecrets(record);
  cache.set(provider, record);
}

export async function deleteCredentials(provider: ProviderId): Promise<void> {
  await removeSecret(provider);
  await removeIndexEntry(provider);
  cache.delete(provider);
}

export async function hasCredentials(provider: ProviderId): Promise<boolean> {
  const index = await readIndex();
  if (index.entries[provider]) return true;
  // The index can be missing (manual deletion, older version) - fall back to
  // the store itself.
  return (await readSecret(provider)) !== null;
}

/** All providers that currently have credentials on this machine. */
export async function listConfiguredProviders(): Promise<ProviderId[]> {
  const configured: ProviderId[] = [];
  for (const provider of PROVIDER_IDS) {
    if (await hasCredentials(provider)) configured.push(provider);
  }
  return configured;
}

export { readIndex };
