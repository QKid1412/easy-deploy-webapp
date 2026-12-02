/**
 * Global, non-secret preferences: ~/.vibe-deploy/config.json
 *
 * These are machine-wide defaults offered when initialising a new project.
 * Nothing here is sensitive - secrets live in the credential store.
 */
import { globalConfigPath } from '../core/paths.js';
import { readJson, writeJson } from '../utils/fs.js';

export interface GlobalConfig {
  version: 1;
  /** ISO timestamp of the last completed `vibe-deploy setup`. */
  setupCompletedAt?: string;
  /** CLI version that wrote this file. */
  cliVersion?: string;
  /**
   * How much technical detail the CLI shows. Beginner (the default) hides
   * keys, resource ids, connection strings and raw logs.
   */
  experience?: 'beginner' | 'advanced';
  /** ISO timestamp of the first time the welcome screen was shown. */
  welcomedAt?: string;
  defaults: {
    githubVisibility: 'private' | 'public';
    neonRegion: string;
    stripeEnvironment: 'test' | 'live';
    r2PublicAccess: 'private' | 'public';
    /** Providers connected through setup on this machine. */
    services: string[];
  };
}

const DEFAULTS: GlobalConfig = {
  version: 1,
  defaults: {
    githubVisibility: 'private',
    neonRegion: 'aws-us-east-2',
    stripeEnvironment: 'test',
    r2PublicAccess: 'private',
    services: [],
  },
};

export async function readGlobalConfig(): Promise<GlobalConfig> {
  const stored = await readJson<Partial<GlobalConfig>>(globalConfigPath());
  if (!stored) return structuredClone(DEFAULTS);

  return {
    version: 1,
    setupCompletedAt: stored.setupCompletedAt,
    cliVersion: stored.cliVersion,
    experience: stored.experience,
    welcomedAt: stored.welcomedAt,
    defaults: { ...DEFAULTS.defaults, ...(stored.defaults ?? {}) },
  };
}

export async function writeGlobalConfig(config: GlobalConfig): Promise<void> {
  await writeJson(globalConfigPath(), config);
}

export async function updateGlobalConfig(
  mutate: (config: GlobalConfig) => GlobalConfig | void,
): Promise<GlobalConfig> {
  const current = await readGlobalConfig();
  const next = mutate(current) ?? current;
  await writeGlobalConfig(next);
  return next;
}

/** True when `vibe-deploy setup` has been completed at least once. */
export async function isSetupComplete(): Promise<boolean> {
  const config = await readGlobalConfig();
  return Boolean(config.setupCompletedAt);
}
