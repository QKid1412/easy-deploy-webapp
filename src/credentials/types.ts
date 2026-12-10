/**
 * Credential record shapes.
 *
 * One record per provider, stored as a single JSON blob in the OS keychain
 * (or the encrypted fallback store). Records hold BOTH the secrets and the
 * account-level preferences that belong to the credential (team, org, region),
 * because those are only meaningful together with the token they came from.
 *
 * Nothing here is ever written to the project directory.
 */

export type ProviderId =
  | 'github'
  | 'vercel'
  | 'neon'
  | 'stripe'
  | 'cloudflare-r2'
  | 'resend'
  | 'render';

export const PROVIDER_IDS: ProviderId[] = [
  'github',
  'vercel',
  'neon',
  'stripe',
  'cloudflare-r2',
  'resend',
  'render',
];

export interface GitHubCredentials {
  /** 'cli' delegates authentication to the `gh` CLI; 'token' uses a PAT. */
  method: 'cli' | 'token';
  token?: string;
  login?: string;
  defaultVisibility: 'private' | 'public';
}

export interface VercelCredentials {
  method: 'cli' | 'token';
  token?: string;
  /** null = personal account scope. */
  teamId?: string | null;
  teamSlug?: string | null;
  username?: string;
}

export interface NeonCredentials {
  method: 'cli' | 'apiKey';
  apiKey?: string;
  /** null = personal account scope. */
  orgId?: string | null;
  orgName?: string;
  defaultRegion: string;
}

export interface StripeEnvironmentCredentials {
  secretKey: string;
  publishableKey?: string;
}

export interface StripeCredentials {
  /** Environment used when a project does not pin one. */
  defaultEnvironment: 'test' | 'live';
  test?: StripeEnvironmentCredentials;
  live?: StripeEnvironmentCredentials;
  accountId?: string;
  accountName?: string;
  /**
   * Webhook signing secrets, keyed by `<projectName>:<environment>`.
   *
   * Stripe returns an endpoint's signing secret exactly once, at creation
   * time, and there is no API to read it back. Keeping it here - in the OS
   * keychain, never in the project - is what lets a repeated deploy reuse the
   * existing endpoint instead of recreating it.
   */
  webhookSecrets?: Record<string, string>;
  /** The endpoint each secret belongs to, same keys: a secret is only reused for its own endpoint. */
  webhookEndpointIds?: Record<string, string>;
}

export interface CloudflareR2Credentials {
  accountId: string;
  /** S3-compatible keys - required for bucket and object operations. */
  accessKeyId: string;
  secretAccessKey: string;
  /** Optional Cloudflare API token, used for managed public dev URLs. */
  apiToken?: string;
  /** Base public URL when the bucket is served from a custom domain. */
  publicUrlBase?: string;
  defaultPublicAccess: 'private' | 'public';
}

export interface ResendCredentials {
  apiKey: string;
  fromEmail: string;
}

export interface RenderCredentials {
  apiKey: string;
  /** Workspace the services are created in ('tea-…' or a user owner id). */
  ownerId: string;
  ownerName?: string;
}

export interface CredentialMap {
  github: GitHubCredentials;
  vercel: VercelCredentials;
  neon: NeonCredentials;
  stripe: StripeCredentials;
  'cloudflare-r2': CloudflareR2Credentials;
  resend: ResendCredentials;
  render: RenderCredentials;
}

/** Non-secret metadata mirrored into ~/.vibe-deploy/credentials.index.json. */
export interface CredentialIndexEntry {
  provider: ProviderId;
  /** Backend that holds the secret, for display only. */
  backend: string;
  /** ISO timestamp of the last successful write. */
  updatedAt: string;
  /** Display-only account hint, e.g. a GitHub login or Stripe account name. */
  account?: string;
  /** Extra non-secret flags, e.g. which Stripe environments are configured. */
  details?: Record<string, string>;
}

export interface CredentialIndex {
  version: 1;
  entries: Partial<Record<ProviderId, CredentialIndexEntry>>;
}

/**
 * A secret storage backend. Implementations must never log values and must
 * tolerate the underlying tool being absent (`isAvailable()` returns false).
 */
export interface SecretStoreBackend {
  /** Stable identifier, e.g. 'macos-keychain'. */
  readonly id: string;
  /** Human label shown by `vibe-deploy credentials`. */
  readonly label: string;
  /** Where the secret physically lives, described without revealing it. */
  readonly location: string;
  /** True when `set` and `delete` always fail (the CI bundle). */
  readonly readOnly?: boolean;
  isAvailable(): Promise<boolean>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}
