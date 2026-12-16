/**
 * `vibe-deploy init` - per-project configuration.
 *
 * Inspects the project, proposes a configuration, lets the user adjust it, and
 * writes `vibe.config.ts`. Nothing is provisioned here: init only records
 * WHICH services the project uses. The first `deploy` does the rest.
 */
import { basename } from 'node:path';
import { logger, colors } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { findConfigFile, loadConfig } from '../../config/load.js';
import { ensureGitignore, writeConfigFile } from '../../config/generate.js';
import { readGlobalConfig } from '../../config/global.js';
import { parseConfig, type VibeConfig } from '../../config/schema.js';
import { DISPLAY_SIGNALS, detectProject, type DetectionResult } from '../../detection/detect.js';
import { backendRequiredSettings } from '../../detection/requirements.js';
import { getCredentials, listConfiguredProviders } from '../../credentials/manager.js';
import { NEON_REGIONS } from '../../providers/neon/client.js';
import { detectPrisma, prismaVariables } from '../../migrations/prisma.js';
import { bucketName, isEmail, repoName, slugify } from '../../utils/slug.js';
import { VibeError } from '../../utils/errors.js';
import { readGitState } from '../../utils/git.js';

export interface InitOptions {
  cwd: string;
  /** Overwrite an existing vibe.config.ts. */
  force?: boolean;
  /** Accept the detected configuration without prompting. */
  yes?: boolean;
}

export async function initCommand(options: InitOptions): Promise<number> {
  const projectRoot = options.cwd;

  ui.banner('Configure Project');

  // --- Existing config -----------------------------------------------------
  const existingPath = await findConfigFile(projectRoot);
  if (existingPath && !options.force) {
    logger.warn(`${basename(existingPath)} already exists.`);

    const action = await ui.select<'edit' | 'keep' | 'replace'>({
      message: 'What would you like to do?',
      options: [
        { value: 'edit', label: 'Reconfigure', hint: 'start from the current settings' },
        { value: 'keep', label: 'Keep it', hint: 'exit without changes' },
        { value: 'replace', label: 'Start over', hint: 'ignore the current settings' },
      ],
      initialValue: 'keep',
      fallback: 'keep',
    });

    if (action === 'keep') {
      logger.print('');
      logger.info('No changes made.');
      logger.print(`  Deploy with: ${colors.cyan('vibe-deploy deploy --dry-run')}`);
      return 0;
    }

    if (action === 'edit') {
      const loaded = await loadConfig(projectRoot);
      return runWizard(projectRoot, loaded?.config);
    }
  }

  // --- Detection -----------------------------------------------------------
  const detection = await detectProject(projectRoot);
  const hasSignals = detection.signals.some((signal) => signal.present);

  if (hasSignals) {
    renderDetection(detection);

    const choice = await ui.select<'apply' | 'edit' | 'cancel'>({
      message: 'Apply this configuration?',
      options: [
        { value: 'apply', label: 'Yes', hint: 'use the detected services' },
        { value: 'edit', label: 'Edit', hint: 'choose services manually' },
        { value: 'cancel', label: 'Cancel' },
      ],
      initialValue: 'apply',
      fallback: 'apply',
    });

    if (choice === 'cancel') {
      logger.info('Cancelled. Nothing was written.');
      return 0;
    }

    if (choice === 'apply') {
      return writeConfiguration(
        projectRoot,
        await buildConfig(projectRoot, detection, detection.suggestion, { interactive: false }),
        detection,
      );
    }
  }

  return runWizard(projectRoot, undefined, detection);
}

// ---------------------------------------------------------------------------
// Detection summary
// ---------------------------------------------------------------------------

function renderDetection(detection: DetectionResult): void {
  logger.heading('Detected Project');

  for (const id of DISPLAY_SIGNALS) {
    const signal = detection.signals.find((candidate) => candidate.id === id);
    if (!signal) continue;
    if (signal.present) {
      logger.success(signal.evidence && (id === 'python' || id === 'docker') ? `${signal.label} (${signal.evidence})` : signal.label);
    } else if (id === 'python' || id === 'docker' || (!detection.packageJson && !detection.webRoot && id !== 'git')) {
      // Only worth mentioning when present: most projects are neither Python
      // nor Docker, and a Python project has no JavaScript framework to miss.
      continue;
    } else {
      logger.print(`  ${colors.dim('✗')} ${colors.dim(signal.label)}`);
    }
  }

  logger.print('');
  logger.print(colors.dim('Suggested configuration:'));
  logger.print('');

  const suggestion = detection.suggestion;
  const lines = [
    detection.hosting === 'vercel' ? `Vercel${detection.webRoot ? ` (${detection.webRoot}/)` : ''}` : null,
    detection.backend
      ? `Render backend - ${detection.backend.label}${detection.backend.rootDirectory ? ` (${detection.backend.rootDirectory}/)` : ''}`
      : null,
    suggestion.database === 'neon' ? 'Neon' : null,
    suggestion.orm === 'drizzle' ? 'Drizzle' : suggestion.orm === 'prisma' ? 'Prisma' : null,
    suggestion.payments === 'stripe' ? 'Stripe' : null,
    suggestion.storage === 'r2' ? 'Cloudflare R2' : null,
    suggestion.email === 'resend' ? 'Resend' : null,
    suggestion.github ? 'GitHub' : null,
  ].filter(Boolean) as string[];

  for (const line of lines) logger.print(`  ${line}`);
  logger.print('');
}

// ---------------------------------------------------------------------------
// Interactive wizard
// ---------------------------------------------------------------------------

async function runWizard(
  projectRoot: string,
  current: VibeConfig | undefined,
  detection?: DetectionResult,
): Promise<number> {
  const detected = detection ?? (await detectProject(projectRoot));
  const defaults = current?.services ?? detected.suggestion;

  const projectName = await ui.text({
    message: 'Project name',
    initialValue: current?.projectName ?? detected.suggestedName,
    fallback: current?.projectName ?? detected.suggestedName,
    validate: (value) =>
      value.trim().length === 0 ? 'Project name is required.' : undefined,
  });

  logger.print('');
  logger.print(
    colors.dim(
      [
        (current?.deployment.provider ?? detected.hosting) === 'vercel' ? 'Website: Vercel' : 'Website: none',
        current?.backend || detected.backend ? 'Backend: Render' : null,
      ]
        .filter(Boolean)
        .join('   '),
    ),
  );

  const database = await ui.select<'neon' | 'none'>({
    message: 'Database',
    options: [
      { value: 'neon', label: 'Neon PostgreSQL' },
      { value: 'none', label: 'None' },
    ],
    initialValue: defaults.database,
    fallback: defaults.database,
  });

  const orm =
    database === 'none'
      ? ('none' as const)
      : await ui.select<'drizzle' | 'prisma' | 'none'>({
          message: 'ORM',
          options: [
            { value: 'drizzle', label: 'Drizzle' },
            { value: 'prisma', label: 'Prisma' },
            { value: 'none', label: 'None' },
          ],
          initialValue: defaults.orm,
          fallback: defaults.orm,
        });

  const payments = await ui.select<'stripe' | 'none'>({
    message: 'Payments',
    options: [
      { value: 'stripe', label: 'Stripe' },
      { value: 'none', label: 'None' },
    ],
    initialValue: defaults.payments,
    fallback: defaults.payments,
  });

  const storage = await ui.select<'r2' | 'none'>({
    message: 'Storage',
    options: [
      { value: 'r2', label: 'Cloudflare R2' },
      { value: 'none', label: 'None' },
    ],
    initialValue: defaults.storage,
    fallback: defaults.storage,
  });

  const email = await ui.select<'resend' | 'none'>({
    message: 'Email',
    options: [
      { value: 'resend', label: 'Resend' },
      { value: 'none', label: 'None' },
    ],
    initialValue: defaults.email,
    fallback: defaults.email,
  });

  const github = await ui.confirm({
    message: 'Use GitHub?',
    initialValue: defaults.github,
    fallback: defaults.github,
  });

  const services: VibeConfig['services'] = { github, database, orm, payments, storage, email };
  const config = await buildConfig(
    projectRoot,
    { ...detected, suggestedName: slugify(projectName) },
    services,
    // The name typed above wins over the one already in the file.
    { interactive: true, current: current ? { ...current, projectName } : undefined },
  );

  return writeConfiguration(projectRoot, config, detected);
}

// ---------------------------------------------------------------------------
// Per-service configuration
// ---------------------------------------------------------------------------

export interface BuildOptions {
  interactive: boolean;
  current?: VibeConfig;
  /** Vercel Web Analytics; defaults to the current setting, else on. */
  analytics?: boolean;
  /** Backend start command when detection could not work it out. */
  backendStartCommand?: string;
}

/**
 * The Render plan for a new backend service. Free unless the user picks a paid
 * plan: nothing is charged by default. Asked only in an interactive init.
 */
async function renderPlan(options: BuildOptions): Promise<'free' | 'starter'> {
  if (!options.interactive) return 'free';
  return ui.select<'free' | 'starter'>({
    message: 'Render plan for the backend',
    options: [
      {
        value: 'free',
        label: 'Free',
        hint: 'no charge; sleeps after 15 minutes without visits, the next visit waits for it to wake (up to a minute); no disk',
      },
      {
        value: 'starter',
        label: 'Starter (paid)',
        hint: 'always on, disk and pre-deploy commands allowed; Render bills it monthly (render.com/pricing)',
      },
    ],
    initialValue: 'free',
    fallback: 'free',
  });
}

/**
 * Render settings for a detected backend. A Python app whose start command
 * could not be inferred is asked for one (or takes VIBE_DEPLOY_START_COMMAND).
 */
async function backendSettings(
  detection: DetectionResult,
  options: BuildOptions,
): Promise<Record<string, unknown>> {
  const backend = detection.backend as NonNullable<DetectionResult['backend']>;
  const base = {
    rootDirectory: backend.rootDirectory,
    plan: await renderPlan(options),
    // A route the code really has; none found = Render checks the port instead.
    ...(backend.healthCheckPath ? { healthCheckPath: backend.healthCheckPath } : {}),
  };

  if (backend.runtime === 'docker') {
    return {
      ...base,
      runtime: 'docker',
      dockerfilePath: backend.dockerfilePath ?? './Dockerfile',
      dockerContext: backend.dockerContext ?? '.',
    };
  }

  const startCommand =
    options.backendStartCommand ??
    backend.startCommand ??
    (await ui.text({
      message: `How does your ${backend.label} app start? (the command you run locally)`,
      placeholder: 'python main.py',
      envVar: 'VIBE_DEPLOY_START_COMMAND',
      validate: (value) => (value.trim() ? undefined : 'Enter the command, e.g. python main.py'),
    }));

  return {
    ...base,
    runtime: 'python',
    buildCommand: backend.buildCommand ?? 'pip install -r requirements.txt',
    startCommand,
  };
}

export async function buildConfig(
  projectRoot: string,
  detection: DetectionResult,
  services: VibeConfig['services'],
  options: BuildOptions,
): Promise<VibeConfig> {
  const globalConfig = await readGlobalConfig();
  const configured = new Set(await listConfiguredProviders());
  const current = options.current;
  const projectName = current?.projectName ?? detection.suggestedName;

  // An existing file always wins; detection only fills in a new project.
  const hosting = current?.deployment.provider ?? detection.hosting;
  let analytics = options.analytics ?? current?.deployment.analytics ?? true;

  // Auto-deploy needs a repository: one vibe-deploy pushes to, or one named with push: false.
  const hasRepository = services.github || current?.github?.push === false;
  // A new project gets it written out (on, as earlier versions behaved); an existing file keeps its choice.
  let autoDeploy = hosting === 'vercel' && hasRepository ? (current ? current.deployment.autoDeploy : true) : undefined;

  if (options.interactive && hosting === 'vercel') {
    ui.heading('Vercel');
    analytics = await ui.confirm({
      message: 'Turn on Vercel Web Analytics (visitor and page-view stats)?',
      initialValue: analytics,
      fallback: analytics,
    });
    if (hasRepository) {
      autoDeploy = await ui.confirm({
        message: 'Let Vercel deploy every push to GitHub (auto-deploy)? The production branch goes live; other branches get previews.',
        initialValue: autoDeploy ?? true,
        fallback: autoDeploy ?? true,
        advanced: true,
      });
    }
  }

  const draft: Record<string, unknown> = {
    version: 1,
    projectName,
    deployment: {
      ...(current?.deployment ?? {}),
      provider: hosting,
      framework: current?.deployment.framework ?? detection.framework,
      rootDirectory: current?.deployment.rootDirectory ?? detection.webRoot ?? undefined,
      domains: current?.deployment.domains ?? [],
      analytics,
      autoDeploy,
    },
    services,
    secrets: current?.secrets ?? [],
    env: current?.env,
    marketing: current?.marketing,
    healthCheckPath: current?.healthCheckPath ?? detection.webHealthCheckPath,
  };

  // --- Backend (Render) ----------------------------------------------------
  if (current?.backend) {
    draft.backend = current.backend;
  } else if (detection.backend) {
    draft.backend = { provider: 'render', render: await backendSettings(detection, options) };
  }

  // --- Settings no provider supplies (a new project only) -------------------
  if (!current && draft.backend) {
    // The website's address for the backend's CORS setting, the backend's for
    // the website's API setting: filled in during the deploy.
    const wiring = hosting === 'vercel' ? detection.wiring : { public: {}, backend: {} };
    if (Object.keys(wiring.public).length > 0 || Object.keys(wiring.backend).length > 0) {
      draft.env = { public: wiring.public, backend: wiring.backend };
    }
    // Values the backend cannot run safely without become secrets, so the
    // deploy asks for them instead of starting the app without them.
    draft.secrets = backendRequiredSettings(detection).map((setting) => ({
      key: setting.key,
      app: 'backend',
      description:
        setting.reason === 'insecure-default'
          ? `The code's default (in ${setting.where}) is a placeholder anyone can read - use a long random value.`
          : `The backend does not start without it (${setting.where}).`,
    }));
  }

  // --- GitHub --------------------------------------------------------------
  if (!services.github && current?.github?.push === false) {
    // A repository used only for linking (github.push: false) is kept as it is.
    draft.github = current.github;
  } else if (services.github) {
    const git = await readGitState(projectRoot);
    const linkOnly = current?.github?.push === false;
    const existingRepo = linkOnly
      ? current?.github?.repository
      : git.githubRepo
        ? `${git.githubRepo.owner}/${git.githubRepo.repo}`
        : current?.github?.repository;

    if (git.githubRepo && options.interactive) {
      logger.print('');
      logger.info(`Connected repository detected: ${existingRepo}`);
      logger.print(colors.dim('  It will be reused - no new repository is created.'));
    }

    const visibility =
      existingRepo || !options.interactive
        ? (current?.github?.visibility ?? globalConfig.defaults.githubVisibility)
        : await ui.select<'private' | 'public'>({
            message: 'Repository visibility',
            options: [
              { value: 'private', label: 'Private' },
              { value: 'public', label: 'Public' },
            ],
            initialValue: globalConfig.defaults.githubVisibility,
            fallback: globalConfig.defaults.githubVisibility,
          });

    draft.github = {
      repository: existingRepo ?? repoName(projectName),
      visibility,
      createIfMissing: true,
      defaultBranch: git.branch ?? 'main',
      ...(linkOnly ? { push: false } : {}),
    };
  }

  // --- Neon ----------------------------------------------------------------
  if (services.database === 'neon') {
    let projectId = current?.database?.neon.projectId;
    const app = current?.database?.neon.app ?? detection.databaseApp;
    const render = (draft.backend as { render?: { region?: string } } | undefined)?.render;
    // A backend that queries the database should sit next to it.
    const nearBackend = render && app !== 'web' ? NEON_REGION_NEAR_RENDER[render.region ?? 'oregon'] : undefined;
    let region = current?.database?.neon.region ?? nearBackend ?? globalConfig.defaults.neonRegion;

    if (options.interactive) {
      ui.heading('Neon');

      const mode = await ui.select<'create' | 'existing'>({
        message: 'Neon database',
        options: [
          { value: 'create', label: 'Create new database', hint: 'provisioned on first deploy' },
          { value: 'existing', label: 'Use existing database' },
        ],
        initialValue: projectId ? 'existing' : 'create',
        fallback: projectId ? 'existing' : 'create',
      });

      if (mode === 'existing' && configured.has('neon')) {
        const picked = await pickNeonProject();
        if (picked) {
          projectId = picked.id;
          region = picked.region;
        }
      } else if (mode === 'existing') {
        logger.warn('Neon is not configured yet - run `vibe-deploy setup` first.');
      } else {
        region = await ui.select<string>({
          message: 'Region',
          options: NEON_REGIONS.map((entry) => ({
            value: entry.id,
            label: entry.label,
            hint: entry.id,
          })),
          initialValue: region,
          fallback: region,
        });
        projectId = undefined;
      }
    }

    draft.database = {
      neon: {
        projectId,
        projectName: current?.database?.neon.projectName ?? slugify(projectName),
        region,
        branch: current?.database?.neon.branch ?? 'main',
        previewBranch: current?.database?.neon.previewBranch ?? 'preview',
        databaseName: current?.database?.neon.databaseName ?? 'neondb',
        pooled: current?.database?.neon.pooled ?? true,
        app,
        // The backend's SQLAlchemy driver scheme; an existing block is kept as it is.
        urlScheme: current?.database ? current.database.neon.urlScheme : app !== 'web' ? detection.backend?.databaseUrlScheme : undefined,
        variables: await neonVariables(
          projectRoot,
          services,
          current,
          current?.deployment.rootDirectory ?? detection.webRoot ?? undefined,
        ),
      },
    };
  }

  // --- Stripe --------------------------------------------------------------
  if (services.payments === 'stripe') {
    let environment = current?.payments?.stripe.environment ?? globalConfig.defaults.stripeEnvironment;
    let createProducts = current?.payments?.stripe.createProducts ?? false;
    let webhookEnabled = current?.payments?.stripe.webhook.enabled ?? true;

    if (options.interactive) {
      ui.heading('Stripe');

      environment = await ui.select<'test' | 'live'>({
        message: 'Environment',
        options: [
          { value: 'test', label: 'Test', hint: 'no real charges' },
          { value: 'live', label: 'Live', hint: 'real money' },
        ],
        initialValue: environment,
        fallback: environment,
      });

      createProducts = await ui.confirm({
        message: 'Create Stripe products automatically?',
        initialValue: createProducts,
        fallback: createProducts,
      });

      webhookEnabled = await ui.confirm({
        message: 'Configure webhook?',
        initialValue: webhookEnabled,
        fallback: webhookEnabled,
      });
    }

    draft.payments = {
      stripe: {
        environment,
        app: current?.payments?.stripe.app ?? serviceApp(detection.serviceApps.payments),
        createProducts,
        products: current?.payments?.stripe.products ?? [],
        webhook: {
          enabled: webhookEnabled,
          path: current?.payments?.stripe.webhook.path ?? '/api/stripe/webhook',
          events: current?.payments?.stripe.webhook.events ?? [
            'checkout.session.completed',
            'customer.subscription.created',
            'customer.subscription.updated',
            'customer.subscription.deleted',
            'invoice.payment_succeeded',
            'invoice.payment_failed',
          ],
        },
      },
    };
  }

  // --- Cloudflare R2 -------------------------------------------------------
  if (services.storage === 'r2') {
    let bucket = current?.storage?.r2.bucket ?? bucketName(projectName);
    let publicAccess = current?.storage?.r2.publicAccess ?? globalConfig.defaults.r2PublicAccess;

    if (options.interactive) {
      ui.heading('Cloudflare R2');

      bucket = await ui.text({
        message: 'Bucket name',
        initialValue: bucket,
        fallback: bucket,
        validate: (value) =>
          /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value.trim())
            ? undefined
            : 'Use 3-63 lowercase letters, digits and hyphens.',
      });

      publicAccess = await ui.select<'private' | 'public'>({
        message: 'Public access',
        options: [
          { value: 'private', label: 'Private', hint: 'signed URLs only (recommended)' },
          { value: 'public', label: 'Public', hint: 'anyone with the URL can read' },
        ],
        initialValue: publicAccess,
        fallback: publicAccess,
      });
    }

    draft.storage = {
      r2: {
        bucket,
        publicAccess,
        publicUrl: current?.storage?.r2.publicUrl,
        createIfMissing: true,
        app: current?.storage?.r2.app ?? serviceApp(detection.serviceApps.storage),
      },
    };
  }

  // --- Resend --------------------------------------------------------------
  if (services.email === 'resend') {
    const credentials = configured.has('resend') ? await getCredentials('resend') : null;
    let fromEmail = current?.email?.resend.fromEmail ?? credentials?.fromEmail;

    if (options.interactive) {
      ui.heading('Resend');
      fromEmail = await ui.text({
        message: 'From email',
        initialValue: fromEmail ?? 'onboarding@resend.dev',
        fallback: fromEmail ?? 'onboarding@resend.dev',
        validate: (value) => (isEmail(value) ? undefined : 'Enter a valid email address.'),
      });
    }

    // Keep the rest of the block (e.g. the sending domain) when rebuilding.
    draft.email = {
      resend: { ...current?.email?.resend, fromEmail, app: current?.email?.resend.app ?? serviceApp(detection.serviceApps.email) },
    };
  }

  // --- Migrations ----------------------------------------------------------
  if (services.orm === 'drizzle') {
    draft.migrations = {
      enabled: true,
      directory: current?.migrations?.directory ?? 'drizzle',
      generate: current?.migrations?.generate ?? true,
      allowDestructive: false,
      backup: current?.migrations?.backup ?? true,
      keepBackups: current?.migrations?.keepBackups ?? 2,
    };
  } else if (services.orm === 'prisma') {
    // Paths are found from the schema; ones set for Prisma before are kept.
    const kept = current?.services.orm === 'prisma' ? current.migrations : undefined;
    draft.migrations = {
      enabled: true,
      ...(kept?.configPath ? { configPath: kept.configPath } : {}),
      ...(kept?.directory ? { directory: kept.directory } : {}),
      allowDestructive: false,
      backup: current?.migrations?.backup ?? true,
      keepBackups: current?.migrations?.keepBackups ?? 2,
    };
  }

  const parsed = parseConfig(draft);
  if (!parsed.success || !parsed.config) {
    throw new VibeError('Could not build a valid configuration', {
      reason: parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join('\n'),
      fix: ['This is a bug - please report it with the output above.'],
    });
  }

  return parsed.config;
}

/**
 * The variable names Neon sets. Names already chosen are kept; a Prisma
 * project gets the ones its schema reads (e.g. DIRECT_URL for `directUrl`).
 */
async function neonVariables(
  projectRoot: string,
  services: VibeConfig['services'],
  current: VibeConfig | undefined,
  rootDirectory: string | undefined,
): Promise<{ pooled: string; direct: string } | undefined> {
  const existing = current?.database?.neon.variables;
  const customised = existing && (existing.pooled !== 'DATABASE_URL' || existing.direct !== 'DATABASE_URL_UNPOOLED');
  if (customised || services.orm !== 'prisma') return existing;
  const setup = await detectPrisma(projectRoot, {
    deployment: { rootDirectory },
    services,
    migrations: current?.services.orm === 'prisma' ? current.migrations : undefined,
  });
  return setup.schemaPath ? prismaVariables(setup) : existing;
}

/** Lists Neon projects so the user can attach to an existing database. */
async function pickNeonProject(): Promise<{ id: string; region: string } | null> {
  try {
    const { neonClient } = await import('../../providers/neon/client.js');
    const { client, credentials } = await neonClient();
    const projects = await client.listProjects(credentials.orgId);

    if (projects.length === 0) {
      logger.warn('No existing Neon projects found - one will be created on first deploy.');
      return null;
    }

    const choice = await ui.select<string>({
      message: 'Select a Neon project',
      options: projects.map((project) => ({
        value: project.id,
        label: project.name,
        hint: project.region_id,
      })),
      fallback: projects[0].id,
    });

    const picked = projects.find((project) => project.id === choice);
    return picked ? { id: picked.id, region: picked.region_id } : null;
  } catch (error) {
    logger.warn(`Could not list Neon projects: ${error instanceof Error ? error.message : error}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

async function writeConfiguration(
  projectRoot: string,
  config: VibeConfig,
  detection: DetectionResult,
): Promise<number> {
  const filePath = await writeConfigFile(projectRoot, config);
  const added = await ensureGitignore(projectRoot);

  logger.heading('Project Configured');
  logger.success(`Wrote ${basename(filePath)}`);
  if (added.length > 0) {
    logger.success(`Updated .gitignore (${added.length} entr${added.length === 1 ? 'y' : 'ies'})`);
  }

  logger.print('');
  logger.print(colors.dim('Services:'));
  if (config.deployment.provider === 'vercel') {
    logger.print(`  ${colors.green('✓')} Vercel${config.deployment.analytics ? colors.dim(' + Web Analytics') : ''}`);
  }
  if (config.backend) {
    logger.print(`  ${colors.green('✓')} Render ${colors.dim(`(${config.backend.render.runtime} backend)`)}`);
  }
  if (config.services.github) logger.print(`  ${colors.green('✓')} GitHub`);
  if (config.services.database === 'neon') logger.print(`  ${colors.green('✓')} Neon PostgreSQL`);
  if (config.services.orm !== 'none') logger.print(`  ${colors.green('✓')} ${config.services.orm === 'prisma' ? 'Prisma' : 'Drizzle'} ORM`);
  if (config.services.payments === 'stripe') logger.print(`  ${colors.green('✓')} Stripe`);
  if (config.services.storage === 'r2') logger.print(`  ${colors.green('✓')} Cloudflare R2`);
  if (config.services.email === 'resend') logger.print(`  ${colors.green('✓')} Resend`);

  const wired = [...Object.entries(config.env?.public ?? {}), ...Object.entries(config.env?.backend ?? {})].filter(([, value]) =>
    /\{\{\s*(web|backend)\.url\s*\}\}/.test(value),
  );
  if (wired.length > 0) {
    logger.print('');
    logger.print(colors.dim('Connected automatically (filled in during the deploy):'));
    for (const [key, value] of wired) logger.print(`  ${key} = ${value}`);
  }
  if (config.backend?.render.runtime !== 'docker' && config.backend && !config.backend.render.healthCheckPath) {
    logger.print('');
    logger.info('No health route found in the backend - Render will check that it accepts connections instead.');
  }
  const backendUsesDatabase = config.services.database === 'neon' && config.database?.neon.app !== 'web';
  for (const note of backendUsesDatabase ? (detection.backend?.notes ?? []) : []) {
    logger.print('');
    logger.warn(note);
  }
  if (config.secrets.length > 0) {
    logger.print('');
    logger.print(colors.dim('Values only you can provide (stored in your keychain, never in the project):'));
    for (const secret of config.secrets) logger.print(`  ${colors.cyan(`vibe-deploy secrets set ${secret.key}`)}`);
  }

  if (!detection.hasGitRepo) {
    logger.print('');
    logger.info('No git repository yet - one will be initialised on first deploy.');
  }

  logger.print('');
  logger.print(colors.dim('No secrets were written. vibe.config.ts is safe to commit.'));
  logger.print('');
  logger.print(colors.bold('Next steps:'));
  logger.print(`  ${colors.cyan('vibe-deploy deploy --dry-run')}   preview the deployment plan`);
  logger.print(`  ${colors.cyan('vibe-deploy deploy')}             deploy to production`);
  logger.print('');

  return 0;
}

/** The Neon region closest to each Render region. */
export const NEON_REGION_NEAR_RENDER: Record<string, string> = {
  oregon: 'aws-us-west-2',
  ohio: 'aws-us-east-2',
  virginia: 'aws-us-east-1',
  frankfurt: 'aws-eu-central-1',
  singapore: 'aws-ap-southeast-1',
};

/** A service's app is written only when it is not the default (the website). */
function serviceApp(app: 'web' | 'backend' | 'both'): 'backend' | 'both' | undefined {
  return app === 'web' ? undefined : app;
}
