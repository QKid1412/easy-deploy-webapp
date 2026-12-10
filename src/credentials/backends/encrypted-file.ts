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
 * The scrypt cost parameters are stored in the file, so they can be raised
 * without breaking existing stores: a file without them was written with the
 * original N=2^14 and is still read with it, then upgraded on its next write.
 *
 * Tier 2 is honest obfuscation-plus, not a vault. `vibe-deploy doctor` warns
 * when it is in use, and SECURITY.md documents the trade-off.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, type ScryptOptions } from 'node:crypto';
import { hostname, userInfo } from 'node:os';
import { encryptedStorePath, machineKeyPath } from '../../core/paths.js';
import { ensureDir, pathExists, readJson, writeSecureText } from '../../utils/fs.js';
import { dirname } from 'node:path';
import type { SecretStoreBackend } from '../types.js';

/** scrypt cost parameters. */
export interface KdfParams {
  N: number;
  r: number;
  p: number;
}

interface EncryptedStoreFile {
  version: 1;
  /** Base64 salt used for key derivation. */
  salt: string;
  /** scrypt parameters; absent in stores written before they were recorded. */
  kdf?: KdfParams;
  /** Which key source produced the ciphertext, so we fail loudly on a swap. */
  keySource: 'passphrase' | 'machine';
  entries: Record<string, EncryptedEntry>;
}

interface EncryptedEntry {
  iv: string;
  tag: string;
  data: string;
}

/** What stores written before the parameters were recorded used. */
export const LEGACY_KDF: KdfParams = { N: 2 ** 14, r: 8, p: 1 };
/** What new stores use. */
export const CURRENT_KDF: KdfParams = { N: 2 ** 17, r: 8, p: 1 };

function deriveScrypt(material: Buffer | string, salt: Buffer, params: KdfParams): Promise<Buffer> {
  const options: ScryptOptions = {
    ...params,
    // scrypt needs about 128 * N * r * p bytes; leave headroom.
    maxmem: Math.max(64 * 1024 * 1024, 256 * params.N * params.r * params.p),
  };
  return new Promise((resolve, reject) => {
    scrypt(material, salt, 32, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

/** Rejects parameters a tampered file could use to exhaust memory or weaken the key. */
function validKdf(params: KdfParams): KdfParams {
  const { N, r, p } = params;
  const powerOfTwo = Number.isInteger(N) && N > 1 && (N & (N - 1)) === 0;
  if (!powerOfTwo || N < LEGACY_KDF.N || N > 2 ** 20 || !Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) {
    throw new Error(
      'The encrypted credential store (~/.vibe-deploy/credentials.enc) has unsupported key-derivation settings. Delete it and run vibe-deploy setup again.',
    );
  }
  return { N, r, p };
}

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
      kdf: { ...CURRENT_KDF },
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

  /**
   * Derived keys for this process, keyed by a hash of the inputs, so the
   * deliberately slow scrypt runs once per store rather than once per read.
   */
  private readonly derivedKeys = new Map<string, Buffer>();

  private async deriveKey(file: EncryptedStoreFile): Promise<Buffer> {
    const salt = Buffer.from(file.salt, 'base64');
    const params = validKdf(file.kdf ?? LEGACY_KDF);
    const passphrase = process.env.VIBE_DEPLOY_PASSPHRASE;

    const material = passphrase
      ? Buffer.from(passphrase, 'utf8')
      : Buffer.concat([await this.machineSecret(), Buffer.from(`${hostname()}:${safeUsername()}`, 'utf8')]);

    const id = createHash('sha256')
      .update(material)
      .update(`|${file.salt}|${params.N}|${params.r}|${params.p}|${passphrase ? 'passphrase' : 'machine'}`)
      .digest('hex');
    const cached = this.derivedKeys.get(id);
    if (cached) return cached;

    const key = await deriveScrypt(material, salt, params);
    this.derivedKeys.set(id, key);
    return key;
  }

  async get(key: string): Promise<string | null> {
    const file = await this.loadFile();
    const entry = file.entries[key];
    if (!entry) return null;

    return decrypt(await this.deriveKey(file), entry);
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

    let derived: Buffer;
    if (!file.kdf) {
      derived = await this.upgradeKdf(file);
    } else {
      derived = await this.deriveKey(file);
    }

    file.entries[key] = encrypt(derived, value);
    await this.saveFile(file);
  }

  /**
   * Moves a store written with the original parameters to the current ones:
   * re-encrypts every entry under a fresh salt. When any entry cannot be
   * decrypted (wrong key), the store is left as it is rather than losing it.
   * Returns the key to encrypt with.
   */
  private async upgradeKdf(file: EncryptedStoreFile): Promise<Buffer> {
    const legacyKey = await this.deriveKey(file);
    const plain: Record<string, string> = {};
    for (const [name, entry] of Object.entries(file.entries)) {
      const value = decrypt(legacyKey, entry);
      if (value === null) return legacyKey;
      plain[name] = value;
    }

    file.salt = randomBytes(16).toString('base64');
    file.kdf = { ...CURRENT_KDF };
    const key = await this.deriveKey(file);
    file.entries = Object.fromEntries(Object.entries(plain).map(([name, value]) => [name, encrypt(key, value)]));
    return key;
  }

  async delete(key: string): Promise<void> {
    const file = await this.loadFile();
    if (!(key in file.entries)) return;
    delete file.entries[key];
    await this.saveFile(file);
  }
}

function encrypt(key: Buffer, value: string): EncryptedEntry {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decrypt(key: Buffer, entry: EncryptedEntry): string | null {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'));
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

function safeUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}
