/**
 * Secret masking is the last line of defence before anything reaches a
 * terminal, a log file, or an error message. These tests pin the behaviour
 * that keeps credentials out of them.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  mask,
  maskDeep,
  previewSecret,
  previewConnectionString,
  registerSecret,
  clearSecretRegistry,
  REDACTED,
} from '../src/utils/mask.js';

describe('mask', () => {
  beforeEach(() => {
    clearSecretRegistry();
  });

  it('redacts Stripe secret keys but keeps the prefix readable', () => {
    const output = mask('using sk_live_51Abc9xyzQRSTUV0123456789 now');
    expect(output).toBe(`using sk_live_${REDACTED} now`);
    expect(output).not.toContain('51Abc9xyz');
  });

  it('redacts Stripe test and restricted keys', () => {
    expect(mask('sk_test_abcdefghijklmnop')).toBe(`sk_test_${REDACTED}`);
    expect(mask('rk_live_abcdefghijklmnop')).toBe(`rk_live_${REDACTED}`);
  });

  it('redacts webhook signing secrets', () => {
    expect(mask('whsec_abc123DEF456ghi789')).toBe(`whsec_${REDACTED}`);
  });

  it('redacts GitHub tokens of every shape', () => {
    expect(mask('ghp_1234567890abcdefghij')).toBe(`ghp_${REDACTED}`);
    expect(mask('github_pat_11ABCDEFG0abcdefghij')).toBe(`github_pat_${REDACTED}`);
  });

  it('redacts Resend keys', () => {
    expect(mask('re_abcdefghijklmnopqrstuvwx')).toBe(`re_${REDACTED}`);
  });

  it('keeps the host of a connection string but drops the password', () => {
    const output = mask('postgres://neondb_owner:sup3rs3cret@ep-cool-1.aws.neon.tech/neondb');
    expect(output).toContain('ep-cool-1.aws.neon.tech');
    expect(output).toContain('neondb_owner');
    expect(output).not.toContain('sup3rs3cret');
  });

  it('redacts secret-looking assignments', () => {
    expect(mask('R2_SECRET_ACCESS_KEY=abcdef0123456789')).toBe(`R2_SECRET_ACCESS_KEY=${REDACTED}`);
    expect(mask('"apiKey": "abcdef0123456789"')).toContain(REDACTED);
  });

  it('redacts bearer tokens copied from headers', () => {
    expect(mask('authorization: Bearer abcdefghijklmnopqrstuv')).toContain(`Bearer ${REDACTED}`);
  });

  it('redacts registered values that match no known pattern', () => {
    registerSecret('an-opaque-neon-api-key-value');
    expect(mask('key=an-opaque-neon-api-key-value')).not.toContain('opaque-neon');
  });

  it('ignores short registered values so common words survive', () => {
    registerSecret('abc');
    expect(mask('abc def')).toBe('abc def');
  });

  it('is idempotent', () => {
    const once = mask('sk_live_51Abc9xyzQRSTUV0123456789');
    expect(mask(once)).toBe(once);
  });

  it('leaves non-secret text untouched', () => {
    expect(mask('Deploying my-project to production')).toBe('Deploying my-project to production');
  });

  it('handles empty input', () => {
    expect(mask('')).toBe('');
  });

  it('masks nested objects and arrays', () => {
    const masked = maskDeep({
      env: { STRIPE_SECRET_KEY: 'sk_live_51Abc9xyzQRSTUV0123456789' },
      list: ['ghp_1234567890abcdefghij'],
      count: 3,
    });

    expect(JSON.stringify(masked)).not.toContain('51Abc9xyz');
    expect(JSON.stringify(masked)).not.toContain('1234567890abcdefghij');
    expect((masked as { count: number }).count).toBe(3);
  });
});

describe('previewSecret', () => {
  it('shows the prefix and last four characters only', () => {
    expect(previewSecret('sk_test_51abcdefghijklmnop')).toBe('sk_test_********mnop');
  });

  it('fully redacts short values', () => {
    expect(previewSecret('short')).toBe(REDACTED);
  });

  it('reports missing values plainly', () => {
    expect(previewSecret(undefined)).toBe('(not set)');
    expect(previewSecret('')).toBe('(not set)');
  });

  it('never returns the original value', () => {
    const secret = 'ghp_averylongtokenvalue1234567890';
    expect(previewSecret(secret)).not.toContain('averylongtokenvalue');
  });
});

describe('previewConnectionString', () => {
  it('preserves host and database, hides the password', () => {
    const preview = previewConnectionString(
      'postgresql://owner:hunter2@ep-x.aws.neon.tech/neondb?sslmode=require',
    );
    expect(preview).toBe(`postgresql://owner:${REDACTED}@ep-x.aws.neon.tech/neondb`);
    expect(preview).not.toContain('hunter2');
  });

  it('falls back to masking for unparseable input', () => {
    expect(previewConnectionString('not a url')).toBe('not a url');
  });
});
