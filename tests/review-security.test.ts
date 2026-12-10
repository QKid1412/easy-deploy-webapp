/**
 * Fixes from the security review: public-variable values, the privacy gate
 * failing closed and reading every path, shapeless provider secrets, shared
 * masking patterns, the encrypted store's key derivation, and `env pull`
 * refusing unsafe targets.
 */
import { execFileSync } from 'node:child_process';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvManifest, envVar, isClientExposed, looksSecret, secretValueKind } from '../src/environment/manifest.js';
import { scanRepository, unquoteGitPath } from '../src/privacy/scan.js';
import { describeSkipped, knownSecretValues } from '../src/privacy/gate.js';
import { clearSecretRegistry, mask, REDACTED, registerSecret, registeredSecrets } from '../src/utils/mask.js';
import { VibeError } from '../src/utils/errors.js';
import { clearCredentialCache, saveCredentials } from '../src/credentials/manager.js';
import { CURRENT_KDF, EncryptedFileBackend, LEGACY_KDF } from '../src/credentials/backends/encrypted-file.js';
import { encryptedStorePath } from '../src/core/paths.js';
import { unsafeSecretFileReason } from '../src/cli/commands/env.js';
import { makeTempDir, removeDir, restoreStore, useIsolatedStore } from './helpers.js';

const dirs: string[] = [];
afterEach(async () => {
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString();
}

async function repo(): Promise<string> {
  const dir = await tempDir('vibe-review-');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  return dir;
}

function jwt(payload: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part(payload)}.${'s'.repeat(43)}`;
}

const STRIPE_LIVE = `sk_live_${'a'.repeat(24)}`;

// ---------------------------------------------------------------------------
// 1. Client-exposed variables
// ---------------------------------------------------------------------------

describe('client-exposed variables', () => {
  it('knows every framework prefix that reaches the browser', () => {
    for (const key of ['NUXT_PUBLIC_X', 'VUE_APP_X', 'NG_APP_X', 'STORYBOOK_X', 'SANITY_STUDIO_X', 'REDWOOD_ENV_X']) {
      expect(isClientExposed(key)).toBe(true);
    }
    expect(isClientExposed('NUXT_SECRET')).toBe(false);
  });

  it('treats service-role and private names as secret, but not every _KEY', () => {
    expect(looksSecret('SUPABASE_SERVICE_ROLE')).toBe(true);
    expect(looksSecret('NEXT_PUBLIC_PRIVATE_CONFIG')).toBe(true);
    expect(looksSecret('NEXT_PUBLIC_POSTHOG_KEY')).toBe(false);
  });

  it('blocks a secret-looking name or a sensitive value behind a new prefix', () => {
    const issues = new EnvManifest()
      .add(envVar('NUXT_PUBLIC_SUPABASE_SERVICE_ROLE', 'x'.repeat(20), { source: 'test', sensitive: false }))
      .add(envVar('VUE_APP_STRIPE', 'whatever', { source: 'test', sensitive: true }))
      .validate();
    const errors = issues.filter((issue) => issue.level === 'error').map((issue) => issue.key).sort();
    expect(errors).toEqual(['NUXT_PUBLIC_SUPABASE_SERVICE_ROLE', 'VUE_APP_STRIPE']);
  });

  it('blocks a public variable whose VALUE is a credential, whatever its name', () => {
    const manifest = new EnvManifest()
      .add(envVar('NEXT_PUBLIC_CONFIG', `sk-proj-${'b'.repeat(40)}`, { source: 'test', sensitive: false }))
      .add(envVar('VITE_SUPABASE_KEY', jwt({ role: 'service_role', iss: 'supabase' }), { source: 'test', sensitive: false }))
      .add(envVar('NEXT_PUBLIC_AWS', `AKIA${'IOSFODNN7EXAMPLE'}`, { source: 'test', sensitive: false }));
    const errors = manifest.validate().filter((issue) => issue.level === 'error');
    expect(errors.map((issue) => issue.key).sort()).toEqual(['NEXT_PUBLIC_AWS', 'NEXT_PUBLIC_CONFIG', 'VITE_SUPABASE_KEY']);
    expect(errors.find((issue) => issue.key === 'NEXT_PUBLIC_CONFIG')?.message).toContain('OpenAI');
    expect(errors.find((issue) => issue.key === 'VITE_SUPABASE_KEY')?.message).toContain('service-role');
  });

  it('still allows genuinely public values', () => {
    const manifest = new EnvManifest()
      .add(envVar('NEXT_PUBLIC_POSTHOG_KEY', `phc_${'c'.repeat(40)}`, { source: 'posthog', sensitive: false }))
      .add(envVar('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', `pk_live_${'d'.repeat(24)}`, { source: 'stripe', sensitive: false }))
      .add(envVar('NUXT_PUBLIC_SUPABASE_ANON', jwt({ role: 'anon' }), { source: 'test', sensitive: false }))
      .add(envVar('NEXT_PUBLIC_SITE_URL', 'https://example.com', { source: 'test', sensitive: false }));
    expect(manifest.validate().filter((issue) => issue.level === 'error')).toEqual([]);
    expect(secretValueKind('just text')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. The privacy scan fails closed
// ---------------------------------------------------------------------------

describe('privacy scan failures', () => {
  it('throws instead of passing when the folder is not a repository', async () => {
    const dir = await tempDir('vibe-review-norepo-');
    await expect(scanRepository(dir)).rejects.toBeInstanceOf(VibeError);
  });

  it('throws instead of passing when git cannot read the history', async () => {
    const dir = await repo();
    await writeFile(join(dir, 'config.ts'), `export const key = "${STRIPE_LIVE}";\n`, 'utf8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'secret');
    await writeFile(join(dir, 'config.ts'), 'export const key = process.env.KEY;\n', 'utf8');
    git(dir, 'commit', '-qam', 'fix');

    // Corrupt the repository: the blob holding the secret disappears, so
    // `git log -p` dies part-way - which used to read as "nothing found".
    const blob = git(dir, 'rev-parse', 'HEAD~1:config.ts').trim();
    const objectPath = join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    await chmod(objectPath, 0o666);
    await rm(objectPath, { force: true });

    const error = await scanRepository(dir).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VibeError);
    expect((error as VibeError).message).toContain('could not read');
    expect((error as VibeError).fix.join(' ')).toContain('Nothing was pushed');
  });

  it('reports files it could not check instead of skipping them silently', async () => {
    const dir = await repo();
    await writeFile(join(dir, 'big.js'), 'x'.repeat(2 * 1024 * 1024 + 10), 'utf8');
    await writeFile(join(dir, 'blob.dat'), Buffer.from([0x61, 0x00, 0x62]));
    await writeFile(join(dir, 'ok.ts'), 'export const ok = 1;\n', 'utf8');

    const report = await scanRepository(dir, { history: false });
    expect(report.findings).toEqual([]);
    expect(report.skipped.map((entry) => entry.file).sort()).toEqual(['big.js', 'blob.dat']);
    expect(describeSkipped(report)).toContain('big.js');
  });
});

// ---------------------------------------------------------------------------
// 3. History: non-ASCII paths, renames, header look-alikes
// ---------------------------------------------------------------------------

describe('privacy scan history', () => {
  it('finds a secret in an earlier commit under a non-ASCII path', async () => {
    const dir = await repo();
    await mkdir(join(dir, 'café'));
    await writeFile(join(dir, 'café', 'config.ts'), `const key = "${STRIPE_LIVE}";\n`, 'utf8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'secret');
    await writeFile(join(dir, 'café', 'config.ts'), 'const key = process.env.KEY;\n', 'utf8');
    git(dir, 'commit', '-qam', 'fix');

    const report = await scanRepository(dir);
    expect(report.findings.map((finding) => `${finding.where}:${finding.file}:${finding.kind}`)).toEqual([
      'history:café/config.ts:Stripe secret key',
    ]);
  });

  it('finds a private file that only ever arrived by a rename', async () => {
    const dir = await repo();
    await writeFile(join(dir, 'notes.txt'), 'DEBUG=1\nLOG_LEVEL=info\n', 'utf8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'notes');
    git(dir, 'mv', 'notes.txt', '.env.production');
    git(dir, 'commit', '-qm', 'rename');
    git(dir, 'rm', '-q', '.env.production');
    git(dir, 'commit', '-qm', 'remove');

    const report = await scanRepository(dir);
    expect(report.findings).toEqual([
      { file: '.env.production', kind: 'a private file in an earlier commit', where: 'history' },
    ]);
  });

  it('does not mistake an added line starting with "++" for a file header', async () => {
    const dir = await repo();
    await writeFile(join(dir, 'notes.md'), `++ heading\nkey: ${STRIPE_LIVE}\n`, 'utf8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'notes');
    git(dir, 'rm', '-q', 'notes.md');
    git(dir, 'commit', '-qm', 'remove');

    const report = await scanRepository(dir);
    expect(report.findings.map((finding) => `${finding.file}:${finding.line}:${finding.kind}`)).toEqual([
      'notes.md:2:Stripe secret key',
    ]);
  });

  it('unquotes the paths git still quotes', () => {
    expect(unquoteGitPath('"b/caf\\303\\251 \\"x\\"\\t.txt"')).toBe('b/café "x"\t.txt');
    expect(unquoteGitPath('b/plain.txt')).toBe('b/plain.txt');
  });
});

// ---------------------------------------------------------------------------
// 4/5. Shapeless provider secrets and shared masking patterns
// ---------------------------------------------------------------------------

describe('provider secrets in the privacy scan', () => {
  it('exposes registered secrets read-only', () => {
    clearSecretRegistry();
    registerSecret('an-opaque-registered-value');
    const values = registeredSecrets();
    expect(values).toEqual(['an-opaque-registered-value']);
    (values as string[]).push('tampered-value-123');
    expect(registeredSecrets()).toEqual(['an-opaque-registered-value']);
  });

  it('catches a shapeless provider secret pasted into code', async () => {
    useIsolatedStore();
    const token = 'Zq8shapelessVercelToken0';
    await saveCredentials('vercel', { method: 'token', token });
    // A fresh process: nothing has been read yet.
    clearCredentialCache();
    clearSecretRegistry();

    const known = await knownSecretValues('test-app');
    expect(known).toContain(token);

    const dir = await repo();
    await writeFile(join(dir, 'deploy.js'), `fetch(url, { headers: { auth: "${token}" } });\n`, 'utf8');
    const report = await scanRepository(dir, { knownValues: known });
    expect(report.findings.map((finding) => `${finding.file}:${finding.kind}`)).toEqual(['deploy.js:a stored project secret']);
  });
});

describe('masking shares the scanner patterns', () => {
  beforeEach(() => clearSecretRegistry());

  const samples: Array<[string, string]> = [
    ['OpenAI', `sk-proj-${'A1b2'.repeat(10)}`],
    ['Anthropic', `sk-ant-api03-${'Zy9_'.repeat(10)}`],
    ['AWS', `AKIA${'IOSFODNN7EXAMPLE'}`],
    ['Google', `AIza${'S'.repeat(35)}`],
    ['Slack', `xoxb-${'1234567890-'.repeat(3)}abc`],
    ['Render', `rnd_${'r'.repeat(30)}`],
    ['Neon', `napi_${'n'.repeat(60)}`],
    ['Hugging Face', `hf_${'h'.repeat(34)}`],
  ];

  for (const [name, secret] of samples) {
    it(`masks ${name} keys`, () => {
      const output = mask(`value is ${secret} ok`);
      expect(output).toContain(REDACTED);
      expect(output).not.toContain(secret.slice(-12));
      expect(mask(output)).toBe(output);
    });
  }

  it('keeps a readable prefix', () => {
    expect(mask(`sk-ant-api03-${'x'.repeat(40)}`)).toBe(`sk-ant-${REDACTED}`);
    expect(mask(`napi_${'n'.repeat(60)}`)).toBe(`napi_${REDACTED}`);
  });
});

// ---------------------------------------------------------------------------
// 6. Encrypted file store: stored scrypt parameters
// ---------------------------------------------------------------------------

describe('encrypted file store key derivation', () => {
  const originalHome = process.env.VIBE_DEPLOY_HOME;
  const originalPassphrase = process.env.VIBE_DEPLOY_PASSPHRASE;

  beforeEach(async () => {
    process.env.VIBE_DEPLOY_HOME = await tempDir('vibe-review-home-');
    process.env.VIBE_DEPLOY_PASSPHRASE = 'correct horse battery staple';
  });
  afterEach(() => {
    process.env.VIBE_DEPLOY_HOME = originalHome;
    if (originalPassphrase === undefined) delete process.env.VIBE_DEPLOY_PASSPHRASE;
    else process.env.VIBE_DEPLOY_PASSPHRASE = originalPassphrase;
  });

  async function storeFile(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(encryptedStorePath(), 'utf8')) as Record<string, unknown>;
  }

  it('records the stronger parameters in new stores', async () => {
    await new EncryptedFileBackend().set('provider:test', 'new-store-secret');
    expect((await storeFile()).kdf).toEqual({ N: 2 ** 17, r: 8, p: 1 });
    expect(CURRENT_KDF.N).toBe(2 ** 17);
    expect(await new EncryptedFileBackend().get('provider:test')).toBe('new-store-secret');
  });

  it('still reads a store written before the parameters were recorded, then upgrades it', async () => {
    const salt = randomBytes(16);
    const key = scryptSync('correct horse battery staple', salt, 32, { ...LEGACY_KDF, maxmem: 64 * 1024 * 1024 });
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update('legacy-secret-value', 'utf8'), cipher.final()]);
    await writeFile(
      encryptedStorePath(),
      JSON.stringify({
        version: 1,
        salt: salt.toString('base64'),
        keySource: 'passphrase',
        entries: {
          'provider:old': { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') },
        },
      }),
      'utf8',
    );

    expect(await new EncryptedFileBackend().get('provider:old')).toBe('legacy-secret-value');

    await new EncryptedFileBackend().set('provider:new', 'added-after-upgrade');
    const upgraded = await storeFile();
    expect(upgraded.kdf).toEqual(CURRENT_KDF);
    expect(upgraded.salt).not.toBe(salt.toString('base64'));

    const fresh = new EncryptedFileBackend();
    expect(await fresh.get('provider:old')).toBe('legacy-secret-value');
    expect(await fresh.get('provider:new')).toBe('added-after-upgrade');
  });

  it('refuses parameters a tampered file could use to exhaust memory', async () => {
    const backend = new EncryptedFileBackend();
    await backend.set('provider:test', 'some-secret-value');
    const file = await storeFile();
    await writeFile(encryptedStorePath(), JSON.stringify({ ...file, kdf: { N: 2 ** 30, r: 8, p: 1 } }), 'utf8');
    await expect(new EncryptedFileBackend().get('provider:test')).rejects.toThrow(/unsupported/);
  });
});

// ---------------------------------------------------------------------------
// 9. env pull targets
// ---------------------------------------------------------------------------

describe('env pull target checks', () => {
  it('accepts an ignored, untracked file', async () => {
    const dir = await repo();
    await writeFile(join(dir, '.gitignore'), '.env.local\n', 'utf8');
    expect(await unsafeSecretFileReason(dir, '.env.local')).toBeNull();
  });

  it('refuses a file git already tracks, even when .gitignore lists it', async () => {
    const dir = await repo();
    await writeFile(join(dir, '.env.local'), 'X=1\n', 'utf8');
    git(dir, 'add', '.env.local');
    git(dir, 'commit', '-qm', 'oops');
    await writeFile(join(dir, '.gitignore'), '.env.local\n', 'utf8');
    expect((await unsafeSecretFileReason(dir, '.env.local'))?.message).toContain('tracked by git');
  });

  it('refuses a file git does not actually ignore', async () => {
    const dir = await repo();
    await writeFile(join(dir, '.gitignore'), '.env.local\n!.env.local\n', 'utf8');
    expect((await unsafeSecretFileReason(dir, '.env.local'))?.message).toContain('does not ignore');
  });

  it('refuses to write through a symbolic link', async () => {
    const dir = await repo();
    await writeFile(join(dir, '.gitignore'), '.env.local\n', 'utf8');
    await writeFile(join(dir, 'elsewhere.txt'), '', 'utf8');
    try {
      await symlink(join(dir, 'elsewhere.txt'), join(dir, '.env.local'), 'file');
    } catch {
      return; // Creating symlinks needs extra rights on some Windows machines.
    }
    expect((await unsafeSecretFileReason(dir, '.env.local'))?.message).toContain('symbolic link');
  });

  it('falls back to .gitignore outside a repository', async () => {
    const dir = await tempDir('vibe-review-plain-');
    expect((await unsafeSecretFileReason(dir, '.env.local'))?.message).toContain('.gitignore');
    await writeFile(join(dir, '.gitignore'), '.env.local\n', 'utf8');
    expect(await unsafeSecretFileReason(dir, '.env.local')).toBeNull();
  });
});
