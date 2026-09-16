/**
 * Provider registry.
 *
 * Adding a provider means implementing `Provider` and appending it here -
 * the setup UI, doctor, status, dry-run and deployment engine all iterate this
 * list, so nothing else needs to change.
 */
import type { VibeConfig } from '../config/schema.js';
import type { ProviderId } from '../credentials/types.js';
import { githubProvider } from './github/index.js';
import { vercelProvider } from './vercel/index.js';
import { neonProvider } from './neon/index.js';
import { stripeProvider } from './stripe/index.js';
import { cloudflareR2Provider } from './cloudflare-r2/index.js';
import { resendProvider } from './resend/index.js';
import type { Provider } from './types.js';

/**
 * Deployment order. Dependencies flow downwards:
 *   GitHub  - the repository must exist before Vercel can link to it
 *   Vercel  - resolves the production URL that Stripe webhooks need
 *   Neon    - DATABASE_URL must exist before migrations run
 *   Stripe  - needs the URL from Vercel
 *   R2      - independent
 *   Resend  - independent
 */
const ORDERED: Provider[] = [
  githubProvider,
  vercelProvider,
  neonProvider,
  stripeProvider,
  cloudflareR2Provider,
  resendProvider,
];

const BY_ID = new Map<ProviderId, Provider>(ORDERED.map((provider) => [provider.id, provider]));

/** All registered providers, in deployment order. */
export function allProviders(): Provider[] {
  return [...ORDERED];
}

export function getProvider(id: ProviderId): Provider {
  const provider = BY_ID.get(id);
  if (!provider) throw new Error(`Unknown provider: ${id}`);
  return provider;
}

export function hasProvider(id: string): id is ProviderId {
  return BY_ID.has(id as ProviderId);
}

/** Providers enabled by a project's configuration, in deployment order. */
export function enabledProviders(config: VibeConfig): Provider[] {
  return ORDERED.filter((provider) => provider.isEnabled(config));
}

/** Maps a service selection to the provider ids it implies. */
export function providersForServices(config: VibeConfig): ProviderId[] {
  return enabledProviders(config).map((provider) => provider.id);
}

export { githubProvider, vercelProvider, neonProvider, stripeProvider, cloudflareR2Provider, resendProvider };
