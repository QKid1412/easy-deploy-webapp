/**
 * Windows DPAPI backend.
 *
 * Encrypts each secret with the Windows Data Protection API bound to the
 * current user account (the same mechanism Credential Manager uses), then
 * stores the opaque blob under %USERPROFILE%\.vibe-deploy\dpapi\.
 *
 * The blob can only be decrypted by this Windows user on this machine: copying
 * the file elsewhere, or reading it as another user, yields nothing.
 *
 * Secrets are passed to PowerShell over stdin - never on the command line -
 * so they do not appear in the process list or in PowerShell history.
 */
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { run, which } from '../../utils/exec.js';
import { ensureDir, pathExists, readText, removePath, writeSecureText } from '../../utils/fs.js';
import { globalDir } from '../../core/paths.js';
import type { SecretStoreBackend } from '../types.js';

const ENCRYPT_SCRIPT = [
  '$ErrorActionPreference = "Stop";',
  '$plain = [Console]::In.ReadToEnd();',
  '$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force;',
  '[Console]::Out.Write((ConvertFrom-SecureString -SecureString $secure));',
].join(' ');

const DECRYPT_SCRIPT = [
  '$ErrorActionPreference = "Stop";',
  '$enc = [Console]::In.ReadToEnd().Trim();',
  '$secure = ConvertTo-SecureString -String $enc;',
  '$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure);',
  'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) }',
  'finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }',
].join(' ');

export class WindowsDpapiBackend implements SecretStoreBackend {
  readonly id = 'windows-dpapi';
  readonly label = 'Windows DPAPI (per-user encryption)';
  readonly location = '%USERPROFILE%\\.vibe-deploy\\dpapi (user-bound encryption)';

  private shell: string | null = null;

  private async resolveShell(): Promise<string | null> {
    if (this.shell) return this.shell;
    // Prefer PowerShell 7+, fall back to the built-in Windows PowerShell 5.1.
    for (const candidate of ['pwsh', 'powershell']) {
      if (await which(candidate)) {
        this.shell = candidate;
        return candidate;
      }
    }
    return null;
  }

  async isAvailable(): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    return (await this.resolveShell()) !== null;
  }

  private blobPath(key: string): string {
    // Hash the key so provider ids never leak into filenames in a way that
    // breaks on odd characters; the mapping stays stable across runs.
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 32);
    return join(globalDir(), 'dpapi', `${digest}.dat`);
  }

  private async powershell(script: string, input: string): Promise<string | null> {
    const shell = await this.resolveShell();
    if (!shell) return null;

    const result = await run(
      shell,
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', script],
      { input, timeout: 30_000 },
    );

    return result.ok ? result.stdout : null;
  }

  async get(key: string): Promise<string | null> {
    const file = this.blobPath(key);
    if (!(await pathExists(file))) return null;

    const blob = await readText(file);
    if (!blob) return null;

    const plain = await this.powershell(DECRYPT_SCRIPT, blob.trim());
    return plain && plain.length > 0 ? plain : null;
  }

  async set(key: string, value: string): Promise<void> {
    const encrypted = await this.powershell(ENCRYPT_SCRIPT, value);
    if (!encrypted) {
      throw new Error('DPAPI encryption failed (PowerShell returned no output)');
    }
    await ensureDir(join(globalDir(), 'dpapi'));
    await writeSecureText(this.blobPath(key), encrypted.trim());
  }

  async delete(key: string): Promise<void> {
    await removePath(this.blobPath(key));
  }
}
