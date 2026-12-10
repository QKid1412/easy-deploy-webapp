/**
 * Checks of a configured backend against its code, shared by the dry-run plan
 * and the guided Final Check. They catch what makes a first deploy fail or
 * run unsafely even though vibe-deploy itself succeeded:
 *
 *   - a database library without a PostgreSQL driver in the build;
 *   - a SQLAlchemy app whose connection string names no (or the wrong) driver;
 *   - settings the backend cannot run without that nothing supplies;
 *   - the website and backend not told each other's address.
 *
 * Read-only.
 */
import { join } from 'node:path';
import type { VibeConfig } from '../config/schema.js';
import { detectIn } from '../detection/backend.js';
import { suppliedAutomatically } from '../detection/requirements.js';
import {
  DRIVER_TO_ADD,
  needsPostgresDriver,
  packagesInstalledBy,
  postgresDrivers,
  pythonSources,
  requiredSettings,
  sqlalchemyUrlScheme,
  usesAsyncEngine,
} from '../detection/python.js';
import { looksLikeBackendUrl, looksLikeWebOrigin, websiteEnvNames } from '../detection/wiring.js';

export interface SettingWarning {
  /** The variable concerned. */
  key: string;
  /** What is wrong and the exact fix. */
  message: string;
}

/** Names the configuration itself supplies: secrets, env.public, env.backend, Neon's variables. */
export function configuredNames(config: VibeConfig): Set<string> {
  const names = new Set<string>([
    ...config.secrets.map((secret) => secret.key),
    ...Object.keys(config.env?.public ?? {}),
    ...Object.keys(config.env?.backend ?? {}),
  ]);
  if (config.services.database === 'neon') {
    const variables = config.database?.neon.variables ?? { pooled: 'DATABASE_URL', direct: 'DATABASE_URL_UNPOOLED' };
    names.add(variables.pooled);
    names.add(variables.direct);
  }
  return names;
}

/** The Python code behind the configured backend, or null (no backend, or not Python). */
async function pythonBackend(projectRoot: string, config: VibeConfig) {
  const render = config.backend?.render;
  if (!render) return null;
  const backend = await detectIn(projectRoot, render.rootDirectory);
  if (!backend || (!backend.manifest && backend.pythonPackages.length === 0 && !backend.settings)) return null;
  return { render, backend, dir: join(projectRoot, render.rootDirectory) };
}

/** A missing PostgreSQL driver, or a SQLAlchemy URL scheme to set. */
export async function backendDatabaseWarnings(projectRoot: string, config: VibeConfig): Promise<string[]> {
  if (config.services.database !== 'neon' || (config.database?.neon.app ?? 'web') === 'web') return [];
  const found = await pythonBackend(projectRoot, config);
  if (!found) return [];
  const { render, backend, dir } = found;
  const warnings: string[] = [];

  let packages = backend.pythonPackages;
  let drivers = backend.postgresDrivers ?? postgresDrivers(packages);
  if (render.runtime === 'python' && render.buildCommand) {
    const installed = await packagesInstalledBy(dir, render.buildCommand);
    if (installed) {
      drivers = postgresDrivers(installed);
      packages = [...new Set([...backend.pythonPackages, ...installed])];
      if (drivers.length === 0 && needsPostgresDriver(packages)) {
        warnings.push(
          backend.requirementsFile && backend.buildCommand
            ? `The backend build installs no PostgreSQL driver, so the app will crash when it connects to Neon. ${backend.requirementsFile} has one: set backend.render.buildCommand to "${backend.buildCommand}".`
            : `The backend build installs no PostgreSQL driver, so the app will crash when it connects to Neon. Add "${DRIVER_TO_ADD}" to ${backend.manifest ?? 'requirements.txt'}.`,
        );
        // The scheme to set once the suggested build installs that driver.
        drivers = backend.postgresDrivers ?? [];
      }
    }
  }

  if (!config.database?.neon.urlScheme) {
    const choice = sqlalchemyUrlScheme(packages, drivers, usesAsyncEngine(await pythonSources(dir)));
    if (choice.scheme) {
      warnings.push(
        `database.neon.urlScheme is not set, so SQLAlchemy may load a PostgreSQL driver the backend does not install. Set urlScheme: "${choice.scheme}" under database.neon in vibe.config.ts.`,
      );
    } else if (choice.note) {
      warnings.push(choice.note);
    }
  }
  return warnings;
}

/**
 * Settings the backend reads that nothing supplies: required ones (no
 * default, or a secret with a default in the code), and the website <->
 * backend addresses.
 */
export async function backendSettingsWarnings(projectRoot: string, config: VibeConfig): Promise<SettingWarning[]> {
  const warnings: SettingWarning[] = [];
  const supplied = configuredNames(config);
  const found = await pythonBackend(projectRoot, config);

  if (found) {
    const { backend, render } = found;
    const where = (file: string) => (render.rootDirectory ? `${render.rootDirectory}/${file}` : file);
    const required = requiredSettings(backend.settings ?? [], backend.envReads ?? [], (name) => supplied.has(name) || suppliedAutomatically(name));
    for (const setting of required) {
      const why =
        setting.reason === 'insecure-default'
          ? `the backend's default (${where(setting.where)}) is a placeholder written in the code`
          : `the backend does not start without it (${where(setting.where)})`;
      warnings.push({
        key: setting.key,
        message: `${setting.key} is not set: ${why}. Add { key: "${setting.key}", app: "backend" } to secrets in vibe.config.ts, then run: vibe-deploy secrets set ${setting.key}`,
      });
    }

    if (config.deployment.provider === 'vercel') {
      const names = new Set([...(backend.settings ?? []).map((setting) => setting.env), ...(backend.envReads ?? []).map((read) => read.name), ...(backend.envTemplate ?? [])]);
      for (const name of [...names].filter((candidate) => looksLikeWebOrigin(candidate) && !supplied.has(candidate)).sort()) {
        const json = backend.settings?.find((setting) => setting.env === name)?.json;
        warnings.push({
          key: name,
          message: `The backend reads ${name}, which nothing sets, so browsers on the website may be refused. Add it to env.backend in vibe.config.ts: ${name}: '${json ? '["{{web.url}}"]' : '{{web.url}}'}'`,
        });
      }
    }
  }

  if (config.backend && config.deployment.provider === 'vercel') {
    const webDir = join(projectRoot, config.deployment.rootDirectory ?? '');
    for (const name of (await websiteEnvNames(webDir)).filter((candidate) => looksLikeBackendUrl(candidate) && !supplied.has(candidate))) {
      warnings.push({
        key: name,
        message: `The website reads ${name}, which nothing sets, so it cannot find the backend. Add it to env.public in vibe.config.ts: ${name}: "{{backend.url}}"`,
      });
    }
  }
  return warnings;
}
