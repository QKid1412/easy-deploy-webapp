/**
 * Secret masking.
 *
 * Every string that reaches the terminal, a log file, or an error message is
 * routed through `mask()`. Two layers of defence:
 *
 *  1. A registry of known live secret values (populated whenever the credential
 *     store reads a secret) - exact substring replacement.
 *  2. Pattern matching for well-known credential shapes, so secrets we have
 *     never seen (pasted into a prompt, echoed back by a provider error) are
 *     still redacted.
 */

const REDACTED = '********';

/** Known secret values seen during this process. Never persisted. */
const registry = new Set<string>();

/**
 * Registers a literal secret so it is redacted anywhere it appears.
 * Values shorter than 8 characters are ignored to avoid masking common words.
 */
export function registerSecret(value: string | null | undefined): void {
  if (!value) return;
  const trimmed = value.trim();
  if (trimmed.length < 8) return;
  registry.add(trimmed);
}

export function registerSecrets(values: Array<string | null | undefined>): void {
  for (const value of values) registerSecret(value);
}

/** Clears the in-memory registry (used by tests). */
export function clearSecretRegistry(): void {
  registry.clear();
}

/** Count of registered secrets - diagnostics only, never the values. */
export function registeredSecretCount(): number {
  return registry.size;
}

interface PatternRule {
  readonly name: string;
  readonly pattern: RegExp;
  readonly replace: (match: string, ...groups: string[]) => string;
}

const PATTERNS: PatternRule[] = [
  // Stripe secret / restricted keys.
  {
    name: 'stripe-secret',
    pattern: /\b((?:sk|rk)_(?:live|test)_)[A-Za-z0-9]{6,}/g,
    replace: (_match, prefix) => `${prefix}${REDACTED}`,
  },
  // Stripe webhook signing secrets.
  {
    name: 'stripe-webhook-secret',
    pattern: /\bwhsec_[A-Za-z0-9+/=_-]{6,}/g,
    replace: () => `whsec_${REDACTED}`,
  },
  // GitHub classic / OAuth / refresh tokens.
  {
    name: 'github-token',
    pattern: /\b(gh[pousr]_)[A-Za-z0-9]{10,}/g,
    replace: (_match, prefix) => `${prefix}${REDACTED}`,
  },
  // GitHub fine-grained PATs.
  {
    name: 'github-fine-grained',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{10,}/g,
    replace: () => `github_pat_${REDACTED}`,
  },
  // Resend API keys.
  {
    name: 'resend-key',
    pattern: /\bre_[A-Za-z0-9_-]{16,}/g,
    replace: () => `re_${REDACTED}`,
  },
  // Connection strings: keep scheme, user and host, drop the password.
  {
    name: 'connection-string',
    pattern: /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/)([^\s:@/]+):([^\s@/]*)@/g,
    replace: (_match, scheme, user) => `${scheme}${user}:${REDACTED}@`,
  },
  // KEY=value / "key": "value" where the key name looks sensitive.
  // The separator group tolerates the closing quote of a JSON key. The value
  // never includes an ANSI escape: "token:" at the end of a bold heading is
  // not a secret assignment, and a real value is still masked up to the code.
  {
    name: 'sensitive-assignment',
    pattern:
      /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|API_KEY|APIKEY|CREDENTIAL|DATABASE_URL)[A-Za-z0-9_]*)("?\s*[:=]\s*"?)([^\s"',}\x1b]+)/gi,
    replace: (_match, key, separator) => `${key}${separator}${REDACTED}`,
  },
  // Authorization headers copied into logs.
  {
    name: 'bearer',
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/g,
    replace: (_match, prefix) => `${prefix}${REDACTED}`,
  },
];

/**
 * Redacts secrets from an arbitrary string.
 * Safe to call on already-masked strings (idempotent).
 */
export function mask(input: string): string {
  if (!input) return input;
  let output = input;

  // Layer 1: exact known values, longest first so prefixes do not shadow.
  const known = [...registry].sort((a, b) => b.length - a.length);
  for (const secret of known) {
    if (output.includes(secret)) {
      output = output.split(secret).join(REDACTED);
    }
  }

  // Layer 2: shape-based patterns.
  for (const rule of PATTERNS) {
    output = output.replace(
      rule.pattern,
      rule.replace as (substring: string, ...args: unknown[]) => string,
    );
  }

  return output;
}

/** Deep-masks any value for safe logging. */
export function maskDeep<T>(value: T): T {
  if (typeof value === 'string') return mask(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => maskDeep(item)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = maskDeep(val);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * Renders a secret for display: a short, non-reversible hint so the user can
 * tell two credentials apart without revealing either.
 *
 * previewSecret('sk_test_51abcdefghijklmnop') -> 'sk_test_********mnop'
 */
export function previewSecret(value: string | null | undefined): string {
  if (!value) return '(not set)';
  const trimmed = value.trim();
  if (trimmed.length <= 8) return REDACTED;

  const prefixMatch = trimmed.match(
    /^((?:sk|pk|rk)_(?:live|test)_|whsec_|re_|gh[pousr]_|github_pat_)/,
  );
  const prefix = prefixMatch ? prefixMatch[1] : '';
  const tail = trimmed.slice(-4);
  return `${prefix}${'*'.repeat(8)}${tail}`;
}

/** Masks a connection string for display, preserving host and database. */
export function previewConnectionString(url: string | null | undefined): string {
  if (!url) return '(not set)';
  try {
    const parsed = new URL(url);
    const user = parsed.username || 'user';
    return `${parsed.protocol}//${user}:${REDACTED}@${parsed.host}${parsed.pathname}`;
  } catch {
    return mask(url);
  }
}

export { REDACTED };
