/**
 * Environment variable manifest.
 *
 * Every provider contributes `EnvVarSpec`s; the manifest merges them, validates
 * them, and hands the result to the hosting provider.
 *
 * The rule that matters most: a variable marked `sensitive` may never be
 * exposed to the browser. Next.js inlines anything prefixed `NEXT_PUBLIC_`
 * into the client bundle, so putting a secret there leaks it permanently to
 * every visitor. `validate()` makes that a hard error, not a warning.
 */
import { mask, previewConnectionString, previewSecret } from '../utils/mask.js';
import { findSecrets } from '../privacy/scan.js';

export type EnvTarget = 'development' | 'preview' | 'production';

export const ALL_TARGETS: EnvTarget[] = ['development', 'preview', 'production'];

export interface EnvVarSpec {
  key: string;
  /** The value, for every target without an entry in `valueByTarget`. */
  value: string;
  /**
   * A different value for some targets (the Neon preview branch for preview
   * and development). Hosts with one environment (Render) use `value`.
   */
  valueByTarget?: Partial<Record<EnvTarget, string>>;
  /** Environments this value applies to. */
  targets: EnvTarget[];
  /** Server-only secret. Never allowed in a client-exposed variable. */
  sensitive: boolean;
  /** Provider id that produced this variable. */
  source: string;
  /** Short human description, shown by `vibe-deploy env`. */
  description?: string;
  /** Render as a connection string when previewing. */
  connectionString?: boolean;
  /** Which deployed app receives it. Defaults to the website. */
  app?: 'web' | 'backend' | 'both';
}

export interface EnvIssue {
  level: 'error' | 'warning';
  key: string;
  message: string;
  fix?: string;
}

/** Prefixes that make a variable readable by browser code. */
const CLIENT_EXPOSED_PREFIXES = [
  'NEXT_PUBLIC_',
  'NUXT_PUBLIC_',
  'PUBLIC_',
  'VITE_',
  'VUE_APP_',
  'REACT_APP_',
  'GATSBY_',
  'EXPO_PUBLIC_',
  'NG_APP_',
  'STORYBOOK_',
  'SANITY_STUDIO_',
  'REDWOOD_ENV_',
];

/** The value `spec` has for `target`. */
export function valueFor(spec: EnvVarSpec, target: EnvTarget): string {
  return spec.valueByTarget?.[target] ?? spec.value;
}

/**
 * The spec's targets grouped by value, for hosts that store one value per
 * target (Vercel). One group when there are no per-target values.
 */
export function targetGroups(spec: EnvVarSpec): Array<{ value: string; targets: EnvTarget[] }> {
  const groups: Array<{ value: string; targets: EnvTarget[] }> = [];
  for (const target of spec.targets) {
    const value = valueFor(spec, target);
    const group = groups.find((candidate) => candidate.value === value);
    if (group) group.targets.push(target);
    else groups.push({ value, targets: [target] });
  }
  return groups;
}

export function isClientExposed(key: string): boolean {
  return CLIENT_EXPOSED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Key names that are secrets regardless of who set them. */
const SECRET_KEY_PATTERN =
  /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|SERVICE_ROLE|ACCESS_KEY|API_KEY|APIKEY|CREDENTIAL|DATABASE_URL|CONNECTION_STRING)/i;

export function looksSecret(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/**
 * The kind of credential a VALUE looks like, or null. Catches a secret put
 * under an innocent public name (NEXT_PUBLIC_CONFIG=sk-proj-...): every shape
 * the privacy scanner knows, plus a Supabase service-role JWT.
 */
export function secretValueKind(value: string): string | null {
  // Google browser keys (Maps, Firebase) are public by design and restricted
  // by referrer; the commit scanner still reports them in files.
  const hit = findSecrets(value, []).find((found) => found.kind !== 'Google API key');
  if (hit) return hit.kind;
  for (const token of value.match(/\beyJ[\w-]*\.[\w-]+\.[\w-]*/g) ?? []) {
    try {
      const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as unknown;
      if (payload && typeof payload === 'object' && (payload as { role?: unknown }).role === 'service_role') {
        return 'Supabase service-role key';
      }
    } catch {
      // Not a JWT after all.
    }
  }
  return null;
}

export class EnvManifest {
  private readonly vars = new Map<string, EnvVarSpec>();
  private readonly conflicts: EnvIssue[] = [];

  /**
   * Adds a variable. Later writers win; a conflicting value from a different
   * provider is also reported as a warning by `validate()`, so the overwrite
   * is never silent.
   */
  add(spec: EnvVarSpec): this {
    const existing = this.vars.get(spec.key);
    if (existing && existing.value !== spec.value && existing.source !== spec.source) {
      this.conflicts.push({
        level: 'warning',
        key: spec.key,
        message: `Set by both "${existing.source}" and "${spec.source}" with different values; "${spec.source}" wins.`,
      });
    }
    this.vars.set(spec.key, spec);
    return this;
  }

  addMany(specs: EnvVarSpec[]): this {
    for (const spec of specs) this.add(spec);
    return this;
  }

  has(key: string): boolean {
    return this.vars.has(key);
  }

  get(key: string): EnvVarSpec | undefined {
    return this.vars.get(key);
  }

  keys(): string[] {
    return [...this.vars.keys()].sort();
  }

  entries(): EnvVarSpec[] {
    return this.keys().map((key) => this.vars.get(key) as EnvVarSpec);
  }

  /** Variables that apply to a specific target. */
  forTarget(target: EnvTarget): EnvVarSpec[] {
    return this.entries().filter((spec) => spec.targets.includes(target));
  }

  size(): number {
    return this.vars.size;
  }

  /**
   * Validates the manifest.
   * Errors block the deployment; warnings are printed and the deploy continues.
   */
  validate(required: string[] = []): EnvIssue[] {
    const issues: EnvIssue[] = [...this.conflicts];

    for (const spec of this.entries()) {
      if (!/^[A-Z_][A-Z0-9_]*$/i.test(spec.key)) {
        issues.push({
          level: 'error',
          key: spec.key,
          message: 'Invalid environment variable name.',
          fix: 'Use letters, digits and underscores only.',
        });
      }

      // The critical rule: secrets must never reach the browser bundle.
      if (spec.sensitive && isClientExposed(spec.key)) {
        issues.push({
          level: 'error',
          key: spec.key,
          message:
            'A server-only secret is about to be exposed to the browser. Client-exposed variables are inlined into the JavaScript bundle.',
          fix: `Rename it without a public prefix, or mark it non-sensitive only if the value is genuinely public.`,
        });
      }

      // A public-prefixed key whose NAME looks secret is almost always a
      // mistake, even when the provider marked it non-sensitive.
      if (!spec.sensitive && isClientExposed(spec.key) && looksSecret(spec.key)) {
        const publishable = /PUBLISHABLE/i.test(spec.key);
        if (!publishable) {
          issues.push({
            level: 'error',
            key: spec.key,
            message: 'Client-exposed variable has a secret-looking name.',
            fix: 'Move the value to a server-only variable.',
          });
        }
      }

      // ...and so is a public variable whose VALUE is a credential, whatever
      // its name says.
      const valueKind = !spec.sensitive && isClientExposed(spec.key) ? secretValueKind(spec.value) : null;
      if (valueKind) {
        issues.push({
          level: 'error',
          key: spec.key,
          message: `Client-exposed variable holds what looks like a ${valueKind}. Its value would be inlined into the browser bundle.`,
          fix: 'Move the value to a server-only variable (no public prefix), and rotate it if it was ever deployed.',
        });
      }

      if (spec.value === '') {
        issues.push({
          level: 'warning',
          key: spec.key,
          message: 'Value is empty.',
          fix: 'Check the provider configuration, or remove the variable.',
        });
      }

      if (spec.targets.length === 0) {
        issues.push({
          level: 'warning',
          key: spec.key,
          message: 'No environments selected; the variable will not be pushed.',
        });
      }
    }

    for (const key of required) {
      if (!this.vars.has(key)) {
        issues.push({
          level: 'error',
          key,
          message: 'Required environment variable is missing.',
          fix: `Enable the provider that supplies ${key}, or add it to env.public in vibe.config.ts if it is not a secret.`,
        });
      }
    }

    return issues;
  }

  /** True when validation produced no errors. */
  isValid(required: string[] = []): boolean {
    return this.validate(required).every((issue) => issue.level !== 'error');
  }

  /** Human-readable, fully masked listing. */
  toMaskedLines(): string[] {
    const show = (spec: EnvVarSpec, value: string) =>
      spec.connectionString ? previewConnectionString(value) : spec.sensitive ? previewSecret(value) : mask(value);
    return this.entries().map((spec) => {
      const [first, ...others] = targetGroups(spec);
      if (!first || others.length === 0) return `${spec.key}=${show(spec, spec.value)}`;
      return `${spec.key}=${[first, ...others].map((group) => `${show(spec, group.value)} (${group.targets.join(', ')})`).join('; ')}`;
    });
  }

  /**
   * Renders a real `.env` file. Only called when the user explicitly asks
   * (`vibe-deploy env pull`) and always into a gitignored path.
   */
  toDotEnv(target: EnvTarget, header?: string): string {
    const lines: string[] = [];
    if (header) {
      lines.push(...header.split('\n').map((line) => `# ${line}`));
      lines.push('');
    }

    const bySource = new Map<string, EnvVarSpec[]>();
    for (const spec of this.forTarget(target)) {
      const list = bySource.get(spec.source) ?? [];
      list.push(spec);
      bySource.set(spec.source, list);
    }

    for (const [source, specs] of [...bySource.entries()].sort()) {
      lines.push(`# --- ${source} ---`);
      for (const spec of specs) {
        if (spec.description) lines.push(`# ${spec.description}`);
        lines.push(`${spec.key}=${quoteIfNeeded(valueFor(spec, target))}`);
      }
      lines.push('');
    }

    return `${lines.join('\n').trimEnd()}\n`;
  }

  /** Renders a `.env.example` with placeholder values - safe to commit. */
  toDotEnvExample(): string {
    const lines = [
      '# Environment variables used by this project.',
      '# Real values are provisioned by `vibe-deploy deploy` and stored in Vercel.',
      '# Pull a local development copy with: vibe-deploy env pull',
      '',
    ];

    for (const spec of this.entries()) {
      if (spec.description) lines.push(`# ${spec.description}`);
      lines.push(`${spec.key}=`);
    }

    return `${lines.join('\n').trimEnd()}\n`;
  }
}

function quoteIfNeeded(value: string): string {
  return /[\s"'#]/.test(value) ? JSON.stringify(value) : value;
}

/** Convenience builder for provider modules. */
export function envVar(
  key: string,
  value: string,
  options: Partial<Omit<EnvVarSpec, 'key' | 'value'>> & { source: string },
): EnvVarSpec {
  return {
    key,
    value,
    targets: options.targets ?? ALL_TARGETS,
    sensitive: options.sensitive ?? looksSecret(key),
    source: options.source,
    description: options.description,
    connectionString: options.connectionString,
  };
}
