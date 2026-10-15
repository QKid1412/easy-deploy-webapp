/**
 * Beginner / Advanced mode.
 *
 * Beginner mode (the default) is written for someone who has never deployed
 * anything: it hides API keys, resource ids, connection strings, webhook ids,
 * provider jargon and raw logs. Advanced mode shows all of it.
 *
 * Precedence, highest first:
 *   1. --advanced / --beginner on the command line
 *   2. VIBE_DEPLOY_MODE=advanced|beginner
 *   3. the saved preference in ~/.vibe-deploy/config.json
 *   4. beginner
 */
import { readGlobalConfig, updateGlobalConfig } from '../config/global.js';

export type ExperienceMode = 'beginner' | 'advanced';

let override: ExperienceMode | null = null;
let resolved: ExperienceMode = 'beginner';

/** Applies a command-line override. Pass null to clear it. */
export function setModeOverride(mode: ExperienceMode | null): void {
  override = mode;
  if (mode) resolved = mode;
}

function fromEnv(): ExperienceMode | null {
  const value = process.env.VIBE_DEPLOY_MODE?.toLowerCase();
  return value === 'advanced' || value === 'beginner' ? value : null;
}

/**
 * Resolves the effective mode from flags, environment and saved preference.
 * Called once at start-up; `getMode()` is synchronous afterwards.
 */
export async function loadMode(): Promise<ExperienceMode> {
  if (override) {
    resolved = override;
    return resolved;
  }
  const env = fromEnv();
  if (env) {
    resolved = env;
    return resolved;
  }
  const config = await readGlobalConfig();
  resolved = config.experience ?? 'beginner';
  return resolved;
}

export function getMode(): ExperienceMode {
  return override ?? resolved;
}

export function isAdvanced(): boolean {
  return getMode() === 'advanced';
}

export function isBeginner(): boolean {
  return getMode() === 'beginner';
}

/** Saves the preference for future runs and applies it to this one. */
export async function saveMode(mode: ExperienceMode): Promise<void> {
  await updateGlobalConfig((config) => {
    config.experience = mode;
    return config;
  });
  override = null;
  resolved = mode;
}

/** Test helper: forget every override and fall back to beginner. */
export function resetMode(): void {
  override = null;
  resolved = 'beginner';
}
