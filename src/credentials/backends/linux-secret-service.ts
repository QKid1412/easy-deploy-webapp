/**
 * Linux Secret Service backend (GNOME Keyring, KWallet, KeePassXC...).
 *
 * Uses `secret-tool` from libsecret, which is present on most desktop distros.
 * Secrets are written over stdin, so they never appear in the process list.
 *
 * On headless servers there is usually no Secret Service daemon; in that case
 * `isAvailable()` returns false and the encrypted-file backend takes over.
 */
import { run, hasCommand } from '../../utils/exec.js';
import type { SecretStoreBackend } from '../types.js';

const SERVICE = 'vibe-deploy';

export class LinuxSecretServiceBackend implements SecretStoreBackend {
  readonly id = 'linux-secret-service';
  readonly label = 'Secret Service (libsecret)';
  readonly location = 'system keyring (service: vibe-deploy)';

  async isAvailable(): Promise<boolean> {
    if (process.platform === 'win32' || process.platform === 'darwin') return false;
    if (!(await hasCommand('secret-tool'))) return false;

    // A running Secret Service daemon is required. `secret-tool lookup` on a
    // non-existent item exits 1 quickly when the daemon is up, and prints a
    // DBus error when it is not.
    const probe = await run('secret-tool', ['lookup', 'service', SERVICE, 'account', '__probe__'], {
      timeout: 5_000,
    });
    const stderr = probe.stderr.toLowerCase();
    if (stderr.includes('cannot autolaunch') || stderr.includes('dbus') || stderr.includes('no such')) {
      return false;
    }
    return probe.code === 0 || probe.code === 1;
  }

  async get(key: string): Promise<string | null> {
    const result = await run('secret-tool', ['lookup', 'service', SERVICE, 'account', key], {
      timeout: 15_000,
    });
    if (!result.ok) return null;
    const value = result.stdout;
    return value.length > 0 ? value : null;
  }

  async set(key: string, value: string): Promise<void> {
    const result = await run(
      'secret-tool',
      ['store', '--label=vibe-deploy credential', 'service', SERVICE, 'account', key],
      { input: value, timeout: 15_000 },
    );

    if (!result.ok) {
      throw new Error(`secret-tool store failed (exit ${result.code})`);
    }
  }

  async delete(key: string): Promise<void> {
    await run('secret-tool', ['clear', 'service', SERVICE, 'account', key], { timeout: 15_000 });
  }
}
