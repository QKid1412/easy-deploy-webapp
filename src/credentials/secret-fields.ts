/**
 * Which fields of a credential record are secret.
 *
 * Shared by the credential manager (every record it reads) and the
 * environment backend (the CI bundle, registered as soon as it is loaded).
 */
import { registerSecret } from '../utils/mask.js';

/**
 * Publishable keys, emails, regions, names, ids and display settings are not
 * secret. Registering them would mask harmless output, and the privacy gate
 * would block a push that contains one (an account id in wrangler.toml).
 */
const NOT_SECRET =
  /^(publishableKey|fromEmail|defaultRegion|method|orgName|accountName|accountId|teamId|orgId|ownerId|ownerName|login|username|teamSlug|defaultVisibility|defaultEnvironment|defaultPublicAccess|publicUrlBase|webhookEndpointIds)$/;

/** Registers every secret string in a credential record with the masker. */
export function registerRecordSecrets(record: unknown): void {
  for (const value of secretValues(record)) registerSecret(value);
}

/** Where the secret strings of a record are ("test.secretKey"): names only, for display. */
export function secretFieldPaths(record: unknown, prefix = ''): string[] {
  if (typeof record === 'string') return prefix ? [prefix] : [];
  if (record && typeof record === 'object' && !Array.isArray(record)) {
    return Object.entries(record as Record<string, unknown>)
      .filter(([key]) => !NOT_SECRET.test(key))
      .flatMap(([key, value]) => secretFieldPaths(value, prefix ? `${prefix}.${key}` : key));
  }
  return [];
}

/** Every secret string in a credential record (the masker's view of it). */
export function secretValues(record: unknown): string[] {
  if (typeof record === 'string') return [record];
  if (Array.isArray(record)) return record.flatMap((item) => secretValues(item));
  if (record && typeof record === 'object') {
    return Object.entries(record as Record<string, unknown>)
      .filter(([key]) => !NOT_SECRET.test(key))
      .flatMap(([, value]) => secretValues(value));
  }
  return [];
}
