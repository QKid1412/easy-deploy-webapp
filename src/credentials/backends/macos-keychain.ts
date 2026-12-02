/**
 * macOS Keychain backend.
 *
 * Uses the built-in `security` CLI - no native module to compile, so
 * `npm install` stays fast and works on every Node version.
 *
 * Secrets are stored as generic passwords under the service name
 * "vibe-deploy" with the store key (e.g. "provider:github") as the account.
 */
import { run, hasCommand } from '../../utils/exec.js';
import type { SecretStoreBackend } from '../types.js';

const SERVICE = 'vibe-deploy';

export class MacOSKeychainBackend implements SecretStoreBackend {
  readonly id = 'macos-keychain';
  readonly label = 'macOS Keychain';
  readonly location = 'login keychain (service: vibe-deploy)';

  async isAvailable(): Promise<boolean> {
    if (process.platform !== 'darwin') return false;
    return hasCommand('security');
  }

  async get(key: string): Promise<string | null> {
    const result = await run('security', [
      'find-generic-password',
      '-s',
      SERVICE,
      '-a',
      key,
      '-w',
    ]);
    if (!result.ok) return null;
    const value = result.stdout.trim();
    return value.length > 0 ? value : null;
  }

  async set(key: string, value: string): Promise<void> {
    // -U updates an existing item instead of failing with "already exists",
    // which is what makes repeated `vibe-deploy setup` runs idempotent.
    const result = await run('security', [
      'add-generic-password',
      '-s',
      SERVICE,
      '-a',
      key,
      '-w',
      value,
      '-U',
      '-D',
      'vibe-deploy credential',
      '-j',
      'Managed by the vibe-deploy CLI',
    ]);

    if (!result.ok) {
      throw new Error(`Keychain write failed (exit ${result.code})`);
    }
  }

  async delete(key: string): Promise<void> {
    await run('security', ['delete-generic-password', '-s', SERVICE, '-a', key]);
  }
}
