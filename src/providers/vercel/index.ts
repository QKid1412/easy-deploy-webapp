/**
 * Vercel provider - hosts the website (enabled when deployment.provider is
 * 'vercel'; a project may instead have only a Render backend).
 *
 * Owns:
 *  - the project (created once, reused forever)
 *  - the production URL, resolved BEFORE the build so that Stripe webhooks and
 *    public asset URLs can be configured in the same run
 *  - pushing the merged environment manifest
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  productionBranch,
  pushesToGitHub,
  usesGitHub,
  vercelAutoDeploy,
  type VibeConfig,
} from '../../config/schema.js';
import type { VercelGitState } from '../../deployment/state.js';
import { VERCEL_APP_ACCESS } from '../../deployment/auto-deploy.js';
import { readGitState } from '../../utils/git.js';
import { ensureGitignore } from '../../config/generate.js';
import { readText, removePath } from '../../utils/fs.js';
import { getCredentials, saveCredentials } from '../../credentials/manager.js';
import type { VercelCredentials } from '../../credentials/types.js';
import { logger } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { VibeError } from '../../utils/errors.js';
import { hasCommand, run } from '../../utils/exec.js';
import { registerSecret } from '../../utils/mask.js';
import { vercelProjectName } from '../../utils/slug.js';
import { sleep } from '../../utils/http.js';
import { targetGroups, type EnvVarSpec } from '../../environment/manifest.js';
import type {
  DeploymentContext,
  PlannedAction,
  Provider,
  SetupOptions,
  ValidationResult,
} from '../types.js';
import {
  VercelClient,
  linkedRepository,
  pickProductionDomain,
  readCliToken,
  resolveVercelToken,
  vercelClient,
  VERCEL_TOKEN_URL,
  type VercelDeployment,
  type VercelDomain,
  type VercelProject,
} from './client.js';
import { promoteIfRolledBack } from './rollback.js';

export interface DeployOutcome {
  url: string;
  deploymentId?: string;
  inspectorUrl?: string;
  /** The one-off deployment URL (https://<project>-<hash>.vercel.app), when known. */
  deploymentUrl?: string;
}

class VercelProvider implements Provider {
  readonly id = 'vercel' as const;
  readonly title = 'Vercel';
  readonly category = 'hosting' as const;
  readonly docsUrl = 'https://vercel.com/docs/rest-api';
  readonly summary = 'Hosting: creates the project, pushes env vars, builds and deploys.';

  isEnabled(config: VibeConfig): boolean {
    return config.deployment.provider === 'vercel';
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------

  async authenticate(options: SetupOptions): Promise<void> {
    ui.heading('Vercel Setup');

    const existing = await getCredentials('vercel');
    if (existing && !options.reconfigure) {
      logger.success('Already configured');
      return;
    }

    const cliAvailable = await hasCommand('vercel');
    const method = await ui.select<'cli' | 'token'>({
      message: 'How would you like to authenticate?',
      advanced: true,
      options: [
        {
          value: 'cli',
          label: 'Vercel CLI login',
          hint: cliAvailable ? 'runs `vercel login`' : '`vercel` is not installed',
        },
        { value: 'token', label: 'Vercel API Token', hint: 'recommended for automation' },
      ],
      initialValue: cliAvailable ? 'cli' : 'token',
      fallback: 'token',
    });

    let token: string | null = null;

    if (method === 'cli') {
      if (!cliAvailable) {
        throw new VibeError('The Vercel CLI is not installed', {
          provider: 'vercel',
          reason: '`vercel` was not found on your PATH.',
          fix: ['Install it: npm i -g vercel', 'Or re-run setup and choose "Vercel API Token".'],
        });
      }

      const whoami = await run('vercel', ['whoami'], { timeout: 30_000 });
      if (!whoami.ok) {
        logger.info('Launching `vercel login` - complete the flow in your browser.');
        const login = await run('vercel', ['login'], { stdio: 'inherit', timeout: 10 * 60 * 1000 });
        if (!login.ok) {
          throw new VibeError('Vercel CLI login did not complete', {
            provider: 'vercel',
            fix: ['Run: vercel login', 'Then re-run: vibe-deploy setup'],
          });
        }
      }

      token = await readCliToken();
      if (!token) {
        // The CLI is logged in but its token is not readable from disk. Rather
        // than guess at internals, ask for an API token explicitly.
        logger.warn('Signed in to the Vercel CLI, but its token could not be read automatically.');
        logger.info(`vibe-deploy needs an access token for project automation: ${VERCEL_TOKEN_URL}`);
        token = await ui.password({
          message: 'Vercel API Token',
          envVar: 'VERCEL_TOKEN',
          validate: (value) => (value.length < 20 ? 'That token looks too short.' : undefined),
        });
      } else {
        logger.success('Reusing the token from your Vercel CLI session');
      }
    } else {
      logger.info(`Create a token at ${VERCEL_TOKEN_URL}`);
      token = await ui.password({
        message: 'API Token',
        envVar: 'VERCEL_TOKEN',
        validate: (value) => (value.length < 20 ? 'That token looks too short.' : undefined),
      });
    }

    registerSecret(token);

    let username = '';
    let teamId: string | null = null;
    let teamSlug: string | null = null;

    if (!options.skipValidation) {
      const probe = new VercelClient(token, null);

      const user = await ui.withSpinner('Validating Vercel credentials', async () => probe.getUser());
      username = user.username;

      logger.success('Vercel authentication successful');
      logger.success(`Account detected: ${user.username}${user.email ? ` (${user.email})` : ''}`);

      const teams = await probe.listTeams();
      if (teams.length > 0) {
        const choice = await ui.select<string>({
          message: 'Vercel Team',
          advanced: true,
          options: [
            { value: '', label: 'Personal Account', hint: user.username },
            ...teams.map((team) => ({ value: team.id, label: team.name, hint: team.slug })),
          ],
          initialValue: '',
          fallback: '',
        });

        if (choice) {
          teamId = choice;
          teamSlug = teams.find((team) => team.id === choice)?.slug ?? null;
        }
      }

      // Confirm the chosen scope can read projects. A missing project is a
      // 404 (returned as null) and fine; a rejected scope throws.
      const scoped = new VercelClient(token, teamId);
      await scoped.getProject('__vibe_deploy_probe__');
      logger.success(`Team/project access confirmed (${teamSlug ?? 'personal account'})`);
    }

    const record: VercelCredentials = { method, token, teamId, teamSlug, username };
    await saveCredentials('vercel', record, {
      account: username || undefined,
      details: { scope: teamSlug ?? 'personal' },
    });

    logger.success('Vercel credentials stored securely');
  }

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  async validate(): Promise<ValidationResult> {
    const credentials = await getCredentials('vercel');
    if (!credentials) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: 'Vercel is not configured',
        fix: ['Run: vibe-deploy setup'],
      };
    }

    try {
      const token = await resolveVercelToken(credentials);
      const client = new VercelClient(token, credentials.teamId ?? null);
      const user = await client.getUser();

      return {
        ok: true,
        account: user.username,
        checks: [
          'Vercel authenticated',
          `Account: ${user.username}`,
          `Scope: ${credentials.teamSlug ?? 'personal account'}`,
        ],
        warnings: (await hasCommand('vercel'))
          ? []
          : ['Vercel CLI not installed - deployments will be triggered from GitHub instead of a local build.'],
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
            : ['Run: vibe-deploy setup', 'Then reconfigure Vercel.'],
      };
    }
  }

  // -------------------------------------------------------------------------
  // Deployment
  // -------------------------------------------------------------------------

  async plan(context: DeploymentContext): Promise<PlannedAction[]> {
    const name = vercelProjectName(context.config.projectName);
    const known = context.state.vercel?.projectId;

    return [
      {
        provider: 'vercel',
        kind: known ? 'reuse' : 'create',
        title: known ? `Reuse Vercel project "${name}"` : `Link or create Vercel project "${name}"`,
        detail: known ? `Project id: ${known}` : 'An existing project with this name is reused.',
      },
      ...(await this.planGitLink(context)),
      ...(context.config.deployment.analytics
        ? [
            {
              provider: 'vercel' as const,
              kind: context.state.vercel?.analyticsEnabled ? ('reuse' as const) : ('update' as const),
              title: context.state.vercel?.analyticsEnabled ? 'Web Analytics already on' : 'Turn on Web Analytics',
              detail: 'Visitor and page-view stats in the Vercel dashboard. Set deployment.analytics to false to skip.',
            },
          ]
        : []),
      ...context.config.deployment.domains.map((name) => ({
        provider: 'vercel' as const,
        kind: 'update' as const,
        title: `Add custom domain ${name} (if missing)`,
        detail: 'Serves once its DNS points at Vercel.',
      })),
      {
        provider: 'vercel',
        kind: 'update',
        title: 'Push environment variables',
        detail: `Target: ${context.target}`,
      },
      {
        provider: 'vercel',
        kind: 'update',
        title: !(await hasCommand('vercel'))
          ? 'Build on Vercel'
          : buildsRemotely(context.config)
            ? 'Upload with the Vercel CLI and build on Vercel'
            : 'Build locally with the Vercel CLI',
        ...(buildsRemotely(context.config) && (await hasCommand('vercel'))
          ? { detail: 'A Next.js build made on Windows writes symlinks with Windows paths that break on Vercel.' }
          : {}),
      },
      {
        provider: 'vercel',
        kind: 'create',
        title: `Deploy to ${context.target}`,
      },
      ...(context.target === 'production' && context.state.lastRollback?.website?.pendingPromotion
        ? [
            {
              provider: 'vercel' as const,
              kind: 'update' as const,
              title: 'Promote the new deployment to production',
              detail: 'Production was rolled back, so Vercel does not switch to new deployments by itself.',
            },
          ]
        : []),
    ];
  }

  /** The link or unlink step for deployment.autoDeploy. */
  private async planGitLink(context: DeploymentContext): Promise<PlannedAction[]> {
    const { config } = context;
    if (!usesGitHub(config)) return [];
    const branch = productionBranch(config);
    const known = context.state.vercel?.git;
    const repo = await plannedRepository(context);
    const label = repo ?? 'the GitHub repository';

    if (vercelAutoDeploy(config)) {
      const linked = known?.status === 'linked' && (!repo || sameRepository(known.repo, repo));
      return [
        {
          provider: 'vercel',
          kind: linked ? 'reuse' : 'update',
          title: linked
            ? `Keep ${known?.repo ?? label} linked (auto-deploy on: ${branch} → production)`
            : `Link ${label} (auto-deploy on: pushes to ${branch} deploy production, other branches previews)`,
          detail: linked
            ? 'Set deployment.autoDeploy to false to turn it off.'
            : 'A link to another repository is left as it is. If Vercel cannot see the repository, the deploy continues with a warning. Set deployment.autoDeploy to false to turn it off.',
        },
      ];
    }
    if (known?.status === 'linked' && known.repo) {
      return [
        {
          provider: 'vercel',
          kind: 'update',
          title: `Unlink ${known.repo} (auto-deploy off; asks first)`,
          detail: 'Pushes stop deploying the website; it is deployed by vibe-deploy only.',
        },
      ];
    }
    return [
      {
        provider: 'vercel',
        kind: 'skip',
        title: 'Auto-deploy off: no repository linked',
        detail: known ? undefined : 'A repository linked in Vercel is unlinked, after asking.',
      },
    ];
  }

  /**
   * Creates or adopts the project and resolves the production URL.
   * Idempotent: an existing project with the same name is always reused.
   */
  async provision(context: DeploymentContext): Promise<void> {
    const { client } = await vercelClient();
    const name = vercelProjectName(context.config.projectName);

    const recordedId = context.state.vercel?.projectId;
    let project = await client.getProject(recordedId ?? name);
    // A recorded id can vanish (switched team, deleted project): look the name
    // up before creating, or creating would collide with an existing project.
    if (!project && recordedId) project = await client.getProject(name);

    const autoDeploy = vercelAutoDeploy(context.config);
    // The repository the GitHub step confirmed this run (stale state is ignored once GitHub is off).
    const repo = usesGitHub(context.config) ? context.state.github?.fullName : undefined;
    if (!autoDeploy && repo && !(await hasCommand('vercel'))) {
      // Without the CLI the website is deployed from GitHub through Vercel's
      // git link, which auto-deploy off removes: stop before unlinking it.
      throw new VibeError('No way to deploy the website with auto-deploy off', {
        provider: 'vercel',
        reason:
          'The Vercel CLI is not installed, so the website would be deployed from GitHub through the repository link - which deployment.autoDeploy: false removes.',
        fix: ['Install the Vercel CLI: npm i -g vercel  (then re-run: vibe-deploy deploy)', 'Or set deployment.autoDeploy to true in vibe.config.ts'],
        changesMade: pushesToGitHub(context.config),
      });
    }

    if (project) {
      logger.success(`Project connected: ${project.name}`);
    } else {
      project = await client.createProject({
        name,
        framework: context.config.deployment.framework ?? null,
        gitRepository: repo && autoDeploy ? { type: 'github', repo } : undefined,
        rootDirectory: context.config.deployment.rootDirectory,
        buildCommand: context.config.deployment.buildCommand ?? null,
        installCommand: context.config.deployment.installCommand ?? null,
        outputDirectory: context.config.deployment.outputDirectory ?? null,
      });
      logger.success(`Project created: ${project.name}`);

      await context.saveState((state) => {
        state.vercel = { ...state.vercel, createdByVibeDeploy: true };
      });
    }

    await this.syncGitLink(context, client, project, repo, autoDeploy);

    const domains = await client.listDomains(project.id).catch(() => []);
    await this.addCustomDomains(context, client, project.id, domains);
    const domain = pickProductionDomain(domains, project.name);
    const url = domain ? `https://${domain}` : undefined;

    if (url) {
      context.deploymentUrl = url;
      logger.step(`Production URL: ${url}`);
    }

    await context.saveState((state) => {
      state.vercel = {
        ...state.vercel,
        projectId: project.id,
        projectName: project.name,
        teamId: client.teamId,
        productionUrl: url ?? state.vercel?.productionUrl,
      };
    });

    await this.enableAnalytics(context, client, project.id);
  }

  /**
   * Makes the project's git link match deployment.autoDeploy, and records
   * the outcome for `status`. Never fails the deploy, never re-points a link
   * to another repository, and asks before unlinking one.
   */
  private async syncGitLink(
    context: DeploymentContext,
    client: VercelClient,
    project: VercelProject,
    repo: string | undefined,
    autoDeploy: boolean,
  ): Promise<void> {
    const branch = productionBranch(context.config);
    const record = (git: Omit<VercelGitState, 'checkedAt'>): VercelGitState => ({ ...git, checkedAt: new Date().toISOString() });
    const current = linkedRepository(project.link);
    let result: VercelGitState;

    if (autoDeploy && repo) {
      if (sameRepository(current, repo)) {
        result = record({ status: 'linked', repo: current ?? repo, expected: repo, productionBranch: project.link?.productionBranch });
        logger.success(`Auto-deploy on: ${repo} is linked`);
      } else if (current) {
        result = record({ status: 'other-repo', repo: current, expected: repo, productionBranch: project.link?.productionBranch });
      } else {
        result = await this.linkRepository(client, project.id, repo, record);
      }
    } else if (context.config.deployment.autoDeploy === false && current) {
      result = await this.unlinkRepository(client, project, current, record);
    } else {
      // Off with nothing linked, or no repository known: what Vercel has stays as it is.
      result = record(
        current ? { status: 'linked', repo: current, productionBranch: project.link?.productionBranch } : { status: 'unlinked' },
      );
      if (context.config.deployment.autoDeploy === false) logger.step('Auto-deploy off: no repository is linked');
    }

    if (result.status === 'other-repo') {
      logger.warn(
        `Auto-deploy is not working: the Vercel project is linked to ${result.repo}, not ${result.expected}. ` +
          'vibe-deploy never re-points a link someone set up. To use this repository, disconnect it in Vercel (project → Settings → Git) and deploy again; ' +
          'or set deployment.autoDeploy to false.',
      );
    }
    if (result.status === 'linked' && result.productionBranch && result.productionBranch !== branch) {
      logger.warn(
        `Vercel builds production from "${result.productionBranch}", but this project's production branch is "${branch}". ` +
          "Vercel's REST API cannot change it: set it in Vercel (project → Settings → Git → Production Branch), " +
          `or set deployment.productionBranch to "${result.productionBranch}".`,
      );
    }

    await context.saveState((state) => {
      state.vercel = { ...state.vercel, git: result };
    });
  }

  private async linkRepository(
    client: VercelClient,
    projectId: string,
    repo: string,
    record: (git: Omit<VercelGitState, 'checkedAt'>) => VercelGitState,
  ): Promise<VercelGitState> {
    let failure: unknown;
    try {
      await client.linkRepository(projectId, repo);
    } catch (error) {
      failure = error;
    }
    // Read the link back: it says which branch is production, and after a
    // failure whether the repository is linked anyway (another run, or the dashboard).
    const after = await client.getProject(projectId).catch(() => null);
    const linked = linkedRepository(after?.link);
    // A request that succeeded counts only when the project couldn't be read back.
    if (sameRepository(linked, repo) || (!failure && !after)) {
      logger.success(`Linked ${repo}: auto-deploy on, every push deploys`);
      return record({ status: 'linked', repo: linked ?? repo, expected: repo, productionBranch: after?.link?.productionBranch ?? undefined });
    }
    if (linked) return record({ status: 'other-repo', repo: linked, expected: repo, productionBranch: after?.link?.productionBranch ?? undefined });

    const detail = failure instanceof VibeError ? failure.reason ?? failure.message : failure instanceof Error ? failure.message : 'the link did not take';
    logger.warn(
      `Auto-deploy is not working: Vercel can't see ${repo} (${detail}). Its GitHub app needs access to the repository, which private ones often lack. ` +
        `Give the Vercel GitHub app access in ${VERCEL_APP_ACCESS}, then run: vibe-deploy deploy. This deploy continues.`,
    );
    return record({ status: 'no-access', expected: repo });
  }

  private async unlinkRepository(
    client: VercelClient,
    project: VercelProject,
    current: string,
    record: (git: Omit<VercelGitState, 'checkedAt'>) => VercelGitState,
  ): Promise<VercelGitState> {
    const kept = record({ status: 'linked', repo: current, productionBranch: project.link?.productionBranch });
    // Interactive runs are asked (default no); others follow vibe.config.ts.
    const approved = await ui.confirm({
      message: `deployment.autoDeploy is false, but the Vercel project is linked to ${current}, so every push deploys. Unlink it? (pushes will stop deploying the website)`,
      initialValue: false,
      fallback: true,
    });
    if (!approved) {
      logger.warn(
        `Kept the link to ${current}: Vercel still deploys every push. Set deployment.autoDeploy to true to stop this question, or answer yes next time.`,
      );
      return kept;
    }
    try {
      await client.unlinkRepository(project.id);
    } catch (error) {
      logger.warn(
        `Couldn't unlink ${current} (${error instanceof Error ? error.message : String(error)}), so Vercel still deploys every push. ` +
          'Disconnect it in Vercel: project → Settings → Git → Disconnect.',
      );
      return kept;
    }
    logger.success(`Unlinked ${current} from the Vercel project: pushes no longer deploy the website (deployment.autoDeploy is false)`);
    return record({ status: 'unlinked' });
  }

  /**
   * Adds the custom domains from `deployment.domains` that the project does
   * not have yet (never removes one), and says which still need DNS. A new
   * domain is pushed onto `domains` so the production URL can use it once
   * Vercel reports it verified.
   */
  private async addCustomDomains(
    context: DeploymentContext,
    client: Awaited<ReturnType<typeof vercelClient>>['client'],
    projectId: string,
    domains: VercelDomain[],
  ): Promise<void> {
    const have = new Set(domains.map((domain) => domain.name.toLowerCase()));
    for (const name of context.config.deployment.domains) {
      if (have.has(name.toLowerCase())) continue;
      try {
        domains.push(await client.addDomain(projectId, name));
        logger.success(`Custom domain added: ${name}`);
      } catch (error) {
        logger.warn(`Couldn't add ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const domain of domains) {
      if (!domain.verified && context.config.deployment.domains.some((name) => name.toLowerCase() === domain.name.toLowerCase())) {
        logger.warn(`${domain.name} is not verified yet - point its DNS at Vercel (the project's Domains page shows the records).`);
      }
    }
  }

  /**
   * Turns on Web Analytics once. Never fails the deploy: analytics is a
   * nice-to-have, and the dashboard's Enable button does the same thing.
   */
  private async enableAnalytics(
    context: DeploymentContext,
    client: Awaited<ReturnType<typeof vercelClient>>['client'],
    projectId: string,
  ): Promise<void> {
    if (!context.config.deployment.analytics || context.state.vercel?.analyticsEnabled) return;
    try {
      await client.setWebAnalytics(projectId, true);
      logger.success('Web Analytics turned on');
      await context.saveState((state) => {
        state.vercel = { ...state.vercel, analyticsEnabled: true };
      });
    } catch (error) {
      logger.warn(
        `Couldn't turn on Web Analytics automatically (${error instanceof Error ? error.message : String(error)}). ` +
          'Turn it on in the Vercel dashboard: your project → Analytics → Enable.',
      );
    }
  }

  /** Vercel itself contributes only the public site URL. */
  async configureEnvironment(context: DeploymentContext): Promise<EnvVarSpec[]> {
    const url = context.deploymentUrl ?? context.state.vercel?.productionUrl;
    if (!url) return [];

    return [
      {
        key: 'NEXT_PUBLIC_APP_URL',
        value: url,
        targets: ['production', 'preview', 'development'],
        sensitive: false,
        source: 'vercel',
        description: 'Public base URL of the deployment.',
      },
    ];
  }

  // -------------------------------------------------------------------------
  // Environment push + deploy (called by the deployment engine)
  // -------------------------------------------------------------------------

  /**
   * Upserts every variable in the merged manifest. `pushed` counts keys that
   * were new; `unchanged` counts keys that already existed (their values are
   * still overwritten).
   */
  async pushEnvironment(
    context: DeploymentContext,
    specs: EnvVarSpec[],
  ): Promise<{ pushed: number; unchanged: number }> {
    const projectId = context.state.vercel?.projectId;
    if (!projectId) {
      throw new VibeError('Vercel project is not linked yet', {
        provider: 'vercel',
        fix: ['Run: vibe-deploy deploy  (the project is created automatically)'],
      });
    }

    const { client } = await vercelClient();
    const existing = await client.listEnv(projectId).catch(() => []);
    const existingKeys = new Map(existing.map((variable) => [variable.key, variable]));

    // A variable with per-target values (the Neon preview branch) becomes one
    // Vercel variable per distinct value.
    const payload = specs
      .filter((spec) => spec.targets.length > 0)
      .flatMap((spec) =>
        targetGroups(spec).map((group) => ({
          key: spec.key,
          value: group.value,
          target: group.targets,
          // Secrets are encrypted at rest. Anyone with access to the project can
          // still reveal them (dashboard, `vercel env pull`), which the CLI build
          // path needs; public values stay plain so they can be inspected.
          type: (spec.sensitive ? 'encrypted' : 'plain') as 'encrypted' | 'plain',
          comment: spec.description,
        })),
      );

    // Vercel refuses a second variable with the same key on an overlapping
    // target, and upsert only replaces one with the same targets. So when the
    // split changes (one value for all targets <-> per-target values), the
    // old variables of that key go first. Branch-specific ones are not ours.
    const sameTargets = (a: string[], b: string[]) => a.length === b.length && a.every((target) => b.includes(target));
    const stale = existing.filter((variable) => {
      if (variable.gitBranch) return false;
      const targets = Array.isArray(variable.target) ? variable.target : [variable.target];
      const ours = payload.filter((entry) => entry.key === variable.key);
      return (
        ours.length > 0 &&
        !ours.some((entry) => sameTargets(entry.target, targets)) &&
        ours.some((entry) => entry.target.some((target) => targets.includes(target)))
      );
    });
    for (const variable of stale) await client.deleteEnv(projectId, variable.id);

    await client.upsertEnv(projectId, payload);

    const keys = new Set(payload.map((variable) => variable.key));
    const created = [...keys].filter((key) => !existingKeys.has(key)).length;
    return { pushed: created, unchanged: keys.size - created };
  }

  /**
   * Builds and deploys.
   *
   * Preferred path: the Vercel CLI builds locally (`vercel build`) and uploads
   * the prebuilt output, so build errors surface immediately in this terminal.
   * Fallback: trigger a Git deployment through the REST API.
   */
  async deploy(context: DeploymentContext): Promise<DeployOutcome> {
    const { client, token, credentials } = await vercelClient();
    const projectId = context.state.vercel?.projectId;
    const projectName = context.state.vercel?.projectName ?? vercelProjectName(context.config.projectName);

    if (!projectId) {
      throw new VibeError('Vercel project is not linked', { provider: 'vercel' });
    }

    if (await hasCommand('vercel')) {
      const orgId = await resolveOrgId(client, projectId, context.state.vercel?.teamId ?? credentials.teamId ?? null);
      const outcome = await this.deployWithCli(context, token, credentials.teamSlug ?? null, projectName, projectId, orgId);
      return this.afterProductionDeploy(context, client, projectId, outcome);
    }

    logger.step('Vercel CLI not found - triggering a Git deployment instead');

    const github = context.state.github;
    if (!github?.owner || !github.repo) {
      throw new VibeError('Cannot deploy without a build source', {
        provider: 'vercel',
        reason: 'The Vercel CLI is not installed and the project has no linked GitHub repository.',
        fix: [
          'Install the Vercel CLI: npm i -g vercel',
          'Or enable GitHub in vibe.config.ts so deployments can be triggered from the repository.',
        ],
        changesMade: true,
      });
    }

    const ref =
      context.config.deployment.productionBranch ?? context.config.github?.defaultBranch ?? github.defaultBranch ?? 'main';
    const deployment = await client.createGitDeployment({
      name: projectName,
      project: projectId,
      target: context.target === 'production' ? 'production' : null,
      org: github.owner,
      repo: github.repo,
      ref,
    });

    const ready = await this.waitForDeployment(client, deployment.id);
    const url =
      context.target === 'production' && context.deploymentUrl
        ? context.deploymentUrl
        : ready.alias?.[0]
          ? `https://${ready.alias[0]}`
          : `https://${ready.url}`;

    return this.afterProductionDeploy(context, client, projectId, {
      url,
      deploymentId: ready.id,
      inspectorUrl: ready.inspectorUrl,
    });
  }

  /**
   * After `vibe-deploy rollback` (or a rollback in the dashboard) Vercel no
   * longer moves production to new deployments by itself, so a production
   * deploy promotes the deployment it just made. See ./rollback.ts.
   */
  private async afterProductionDeploy(
    context: DeploymentContext,
    client: VercelClient,
    projectId: string,
    outcome: DeployOutcome,
  ): Promise<DeployOutcome> {
    if (context.target !== 'production') return outcome;
    const recorded = Boolean(context.state.lastRollback?.website?.pendingPromotion);
    let deploymentId = outcome.deploymentId;
    if (!deploymentId && outcome.deploymentUrl) {
      const host = new URL(outcome.deploymentUrl).host;
      deploymentId = (await client.getDeployment(host).catch(() => null))?.id;
    }
    if (!deploymentId) {
      if (recorded) {
        logger.warn(
          'The project was rolled back, and the new deployment could not be identified to promote it. ' +
            'If the site still shows the old version: Vercel dashboard -> Deployments -> the newest one -> Promote.',
        );
      }
      return outcome;
    }
    await promoteIfRolledBack(client, projectId, deploymentId, recorded);
    return { ...outcome, deploymentId };
  }

  /**
   * `vercel pull` writes the project's real, decrypted settings into
   * .vercel/.env.<environment>.local. They are needed only for the build, so
   * they are git-ignored first and deleted afterwards, whatever happens.
   */
  private async deployWithCli(
    context: DeploymentContext,
    token: string,
    scope: string | null,
    projectName: string,
    projectId: string,
    orgId: string | null,
  ): Promise<DeployOutcome> {
    await ensureGitignore(context.projectRoot).catch(() => []);
    try {
      return await this.buildAndDeployWithCli(context, token, scope, projectName, projectId, orgId);
    } finally {
      for (const file of await pulledEnvFiles(context.projectRoot)) await removePath(file).catch(() => undefined);
    }
  }

  private async buildAndDeployWithCli(
    context: DeploymentContext,
    token: string,
    scope: string | null,
    projectName: string,
    projectId: string,
    orgId: string | null,
  ): Promise<DeployOutcome> {
    const cwd = context.projectRoot;
    const production = context.target === 'production';
    const baseArgs = scope ? ['--scope', scope] : [];
    const env = { ...process.env, ...cliEnvironment(token, orgId, projectId) };

    if (buildsRemotely(context.config)) {
      logger.step('Uploading the code for Vercel to build (a Next.js build made on Windows does not run on Vercel)');
      return this.uploadWithCli(context, env, baseArgs, projectName, false);
    }

    // 1. Pull project settings + environment so the local build matches Vercel.
    const pull = await run(
      'vercel',
      ['pull', '--yes', `--environment=${production ? 'production' : 'preview'}`, ...baseArgs],
      { cwd, env, timeout: 180_000 },
    );
    if (!pull.ok) {
      throw new VibeError('vercel pull failed', {
        provider: 'vercel',
        reason: pull.stderr || pull.stdout,
        fix: ['Run `vercel pull` manually to see the full output.'],
        changesMade: true,
      });
    }
    // Values set in the Vercel dashboard were never seen by the masker; build
    // output (shown on failure and kept in the log) must not reveal them.
    await registerPulledSecrets(cwd);

    // 2. Build locally so failures are visible here, not in a web dashboard.
    const build = await run('vercel', ['build', ...(production ? ['--prod'] : []), ...baseArgs], {
      cwd,
      env,
      timeout: 20 * 60 * 1000,
    });
    if (!build.ok && isWindowsSymlinkFailure(build.stderr || build.stdout)) {
      // Windows refuses the symlinks `vercel build` writes (without Developer
      // Mode or admin rights), and the ones it does write hold absolute D:\
      // paths that break on Vercel's Linux servers: let Vercel build instead.
      logger.warn('The local build could not create symlinks (EPERM), which Windows often refuses. Uploading the code for Vercel to build instead.');
      return this.uploadWithCli(context, env, baseArgs, projectName, false);
    }
    if (!build.ok) {
      throw new VibeError('Build failed', {
        provider: 'vercel',
        reason: tail(build.stderr || build.stdout, 40),
        fix: [
          'Fix the build errors above, then re-run: vibe-deploy deploy',
          'Reproduce locally with: npm run build',
        ],
        changesMade: true,
      });
    }
    logger.success('Build successful');

    // 3. Upload the prebuilt output.
    return this.uploadWithCli(context, env, baseArgs, projectName, true);
  }

  /**
   * `vercel deploy`: the prebuilt output, or (prebuilt false) the source,
   * which Vercel then builds on its own servers.
   */
  private async uploadWithCli(
    context: DeploymentContext,
    env: NodeJS.ProcessEnv,
    baseArgs: string[],
    projectName: string,
    prebuilt: boolean,
  ): Promise<DeployOutcome> {
    const production = context.target === 'production';
    const deploy = await run(
      'vercel',
      ['deploy', ...(prebuilt ? ['--prebuilt'] : []), ...(production ? ['--prod'] : []), '--yes', ...baseArgs],
      { cwd: context.projectRoot, env, timeout: 20 * 60 * 1000 },
    );
    if (!deploy.ok) {
      throw new VibeError(prebuilt ? 'Deployment failed' : 'Build or deployment on Vercel failed', {
        provider: 'vercel',
        reason: tail(deploy.stderr || deploy.stdout, 40),
        fix: [
          prebuilt ? 'Check the output above, then re-run: vibe-deploy deploy' : 'Read the build log: the "Inspect" link above, or the Vercel dashboard',
          ...(prebuilt ? [] : ['Reproduce locally with: npm run build']),
        ],
        changesMade: true,
      });
    }
    if (!prebuilt) logger.success('Built and deployed on Vercel');

    // The CLI prints the one-off deployment URL. Production keeps the resolved
    // production address: state, env vars and the health check all use it.
    const unique = extractDeploymentUrl(deploy.stdout);
    const url =
      (context.target === 'production' ? context.deploymentUrl : undefined) ?? unique ?? context.deploymentUrl ?? `https://${projectName}.vercel.app`;
    return { url, ...(unique ? { deploymentUrl: unique } : {}) };
  }

  private async waitForDeployment(
    client: VercelClient,
    deploymentId: string,
    timeoutMs = 20 * 60 * 1000,
  ): Promise<VercelDeployment> {
    const started = Date.now();
    const spin = ui.spinner();
    spin.start('Building on Vercel');

    try {
      for (;;) {
        const deployment = await client.getDeployment(deploymentId);
        const state = deployment.readyState ?? deployment.status;

        if (state === 'READY') {
          spin.stop('Build successful');
          return deployment;
        }
        if (state === 'ERROR' || state === 'CANCELED') {
          spin.stop('Build failed', 1);
          throw new VibeError(`Vercel deployment ${String(state).toLowerCase()}`, {
            provider: 'vercel',
            reason: 'The remote build did not complete successfully.',
            fix: [
              deployment.inspectorUrl
                ? `Inspect the build log: ${deployment.inspectorUrl}`
                : 'Open the Vercel dashboard to read the build log.',
            ],
            changesMade: true,
          });
        }

        if (Date.now() - started > timeoutMs) {
          spin.stop('Timed out', 1);
          throw new VibeError('Timed out waiting for the Vercel build', {
            provider: 'vercel',
            fix: ['The build may still finish - check the Vercel dashboard.'],
            changesMade: true,
          });
        }

        spin.message(`Building on Vercel (${state ?? 'queued'})`);
        await sleep(4000);
      }
    } catch (error) {
      spin.stop(undefined, 1);
      throw error;
    }
  }
}

/**
 * The repository a deploy would link, for the plan: the last deploy's, else
 * the one named with push: false, else origin's, else github.repository.
 */
async function plannedRepository(context: DeploymentContext): Promise<string | null> {
  const named = context.config.github?.repository;
  if (context.state.github?.fullName) return context.state.github.fullName;
  if (context.config.github?.push === false && named) return named;
  const git = await readGitState(context.projectRoot);
  if (git.githubRepo) return `${git.githubRepo.owner}/${git.githubRepo.repo}`;
  return named?.includes('/') ? named : null;
}

/**
 * Next.js on Windows is built by Vercel, not locally: `vercel build` there
 * writes symlinks with absolute Windows paths into the output, which break
 * on Vercel's Linux servers.
 */
export function buildsRemotely(config: VibeConfig, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && config.deployment.framework === 'nextjs';
}

/** `vercel build` failed because Windows refused to create a symlink. */
export function isWindowsSymlinkFailure(output: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && /EPERM[^\n]*symlink/i.test(output);
}

/** GitHub owner and repository names are case-insensitive. */
function sameRepository(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

/** Extracts the last `*.vercel.app` URL the CLI printed (the deployment URL). */
export function extractDeploymentUrl(output: string): string | null {
  const matches = output.match(/https:\/\/[^\s]+\.vercel\.app/g);
  if (!matches || matches.length === 0) return null;
  return matches[matches.length - 1];
}

/**
 * The project's owner, which the CLI expects in VERCEL_ORG_ID: the team id for
 * a team project, the user id for a personal one (the `orgId` that
 * `vercel link` writes). Null when it cannot be found.
 */
export async function resolveOrgId(
  client: Pick<VercelClient, 'getProject' | 'getUser'>,
  projectId: string,
  teamId: string | null,
): Promise<string | null> {
  if (teamId) return teamId;
  const project = await client.getProject(projectId).catch(() => null);
  if (project?.accountId) return project.accountId;
  const user = await client.getUser().catch(() => null);
  return user?.id ?? null;
}

/**
 * Environment for the Vercel CLI. The token goes in VERCEL_TOKEN, never on the
 * command line where other processes can read it. The org and project ids are
 * set together or not at all: the CLI rejects one without the other.
 */
export function cliEnvironment(token: string, orgId: string | null, projectId: string): Record<string, string> {
  return orgId
    ? { VERCEL_TOKEN: token, VERCEL_ORG_ID: orgId, VERCEL_PROJECT_ID: projectId }
    : { VERCEL_TOKEN: token };
}

function tail(text: string, lines: number): string {
  return text.split('\n').slice(-lines).join('\n');
}

export const vercelProvider = new VercelProvider();

/** The settings files `vercel pull` writes (real values, decrypted). */
async function pulledEnvFiles(cwd: string): Promise<string[]> {
  const directory = join(cwd, '.vercel');
  const names = await readdir(directory).catch(() => [] as string[]);
  return names.filter((name) => /^\.env\..+\.local$/.test(name)).map((name) => join(directory, name));
}

const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_KEY|_KEY$|DATABASE_URL|_DSN$)/;
const PUBLIC_NAME = /^(NEXT_PUBLIC_|VITE_|PUBLIC_|NUXT_PUBLIC_|REACT_APP_)/;

/** Registers secret-looking pulled values with the masker (public ones stay readable in logs). */
async function registerPulledSecrets(cwd: string): Promise<void> {
  for (const file of await pulledEnvFiles(cwd)) {
    for (const line of ((await readText(file)) ?? '').split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (!match || PUBLIC_NAME.test(match[1]) || !SECRET_NAME.test(match[1])) continue;
      const value = match[2].trim().replace(/^"(.*)"$/, '$1');
      if (value.length >= 8) registerSecret(value);
    }
  }
}
