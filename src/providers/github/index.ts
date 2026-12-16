/**
 * GitHub provider.
 *
 * Responsibilities:
 *  - authenticate via the `gh` CLI or a Personal Access Token
 *  - detect the repository the project is already connected to
 *  - create a repository only when one is genuinely missing
 *  - commit and push the current branch so Vercel / Render have something to build
 *    (with github.push: false, only look the named repository up)
 *
 * Explicitly NOT done: renaming, deleting, or re-pointing an existing remote.
 */
import { productionBranch, pushesToGitHub, usesGitHub, type VibeConfig } from '../../config/schema.js';
import { saveCredentials, getCredentials } from '../../credentials/manager.js';
import { isReadOnlyStore } from '../../credentials/store.js';
import type { GitHubCredentials } from '../../credentials/types.js';
import { logger } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { VibeError } from '../../utils/errors.js';
import { registerSecret } from '../../utils/mask.js';
import { repoName as normaliseRepoName } from '../../utils/slug.js';
import { inGitHubActions } from '../../ci/runner.js';
import {
  gitAddAll,
  gitCommit,
  gitInit,
  gitPush,
  gitPushOverHttps,
  gitSetRemote,
  hasGitIdentity,
  isGitHubSshRemote,
  readGitState,
} from '../../utils/git.js';
import type {
  DeploymentContext,
  PlannedAction,
  Provider,
  SetupOptions,
  ValidationResult,
} from '../types.js';
import type { EnvVarSpec } from '../../environment/manifest.js';
import {
  fetchIdentity,
  githubClient,
  hasGhCli,
  isGhAuthenticated,
  missingScopes,
  readGhToken,
  resolveToken,
  runGhLogin,
} from './client.js';

const REQUIRED_SCOPES = ['repo'];

/** Resolves the target 'owner/repo' for a project. */
export function resolveRepositoryTarget(
  config: VibeConfig,
  fallbackOwner: string,
): { owner: string; repo: string } {
  const configured = config.github?.repository;
  if (configured && configured.includes('/')) {
    const [owner, repo] = configured.split('/');
    return { owner: owner.trim(), repo: normaliseRepoName(repo) };
  }
  return {
    owner: fallbackOwner,
    repo: normaliseRepoName(configured || config.projectName),
  };
}

class GitHubProvider implements Provider {
  readonly id = 'github' as const;
  readonly title = 'GitHub';
  readonly category = 'scm' as const;
  readonly docsUrl = 'https://docs.github.com/rest';
  readonly summary = 'Source control: creates or links the repository and pushes your code.';

  isEnabled(config: VibeConfig): boolean {
    return usesGitHub(config);
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------

  async authenticate(options: SetupOptions): Promise<void> {
    ui.heading('GitHub Setup');

    const existing = await getCredentials('github');
    if (existing && !options.reconfigure) {
      logger.success(`Already configured (${existing.method === 'cli' ? 'gh CLI' : 'token'})`);
      return;
    }

    const cliAvailable = await hasGhCli();
    const method = await ui.select<'cli' | 'token'>({
      message: 'Authentication',
      advanced: true,
      options: [
        {
          value: 'cli',
          label: 'GitHub CLI',
          hint: cliAvailable ? 'uses your existing `gh` session' : '`gh` is not installed',
        },
        { value: 'token', label: 'Personal Access Token', hint: 'stored in your OS keychain' },
      ],
      initialValue: cliAvailable ? 'cli' : 'token',
      fallback: cliAvailable ? 'cli' : 'token',
      // The guided wizard has just shown how to create a token - match it.
      beginnerDefault: 'token',
    });

    let token: string;

    if (method === 'cli') {
      if (!cliAvailable) {
        throw new VibeError('The GitHub CLI is not installed', {
          provider: 'github',
          reason: '`gh` was not found on your PATH.',
          fix: [
            'Install it from https://cli.github.com',
            'Or re-run setup and choose "Personal Access Token".',
          ],
        });
      }

      if (!(await isGhAuthenticated())) {
        logger.print('');
        logger.info('Launching `gh auth login` - complete the flow in your browser.');
        const ok = await runGhLogin();
        if (!ok) {
          throw new VibeError('GitHub CLI login did not complete', {
            provider: 'github',
            fix: ['Run: gh auth login', 'Then re-run: vibe-deploy setup'],
          });
        }
      }

      const cliToken = await readGhToken();
      if (!cliToken) {
        throw new VibeError('Could not read a token from the GitHub CLI', {
          provider: 'github',
          fix: ['Run: gh auth login', 'Then re-run: vibe-deploy setup'],
        });
      }
      token = cliToken;
    } else {
      token = await ui.password({
        message: 'Personal Access Token',
        envVar: 'GITHUB_TOKEN',
        validate: (value) =>
          value.length < 20 ? 'That does not look like a GitHub token.' : undefined,
      });
      registerSecret(token);
    }

    let login = '';
    if (!options.skipValidation) {
      const identity = await ui.withSpinner('Validating GitHub credentials', async () =>
        fetchIdentity(token),
      );
      login = identity.login;

      logger.success('GitHub authentication successful');
      logger.success(`Account: ${identity.login}${identity.name ? ` (${identity.name})` : ''}`);

      const missing = missingScopes(identity.scopes, REQUIRED_SCOPES);
      if (missing.length > 0) {
        logger.warn(`Token is missing the "${missing.join(', ')}" scope - creating repositories will fail.`);
      } else if (identity.scopes.length === 0) {
        logger.info('Fine-grained token detected; permissions are verified when used.');
      } else {
        logger.success('Repository access confirmed');
      }
    }

    const visibility = await ui.select<'private' | 'public'>({
      message: 'Default repository visibility',
      advanced: true,
      options: [
        { value: 'private', label: 'Private' },
        { value: 'public', label: 'Public' },
      ],
      initialValue: 'private',
      fallback: 'private',
    });

    const record: GitHubCredentials = {
      method,
      // In CLI mode the token is fetched on demand, never persisted by us.
      token: method === 'token' ? token : undefined,
      login: login || undefined,
      defaultVisibility: visibility,
    };

    await saveCredentials('github', record, {
      account: login || (method === 'cli' ? 'gh CLI session' : undefined),
      details: { method, visibility },
    });

    logger.success('GitHub credentials stored securely');
  }

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  async validate(): Promise<ValidationResult> {
    const credentials = await getCredentials('github');
    if (!credentials) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: 'GitHub is not configured',
        fix: ['Run: vibe-deploy setup'],
      };
    }

    // VIBE_DEPLOY_CREDENTIALS carries GitHub without a token: in Actions the
    // job deploys the commit that is already on GitHub, so there is nothing to test.
    if (!credentials.token && (await isReadOnlyStore())) {
      return {
        ok: true,
        account: credentials.login,
        checks: ['No GitHub token in VIBE_DEPLOY_CREDENTIALS (none is needed: GitHub Actions deploys the commit it checked out)'],
        warnings: [],
      };
    }

    try {
      const token = await resolveToken(credentials);
      const identity = await fetchIdentity(token);
      const warnings: string[] = [];

      const missing = missingScopes(identity.scopes, REQUIRED_SCOPES);
      if (missing.length > 0) {
        warnings.push(`Token is missing the "${missing.join(', ')}" scope.`);
      }

      return {
        ok: true,
        account: identity.login,
        checks: [
          'GitHub authenticated',
          `Account: ${identity.login}`,
          credentials.method === 'cli' ? 'Using gh CLI session' : 'Using stored access token',
        ],
        warnings,
      };
    } catch (error) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: error instanceof Error ? error.message : String(error),
        fix:
          error instanceof VibeError && error.fix.length > 0
            ? error.fix
            : ['Run: vibe-deploy setup', 'Then reconfigure GitHub.'],
      };
    }
  }

  // -------------------------------------------------------------------------
  // Deployment
  // -------------------------------------------------------------------------

  async plan(context: DeploymentContext): Promise<PlannedAction[]> {
    if (!pushesToGitHub(context.config)) {
      return [
        {
          provider: 'github',
          kind: 'reuse',
          title: `Look up repository ${context.config.github?.repository} through the GitHub API`,
          detail: 'github.push is false: the repository must exist; it is never created.',
        },
        { provider: 'github', kind: 'skip', title: 'Skip commit and push (github.push is false)' },
      ];
    }

    const actions: PlannedAction[] = [];
    const git = await readGitState(context.projectRoot);

    if (!git.installed) {
      actions.push({
        provider: 'github',
        kind: 'verify',
        title: 'Git is not installed',
        detail: 'Install git before deploying.',
      });
      return actions;
    }

    if (!git.isRepository) {
      actions.push({
        provider: 'github',
        kind: 'create',
        title: 'Initialise a local git repository',
        detail: `git init in ${context.projectRoot}`,
      });
    }

    if (git.githubRepo) {
      actions.push({
        provider: 'github',
        kind: 'reuse',
        title: `Reuse repository ${git.githubRepo.owner}/${git.githubRepo.repo}`,
        detail: 'Detected from the "origin" remote - no new repository will be created.',
      });
    } else {
      const credentials = await getCredentials('github');
      const owner = credentials?.login ?? '<your-account>';
      const target = resolveRepositoryTarget(context.config, owner);
      actions.push({
        provider: 'github',
        kind: 'create',
        title: `Create repository ${target.owner}/${target.repo}`,
        detail: `Visibility: ${context.config.github?.visibility ?? credentials?.defaultVisibility ?? 'private'}`,
      });
    }

    if (git.isRepository && git.dirtyFiles.length > 0) {
      actions.push({
        provider: 'github',
        kind: 'update',
        title: `Commit ${git.dirtyFiles.length} changed file(s)`,
        detail: 'You will be asked to confirm before anything is committed.',
      });
    }

    actions.push({
      provider: 'github',
      kind: 'update',
      title: 'Push the current branch to origin',
    });

    return actions;
  }

  async provision(context: DeploymentContext): Promise<void> {
    if (inGitHubActions()) {
      await this.adoptInGitHubActions(context);
      return;
    }

    const { octokit, credentials } = await githubClient();
    if (!pushesToGitHub(context.config)) {
      await this.adoptWithoutPushing(context, octokit);
      return;
    }
    const git = await readGitState(context.projectRoot);

    if (!git.installed) {
      throw new VibeError('Git is not installed', {
        provider: 'github',
        reason: '`git` was not found on your PATH.',
        fix: ['Install git from https://git-scm.com/downloads', 'Then re-run: vibe-deploy deploy'],
        changesMade: false,
      });
    }

    const defaultBranch = context.config.github?.defaultBranch ?? 'main';

    // --- 1. Local repository ------------------------------------------------
    if (!git.isRepository) {
      logger.step('Initialising a local git repository');
      await gitInit(context.projectRoot, defaultBranch);
    }

    // --- 2. Remote repository ----------------------------------------------
    let owner: string;
    let repo: string;

    const fresh = await readGitState(context.projectRoot);

    if (fresh.githubRepo) {
      // Already connected: adopt it. Never create a second repository.
      owner = fresh.githubRepo.owner;
      repo = fresh.githubRepo.repo;

      const existing = await octokit.rest.repos
        .get({ owner, repo })
        .catch(() => null);

      if (!existing) {
        throw new VibeError(`Repository ${owner}/${repo} is not reachable`, {
          provider: 'github',
          reason: 'The "origin" remote points at a repository your token cannot see.',
          fix: [
            'Check the remote: git remote -v',
            'Make sure your GitHub token has access to that repository.',
          ],
          changesMade: false,
        });
      }

      logger.success(`Repository connected: ${owner}/${repo}`);
      await context.saveState((state) => {
        state.github = {
          ...state.github,
          owner,
          repo,
          fullName: `${owner}/${repo}`,
          defaultBranch: existing.data.default_branch,
        };
      });
    } else {
      const identity = await fetchIdentity(await resolveToken(credentials));
      const target = resolveRepositoryTarget(context.config, identity.login);
      owner = target.owner;
      repo = target.repo;

      // Does it already exist under that name? Adopt rather than fail.
      // Only "not found" means missing; any other error (expired token, rate
      // limit, outage) must not lead to creating a repository.
      const existing = await octokit.rest.repos.get({ owner, repo }).catch((error: unknown) => {
        if ((error as { status?: number }).status === 404) return null;
        throw error;
      });

      if (existing) {
        logger.success(`Repository already exists: ${owner}/${repo} - reusing it`);
        await gitSetRemote(context.projectRoot, 'origin', existing.data.clone_url);
      } else {
        if (context.config.github?.createIfMissing === false) {
          throw new VibeError(`Repository ${owner}/${repo} does not exist`, {
            provider: 'github',
            reason: 'github.createIfMissing is false, so it is not created automatically.',
            fix: [`Create ${owner}/${repo} on GitHub, or set github.createIfMissing to true`],
            changesMade: false,
          });
        }
        const visibility =
          context.config.github?.visibility ?? credentials.defaultVisibility ?? 'private';

        // GitHub logins are case-insensitive.
        const created =
          owner.toLowerCase() === identity.login.toLowerCase()
            ? await octokit.rest.repos.createForAuthenticatedUser({
                name: repo,
                private: visibility === 'private',
                auto_init: false,
                description: `Deployed with vibe-deploy`,
              })
            : await octokit.rest.repos.createInOrg({
                org: owner,
                name: repo,
                private: visibility === 'private',
                auto_init: false,
              });

        logger.success(`Repository created: ${owner}/${repo} (${visibility})`);
        await gitSetRemote(context.projectRoot, 'origin', created.data.clone_url);

        await context.saveState((state) => {
          state.github = { ...state.github, createdByVibeDeploy: true };
        });
      }

      await context.saveState((state) => {
        state.github = { ...state.github, owner, repo, fullName: `${owner}/${repo}` };
      });
    }

    // --- 3. Commit + push ---------------------------------------------------
    await this.commitAndPush(context, defaultBranch, () => resolveToken(credentials));
  }

  /**
   * github.push: false. The named repository is looked up through the API
   * and recorded, so Vercel can link it and Render build from it. Nothing is
   * initialised, committed, pushed or created, and no remote is changed.
   */
  private async adoptWithoutPushing(context: DeploymentContext, octokit: Awaited<ReturnType<typeof githubClient>>['octokit']): Promise<void> {
    const named = context.config.github?.repository ?? '';
    const [owner, repo] = named.split('/');
    const existing = await octokit.rest.repos.get({ owner, repo }).catch((error: unknown) => {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    });
    if (!existing) {
      throw new VibeError(`Repository ${named} was not found`, {
        provider: 'github',
        reason: 'github.push is false, so vibe-deploy only looks the repository up (it never creates one), and your GitHub token cannot see it.',
        fix: [
          `Check the name in github.repository, and that ${named} exists on GitHub.`,
          'Make sure your GitHub token can read it (private repositories need the "repo" scope, or Contents: Read for a fine-grained token).',
        ],
        changesMade: false,
      });
    }

    const fullName = existing.data.full_name;
    const git = await readGitState(context.projectRoot);
    const origin = git.githubRepo ? `${git.githubRepo.owner}/${git.githubRepo.repo}` : null;
    if (origin && origin.toLowerCase() !== fullName.toLowerCase()) {
      logger.warn(
        `"origin" points at ${origin}, but github.repository is ${fullName}. Vercel and Render use ${fullName}; check that your pushes go there.`,
      );
    }
    logger.success(`Repository: ${fullName} (github.push is false - nothing committed or pushed)`);
    await context.saveState((state) => {
      state.github = {
        ...state.github,
        owner: existing.data.owner.login,
        repo: existing.data.name,
        fullName,
        defaultBranch: existing.data.default_branch,
      };
    });
  }

  /**
   * In a GitHub Actions job the code being deployed is the commit that
   * started the job: it is already on GitHub, so nothing is committed or
   * pushed and no GitHub token is needed. The repository is recorded for the
   * providers that build from it (Render, Vercel's Git deployments).
   */
  private async adoptInGitHubActions(context: DeploymentContext): Promise<void> {
    const git = await readGitState(context.projectRoot);
    const [envOwner, envRepo] = (process.env.GITHUB_REPOSITORY ?? '').split('/');
    const owner = git.githubRepo?.owner ?? envOwner;
    const repo = git.githubRepo?.repo ?? envRepo;
    if (!owner || !repo) {
      throw new VibeError('Could not tell which GitHub repository this job runs in', {
        provider: 'github',
        reason: 'There is no "origin" remote pointing at GitHub and GITHUB_REPOSITORY is not set.',
        fix: ['Check out the repository with actions/checkout before running vibe-deploy.'],
        changesMade: false,
      });
    }

    const defaultBranch = context.config.github?.defaultBranch ?? 'main';
    const production = productionBranch(context.config);
    const branch = git.branch ?? process.env.GITHUB_REF_NAME;
    if (context.target === 'production' && branch && branch !== production) {
      throw new VibeError('Not on the production branch', {
        provider: 'github',
        reason: `This job checked out "${branch}"; production deploys build "${production}".`,
        fix: [`Run the workflow on "${production}", or set deployment.productionBranch in vibe.config.ts.`],
        changesMade: false,
      });
    }

    const sha = process.env.GITHUB_SHA?.slice(0, 7);
    logger.success(`Repository: ${owner}/${repo}${sha ? ` at ${sha}` : ''} (already on GitHub, nothing to push)`);
    await context.saveState((state) => {
      state.github = { ...state.github, owner, repo, fullName: `${owner}/${repo}`, defaultBranch };
    });
  }

  private async commitAndPush(context: DeploymentContext, defaultBranch: string, getToken: () => Promise<string>): Promise<void> {
    const git = await readGitState(context.projectRoot);
    const branch = git.branch ?? defaultBranch;
    const production = productionBranch(context.config);

    // Render and Vercel's Git deployments build the production branch, not
    // whatever is checked out: pushing another branch would ship stale code.
    if (context.target === 'production' && git.branch && git.branch !== production) {
      const proceed = await ui.confirm({
        message: `You are on "${git.branch}", but production is built from "${production}". Push "${git.branch}" anyway?`,
        initialValue: false,
        fallback: false,
      });
      if (!proceed) {
        throw new VibeError('Not on the production branch', {
          provider: 'github',
          reason: `The current branch is "${git.branch}"; production deploys build "${production}".`,
          fix: [
            `Switch first: git checkout ${production} (and merge your changes)`,
            `Or make "${git.branch}" the production branch: set deployment.productionBranch in vibe.config.ts`,
            'Or deploy a preview: vibe-deploy deploy --preview',
          ],
          changesMade: false,
        });
      }
    }

    if (git.dirtyFiles.length > 0 || !git.hasCommits) {
      if (!(await hasGitIdentity(context.projectRoot))) {
        throw new VibeError('Git has no commit identity configured', {
          provider: 'github',
          reason: 'user.name and user.email are not set, so git cannot create a commit.',
          fix: [
            'git config --global user.name "Your Name"',
            'git config --global user.email "you@example.com"',
          ],
          changesMade: false,
        });
      }

      const label = git.hasCommits
        ? `Commit ${git.dirtyFiles.length} uncommitted file(s)?`
        : 'Create the initial commit?';

      // Committing is a safe, reversible step: beginners are not asked.
      const approved = await ui.confirm({ message: label, initialValue: true, fallback: true, advanced: true });

      if (approved) {
        await gitAddAll(context.projectRoot);
        const message = git.hasCommits ? 'Deploy via vibe-deploy' : 'Initial commit';
        const committed = await gitCommit(context.projectRoot, message);
        if (committed) logger.success(git.hasCommits ? 'Changes committed' : 'Initial commit created');
      } else if (!git.hasCommits) {
        throw new VibeError('Nothing to deploy', {
          provider: 'github',
          reason: 'The repository has no commits, and creating one was declined.',
          fix: ['Commit your code, then re-run: vibe-deploy deploy'],
          changesMade: false,
        });
      } else {
        logger.warn('Not committing: GitHub gets the last commit only. (The Vercel CLI, when installed, builds the files in this folder as they are.)');
      }
    }

    let push = await gitPush(context.projectRoot, 'origin', branch);
    const origin = git.remotes.origin;
    if (!push.ok && origin && isGitHubSshRemote(origin)) {
      // An SSH key that is missing or not on GitHub is common; the stored token can push instead.
      logger.warn(`Pushing over SSH failed (${push.message.trim().split('\n')[0]}). Trying HTTPS with your stored GitHub token (not saved anywhere).`);
      const token = await getToken().catch(() => null);
      if (token) {
        const https = await gitPushOverHttps(context.projectRoot, 'origin', branch, token);
        if (https.ok) {
          logger.success(`Pushed ${branch} to origin over HTTPS`);
          logger.info('The remote still uses SSH. To push over SSH again, check your key: ssh -T git@github.com');
          return;
        }
        push = { ok: false, message: `${push.message.trim()}\nOver HTTPS: ${https.message.trim()}` };
      }
    }
    if (push.ok) {
      logger.success(`Pushed ${branch} to origin`);
    } else {
      throw new VibeError('git push failed', {
        provider: 'github',
        reason: push.message,
        fix: [
          'Check that you have write access to the repository.',
          'If the remote has commits you do not, run: git pull --rebase origin ' + branch,
        ],
        changesMade: true,
      });
    }
  }

  async configureEnvironment(): Promise<EnvVarSpec[]> {
    return [];
  }
}

export const githubProvider: Provider = new GitHubProvider();
