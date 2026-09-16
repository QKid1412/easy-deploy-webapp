/**
 * Environment manifest behaviour.
 *
 * The rule under test that matters most: a server-only secret must never be
 * publishable to the browser. If this suite ever goes green while a sensitive
 * variable carries a NEXT_PUBLIC_ prefix, the toolkit is leaking credentials.
 */
import { describe, it, expect } from 'vitest';
import {
  EnvManifest,
  envVar,
  isClientExposed,
  looksSecret,
  ALL_TARGETS,
} from '../src/environment/manifest.js';

function baseManifest(): EnvManifest {
  return new EnvManifest()
    .add(
      envVar('DATABASE_URL', 'postgres://user:pw@host/db', {
        source: 'neon',
        sensitive: true,
        connectionString: true,
      }),
    )
    .add(envVar('STRIPE_SECRET_KEY', 'sk_test_abcdefghijklmnop', { source: 'stripe', sensitive: true }))
    .add(
      envVar('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'pk_test_abcdefghijklmnop', {
        source: 'stripe',
        sensitive: false,
      }),
    );
}

describe('isClientExposed', () => {
  it('recognises every common public prefix', () => {
    expect(isClientExposed('NEXT_PUBLIC_X')).toBe(true);
    expect(isClientExposed('VITE_X')).toBe(true);
    expect(isClientExposed('PUBLIC_X')).toBe(true);
    expect(isClientExposed('REACT_APP_X')).toBe(true);
    expect(isClientExposed('DATABASE_URL')).toBe(false);
  });
});

describe('looksSecret', () => {
  it('classifies key names', () => {
    expect(looksSecret('STRIPE_SECRET_KEY')).toBe(true);
    expect(looksSecret('R2_ACCESS_KEY_ID')).toBe(true);
    expect(looksSecret('DATABASE_URL')).toBe(true);
    expect(looksSecret('R2_BUCKET_NAME')).toBe(false);
  });
});

describe('EnvManifest', () => {
  it('collects variables from several providers', () => {
    const manifest = baseManifest();
    expect(manifest.size()).toBe(3);
    expect(manifest.keys()).toContain('DATABASE_URL');
  });

  it('defaults to every target', () => {
    const spec = envVar('R2_BUCKET_NAME', 'files', { source: 'cloudflare-r2' });
    expect(spec.targets).toEqual(ALL_TARGETS);
  });

  it('infers sensitivity from the key name when not stated', () => {
    expect(envVar('SOME_API_KEY', 'x', { source: 'test' }).sensitive).toBe(true);
    expect(envVar('SOME_BUCKET', 'x', { source: 'test' }).sensitive).toBe(false);
  });

  it('filters by target', () => {
    const manifest = new EnvManifest().add(
      envVar('ONLY_PROD', 'value', { source: 'test', targets: ['production'] }),
    );

    expect(manifest.forTarget('production')).toHaveLength(1);
    expect(manifest.forTarget('development')).toHaveLength(0);
  });

  it('validates a well-formed manifest', () => {
    expect(baseManifest().validate()).toEqual([]);
  });

  it('REJECTS a secret published to the browser', () => {
    const manifest = new EnvManifest().add(
      envVar('NEXT_PUBLIC_STRIPE_SECRET_KEY', 'sk_live_abcdefghijklmnop', {
        source: 'stripe',
        sensitive: true,
      }),
    );

    const errors = manifest.validate().filter((issue) => issue.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/exposed to the browser/i);
    expect(manifest.isValid()).toBe(false);
  });

  it('rejects a public variable whose name looks secret even when marked safe', () => {
    const manifest = new EnvManifest().add(
      envVar('NEXT_PUBLIC_API_KEY', 'value', { source: 'test', sensitive: false }),
    );

    expect(manifest.validate().some((issue) => issue.level === 'error')).toBe(true);
  });

  it('allows the Stripe publishable key, which is public by design', () => {
    const manifest = new EnvManifest().add(
      envVar('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'pk_test_abc', {
        source: 'stripe',
        sensitive: false,
      }),
    );

    expect(manifest.validate().filter((issue) => issue.level === 'error')).toEqual([]);
  });

  it('rejects an invalid variable name', () => {
    const manifest = new EnvManifest().add(
      envVar('not-a-valid-name', 'x', { source: 'test', sensitive: false }),
    );
    expect(manifest.validate().some((issue) => issue.level === 'error')).toBe(true);
  });

  it('reports missing required variables as errors', () => {
    const issues = baseManifest().validate(['CUSTOM_REQUIRED']);
    expect(issues.some((issue) => issue.key === 'CUSTOM_REQUIRED' && issue.level === 'error')).toBe(true);
  });

  it('warns about empty values without blocking', () => {
    const manifest = new EnvManifest().add(envVar('EMPTY', '', { source: 'test', sensitive: false }));
    const issues = manifest.validate();

    expect(issues.some((issue) => issue.level === 'warning')).toBe(true);
    expect(manifest.isValid()).toBe(true);
  });

  it('warns when two providers disagree about a value', () => {
    const manifest = new EnvManifest()
      .add(envVar('SHARED', 'a', { source: 'one', sensitive: false }))
      .add(envVar('SHARED', 'b', { source: 'two', sensitive: false }));

    expect(manifest.get('SHARED')?.value).toBe('b');
    expect(manifest.validate().some((issue) => issue.message.includes('different values'))).toBe(true);
  });

  it('masks every value in its display output', () => {
    const lines = baseManifest().toMaskedLines().join('\n');

    expect(lines).not.toContain('sk_test_abcdefghijklmnop');
    expect(lines).not.toContain('pw@host');
    expect(lines).toContain('DATABASE_URL=');
  });

  it('writes real values only into a .env rendering', () => {
    const dotenv = baseManifest().toDotEnv('production');

    expect(dotenv).toContain('STRIPE_SECRET_KEY=sk_test_abcdefghijklmnop');
    expect(dotenv).toContain('# --- stripe ---');
  });

  it('writes an example file with no values at all', () => {
    const example = baseManifest().toDotEnvExample();

    expect(example).toContain('DATABASE_URL=');
    expect(example).not.toContain('sk_test_');
    expect(example).not.toContain('postgres://');
  });

  it('quotes values containing whitespace in .env output', () => {
    const manifest = new EnvManifest().add(
      envVar('GREETING', 'hello world', { source: 'test', sensitive: false }),
    );
    expect(manifest.toDotEnv('production')).toContain('GREETING="hello world"');
  });
});
