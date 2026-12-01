/**
 * Shared test helpers.
 *
 * Tests must never touch the developer's real credentials or the real OS
 * keychain: tests/setup.ts points VIBE_DEPLOY_HOME at a temp folder for every
 * test file, and `useIsolatedStore()` swaps in the in-memory backend.
 */
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryBackend, setBackend } from '../src/credentials/store.js';
import { clearCredentialCache } from '../src/credentials/manager.js';
import { clearSecretRegistry } from '../src/utils/mask.js';
import type { DeploymentContext } from '../src/providers/types.js';
import type { VibeConfig } from '../src/config/schema.js';
import type { ProjectState } from '../src/deployment/state.js';
import { parseConfig } from '../src/config/schema.js';

/** Creates a throwaway directory; the caller removes it. */
export async function makeTempDir(prefix = 'vibe-deploy-test-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** Points the credential store at an isolated in-memory backend. */
export function useIsolatedStore(): InMemoryBackend {
  const backend = new InMemoryBackend();
  setBackend(backend);
  clearCredentialCache();
  clearSecretRegistry();
  return backend;
}

export function restoreStore(): void {
  setBackend(null);
  clearCredentialCache();
  clearSecretRegistry();
}

/** Writes a file inside a project directory, creating parent folders. */
export async function writeProjectFile(
  root: string,
  relativePath: string,
  contents: string,
): Promise<string> {
  const target = join(root, relativePath);
  const parent = target.slice(0, Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\')));
  await mkdir(parent, { recursive: true });
  await writeFile(target, contents, 'utf8');
  return target;
}

/** Builds a valid config from a partial override. */
export function makeConfig(overrides: Record<string, unknown> = {}): VibeConfig {
  const parsed = parseConfig({
    projectName: 'test-app',
    deployment: { provider: 'vercel' },
    services: {
      github: true,
      database: 'neon',
      orm: 'drizzle',
      payments: 'stripe',
      storage: 'r2',
      email: 'resend',
    },
    github: { repository: 'acme/test-app', visibility: 'private' },
    database: { neon: { region: 'aws-us-east-2' } },
    payments: { stripe: { environment: 'test' } },
    storage: { r2: { bucket: 'test-app-files' } },
    email: { resend: { fromEmail: 'hello@example.com' } },
    ...overrides,
  });

  if (!parsed.success || !parsed.config) {
    throw new Error(`Test config is invalid: ${JSON.stringify(parsed.issues)}`);
  }
  return parsed.config;
}

/** Builds a deployment context suitable for read-only planning tests. */
export function makeContext(
  projectRoot: string,
  config: VibeConfig,
  state: ProjectState = { version: 1 },
): DeploymentContext {
  const context: DeploymentContext = {
    projectRoot,
    config,
    state,
    target: 'production',
    dryRun: true,
    assumeYes: true,
    force: false,
    environment: new Map<string, string>(),
    async saveState(mutate) {
      mutate(context.state);
    },
  };
  return context;
}
