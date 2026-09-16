/**
 * `vibe-deploy env` - inspect and materialise environment variables.
 *
 * Subcommands:
 *   env              list the manifest with every value masked
 *   env pull         write a real .env.local for local development
 *   env example      write a committable .env.example
 *   env push         push the manifest to Vercel without deploying
 *
 * `env pull` is the only command in the toolkit that writes real secrets into
 * the project directory, and it refuses to do so unless the target file is
 * covered by .gitignore.
 */
import { join } from 'node:path';
import { logger, colors } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { requireConfig } from '../../config/load.js';
import { ensureGitignore } from '../../config/generate.js';
import { readState, updateState, type ProjectState } from '../../deployment/state.js';
import { EnvManifest, type EnvTarget } from '../../environment/manifest.js';
import { enabledProviders } from '../../providers/registry.js';
import { vercelProvider } from '../../providers/vercel/index.js';
import type { DeploymentContext } from '../../providers/types.js';
import { pathExists, readText, writeSecureText } from '../../utils/fs.js';
import { errorMessage } from '../../utils/errors.js';

export type EnvAction = 'list' | 'pull' | 'example' | 'push';

export interface EnvOptions {
  cwd: string;
  action: EnvAction;
  target?: EnvTarget;
  json?: boolean;
  yes?: boolean;
}

/**
 * Builds the manifest from already-provisioned state.
 * Read-only: no resource is created, so this is safe to run any time.
 */
async function buildManifest(cwd: string): Promise<{ manifest: EnvManifest; warnings: string[] }> {
  const { config } = await requireConfig(cwd);
  const state = await readState(cwd);
  const warnings: string[] = [];

  const context: DeploymentContext = {
    projectRoot: cwd,
    config,
    state,
    target: 'production',
    dryRun: true,
    assumeYes: true,
    force: false,
    deploymentUrl: state.vercel?.productionUrl,
    environment: new Map(),
    async saveState(mutate: (state: ProjectState) => void) {
      mutate(state);
    },
  };

  const manifest = new EnvManifest();

  for (const provider of enabledProviders(config)) {
    try {
      manifest.addMany(await provider.configureEnvironment(context));
    } catch (error) {
      warnings.push(`${provider.title}: ${errorMessage(error)}`);
    }
  }

  for (const [key, value] of Object.entries(config.env?.public ?? {})) {
    manifest.add({
      key,
      value,
      targets: ['production', 'preview', 'development'],
      sensitive: false,
      source: 'vibe.config.ts',
    });
  }

  return { manifest, warnings };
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
  const { manifest, warnings } = await buildManifest(options.cwd);

  if (options.json) {
    logger.json({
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

  logger.heading('Environment Variables');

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
    logger.print(`  ${masked} ${colors.dim(`[${badge}${colors.dim('')}]`)}`);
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
  const { manifest } = await buildManifest(options.cwd);
  const target = join(options.cwd, '.env.example');

  await writeSecureText(target, manifest.toDotEnvExample());
  logger.success(`Wrote .env.example (${manifest.size()} variable(s), no values)`);
  logger.print(`  ${colors.dim('Safe to commit.')}`);
  return 0;
}

async function pullEnv(options: EnvOptions): Promise<number> {
  const target = options.target ?? 'development';
  const { manifest, warnings } = await buildManifest(options.cwd);

  if (manifest.size() === 0) {
    logger.warn('Nothing to pull - no services have been provisioned yet.');
    logger.print(`  ${colors.dim('Run: vibe-deploy deploy')}`);
    return 1;
  }

  const filePath = join(options.cwd, '.env.local');

  // Never write secrets into a file git could commit.
  await ensureGitignore(options.cwd);
  const gitignore = (await readText(join(options.cwd, '.gitignore'))) ?? '';
  if (!/^\s*\.env(\.local|\.\*\.local|\*)?\s*$/m.test(gitignore)) {
    logger.failure('.gitignore does not cover .env.local - refusing to write secrets.');
    logger.print('  Add ".env.local" to .gitignore and try again.');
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

async function pushEnv(options: EnvOptions): Promise<number> {
  const { config } = await requireConfig(options.cwd);
  const state = await readState(options.cwd);

  if (!state.vercel?.projectId) {
    logger.failure('No Vercel project is linked yet.');
    logger.print(`  ${colors.dim('Run: vibe-deploy deploy')}`);
    return 1;
  }

  const { manifest, warnings } = await buildManifest(options.cwd);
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
    deploymentUrl: state.vercel.productionUrl,
    environment: new Map(),
    async saveState(mutate: (state: ProjectState) => void) {
      mutate(state);
      await updateState(options.cwd, (persisted) => Object.assign(persisted, state));
    },
  };

  const result = await vercelProvider.pushEnvironment(context, manifest.entries());
  logger.success(`Pushed ${manifest.size()} variable(s) (${result.pushed} new)`);
  logger.info('Changes take effect on the next deployment.');
  for (const warning of warnings) logger.warn(warning);

  return 0;
}
