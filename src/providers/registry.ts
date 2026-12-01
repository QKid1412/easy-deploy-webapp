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
import { renderProvider } from './render/index.js';
import type { DeploymentContext, Provider } from './types.js';
import type { EnvVarSpec } from '../environment/manifest.js';

/**
 * Deployment order. Dependencies flow downwards:
 *   GitHub  - the repository must exist before Vercel can link to it
 *   Vercel  - resolves the production URL that Stripe webhooks need
 *   Render  - adopts the backend service and resolves its URL (created later, with its env)
 *   Neon    - DATABASE_URL must exist before migrations run
 *   Stripe  - needs the URL from Vercel
 *   R2      - independent
 *   Resend  - independent
 */
const ORDERED: Provider[] = [
  githubProvider,
  vercelProvider,
  renderProvider,
  neonProvider,
  stripeProvider,
  cloudflareR2Provider,
  resendProvider,
];

const BY_ID = new Map<ProviderId, Provider>(ORDERED.map((provider) => [provider.id, provider]));

/**
 * The hosting provider also builds and deploys the app, and receives the
 * environment variables every other provider contributes.
 */
export interface HostingProvider extends Provider {
  pushEnvironment(
    context: DeploymentContext,
    specs: EnvVarSpec[],
  ): Promise<{ pushed: number; unchanged: number }>;
  deploy(context: DeploymentContext): Promise<{ url: string; deploymentId?: string; inspectorUrl?: string }>;
}

let override: Provider[] | null = null;

/**
 * Replaces the registered providers. Tests use this to run the real engine
 * and wizards against fakes - the same idea as `setBackend()` for secrets.
 */
export function useProviders(providers: Provider[] | null): void {
  override = providers;
}

function current(): Provider[] {
  return override ?? ORDERED;
}

/** All registered providers, in deployment order. */
export function allProviders(): Provider[] {
  return [...current()];
}

export function getProvider(id: ProviderId): Provider {
  const provider = override ? override.find((candidate) => candidate.id === id) : BY_ID.get(id);
  if (!provider) throw new Error(`Unknown provider: ${id}`);
  return provider;
}

export function hasProvider(id: string): id is ProviderId {
  return current().some((provider) => provider.id === id);
}

/** The provider that hosts the website (Vercel), or null when the project has none. */
export function webHost(config: VibeConfig): HostingProvider | null {
  return config.deployment.provider === 'vercel' ? (getProvider('vercel') as HostingProvider) : null;
}

/** The provider that hosts the backend service (Render), or null. */
export function backendHost(config: VibeConfig): HostingProvider | null {
  return config.backend ? (getProvider('render') as HostingProvider) : null;
}

/** Providers enabled by a project's configuration, in deployment order. */
export function enabledProviders(config: VibeConfig): Provider[] {
  return current().filter((provider) => provider.isEnabled(config));
}

/** Maps a service selection to the provider ids it implies. */
export function providersForServices(config: VibeConfig): ProviderId[] {
  return enabledProviders(config).map((provider) => provider.id);
}

export { githubProvider, vercelProvider, renderProvider, neonProvider, stripeProvider, cloudflareR2Provider, resendProvider };
