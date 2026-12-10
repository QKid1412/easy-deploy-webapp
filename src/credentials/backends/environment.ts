/**
 * Read-only credentials from an environment variable, for CI.
 *
 * `vibe-deploy ci` uploads one GitHub Actions secret, VIBE_DEPLOY_CREDENTIALS:
 * a JSON bundle with exactly the provider credentials and project secrets one
 * project needs (see src/ci/bundle.ts). The generated workflow passes it to
 * `vibe-deploy deploy`, and this backend serves it under the same keys the OS
 * keychain uses (`provider:<id>`, `project:<name>`).
 *
 * Every secret value is registered with the masker the moment the bundle is
 * parsed. Writes fail: a value changed in CI could not be saved anywhere, so
 * the next run would silently use the old one. Changes are made on a computer
 * and re-uploaded with `vibe-deploy ci --refresh`.
 */
import { z } from 'zod';
import { VibeError } from '../../utils/errors.js';
import { registerSecret } from '../../utils/mask.js';
import { slugify } from '../../utils/slug.js';
import { secretValues } from '../secret-fields.js';
import { PROVIDER_IDS, type ProviderId, type SecretStoreBackend } from '../types.js';

/** The variable (and GitHub Actions secret) that holds the bundle. */
export const CREDENTIALS_ENV = 'VIBE_DEPLOY_CREDENTIALS';

export interface CredentialBundle {
  version: 1;
  /** vibe.config.ts projectName: the project secrets below belong to it. */
  project: string;
  /** Credential records, as the keychain stores them, for this project's providers only. */
  providers: Partial<Record<ProviderId, Record<string, unknown>>>;
  /** Values of the secrets vibe.config.ts declares, by variable name. */
  secrets: Record<string, string>;
}

const BundleSchema = z.object({
  version: z.literal(1),
  project: z.string().min(1),
  providers: z.record(z.string(), z.record(z.string(), z.unknown())),
  secrets: z.record(z.string(), z.string()),
});

function invalid(reason: string): VibeError {
  return new VibeError(`${CREDENTIALS_ENV} is not a valid credential bundle`, {
    // Never echo the value: it is the credentials.
    reason,
    fix: [
      `Re-upload it from your computer: vibe-deploy ci --refresh`,
      `Or unset ${CREDENTIALS_ENV} to use this computer's own credential store.`,
    ],
    changesMade: false,
  });
}

/** Parses and validates a bundle. Errors never include the value. */
export function parseCredentialBundle(raw: string): CredentialBundle {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw invalid('It is not JSON.');
  }
  const parsed = BundleSchema.safeParse(json);
  if (!parsed.success) {
    throw invalid(`Unexpected shape at ${parsed.error.issues[0]?.path.join('.') || '(root)'}.`);
  }
  const unknown = Object.keys(parsed.data.providers).filter((id) => !PROVIDER_IDS.includes(id as ProviderId));
  if (unknown.length > 0) throw invalid(`Unknown provider(s): ${unknown.join(', ')}.`);
  return parsed.data as CredentialBundle;
}

export class EnvironmentBackend implements SecretStoreBackend {
  readonly id = 'environment';
  readonly label = `${CREDENTIALS_ENV} (read-only, for CI)`;
  readonly location = `the ${CREDENTIALS_ENV} environment variable - read-only`;
  readonly readOnly = true;

  private readonly entries = new Map<string, string>();

  constructor(raw: string) {
    if (!raw.trim()) throw invalid('It is empty.');
    // The whole value first: a parse error must not leave it printable.
    registerSecret(raw);
    const bundle = parseCredentialBundle(raw);

    for (const [id, record] of Object.entries(bundle.providers)) {
      for (const value of secretValues(record)) registerSecret(value);
      this.entries.set(`provider:${id}`, JSON.stringify(record));
    }
    for (const value of Object.values(bundle.secrets)) registerSecret(value);
    if (Object.keys(bundle.secrets).length > 0) {
      this.entries.set(`project:${slugify(bundle.project)}`, JSON.stringify(bundle.secrets));
    }
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async get(key: string): Promise<string | null> {
    return this.entries.get(key) ?? null;
  }

  async set(key: string): Promise<void> {
    throw readOnly(key);
  }

  async delete(key: string): Promise<void> {
    throw readOnly(key);
  }
}

function readOnly(key: string): VibeError {
  return readOnlyStoreError(key.startsWith('project:') ? 'a project secret' : `the ${key.replace(/^provider:/, '')} credentials`);
}

/** `what` is what the run tried to change, e.g. "the stripe credentials". */
export function readOnlyStoreError(what: string): VibeError {
  return new VibeError('Credentials cannot be changed in CI', {
    reason:
      `This run reads its credentials from ${CREDENTIALS_ENV}, which is read-only, and tried to change ${what}. ` +
      'A change made here could not be saved, so the next run would use the old value.',
    fix: [
      'Make the change on your computer (e.g. run: vibe-deploy deploy there).',
      'Then upload the new values: vibe-deploy ci --refresh',
    ],
    changesMade: false,
  });
}
