/**
 * Credential storage.
 *
 * These tests run against the in-memory backend and a temp-dir encrypted
 * store - never the developer's real keychain.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  getCredentials,
  saveCredentials,
  deleteCredentials,
  hasCredentials,
  listConfiguredProviders,
  requireCredentials,
  clearCredentialCache,
} from '../src/credentials/manager.js';
import { readIndex, InMemoryBackend, getBackend, setBackend } from '../src/credentials/store.js';
import { EncryptedFileBackend } from '../src/credentials/backends/encrypted-file.js';
import { mask, clearSecretRegistry, REDACTED } from '../src/utils/mask.js';
import { AuthError } from '../src/utils/errors.js';
import { makeTempDir, removeDir, useIsolatedStore, restoreStore } from './helpers.js';

const originalHome = process.env.VIBE_DEPLOY_HOME;
const tempDirs: string[] = [];

beforeEach(async () => {
  const dir = await makeTempDir('vibe-deploy-creds-');
  tempDirs.push(dir);
  process.env.VIBE_DEPLOY_HOME = dir;
  useIsolatedStore();
});

afterEach(async () => {
  restoreStore();
  if (originalHome === undefined) delete process.env.VIBE_DEPLOY_HOME;
  else process.env.VIBE_DEPLOY_HOME = originalHome;
  await Promise.all(tempDirs.splice(0).map(removeDir));
});

describe('credential manager', () => {
  it('returns null for a provider that was never configured', async () => {
    expect(await getCredentials('github')).toBeNull();
    expect(await hasCredentials('github')).toBe(false);
  });

  it('stores and reads back a record', async () => {
    await saveCredentials('github', {
      method: 'token',
      token: 'ghp_1234567890abcdefghij',
      login: 'octocat',
      defaultVisibility: 'private',
    });

    const read = await getCredentials('github');
    expect(read?.login).toBe('octocat');
    expect(read?.token).toBe('ghp_1234567890abcdefghij');
  });

  it('registers stored secrets with the masker', async () => {
    clearSecretRegistry();

    await saveCredentials('neon', {
      method: 'apiKey',
      apiKey: 'neon_opaque_key_value_1234567890',
      orgId: null,
      defaultRegion: 'aws-us-east-2',
    });

    // Even though the key matches no known pattern, it is now redacted.
    expect(mask('key=neon_opaque_key_value_1234567890')).toContain(REDACTED);
    expect(mask('key=neon_opaque_key_value_1234567890')).not.toContain('opaque_key_value');
  });

  it('does not mask non-secret fields such as the default region', async () => {
    clearSecretRegistry();
    await saveCredentials('neon', {
      method: 'apiKey',
      apiKey: 'another_opaque_key_0987654321',
      orgId: null,
      orgName: 'Personal',
      defaultRegion: 'aws-ca-central-1',
    });

    expect(mask('region aws-ca-central-1')).toBe('region aws-ca-central-1');
  });

  it('records a non-secret index entry', async () => {
    await saveCredentials(
      'resend',
      { apiKey: 're_abcdefghijklmnopqrstuvwx', fromEmail: 'hi@example.com' },
      { account: 'hi@example.com', details: { domains: '1' } },
    );

    const index = await readIndex();
    const entry = index.entries.resend;

    expect(entry?.account).toBe('hi@example.com');
    expect(entry?.details?.domains).toBe('1');
    expect(JSON.stringify(index)).not.toContain('re_abcdefghijklmnopqrstuvwx');
  });

  it('lists every configured provider', async () => {
    await saveCredentials('github', { method: 'cli', defaultVisibility: 'private' });
    await saveCredentials('resend', { apiKey: 're_abcdefghijklmnopqrstuvwx', fromEmail: 'a@b.co' });

    const configured = await listConfiguredProviders();
    expect(configured).toContain('github');
    expect(configured).toContain('resend');
    expect(configured).not.toContain('stripe');
  });

  it('deletes a record and its index entry', async () => {
    await saveCredentials('github', { method: 'cli', defaultVisibility: 'private' });
    await deleteCredentials('github');

    expect(await hasCredentials('github')).toBe(false);
    expect((await readIndex()).entries.github).toBeUndefined();
  });

  it('keeps other providers intact when one is removed', async () => {
    await saveCredentials('github', { method: 'cli', defaultVisibility: 'private' });
    await saveCredentials('resend', { apiKey: 're_abcdefghijklmnopqrstuvwx', fromEmail: 'a@b.co' });

    await deleteCredentials('github');
    expect(await hasCredentials('resend')).toBe(true);
  });

  it('throws an actionable AuthError when a required credential is absent', async () => {
    await expect(requireCredentials('vercel')).rejects.toBeInstanceOf(AuthError);
    await expect(requireCredentials('vercel')).rejects.toThrow(/vercel/i);
  });

  it('keeps Stripe test and live credentials separate', async () => {
    await saveCredentials('stripe', {
      defaultEnvironment: 'test',
      test: { secretKey: 'sk_test_aaaaaaaaaaaaaaaa', publishableKey: 'pk_test_aaaa' },
      live: { secretKey: 'sk_live_bbbbbbbbbbbbbbbb', publishableKey: 'pk_live_bbbb' },
    });

    const stored = await getCredentials('stripe');
    expect(stored?.test?.secretKey).toMatch(/^sk_test_/);
    expect(stored?.live?.secretKey).toMatch(/^sk_live_/);
    expect(stored?.test?.secretKey).not.toBe(stored?.live?.secretKey);
  });

  it('tolerates a corrupted record instead of crashing', async () => {
    const backend = (await getBackend()) as InMemoryBackend;
    await backend.set('provider:github', 'this is not json');
    clearCredentialCache();

    expect(await getCredentials('github')).toBeNull();
  });
});

describe('encrypted file backend', () => {
  it('round-trips a secret', async () => {
    const backend = new EncryptedFileBackend();
    setBackend(backend);

    await backend.set('provider:test', 'a-very-secret-value');
    expect(await backend.get('provider:test')).toBe('a-very-secret-value');
  });

  it('writes ciphertext, not plaintext', async () => {
    const backend = new EncryptedFileBackend();
    await backend.set('provider:test', 'plaintext-secret-value');

    const { readText } = await import('../src/utils/fs.js');
    const { encryptedStorePath } = await import('../src/core/paths.js');
    const contents = (await readText(encryptedStorePath())) ?? '';

    expect(contents).not.toContain('plaintext-secret-value');
    expect(contents).toContain('"iv"');
    expect(contents).toContain('"tag"');
  });

  it('returns null for a missing key', async () => {
    const backend = new EncryptedFileBackend();
    expect(await backend.get('provider:absent')).toBeNull();
  });

  it('deletes a key', async () => {
    const backend = new EncryptedFileBackend();
    await backend.set('provider:test', 'value-to-remove');
    await backend.delete('provider:test');
    expect(await backend.get('provider:test')).toBeNull();
  });

  it('reports whether a passphrase is in use', () => {
    expect(EncryptedFileBackend.usingPassphrase()).toBe(false);
    process.env.VIBE_DEPLOY_PASSPHRASE = 'test-passphrase';
    expect(EncryptedFileBackend.usingPassphrase()).toBe(true);
    delete process.env.VIBE_DEPLOY_PASSPHRASE;
  });
});
