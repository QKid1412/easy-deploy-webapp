/**
 * `vibe-deploy env` - inspect and materialise environment variables.
 *
 * Subcommands:
 *   env              list the manifest with every value masked
 *   env pull         write a real .env.local for local development
 *   env example      write a committable .env.example
 *   env push         push the manifest to the app's host without deploying
 *
 * `--app web|backend` picks which deployed app's settings to use (default: the
 * website, or the backend when there is none). The manifest is built by the
 * same code as a deploy, so secrets, per-app routing and placeholders match.
 *
 * `env pull` is the only command in the toolkit that writes real secrets into
 * the project directory, and it refuses to do so unless git ignores the target
 * file, git does not already track it, and it is not a symbolic link.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { logger, colors } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { requireConfig } from '../../config/load.js';
import { ensureGitignore } from '../../config/generate.js';
import type { VibeConfig } from '../../config/schema.js';
import { buildManifest as buildAppManifest, projectSecretSpecs } from '../../deployment/engine.js';
import { marketingEnvSpecs } from '../../marketing/integrations.js';
import { readState, updateState, type ProjectState } from '../../deployment/state.js';
import type { EnvManifest, EnvTarget, EnvVarSpec } from '../../environment/manifest.js';
import { backendHost, enabledProviders, webHost } from '../../providers/registry.js';
import type { DeploymentContext } from '../../providers/types.js';
import { pathExists, readText, writeSecureText } from '../../utils/fs.js';
import { errorMessage } from '../../utils/errors.js';
import { run } from '../../utils/exec.js';

export type EnvAction = 'list' | 'pull' | 'example' | 'push';

export type EnvApp = 'web' | 'backend';

export interface EnvOptions {
  cwd: string;
  action: EnvAction;
  target?: EnvTarget;
  /** Which deployed app; defaults to the website, or the backend without one. */
  app?: EnvApp;
  json?: boolean;
  yes?: boolean;
}

function defaultApp(config: VibeConfig): EnvApp {
  return config.deployment.provider === 'none' ? 'backend' : 'web';
}

/**
 * Builds the manifest from already-provisioned state.
 * Read-only: no resource is created, so this is safe to run any time.
 */
async function buildManifest(
  cwd: string,
  requested: EnvApp | undefined,
  { strictSecrets }: { strictSecrets: boolean },
): Promise<{ manifest: EnvManifest; warnings: string[]; app: EnvApp }> {
  const { config } = await requireConfig(cwd);
  const state = await readState(cwd);
  const warnings: string[] = [];
  const app = requested ?? defaultApp(config);

  const context: DeploymentContext = {
    projectRoot: cwd,
    config,
    state,
    target: 'production',
    dryRun: true,
    assumeYes: true,
    force: false,
    deploymentUrl: state.vercel?.productionUrl,
    backendUrl: state.render?.url,
    environment: new Map(),
    async saveState(mutate: (state: ProjectState) => void) {
      mutate(state);
    },
  };

  const contributed: EnvVarSpec[] = [];
  for (const provider of enabledProviders(config)) {
    try {
      contributed.push(...(await provider.configureEnvironment(context)));
    } catch (error) {
      warnings.push(`${provider.title}: ${errorMessage(error)}`);
    }
  }
  contributed.push(...(await marketingEnvSpecs(cwd, config)));

  // list/example show names only, so an unset secret is a warning there;
  // pull/push need the value and stop.
  let secrets: EnvVarSpec[] = [];
  try {
    secrets = await projectSecretSpecs(config);
  } catch (error) {
    if (strictSecrets) throw error;
    warnings.push(errorMessage(error));
  }

  const plain = app === 'web' ? (config.env?.public ?? {}) : (config.env?.backend ?? {});
  const manifest = buildAppManifest(app, contributed, secrets, plain, context, {
    web: state.vercel?.productionUrl,
    backend: state.render?.url,
  });
  return { manifest, warnings, app };
}

export async function envCommand(options: EnvOptions): Promise<number> {
  switch (options.action) {
    case 'example':
      return writeExample(options);
    case 'pull':
      return pullEnv(options);
    case 'push':
      return pushEnv(options);
    default:
      return listEnv(options);
  }
}

// ---------------------------------------------------------------------------

async function listEnv(options: EnvOptions): Promise<number> {
  const { manifest, warnings, app } = await buildManifest(options.cwd, options.app, { strictSecrets: false });

  if (options.json) {
    logger.json({
      app,
      variables: manifest.entries().map((spec) => ({
        key: spec.key,
        source: spec.source,
        sensitive: spec.sensitive,
        targets: spec.targets,
        // Values are intentionally omitted - use `env pull` to materialise them.
      })),
      warnings,
    });
    return 0;
  }

  logger.heading(`Environment Variables (${app === 'web' ? 'website' : 'backend'})`);

  if (manifest.size() === 0) {
    logger.skipped('No variables yet - run `vibe-deploy deploy` to provision your services.');
    return 0;
  }

  let currentSource = '';
  for (const spec of manifest.entries()) {
    if (spec.source !== currentSource) {
      currentSource = spec.source;
      logger.print('');
      logger.print(`  ${colors.dim(currentSource)}`);
    }

    const masked = manifest.toMaskedLines().find((line) => line.startsWith(`${spec.key}=`));
    const badge = spec.sensitive ? colors.red('secret') : colors.green('public');
    logger.print(`  ${masked} ${colors.dim(`[${badge}]`)}`);
  }

  const issues = manifest.validate();
  if (issues.length > 0) {
    logger.print('');
    for (const issue of issues) {
      if (issue.level === 'error') logger.failure(`${issue.key}: ${issue.message}`);
      else logger.warn(`${issue.key}: ${issue.message}`);
    }
  }

  for (const warning of warnings) logger.warn(warning);

  logger.print('');
  logger.print(colors.dim('Values are masked. Write a local copy with: vibe-deploy env pull'));
  logger.print('');
  return 0;
}

async function writeExample(options: EnvOptions): Promise<number> {
  const { manifest } = await buildManifest(options.cwd, options.app, { strictSecrets: false });
  const target = join(options.cwd, '.env.example');

  await writeSecureText(target, manifest.toDotEnvExample());
  logger.success(`Wrote .env.example (${manifest.size()} variable(s), no values)`);
  logger.print(`  ${colors.dim('Safe to commit.')}`);
  return 0;
}

async function pullEnv(options: EnvOptions): Promise<number> {
  const target = options.target ?? 'development';
  const { manifest, warnings } = await buildManifest(options.cwd, options.app, { strictSecrets: true });

  if (manifest.size() === 0) {
    logger.warn('Nothing to pull - no services have been provisioned yet.');
    logger.print(`  ${colors.dim('Run: vibe-deploy deploy')}`);
    return 1;
  }

  const filePath = join(options.cwd, '.env.local');

  // Never write secrets into a file git could commit.
  await ensureGitignore(options.cwd);
  const problem = await unsafeSecretFileReason(options.cwd, '.env.local');
  if (problem) {
    logger.failure(`${problem.message} - refusing to write secrets.`);
    logger.print(`  ${problem.fix}`);
    return 1;
  }

  if (await pathExists(filePath)) {
    const overwrite = await ui.confirm({
      message: '.env.local already exists. Overwrite it?',
      initialValue: false,
      fallback: options.yes ?? false,
    });
    if (!overwrite) {
      logger.info('Cancelled. .env.local was not modified.');
      return 0;
    }
  }

  const header = [
    'Generated by vibe-deploy. DO NOT COMMIT.',
    `Target: ${target}`,
    'Regenerate with: vibe-deploy env pull',
  ].join('\n');

  await writeSecureText(filePath, manifest.toDotEnv(target, header));

  logger.success(`Wrote .env.local (${manifest.forTarget(target).length} variable(s))`);
  logger.warn('This file contains real secrets. It is gitignored - keep it that way.');
  for (const warning of warnings) logger.warn(warning);

  return 0;
}

/**
 * Why secrets must not be written to `fileName` (relative to `cwd`), or null
 * when it is safe: the file must not be a symbolic link, must not be tracked
 * by git (.gitignore does not apply to tracked files), and git must ignore it.
 * Outside a git repository, .gitignore itself is checked.
 */
export async function unsafeSecretFileReason(
  cwd: string,
  fileName: string,
): Promise<{ message: string; fix: string } | null> {
  const existing = await lstat(join(cwd, fileName)).catch(() => null);
  if (existing?.isSymbolicLink()) {
    return {
      message: `${fileName} is a symbolic link`,
      fix: `Writing through it would put secrets wherever it points. Delete the link and try again.`,
    };
  }
  if (existing && !existing.isFile()) {
    return { message: `${fileName} exists and is not a regular file`, fix: `Remove it and try again.` };
  }

  const inRepository = await run('git', ['rev-parse', '--is-inside-work-tree'], { cwd, timeout: 30_000 });
  if (inRepository.ok && inRepository.stdout === 'true') {
    const tracked = await run('git', ['ls-files', '--error-unmatch', '--', fileName], { cwd, timeout: 30_000 });
    if (tracked.ok) {
      return {
        message: `${fileName} is tracked by git, so .gitignore does not apply to it`,
        fix: `Stop tracking it (the file stays on disk): git rm --cached ${fileName} - then commit, and rotate any secret it ever held.`,
      };
    }
    const ignored = await run('git', ['check-ignore', '-q', '--', fileName], { cwd, timeout: 30_000 });
    if (!ignored.ok) {
      return {
        message: `git does not ignore ${fileName}`,
        fix: `Add "${fileName}" to .gitignore (and remove any "!${fileName}" rule) and try again.`,
      };
    }
    return null;
  }

  const gitignore = (await readText(join(cwd, '.gitignore'))) ?? '';
  // Only patterns git actually applies to .env.local (a bare ".env" does not).
  if (!/^\s*(\.env\.local|\.env\*|\.env\.\*|\*\.local)\s*$/m.test(gitignore)) {
    return { message: `.gitignore does not cover ${fileName}`, fix: `Add "${fileName}" to .gitignore and try again.` };
  }
  return null;
}

async function pushEnv(options: EnvOptions): Promise<number> {
  const { config } = await requireConfig(options.cwd);
  const state = await readState(options.cwd);
  const app = options.app ?? defaultApp(config);
  const host = app === 'web' ? webHost(config) : backendHost(config);

  if (!host) {
    logger.failure(`This project has no ${app === 'web' ? 'website' : 'backend'} to push settings to.`);
    return 1;
  }
  // Pushing must never create anything: creating a Render service starts a deploy.
  if (app === 'web' ? !state.vercel?.projectId : !state.render?.serviceId) {
    logger.failure(`No ${app === 'web' ? 'Vercel project' : 'Render service'} is linked yet.`);
    logger.print(`  ${colors.dim('Run: vibe-deploy deploy')}`);
    return 1;
  }

  const { manifest, warnings } = await buildManifest(options.cwd, app, { strictSecrets: true });
  const issues = manifest.validate(config.env?.required ?? []);
  const errors = issues.filter((issue) => issue.level === 'error');

  if (errors.length > 0) {
    for (const issue of errors) logger.failure(`${issue.key}: ${issue.message}`);
    logger.print('');
    logger.print('  Refusing to push an invalid environment.');
    return 1;
  }

  const context: DeploymentContext = {
    projectRoot: options.cwd,
    config,
    state,
    target: 'production',
    dryRun: false,
    assumeYes: options.yes ?? false,
    force: false,
    deploymentUrl: state.vercel?.productionUrl,
    backendUrl: state.render?.url,
    environment: new Map(),
    async saveState(mutate: (state: ProjectState) => void) {
      mutate(state);
      await updateState(options.cwd, (persisted) => Object.assign(persisted, state));
    },
  };

  const result = await host.pushEnvironment(context, manifest.entries());
  logger.success(`Pushed ${manifest.size()} variable(s) (${result.pushed} new)`);
  logger.info('Changes take effect on the next deployment.');
  for (const warning of warnings) logger.warn(warning);

  return 0;
}
