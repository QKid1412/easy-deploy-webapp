/**
 * Stripe API access via the official SDK.
 *
 * Test and live credentials are stored under separate keys and are never
 * mixed: the environment selected for a project decides which key is loaded,
 * and a key whose prefix disagrees with the selected environment is rejected
 * before any call is made.
 */
import Stripe from 'stripe';
import { AuthError, VibeError } from '../../utils/errors.js';
import { registerSecret } from '../../utils/mask.js';
import { run, runCapture, hasCommand } from '../../utils/exec.js';
import { requireCredentials } from '../../credentials/manager.js';
import type { StripeCredentials } from '../../credentials/types.js';

export type StripeEnvironment = 'test' | 'live';

export const STRIPE_API_KEYS_URL = 'https://dashboard.stripe.com/apikeys';

/** Metadata key used to find products/prices we created on a previous run. */
export const VIBE_KEY_METADATA = 'vibe_deploy_key';

export function createStripe(secretKey: string): Stripe {
  registerSecret(secretKey);
  return new Stripe(secretKey, {
    // Pinning nothing keeps the SDK on the version it was built against, which
    // is what the official SDK recommends for application code.
    maxNetworkRetries: 2,
    timeout: 30_000,
    appInfo: { name: 'vibe-deploy', url: 'https://github.com/vibe-deploy' },
  });
}

/** Detects which environment a secret key belongs to. */
export function environmentOfKey(secretKey: string): StripeEnvironment | null {
  if (/^(sk|rk)_live_/.test(secretKey)) return 'live';
  if (/^(sk|rk)_test_/.test(secretKey)) return 'test';
  return null;
}

/** Rejects a key that does not match the selected environment. */
export function assertKeyEnvironment(secretKey: string, expected: StripeEnvironment): void {
  const actual = environmentOfKey(secretKey);

  if (actual === null) {
    throw new VibeError('That does not look like a Stripe secret key', {
      provider: 'stripe',
      reason: 'Stripe secret keys start with sk_test_ or sk_live_ (or rk_ for restricted keys).',
      fix: [`Copy the secret key from ${STRIPE_API_KEYS_URL}`],
    });
  }

  if (actual !== expected) {
    throw new VibeError(`That is a ${actual} key, but ${expected} mode was selected`, {
      provider: 'stripe',
      reason: 'Mixing test and live credentials is the fastest way to charge a real card by accident.',
      fix: [
        `Switch the Stripe dashboard to ${expected} mode and copy the key again.`,
        'Test keys start with sk_test_; live keys start with sk_live_.',
      ],
    });
  }
}

/** Validates a publishable key against the same environment. */
export function assertPublishableKey(key: string, expected: StripeEnvironment): void {
  if (!key) return;
  if (!/^pk_(test|live)_/.test(key)) {
    throw new VibeError('That does not look like a Stripe publishable key', {
      provider: 'stripe',
      fix: ['Publishable keys start with pk_test_ or pk_live_.'],
    });
  }
  const actual = key.startsWith('pk_live_') ? 'live' : 'test';
  if (actual !== expected) {
    throw new VibeError(`That is a ${actual} publishable key, but ${expected} mode was selected`, {
      provider: 'stripe',
      fix: [`Copy the ${expected}-mode publishable key from ${STRIPE_API_KEYS_URL}`],
    });
  }
}

export interface StripeAccountInfo {
  id: string;
  name: string;
  chargesEnabled: boolean;
  livemode: boolean;
}

/** Verifies a key by reading the account behind it. */
export async function fetchAccount(secretKey: string): Promise<StripeAccountInfo> {
  const stripe = createStripe(secretKey);

  try {
    const account = await stripe.accounts.retrieve();
    return {
      id: account.id,
      name:
        account.settings?.dashboard?.display_name ??
        account.business_profile?.name ??
        account.email ??
        account.id,
      chargesEnabled: account.charges_enabled ?? false,
      livemode: environmentOfKey(secretKey) === 'live',
    };
  } catch (cause) {
    const error = cause as { type?: string; message?: string; statusCode?: number };
    if (error.type === 'StripeAuthenticationError' || error.statusCode === 401) {
      throw new AuthError('Stripe', 'The secret key was rejected (401 Unauthorized).', {
        fix: [
          `Copy a fresh secret key from ${STRIPE_API_KEYS_URL}`,
          'Make sure the dashboard is in the same mode (test/live) you selected here.',
        ],
        cause,
      });
    }
    throw new VibeError('Could not reach the Stripe API', {
      provider: 'stripe',
      reason: error.message ?? String(cause),
      fix: ['Check your network connection and try again.'],
      cause,
    });
  }
}

/**
 * Best-effort read of the key the Stripe CLI is already using.
 * `stripe config --list` is a documented command; when its output changes
 * shape we simply return null and ask the user for a key instead.
 */
export async function readStripeCliKey(
  environment: StripeEnvironment,
): Promise<string | null> {
  if (!(await hasCommand('stripe'))) return null;

  const output = await runCapture('stripe', ['config', '--list'], { timeout: 20_000 });
  if (!output) return null;

  const field = environment === 'live' ? 'live_mode_api_key' : 'test_mode_api_key';
  const match = output.match(new RegExp(`${field}\\s*=\\s*['"]?([A-Za-z0-9_]+)['"]?`));
  if (!match) return null;

  registerSecret(match[1]);
  return match[1];
}

/** Runs the interactive `stripe login` flow. */
export async function runStripeLogin(): Promise<boolean> {
  const result = await run('stripe', ['login'], { stdio: 'inherit', timeout: 10 * 60 * 1000 });
  return result.ok;
}

/** Picks the credentials for an environment, failing clearly when absent. */
export function environmentCredentials(
  credentials: StripeCredentials,
  environment: StripeEnvironment,
): { secretKey: string; publishableKey?: string } {
  const record = credentials[environment];
  if (!record?.secretKey) {
    throw new AuthError('Stripe', `No ${environment}-mode credentials are configured.`, {
      fix: [
        'Run: vibe-deploy setup',
        `Select Stripe and configure the ${environment} environment.`,
      ],
    });
  }
  registerSecret(record.secretKey);
  return record;
}

/** Builds a Stripe client for the environment a project uses. */
export async function stripeClient(
  environment: StripeEnvironment,
): Promise<{ stripe: Stripe; credentials: StripeCredentials; publishableKey?: string }> {
  const credentials = await requireCredentials('stripe');
  const record = environmentCredentials(credentials, environment);
  assertKeyEnvironment(record.secretKey, environment);

  return {
    stripe: createStripe(record.secretKey),
    credentials,
    publishableKey: record.publishableKey,
  };
}
