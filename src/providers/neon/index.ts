/**
 * Neon PostgreSQL provider.
 *
 * Provisioning rules:
 *  - a project recorded in .vibe-deploy/state.json is always reused;
 *  - otherwise a project with the same name is adopted;
 *  - only when neither exists is a new project created.
 *
 * The connection string is fetched fresh on every deploy (it embeds a
 * password, so it is never written to the project directory) and is registered
 * with the masker before it can reach a log line.
 */
import type { VibeConfig } from '../../config/schema.js';
import { getCredentials, saveCredentials } from '../../credentials/manager.js';
import type { NeonCredentials } from '../../credentials/types.js';
import { logger } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { VibeError } from '../../utils/errors.js';
import { hasCommand, run } from '../../utils/exec.js';
import { previewConnectionString, registerSecret } from '../../utils/mask.js';
import { neonProjectName } from '../../utils/slug.js';
import type { EnvVarSpec } from '../../environment/manifest.js';
import type {
  DeploymentContext,
  PlannedAction,
  Provider,
  SetupOptions,
  ValidationResult,
} from '../types.js';
import {
  NeonClient,
  NEON_API_KEY_URL,
  NEON_REGIONS,
  neonClient,
  regionLabel,
} from './client.js';

class NeonProvider implements Provider {
  readonly id = 'neon' as const;
  readonly title = 'Neon PostgreSQL';
  readonly category = 'database' as const;
  readonly docsUrl = 'https://neon.tech/docs/reference/api-reference';
  readonly summary = 'Serverless Postgres: provisions the database and supplies DATABASE_URL.';

  isEnabled(config: VibeConfig): boolean {
    return config.services.database === 'neon';
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------

  async authenticate(options: SetupOptions): Promise<void> {
    ui.heading('Neon PostgreSQL');

    const existing = await getCredentials('neon');
    if (existing && !options.reconfigure) {
      logger.success('Already configured');
      return;
    }

    const cliAvailable = await hasCommand('neonctl');
    const method = await ui.select<'apiKey' | 'cli'>({
      message: 'Authentication method',
      advanced: true,
      options: [
        { value: 'apiKey', label: 'Neon API Key', hint: 'recommended' },
        {
          value: 'cli',
          label: 'Neon CLI Login',
          hint: cliAvailable ? 'runs `neonctl auth`' : '`neonctl` is not installed',
        },
      ],
      initialValue: 'apiKey',
      fallback: 'apiKey',
    });

    if (method === 'cli') {
      if (!cliAvailable) {
        throw new VibeError('The Neon CLI is not installed', {
          provider: 'neon',
          reason: '`neonctl` was not found on your PATH.',
          fix: ['Install it: npm i -g neonctl', 'Or re-run setup and choose "Neon API Key".'],
        });
      }
      logger.info('Launching `neonctl auth` - complete the flow in your browser.');
      const auth = await run('neonctl', ['auth'], { stdio: 'inherit', timeout: 10 * 60 * 1000 });
      if (!auth.ok) {
        throw new VibeError('Neon CLI login did not complete', {
          provider: 'neon',
          fix: ['Run: neonctl auth', 'Then re-run: vibe-deploy setup'],
        });
      }
      logger.info(
        'The Neon CLI stores a session, not a reusable API key. Paste an API key so deployments can run unattended.',
      );
    }

    logger.info(`Create an API key at ${NEON_API_KEY_URL}`);
    const apiKey = await ui.password({
      message: 'API Key',
      envVar: 'NEON_API_KEY',
      validate: (value) => (value.length < 20 ? 'That key looks too short.' : undefined),
    });
    registerSecret(apiKey);

    let orgId: string | null = null;
    let orgName = 'Personal';

    if (!options.skipValidation) {
      const client = new NeonClient(apiKey);

      const user = await ui.withSpinner('Validating Neon credentials', async () =>
        client.getCurrentUser(),
      );

      logger.success('Neon authenticated');
      logger.success(`Account: ${user.email ?? user.login ?? user.id}`);

      const organizations = await client.listOrganizations().catch(() => []);
      if (organizations.length > 0) {
        const choice = await ui.select<string>({
          message: 'Organization',
          advanced: true,
          options: [
            { value: '', label: 'Personal' },
            ...organizations.map((organization) => ({
              value: organization.id,
              label: organization.name,
              hint: organization.handle,
            })),
          ],
          initialValue: '',
          fallback: '',
        });
        if (choice) {
          orgId = choice;
          orgName = organizations.find((organization) => organization.id === choice)?.name ?? choice;
        }
      }
      logger.success(`Organization detected: ${orgName}`);
      logger.success('Database provisioning available');
    }

    const defaultRegion = await ui.select<string>({
      message: 'Default region',
      advanced: true,
      options: NEON_REGIONS.map((region) => ({ value: region.id, label: region.label, hint: region.id })),
      initialValue: 'aws-us-east-2',
      fallback: 'aws-us-east-2',
    });

    const record: NeonCredentials = { method, apiKey, orgId, orgName, defaultRegion };
    await saveCredentials('neon', record, {
      account: orgName,
      details: { region: defaultRegion },
    });

    logger.success('Neon credentials stored securely');
  }

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  async validate(): Promise<ValidationResult> {
    const credentials = await getCredentials('neon');
    if (!credentials?.apiKey) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: 'Neon is not configured',
        fix: ['Run: vibe-deploy setup'],
      };
    }

    try {
      const client = new NeonClient(credentials.apiKey);
      const user = await client.getCurrentUser();
      const projects = await client.listProjects(credentials.orgId).catch(() => []);

      return {
        ok: true,
        account: credentials.orgName ?? user.email,
        checks: [
          'Neon authenticated',
          `Organization: ${credentials.orgName ?? 'Personal'}`,
          `Database provisioning available (${projects.length} existing project(s))`,
        ],
        warnings: [],
      };
    } catch (error) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: error instanceof Error ? error.message : String(error),
        fix: ['Run: vibe-deploy setup', 'Then reconfigure Neon with a fresh API key.'],
      };
    }
  }

  // -------------------------------------------------------------------------
  // Deployment
  // -------------------------------------------------------------------------

  async plan(context: DeploymentContext): Promise<PlannedAction[]> {
    const settings = context.config.database?.neon;
    const name = settings?.projectName ?? neonProjectName(context.config.projectName);
    const known = context.state.neon?.projectId ?? settings?.projectId;

    return [
      {
        provider: 'neon',
        kind: known ? 'reuse' : 'create',
        title: known ? `Reuse Neon project "${name}"` : `Create or reuse Neon project "${name}"`,
        detail: known
          ? `Project id: ${known}`
          : `Region: ${regionLabel(settings?.region ?? 'aws-us-east-2')}`,
      },
      {
        provider: 'neon',
        kind: 'verify',
        title: 'Fetch the connection string and set DATABASE_URL',
        detail: `${settings?.pooled === false ? 'Direct' : 'Pooled'} connection to "${settings?.databaseName ?? 'neondb'}"`,
      },
    ];
  }

  async provision(context: DeploymentContext): Promise<void> {
    const { client, credentials } = await neonClient();
    const settings = context.config.database?.neon;
    const projectName = settings?.projectName ?? neonProjectName(context.config.projectName);
    const region = settings?.region ?? credentials.defaultRegion ?? 'aws-us-east-2';

    // 1. Reuse the pinned project (vibe.config.ts wins over state), if it still exists.
    if (settings?.projectId && context.state.neon?.projectId && settings.projectId !== context.state.neon.projectId) {
      logger.warn(`database.neon.projectId (${settings.projectId}) differs from the last deploy's project; using ${settings.projectId}.`);
    }
    const recordedId = settings?.projectId ?? context.state.neon?.projectId;
    let project = recordedId ? await client.getProject(recordedId) : null;

    if (project) {
      logger.success(`Database ready: ${project.name}`);
    } else {
      // 2. Adopt a project with the same name.
      project = await client.findProjectByName(projectName, credentials.orgId);

      if (project) {
        logger.success(`Reusing existing Neon project: ${project.name}`);
      } else {
        // 3. Create one.
        const created = await ui.withSpinner(
          `Creating Neon project "${projectName}" in ${regionLabel(region)}`,
          async () =>
            client.createProject({
              name: projectName,
              regionId: region,
              orgId: credentials.orgId,
              databaseName: settings?.databaseName ?? 'neondb',
            }),
        );
        project = created.project;
        logger.success(`Database created: ${project.name}`);

        await context.saveState((state) => {
          state.neon = { ...state.neon, createdByVibeDeploy: true };
        });
      }
    }

    // Resolve the branch / database / role we should connect to.
    const branches = await client.listBranches(project.id);
    const wantedBranch = settings?.branch ?? 'main';
    const named = branches.find((candidate) => candidate.name === wantedBranch);
    if (!named && wantedBranch !== 'main') {
      // Never guess: falling back to another branch could point production at
      // development data.
      throw new VibeError(`Neon branch "${wantedBranch}" does not exist`, {
        provider: 'neon',
        reason: `Project ${project.name} has: ${branches.map((candidate) => candidate.name).join(', ') || 'no branches'}.`,
        fix: [
          `Create the "${wantedBranch}" branch in the Neon console (Branches -> New branch), choosing which data it starts from.`,
          'Or set database.neon.branch in vibe.config.ts to an existing branch.',
          'Then re-run: vibe-deploy deploy',
        ],
        changesMade: true,
      });
    }
    const branch =
      named ??
      branches.find((candidate) => candidate.default || candidate.primary) ??
      branches[0];

    if (!branch) {
      throw new VibeError('Neon project has no branches', {
        provider: 'neon',
        reason: `Project ${project.name} reported zero branches.`,
        fix: ['Open the Neon console and check the project state.'],
        changesMade: true,
      });
    }

    const databases = await client.listDatabases(project.id, branch.id);
    const wantedDatabase = settings?.databaseName ?? 'neondb';
    const database =
      databases.find((candidate) => candidate.name === wantedDatabase) ?? databases[0];

    if (!database) {
      throw new VibeError('Neon branch has no databases', {
        provider: 'neon',
        reason: `Branch ${branch.name} contains no database.`,
        fix: [`Create a database named "${wantedDatabase}" in the Neon console.`],
        changesMade: true,
      });
    }

    await context.saveState((state) => {
      state.neon = {
        ...state.neon,
        projectId: project.id,
        projectName: project.name,
        branchId: branch.id,
        branchName: branch.name,
        databaseName: database.name,
        roleName: database.owner_name,
        region: project.region_id,
      };
    });

    logger.success(`Branch "${branch.name}", database "${database.name}"`);
  }

  async configureEnvironment(context: DeploymentContext): Promise<EnvVarSpec[]> {
    const { client } = await neonClient();
    const state = context.state.neon;
    const settings = context.config.database?.neon;

    if (!state?.projectId || !state.databaseName || !state.roleName) {
      throw new VibeError('Neon database is not provisioned yet', {
        provider: 'neon',
        fix: ['Run: vibe-deploy deploy'],
      });
    }

    const pooled = settings?.pooled !== false;
    const uri = await client.getConnectionUri({
      projectId: state.projectId,
      branchId: state.branchId,
      databaseName: state.databaseName,
      roleName: state.roleName,
      pooled,
    });

    logger.success(`DATABASE_URL configured (${previewConnectionString(uri)})`);

    // The app that connects (website and/or backend) and the names it reads.
    const app = settings?.app ?? 'web';
    const names = settings?.variables ?? { pooled: 'DATABASE_URL', direct: 'DATABASE_URL_UNPOOLED' };

    const specs: EnvVarSpec[] = [
      {
        key: names.pooled,
        app,
        value: uri,
        targets: ['production', 'preview', 'development'],
        sensitive: true,
        source: 'neon',
        description: `Neon ${pooled ? 'pooled' : 'direct'} connection string.`,
        connectionString: true,
      },
    ];

    // Migrations must not run over the pooler, so expose a direct URL
    // alongside the pooled one when pooling is enabled.
    if (pooled) {
      const direct = await client.getConnectionUri({
        projectId: state.projectId,
        branchId: state.branchId,
        databaseName: state.databaseName,
        roleName: state.roleName,
        pooled: false,
      });

      specs.push({
        key: names.direct,
        app,
        value: direct,
        targets: ['production', 'preview', 'development'],
        sensitive: true,
        source: 'neon',
        description: 'Direct (non-pooled) connection - use for migrations.',
        connectionString: true,
      });
    }

    return specs;
  }
}

export const neonProvider = new NeonProvider();
