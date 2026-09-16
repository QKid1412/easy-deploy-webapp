/**
 * Filesystem locations used by the toolkit.
 *
 * Global (per machine, per user):
 *   ~/.vibe-deploy/config.json            non-secret global preferences
 *   ~/.vibe-deploy/credentials.index.json non-secret index of stored providers
 *   ~/.vibe-deploy/credentials.enc        encrypted fallback store (only when
 *                                         no OS keychain is available)
 *
 * Per project:
 *   ./vibe.config.ts                      what the project uses (no secrets)
 *   ./.vibe-deploy/state.json             resource ids for idempotent re-runs
 *
 * `VIBE_DEPLOY_HOME` overrides the global directory - used by the test suite so
 * tests never touch the developer's real credentials.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const GLOBAL_DIR_NAME = '.vibe-deploy';
export const PROJECT_DIR_NAME = '.vibe-deploy';
export const CONFIG_FILE_NAMES = [
  'vibe.config.ts',
  'vibe.config.mts',
  'vibe.config.js',
  'vibe.config.mjs',
  'vibe.config.json',
] as const;

/** Root of the per-user global directory. */
export function globalDir(): string {
  const override = process.env.VIBE_DEPLOY_HOME;
  return override ? resolve(override) : join(homedir(), GLOBAL_DIR_NAME);
}

export function globalConfigPath(): string {
  return join(globalDir(), 'config.json');
}

export function credentialIndexPath(): string {
  return join(globalDir(), 'credentials.index.json');
}

export function encryptedStorePath(): string {
  return join(globalDir(), 'credentials.enc');
}

export function machineKeyPath(): string {
  return join(globalDir(), 'machine.key');
}

/** Per-project state directory (gitignored). */
export function projectStateDir(projectRoot: string): string {
  return join(projectRoot, PROJECT_DIR_NAME);
}

export function projectStatePath(projectRoot: string): string {
  return join(projectStateDir(projectRoot), 'state.json');
}

export function deploymentLogPath(projectRoot: string): string {
  return join(projectStateDir(projectRoot), 'last-deploy.log');
}
