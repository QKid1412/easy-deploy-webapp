/**
 * Encrypted-file backend - the LAST RESORT.
 *
 * Used only when no OS keychain is available (headless Linux, containers,
 * locked-down CI images). Secrets are encrypted with AES-256-GCM.
 *
 * Key derivation, in order of preference:
 *
 *  1. VIBE_DEPLOY_PASSPHRASE - scrypt(passphrase, per-store salt).
 *     This is genuine encryption: without the passphrase the file is useless.
 *
 *  2. A random 32-byte machine key at ~/.vibe-deploy/machine.key (mode 0600),
 *     mixed with the hostname and username. This protects against the file
 *     being copied off the machine, backed up to a cloud drive, or read out of
 *     a stale disk image - but NOT against an attacker who can already read
 *     files as this user.
 *
 * Tier 2 is honest obfuscation-plus, not a vault. `vibe-deploy doctor` warns
 * when it is in use, and SECURITY.md documents the trade-off.
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { hostname, userInfo } from 'node:os';
import { encryptedStorePath, machineKeyPath } from '../../core/paths.js';
import { ensureDir, pathExists, readJson, writeSecureText } from '../../utils/fs.js';
import { dirname } from 'node:path';
import type { SecretStoreBackend } from '../types.js';

interface EncryptedStoreFile {
  version: 1;
  /** Base64 salt used for key derivation. */
  salt: string;
  /** Which key source produced the ciphertext, so we fail loudly on a swap. */
  keySource: 'passphrase' | 'machine';
  entries: Record<string, EncryptedEntry>;
}

interface EncryptedEntry {
  iv: string;
  tag: string;
  data: string;
}

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export class EncryptedFileBackend implements SecretStoreBackend {
  readonly id = 'encrypted-file';
  readonly label = 'Encrypted file (fallback)';
  readonly location = '~/.vibe-deploy/credentials.enc (AES-256-GCM)';

  /** Always available - it is the fallback of last resort. */
  async isAvailable(): Promise<boolean> {
    return true;
  }

  /** True when a user-supplied passphrase is protecting the store. */
  static usingPassphrase(): boolean {
    return Boolean(process.env.VIBE_DEPLOY_PASSPHRASE);
  }

  private async loadFile(): Promise<EncryptedStoreFile> {
    const existing = await readJson<EncryptedStoreFile>(encryptedStorePath());
    if (existing && existing.version === 1 && existing.salt) return existing;

    return {
      version: 1,
      salt: randomBytes(16).toString('base64'),
      keySource: EncryptedFileBackend.usingPassphrase() ? 'passphrase' : 'machine',
      entries: {},
    };
  }

  private async saveFile(file: EncryptedStoreFile): Promise<void> {
    await ensureDir(dirname(encryptedStorePath()));
    await writeSecureText(encryptedStorePath(), `${JSON.stringify(file, null, 2)}\n`);
  }

  /** Reads, or lazily creates, the per-machine key material. */
  private async machineSecret(): Promise<Buffer> {
    const keyPath = machineKeyPath();
    if (await pathExists(keyPath)) {
      const stored = await readJson<{ key: string }>(keyPath);
      if (stored?.key) return Buffer.from(stored.key, 'base64');
    }

    const key = randomBytes(32);
    await ensureDir(dirname(keyPath));
    await writeSecureText(keyPath, `${JSON.stringify({ key: key.toString('base64') }, null, 2)}\n`);
    return key;
  }

  private async deriveKey(file: EncryptedStoreFile): Promise<Buffer> {
    const salt = Buffer.from(file.salt, 'base64');
    const passphrase = process.env.VIBE_DEPLOY_PASSPHRASE;

    if (passphrase) {
      return scryptSync(passphrase, salt, 32, SCRYPT_PARAMS);
    }

    const machineKey = await this.machineSecret();
    const material = Buffer.concat([
      machineKey,
      Buffer.from(`${hostname()}:${safeUsername()}`, 'utf8'),
    ]);
    return scryptSync(material, salt, 32, SCRYPT_PARAMS);
  }

  async get(key: string): Promise<string | null> {
    const file = await this.loadFile();
    const entry = file.entries[key];
    if (!entry) return null;

    const derived = await this.deriveKey(file);
    try {
      const decipher = createDecipheriv('aes-256-gcm', derived, Buffer.from(entry.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(entry.data, 'base64')),
        decipher.final(),
      ]);
      return plain.toString('utf8');
    } catch {
      // Wrong key (passphrase changed, machine key lost, file copied from
      // another machine) or tampered ciphertext. Never guess - report absent.
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    const file = await this.loadFile();
    const expectedSource = EncryptedFileBackend.usingPassphrase() ? 'passphrase' : 'machine';

    if (Object.keys(file.entries).length > 0 && file.keySource !== expectedSource) {
      throw new Error(
        file.keySource === 'passphrase'
          ? 'This credential store was created with VIBE_DEPLOY_PASSPHRASE set. Set it again before writing.'
          : 'This credential store was created without a passphrase. Unset VIBE_DEPLOY_PASSPHRASE, or delete ~/.vibe-deploy/credentials.enc and run setup again.',
      );
    }
    file.keySource = expectedSource;

    const derived = await this.deriveKey(file);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', derived, iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);

    file.entries[key] = {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };

    await this.saveFile(file);
  }

  async delete(key: string): Promise<void> {
    const file = await this.loadFile();
    if (!(key in file.entries)) return;
    delete file.entries[key];
    await this.saveFile(file);
  }

  /** Constant-time comparison helper exposed for tests. */
  static equal(a: Buffer, b: Buffer): boolean {
    return a.length === b.length && timingSafeEqual(a, b);
  }
}

function safeUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}
