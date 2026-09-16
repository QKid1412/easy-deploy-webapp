/**
 * Secret store: backend selection + the non-secret index.
 *
 * Backend priority (first available wins):
 *   macOS   -> Keychain
 *   Windows -> DPAPI (per-user encryption)
 *   Linux   -> Secret Service via libsecret
 *   any     -> AES-256-GCM encrypted file (documented fallback)
 *
 * Override with VIBE_DEPLOY_CREDENTIAL_BACKEND=encrypted-file|memory.
 * The `memory` backend exists so the test suite never touches a real keychain.
 */
import { credentialIndexPath } from '../core/paths.js';
import { readJson, writeSecureText } from '../utils/fs.js';
import { EncryptedFileBackend } from './backends/encrypted-file.js';
import { LinuxSecretServiceBackend } from './backends/linux-secret-service.js';
import { MacOSKeychainBackend } from './backends/macos-keychain.js';
import { WindowsDpapiBackend } from './backends/windows-dpapi.js';
import type {
  CredentialIndex,
  CredentialIndexEntry,
  ProviderId,
  SecretStoreBackend,
} from './types.js';

/** Volatile backend used by tests and by `--dry-run` sandboxes. */
export class InMemoryBackend implements SecretStoreBackend {
  readonly id = 'memory';
  readonly label = 'In-memory (test only)';
  readonly location = 'process memory - not persisted';

  private readonly map = new Map<string, string>();

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

const CANDIDATES: SecretStoreBackend[] = [
  new MacOSKeychainBackend(),
  new WindowsDpapiBackend(),
  new LinuxSecretServiceBackend(),
  new EncryptedFileBackend(),
];

let cachedBackend: SecretStoreBackend | null = null;

/** Replaces the active backend (tests). Pass null to restore auto-detection. */
export function setBackend(backend: SecretStoreBackend | null): void {
  cachedBackend = backend;
}

/** Resolves (and caches) the credential backend for this machine. */
export async function getBackend(): Promise<SecretStoreBackend> {
  if (cachedBackend) return cachedBackend;

  const override = process.env.VIBE_DEPLOY_CREDENTIAL_BACKEND;
  if (override === 'memory') {
    cachedBackend = new InMemoryBackend();
    return cachedBackend;
  }
  if (override === 'encrypted-file') {
    cachedBackend = new EncryptedFileBackend();
    return cachedBackend;
  }

  for (const backend of CANDIDATES) {
    if (await backend.isAvailable()) {
      cachedBackend = backend;
      return backend;
    }
  }

  // EncryptedFileBackend.isAvailable() always returns true, so this is
  // unreachable in practice - but keep the code total.
  cachedBackend = new EncryptedFileBackend();
  return cachedBackend;
}

/** True when the machine is falling back to file-based encryption. */
export async function isUsingFallbackStore(): Promise<boolean> {
  const backend = await getBackend();
  return backend.id === 'encrypted-file';
}

function secretKey(provider: ProviderId): string {
  return `provider:${provider}`;
}

export async function readSecret(provider: ProviderId): Promise<string | null> {
  const backend = await getBackend();
  return backend.get(secretKey(provider));
}

export async function writeSecret(provider: ProviderId, value: string): Promise<void> {
  const backend = await getBackend();
  await backend.set(secretKey(provider), value);
}

export async function removeSecret(provider: ProviderId): Promise<void> {
  const backend = await getBackend();
  await backend.delete(secretKey(provider));
}

// ---------------------------------------------------------------------------
// Non-secret index
// ---------------------------------------------------------------------------

/**
 * The index answers "which providers are configured?" without unlocking the
 * keychain (which can pop an OS dialog). It never contains secret values.
 */
export async function readIndex(): Promise<CredentialIndex> {
  const index = await readJson<CredentialIndex>(credentialIndexPath());
  if (index && index.version === 1 && index.entries) return index;
  return { version: 1, entries: {} };
}

export async function writeIndexEntry(entry: CredentialIndexEntry): Promise<void> {
  const index = await readIndex();
  index.entries[entry.provider] = entry;
  await writeSecureText(credentialIndexPath(), `${JSON.stringify(index, null, 2)}\n`);
}

export async function removeIndexEntry(provider: ProviderId): Promise<void> {
  const index = await readIndex();
  if (!(provider in index.entries)) return;
  delete index.entries[provider];
  await writeSecureText(credentialIndexPath(), `${JSON.stringify(index, null, 2)}\n`);
}
