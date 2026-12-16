/**
 * `vibe-deploy ci` - deploy from GitHub Actions on every push to the
 * production branch, so deploys come from one place.
 *
 *   vibe-deploy ci              write .github/workflows/vibe-deploy.yml and
 *                               upload the VIBE_DEPLOY_CREDENTIALS secret
 *   vibe-deploy ci --no-secret  write the workflow only
 *   vibe-deploy ci --refresh    upload the secret again (credentials changed)
 *   vibe-deploy ci --remove     delete the secret and the workflow file
 *
 * Uploading credentials always needs an explicit yes: a prompt, or --yes.
 * With Vercel auto-deploy on, it also offers to turn off Vercel's own deploys
 * of the production branch in vercel.json (--remove undoes that).
 */
import { join, relative } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { requireConfig } from '../../config/load.js';
import { productionBranch, runsMigrations, usesGitHub, type VibeConfig } from '../../config/schema.js';
import {
  autoDeployActive,
  disableVercelProductionDeploys,
  productionDeploysOff,
  restoreVercelProductionDeploys,
  vercelJsonPath,
} from '../../deployment/auto-deploy.js';
import { colors, logger } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { isReadOnlyStore } from '../../credentials/store.js';
import { readState, updateState } from '../../deployment/state.js';
import { ormRoot, ormToolInstalled } from '../../migrations/orm.js';
import { githubClient } from '../../providers/github/client.js';
import { VibeError } from '../../utils/errors.js';
import { readText, removePath, writeText } from '../../utils/fs.js';
import { readGitState } from '../../utils/git.js';
import { buildCredentialBundle, bundleHash, serializeBundle, type BuiltBundle } from '../../ci/bundle.js';
import { deleteRepoSecret, putRepoSecret } from '../../ci/github-secrets.js';
import { detectToolSource } from '../../ci/tool-source.js';
import {
  SECRET_NAME,
  WORKFLOW_MARKER,
  WORKFLOW_PATH,
  assertSafeToolSource,
  detectAppInstall,
  isPinned,
  renderWorkflow,
} from '../../ci/workflow.js';

export interface CiCommandOptions {
  cwd: string;
  /** --yes given explicitly (a non-interactive run alone is not consent). */
  yes?: boolean;
  /** Replace a different existing workflow file / remove one not made by vibe-deploy. */
  force?: boolean;
  /** false with --no-secret: write the workflow only. */
  secret?: boolean;
  refresh?: boolean;
  remove?: boolean;
  toolSource?: string;
  json?: boolean;
  /** Replaces the GitHub client (tests). */
  octokit?: Octokit;
}

interface Repository {
  owner: string;
  repo: string;
  /** The git repository's root: where .github/ lives. */
  root: string;
}

export async function ciCommand(options: CiCommandOptions): Promise<number> {
  const { config } = await requireConfig(options.cwd);

  if (await isReadOnlyStore()) {
    throw new VibeError('`vibe-deploy ci` runs on your computer', {
      reason: 'Credentials come from VIBE_DEPLOY_CREDENTIALS here, which is what `vibe-deploy ci` uploads.',
      fix: ['Run it on the computer where you connected your accounts (vibe-deploy setup).'],
      changesMade: false,
    });
  }
  if (!usesGitHub(config)) {
    throw new VibeError('Deploying from GitHub Actions needs GitHub', {
      reason: 'services.github is false in vibe.config.ts, so the project has no GitHub repository.',
      fix: ['Set services.github to true, run: vibe-deploy deploy', 'Then run: vibe-deploy ci'],
      changesMade: false,
    });
  }
  if (options.refresh && options.remove) {
    throw new VibeError('Choose one of --refresh and --remove', { changesMade: false });
  }

  const repository = await resolveRepository(options.cwd);
  if (options.remove) return removeCi(options, repository);
  if (options.refresh) {
    const uploaded = await uploadBundle(options, config, repository);
    if (!uploaded) return 1;
    if (!(await readText(join(repository.root, WORKFLOW_PATH)))) {
      logger.warn(`There is no ${WORKFLOW_PATH} yet. Create it: vibe-deploy ci`);
    }
    report(options, { repository, secretUploaded: true });
    return 0;
  }
  return setupCi(options, config, repository);
}

/** The GitHub repository the project pushes to: its origin remote, else the last deploy's. */
async function resolveRepository(cwd: string): Promise<Repository> {
  const git = await readGitState(cwd);
  const state = await readState(cwd);
  const owner = git.githubRepo?.owner ?? state.github?.owner;
  const repo = git.githubRepo?.repo ?? state.github?.repo;
  if (!owner || !repo) {
    throw new VibeError('This project is not on GitHub yet', {
      reason: 'There is no "origin" remote pointing at GitHub, and no deploy has recorded a repository.',
      fix: ['Deploy once from this computer: vibe-deploy deploy  (it creates the repository)', 'Then run: vibe-deploy ci'],
      changesMade: false,
    });
  }
  return { owner, repo, root: git.root ?? cwd };
}

async function setupCi(options: CiCommandOptions, config: VibeConfig, repository: Repository): Promise<number> {
  // Everything that can refuse is checked (and asked) before anything changes.
  const vercel = await decideVercelDeploys(options, config);
  const content = await workflowFor(options, config, repository, vercel === 'switch' || vercel === 'cli');
  const path = join(repository.root, WORKFLOW_PATH);
  const existing = await readText(path);
  const same = existing !== null && normalise(existing) === normalise(content);
  if (existing !== null && !same && !options.force) {
    throw new VibeError(`${WORKFLOW_PATH} already exists and is different`, {
      reason: 'vibe-deploy does not overwrite a workflow file it did not just generate.',
      fix: [`Replace it: vibe-deploy ci --force`, `Or remove or rename ${WORKFLOW_PATH} first.`],
      changesMade: false,
    });
  }

  let secretUploaded = false;
  if (options.secret !== false) {
    secretUploaded = await uploadBundle(options, config, repository);
    if (!secretUploaded) return 1;
  }

  if (!same) await writeText(path, content);
  const switched = vercel === 'switch' ? await disableVercelProductionDeploys(options.cwd, config) : null;
  await updateState(options.cwd, (state) => {
    state.ci = {
      ...state.ci,
      repository: `${repository.owner}/${repository.repo}`,
      workflowPath: WORKFLOW_PATH,
      ...(switched?.status === 'changed' ? { vercelJson: switched.record } : {}),
    };
  });

  if (same) logger.success(`${WORKFLOW_PATH} is up to date`);
  else logger.success(`${existing === null ? 'Wrote' : 'Replaced'} ${WORKFLOW_PATH}`);
  const branch = productionBranch(config);
  if (switched?.status === 'changed') {
    logger.success(
      `${switched.record.createdFile ? 'Wrote' : 'Updated'} ${switched.record.path}: Vercel no longer deploys "${branch}" by itself (git.deploymentEnabled), so production comes from this workflow only`,
    );
  } else if (switched?.status === 'invalid') {
    logger.warn(
      `Left ${switched.path} as it is: it could not be read as JSON (${switched.reason}), so Vercel still deploys "${branch}" by itself, without migrating. ` +
        `Fix the file, then run vibe-deploy ci again, or add "git": { "deploymentEnabled": { "${branch}": false } } yourself.`,
    );
  }
  const vercelJsonChanged = switched?.status === 'changed' ? switched.record.path : null;

  if (!options.json) {
    logger.print('');
    logger.print(colors.bold('Next'));
    logger.print(`  1. Commit and push ${WORKFLOW_PATH}${vercelJsonChanged ? ` and ${vercelJsonChanged}` : ''}.`);
    logger.print(colors.dim('     Pushing a workflow file needs the "workflow" permission: with the GitHub CLI, gh auth refresh -s workflow'));
    if (options.secret === false) logger.print(`  2. Upload the credentials when you are ready: ${colors.cyan('vibe-deploy ci --refresh')}`);
    logger.print(
      `  ${options.secret === false ? 3 : 2}. Every push to "${branch}" then deploys: https://github.com/${repository.owner}/${repository.repo}/actions`,
    );
    logger.print(`  After changing credentials on this computer, run ${colors.cyan('vibe-deploy ci --refresh')}.`);
  }
  report(options, { repository, secretUploaded, workflowChanged: !same, vercelJson: vercelJsonChanged ?? undefined });
  return 0;
}

/**
 * How production reaches Vercel once the workflow exists:
 *  'git'    - auto-deploy is on and stays on: Vercel deploys pushes itself too
 *             (the job asks Vercel for a Git deployment)
 *  'switch' - turn off Vercel's own deploys of the production branch in
 *             vercel.json (asked first), so the job, which migrates first, is
 *             the only production deployer
 *  'cli'    - Vercel's own deploys are already off, or the repository is not
 *             linked: the job builds with the Vercel CLI
 */
async function decideVercelDeploys(options: CiCommandOptions, config: VibeConfig): Promise<'git' | 'switch' | 'cli' | 'none'> {
  if (config.deployment.provider !== 'vercel') return 'none';
  if (await productionDeploysOff(options.cwd, config)) return 'cli';
  if (!autoDeployActive(config, await readState(options.cwd))) return 'cli';

  const branch = productionBranch(config);
  const file = vercelJsonPath(options.cwd, config);
  const where = relative(options.cwd, file).replace(/\\/g, '/');
  logger.info(
    `Auto-deploy is on: Vercel deploys every push to "${branch}" by itself, without running migrations, alongside this workflow.`,
  );
  if (!options.yes && !ui.isInteractive()) {
    logger.warn(
      `Vercel's own deploys of "${branch}" stay on: turning them off needs a yes. Re-run with --yes, or add "git": { "deploymentEnabled": { "${branch}": false } } to ${where}.`,
    );
    return 'git';
  }
  const approved =
    options.yes ||
    (await ui.confirm({
      message: `Turn off Vercel's own deploys of "${branch}" in ${where}, so this workflow (which migrates first) is the only production deployer? Other branches still get Vercel previews.`,
      initialValue: true,
    }));
  return approved ? 'switch' : 'git';
}

/** The workflow for this project, with vibe-deploy pinned to the commit this computer runs. */
async function workflowFor(options: CiCommandOptions, config: VibeConfig, repository: Repository, vercelCli = false): Promise<string> {
  let toolSource = options.toolSource?.trim();
  if (toolSource) {
    assertSafeToolSource(toolSource);
  } else {
    const detected = await detectToolSource();
    if (!detected) {
      throw new VibeError('Could not tell where GitHub Actions should install vibe-deploy from', {
        reason: 'This copy of vibe-deploy is not a git checkout with a GitHub remote, so its repository and commit are unknown.',
        fix: ['Name it: vibe-deploy ci --tool-source git+https://github.com/<owner>/<repo>.git#<commit>'],
        changesMade: false,
      });
    }
    for (const warning of detected.warnings) logger.warn(warning);
    toolSource = detected.spec;
  }
  if (!isPinned(toolSource)) {
    logger.warn(`--tool-source is not pinned to a commit (…#<40-character sha>): every run may install a different vibe-deploy.`);
  }

  const install =
    runsMigrations(config) && (await ormToolInstalled(options.cwd, config))
      ? await detectAppInstall(repository.root, await ormRoot(options.cwd, config))
      : null;

  return renderWorkflow({
    branch: productionBranch(config),
    toolSource,
    install,
    ...(config.services.orm === 'prisma' ? { migrationTool: 'prisma' as const } : {}),
    projectDirectory: relative(repository.root, options.cwd).replace(/\\/g, '/'),
    ...(vercelCli ? { vercelCli: true } : {}),
  });
}

function normalise(text: string): string {
  return text.replace(/\r\n/g, '\n').trimEnd();
}

/** Shows what goes in (names only), asks, uploads. False when not confirmed. */
async function uploadBundle(options: CiCommandOptions, config: VibeConfig, repository: Repository): Promise<boolean> {
  const built = await buildCredentialBundle(config);
  const full = `${repository.owner}/${repository.repo}`;
  describeBundle(built, full);

  if (!options.yes) {
    if (!ui.isInteractive()) {
      throw new VibeError('Uploading credentials to GitHub needs your confirmation', {
        reason: 'This run cannot ask (no terminal, --json or CI).',
        fix: ['Re-run in a terminal and answer the question', 'Or pass --yes to confirm the upload'],
        changesMade: false,
      });
    }
    const approved = await ui.confirm({
      message: `Upload these credentials to the GitHub repository ${full}?`,
      initialValue: false,
    });
    if (!approved) {
      logger.info('Nothing was uploaded and nothing was written.');
      return false;
    }
  }

  const octokit = options.octokit ?? (await githubClient()).octokit;
  const replaced = await putRepoSecret(octokit, { owner: repository.owner, repo: repository.repo, name: SECRET_NAME }, serializeBundle(built.bundle));
  await updateState(options.cwd, (state) => {
    state.ci = {
      ...state.ci,
      repository: full,
      workflowPath: state.ci?.workflowPath ?? WORKFLOW_PATH,
      secretName: SECRET_NAME,
      bundleHash: bundleHash(built.bundle),
      uploadedAt: new Date().toISOString(),
    };
  });
  logger.success(`${replaced ? 'Updated' : 'Created'} the Actions secret ${SECRET_NAME} in ${full}`);
  return true;
}

function describeBundle(built: BuiltBundle, repository: string): void {
  logger.heading(`Credentials for GitHub Actions (${repository})`);
  logger.print(`  These go into the repository secret ${colors.bold(SECRET_NAME)}. Names only - values are never shown:`);
  for (const line of built.summary) logger.print(`  • ${colors.bold(line.label)}: ${line.names.join(', ')}`);
  logger.print('');
  logger.print(
    colors.dim(
      '  GitHub stores it encrypted. Nobody can read it back - not even repository admins - but every workflow in the repository can use it. See docs/SECURITY.md.',
    ),
  );
  for (const warning of built.warnings) logger.warn(warning);
}

async function removeCi(options: CiCommandOptions, repository: Repository): Promise<number> {
  const full = `${repository.owner}/${repository.repo}`;
  const path = join(repository.root, WORKFLOW_PATH);
  const existing = await readText(path);
  const ours = existing?.startsWith(WORKFLOW_MARKER) ?? false;
  const deleteFile = existing !== null && (ours || Boolean(options.force));
  const vercelJson = (await readState(options.cwd)).ci?.vercelJson;

  const what = [
    `the Actions secret ${SECRET_NAME} from ${full}`,
    ...(deleteFile ? [WORKFLOW_PATH] : []),
    ...(vercelJson ? [`the "${vercelJson.branch}": false rule in ${vercelJson.path} (Vercel deploys "${vercelJson.branch}" by itself again)`] : []),
  ];
  if (!options.yes) {
    if (!ui.isInteractive()) {
      throw new VibeError('Removing CI deploys needs your confirmation', {
        fix: ['Re-run in a terminal and answer the question', 'Or pass --yes'],
        changesMade: false,
      });
    }
    const approved = await ui.confirm({ message: `Delete ${what.join(' and ')}?`, initialValue: false });
    if (!approved) {
      logger.info('Nothing was removed.');
      return 1;
    }
  }

  const octokit = options.octokit ?? (await githubClient()).octokit;
  const deleted = await deleteRepoSecret(octokit, { owner: repository.owner, repo: repository.repo, name: SECRET_NAME });
  logger.success(deleted ? `Deleted the Actions secret ${SECRET_NAME}` : `There was no Actions secret ${SECRET_NAME}`);

  if (deleteFile) {
    await removePath(path);
    logger.success(`Deleted ${WORKFLOW_PATH} - commit and push the deletion to stop the workflow.`);
  } else if (existing !== null) {
    logger.warn(`Kept ${WORKFLOW_PATH}: vibe-deploy did not generate it. Delete it yourself, or re-run with --force.`);
  }

  if (vercelJson) {
    const undone = await restoreVercelProductionDeploys(options.cwd, vercelJson);
    if (undone === 'unchanged') {
      logger.warn(`${vercelJson.path} no longer has the "${vercelJson.branch}": false rule vibe-deploy added - left as it is.`);
    } else {
      logger.success(
        `${undone === 'deleted' ? 'Deleted' : 'Updated'} ${vercelJson.path}: Vercel deploys "${vercelJson.branch}" by itself again once you commit and push it.`,
      );
    }
  }

  await updateState(options.cwd, (state) => {
    delete state.ci;
  });
  report(options, { repository, secretUploaded: false, removed: true });
  return 0;
}

function report(
  options: CiCommandOptions,
  result: { repository: Repository; secretUploaded: boolean; workflowChanged?: boolean; removed?: boolean; vercelJson?: string },
): void {
  if (!options.json) return;
  logger.json({
    repository: `${result.repository.owner}/${result.repository.repo}`,
    workflow: WORKFLOW_PATH,
    secret: SECRET_NAME,
    secretUploaded: result.secretUploaded,
    ...(result.workflowChanged !== undefined ? { workflowChanged: result.workflowChanged } : {}),
    ...(result.vercelJson ? { vercelJsonChanged: result.vercelJson } : {}),
    ...(result.removed ? { removed: true } : {}),
  });
}
