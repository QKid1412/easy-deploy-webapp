/**
 * Project secrets: values a project needs that no integrated provider can
 * supply - an auth provider's secret key, an AI API key, an admin password.
 *
 * `vibe.config.ts` lists only their NAMES (see `secrets` in the schema). The
 * values are entered once per machine (`vibe-deploy secrets set KEY`) and kept
 * in the same OS keychain as provider credentials, under one entry per project.
 * They are never written to the project directory, and every value read is
 * registered with the masker so it cannot be printed.
 */
import { registerSecret } from '../utils/mask.js';
import { slugify } from '../utils/slug.js';
import { getBackend } from './store.js';

type SecretMap = Record<string, string>;

function storeKey(projectName: string): string {
  return `project:${slugify(projectName)}`;
}

async function readAll(projectName: string): Promise<SecretMap> {
  const backend = await getBackend();
  const raw = await backend.get(storeKey(projectName));
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const values: SecretMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') {
        registerSecret(value);
        values[key] = value;
      }
    }
    return values;
  } catch {
    return {};
  }
}

async function writeAll(projectName: string, values: SecretMap): Promise<void> {
  const backend = await getBackend();
  if (Object.keys(values).length === 0) {
    await backend.delete(storeKey(projectName));
    return;
  }
  await backend.set(storeKey(projectName), JSON.stringify(values));
}

/** Every stored secret value for a project, keyed by variable name. */
export async function getProjectSecrets(projectName: string): Promise<SecretMap> {
  return readAll(projectName);
}

/** Names of the secrets stored for a project (values stay in the keychain). */
export async function listProjectSecretKeys(projectName: string): Promise<string[]> {
  return Object.keys(await readAll(projectName)).sort();
}

export async function setProjectSecret(projectName: string, key: string, value: string): Promise<void> {
  if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`Invalid variable name: ${key}`);
  if (!value) throw new Error(`${key} cannot be empty`);
  registerSecret(value);
  const values = await readAll(projectName);
  values[key] = value;
  await writeAll(projectName, values);
}

export async function removeProjectSecret(projectName: string, key: string): Promise<boolean> {
  const values = await readAll(projectName);
  if (!(key in values)) return false;
  delete values[key];
  await writeAll(projectName, values);
  return true;
}
