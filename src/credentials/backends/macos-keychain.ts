/**
 * macOS Keychain backend.
 *
 * Uses the built-in `security` CLI - no native module to compile, so
 * `npm install` stays fast and works on every Node version.
 *
 * Secrets are stored as generic passwords under the service name
 * "vibe-deploy" with the store key (e.g. "provider:github") as the account.
 *
 * A secret is never put on a command line, where any process could read it
 * from the process list: writes go through `security -i`, which reads its
 * command from stdin, with the value hex-encoded (`-X`) so no quoting can
 * break it.
 */
import { run, hasCommand } from '../../utils/exec.js';
import type { SecretStoreBackend } from '../types.js';

const SERVICE = 'vibe-deploy';

/** Store keys are ours ("provider:github", "project:my-app"); anything else is refused. */
const SAFE_KEY = /^[A-Za-z0-9:._-]+$/;

/** The `security -i` command that stores `value` - sent on stdin, never as argv. */
export function addPasswordCommand(key: string, value: string): string {
  if (!SAFE_KEY.test(key)) throw new Error(`Unsupported keychain key: ${key}`);
  const hex = Buffer.from(value, 'utf8').toString('hex');
  // -U updates an existing item instead of failing with "already exists",
  // which is what makes repeated `vibe-deploy setup` runs idempotent.
  return `add-generic-password -U -s ${SERVICE} -a ${key} -D "vibe-deploy credential" -j "Managed by the vibe-deploy CLI" -X ${hex}\n`;
}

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
    const result = await run('security', ['-i'], { input: addPasswordCommand(key, value) });

    // Interactive mode exits 0 even when the command inside it fails, so
    // confirm the write by reading the value back.
    if (!result.ok || (await this.get(key)) !== value) {
      throw new Error(`Keychain write failed (exit ${result.code})`);
    }
  }

  async delete(key: string): Promise<void> {
    await run('security', ['delete-generic-password', '-s', SERVICE, '-a', key]);
  }
}
