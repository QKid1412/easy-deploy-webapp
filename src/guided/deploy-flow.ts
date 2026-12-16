/**
 * "🚀 Deploy this app" - the Just Deploy It happy path.
 *
 *   look at the project -> show the plan -> set up Git -> connect anything
 *   missing -> ask for project secrets -> final check -> deploy with
 *   progress -> success (or recovery)
 *
 * The user never has to know which services were chosen or why; every
 * decision has a recommended default, and every problem offers a fix.
 * Nothing is provisioned until the final "Deploy now".
 */
import { colors, logger } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced } from '../core/mode.js';
import { loadConfig } from '../config/load.js';
import type { VibeConfig } from '../config/schema.js';
import { listConfiguredProviders } from '../credentials/manager.js';
import { listProjectSecretKeys, setProjectSecret } from '../credentials/project-secrets.js';
import { isUsingFallbackStore } from '../credentials/store.js';
import type { ProviderId } from '../credentials/types.js';
import {
  deploy,
  deploymentSteps,
  type DeployOptions,
  type DeployResult,
  type DeployStepId,
} from '../deployment/engine.js';
import { readState } from '../deployment/state.js';
import { analyzeProject, type ProjectAnalysis } from '../detection/requirements.js';
import { enabledProviders } from '../providers/registry.js';
import { CancelledError, errorMessage } from '../utils/errors.js';
import { PROVIDER_GUIDES, capabilityFor } from '../guide/catalog.js';
import { serviceNames } from '../guide/stack.js';
import { SETUP_ORDER, connectProvider } from './accounts.js';
import { askStripeProducts, customize, saveProjectConfig } from './configure.js';
import { renderAnalysis } from './explain.js';
import { ensureGitReady } from './git-setup.js';
import { applyFix, renderPreflight, runPreflight } from './preflight.js';
import {
  addAnalytics,
  inspectAnalytics,
  manualInstructions,
  type PackageInstaller,
} from '../analytics/vercel-analytics.js';
import { ProgressView } from './progress.js';
import { runRecovery } from './recovery.js';
import { blank, caution, done, rule, say } from './shared.js';
import { showSuccess } from './success.js';

export interface GuidedDeployOptions {
  cwd: string;
  target?: 'production' | 'preview';
  /** Engine overrides - tests replace migrations and the health check. */
  engine?: Pick<DeployOptions, 'migrate' | 'verify'>;
  /** Skip the live credential validation in the final check (tests). */
  offlinePreflight?: boolean;
  /** Installs a package in the app (tests replace it; the default runs npm/pnpm/yarn/bun). */
  installPackage?: PackageInstaller;
}

/** Service switches that turn off a provider. */
function withoutProvider(services: VibeConfig['services'], id: ProviderId): VibeConfig['services'] {
  switch (id) {
    case 'github':
      return { ...services, github: false };
    case 'neon':
      return { ...services, database: 'none', orm: 'none' };
    case 'stripe':
      return { ...services, payments: 'none' };
    case 'cloudflare-r2':
      return { ...services, storage: 'none' };
    case 'resend':
      return { ...services, email: 'none' };
    default:
      return services;
  }
}

/** Service switches that turn a provider on. */
function withProvider(
  services: VibeConfig['services'],
  id: ProviderId,
  analysis: ProjectAnalysis,
): VibeConfig['services'] {
  switch (id) {
    case 'github':
      return { ...services, github: true };
    case 'neon':
      return { ...services, database: 'neon', orm: analysis.services.orm };
    case 'stripe':
      return { ...services, payments: 'stripe' };
    case 'cloudflare-r2':
      return { ...services, storage: 'r2' };
    case 'resend':
      return { ...services, email: 'resend' };
    default:
      return services;
  }
}

async function updateServices(
  projectRoot: string,
  analysis: ProjectAnalysis,
  config: VibeConfig,
  services: VibeConfig['services'],
): Promise<VibeConfig> {
  return saveProjectConfig(projectRoot, analysis, services, { current: config });
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

/** Loads or creates the project's configuration. Null = the user backed out. */
async function resolveConfig(projectRoot: string, analysis: ProjectAnalysis): Promise<VibeConfig | null> {
  let loaded: Awaited<ReturnType<typeof loadConfig>> = null;
  try {
    loaded = await loadConfig(projectRoot);
  } catch (error) {
    blank();
    caution("This project's Vibe Deploy settings file has a problem, so I'll rebuild it from your code.");
    if (isAdvanced()) say(colors.dim(`  ${errorMessage(error)}`));
  }

  if (loaded) {
    blank();
    say(colors.bold(`Deploying ${loaded.config.projectName}`));
    blank();
    for (const name of serviceNames(loaded.config)) done(name);
    blank();
    const choice = await ui.select<'go' | 'change' | 'back'>({
      message: 'Ready?',
      options: [
        { value: 'go', label: '🚀 Continue' },
        { value: 'change', label: '⚙️  Change what this app uses' },
        { value: 'back', label: '← Back' },
      ],
      initialValue: 'go',
      fallback: 'go',
    });
    if (choice === 'back') return null;
    if (choice === 'change') return customize(projectRoot, analysis, loaded.config);
    return loaded.config;
  }

  renderAnalysis(analysis);
  blank();
  rule();
  blank();
  say("I'll set this up for you.");
  blank();

  const choice = await ui.select<'go' | 'customize' | 'why' | 'back'>({
    message: 'Continue with the recommended setup?',
    options: [
      { value: 'go', label: '🚀 Continue', hint: 'Recommended' },
      { value: 'customize', label: '⚙️  Customize' },
      { value: 'why', label: '❓ Why these services?' },
      { value: 'back', label: '← Back' },
    ],
    initialValue: 'go',
    fallback: 'go',
  });

  if (choice === 'back') return null;
  if (choice === 'customize') return customize(projectRoot, analysis);
  if (choice === 'why') {
    blank();
    for (const item of analysis.recommended) {
      say(`${colors.bold(item.name)}: ${item.reason}.`);
    }
    blank();
    say(colors.dim("Each one has a free plan, and I'll set them all up for you."));
    return resolveConfig(projectRoot, analysis);
  }

  const products =
    analysis.services.payments === 'stripe' && analysis.sellsProducts
      ? await askStripeProducts(analysis.detection.suggestedName)
      : null;
  return saveProjectConfig(projectRoot, analysis, analysis.services, { products });
}

/**
 * "Your app uses Stripe, but Stripe isn't connected yet. No problem."
 * Connects each missing provider, or turns the feature off if asked.
 */
async function resolveMissingProviders(
  projectRoot: string,
  analysis: ProjectAnalysis,
  config: VibeConfig,
): Promise<VibeConfig | null> {
  let current = config;

  for (;;) {
    const configured = new Set(await listConfiguredProviders());
    const missing = SETUP_ORDER.filter(
      (id) => enabledProviders(current).some((provider) => provider.id === id) && !configured.has(id),
    );
    if (missing.length === 0) return current;

    const id = missing[0];
    const guide = PROVIDER_GUIDES[id];
    const capability = capabilityFor(id);

    blank();
    say(`Your app uses ${guide.name}, but ${guide.name} isn't connected yet.`);
    blank();
    say('No problem.');

    // The hosts are what gets deployed; they cannot be switched off from here.
    const canSkip = id !== 'vercel' && id !== 'render';
    const choice = await ui.select<'connect' | 'skip' | 'back'>({
      message: `Connect ${guide.name}?`,
      options: [
        { value: 'connect', label: `🔧 Connect ${guide.name}` },
        ...(canSkip
          ? [{ value: 'skip' as const, label: `Skip ${guide.name} and turn off ${capability.name.toLowerCase()}` }]
          : []),
        { value: 'back', label: '← Back' },
      ],
      initialValue: 'connect',
      fallback: 'back',
    });

    if (choice === 'back') return null;
    if (choice === 'skip') {
      current = await updateServices(projectRoot, analysis, current, withoutProvider(current.services, id));
      say(colors.dim(`  ${capability.name} is off for now. Turn it back on any time from "⚙️ Configure this project".`));
      continue;
    }

    const outcome = await connectProvider(id, { allowSkip: canSkip });
    if (outcome === 'skipped') {
      current = await updateServices(projectRoot, analysis, current, withoutProvider(current.services, id));
    }
    // 'back' loops and asks again.
  }
}

/**
 * Asks for each required project secret that is not stored on this computer
 * yet (hidden input). Values go straight to the credential store - the OS
 * keychain, or the encrypted file in ~/.vibe-deploy on a machine without one -
 * never to the project.
 */
async function askForMissingSecrets(config: VibeConfig): Promise<void> {
  const stored = new Set(await listProjectSecretKeys(config.projectName));
  const missing = config.secrets.filter((secret) => !secret.optional && !stored.has(secret.key));
  if (missing.length === 0) return;

  blank();
  say(`Your app needs ${missing.length === 1 ? 'one private value' : `${missing.length} private values`} that only you can provide.`);
  say(
    colors.dim(
      (await isUsingFallbackStore())
        ? '  They are saved encrypted in your home folder (this computer has no password store) and sent only to your own services.'
        : "  They are saved in this computer's secure password store and sent only to your own services.",
    ),
  );
  for (const secret of missing) {
    blank();
    if (secret.description) say(secret.description);
    if (secret.url) say(colors.dim(`  Get it here: ${secret.url}`));
    const value = await ui.password({
      message: secret.key,
      envVar: secret.key,
      validate: (input) => (input.trim().length === 0 ? 'The value cannot be empty.' : undefined),
    });
    await setProjectSecret(config.projectName, secret.key, value.trim());
    done(`${secret.key} saved securely`);
  }
}

/** "✓ Add Vercel Analytics for me": installs the package and wires it in. */
async function addAnalyticsForMe(
  projectRoot: string,
  config: VibeConfig,
  installPackage: PackageInstaller | undefined,
): Promise<void> {
  const status = await inspectAnalytics(projectRoot, config);
  const result = await ui.withSpinner('Adding Vercel Analytics to your app', () =>
    addAnalytics(projectRoot, status, installPackage),
  );
  if (result.ok) {
    done('Vercel Analytics added - visits will show up in your Vercel dashboard after this deploy');
    if (isAdvanced()) say(colors.dim(`  Changed: ${result.changed.join(', ')}`));
    return;
  }
  caution(`I couldn't add it automatically. ${result.problem ?? ''}`);
  for (const line of manualInstructions(status.packageManager)) say(colors.dim(`  ${line}`));
}

/** Final check, with "fix it for me" for every blocker. Null = not now. */
async function finalCheck(
  projectRoot: string,
  analysis: ProjectAnalysis,
  config: VibeConfig,
  offline: boolean,
  installPackage?: PackageInstaller,
  target: 'production' | 'preview' = 'production',
): Promise<VibeConfig | null> {
  let current = config;

  for (;;) {
    const report = await runPreflight(projectRoot, current, analysis, { live: !offline, target });
    renderPreflight(report);

    const fixable = [...report.blockers, ...report.warnings].filter((check) => check.fix);
    const options: Array<ui.SelectOption<string>> = [
      ...(report.ready ? [{ value: 'deploy', label: '🚀 Deploy now' }] : []),
      ...fixable.map((check, index) => ({ value: `fix:${index}`, label: check.fixLabel ?? `Fix: ${check.label}` })),
      { value: 'later', label: 'Not yet' },
    ];

    blank();
    const choice = await ui.select<string>({
      message: report.ready ? 'Deploy now?' : 'Let me fix that for you:',
      options,
      initialValue: options[0].value,
      fallback: report.ready ? 'deploy' : 'later',
    });

    if (choice === 'deploy') return current;
    if (choice === 'later') {
      blank();
      say('No problem. Run vibe-deploy again whenever you are ready.');
      return null;
    }

    const check = fixable[Number(choice.slice('fix:'.length))];
    const fix = check.fix;
    if (!fix) continue;

    if (fix.kind === 'connect') {
      await connectProvider(fix.provider, { allowSkip: false });
    } else if (fix.kind === 'add-analytics') {
      await addAnalyticsForMe(projectRoot, current, installPackage);
    } else if (fix.kind === 'enable-service') {
      current = await updateServices(projectRoot, analysis, current, withProvider(current.services, fix.provider, analysis));
      current = (await resolveMissingProviders(projectRoot, analysis, current)) ?? current;
    } else if (fix.kind === 'enable-github') {
      current = await updateServices(projectRoot, analysis, current, { ...current.services, github: true });
      current = (await resolveMissingProviders(projectRoot, analysis, current)) ?? current;
    } else if (await applyFix(projectRoot, fix)) {
      done('Fixed');
      if (fix.kind === 'untrack-env') {
        say(colors.dim('  The file stays on your computer; it just won\'t be uploaded any more.'));
        say(colors.dim('  If it was uploaded before, replace the keys inside it to be safe.'));
      }
    } else {
      caution("I couldn't fix that automatically.");
    }
  }
}

/** Steps whose resource was recorded by an earlier run - they will be reused. */
async function existingResources(projectRoot: string): Promise<DeployStepId[]> {
  const state = await readState(projectRoot);
  const steps: DeployStepId[] = [];
  if (state.github?.fullName) steps.push('github');
  if (state.vercel?.projectId) steps.push('vercel');
  if (state.neon?.projectId) steps.push('neon');
  if (state.r2?.bucket) steps.push('cloudflare-r2');
  return steps;
}

/** Runs the engine under the installer-style progress view. */
export async function deployWithProgress(
  projectRoot: string,
  config: VibeConfig,
  target: 'production' | 'preview',
  engine: GuidedDeployOptions['engine'] = {},
): Promise<DeployResult> {
  const advanced = isAdvanced();
  const view = new ProgressView(`Deploying ${config.projectName}`, deploymentSteps(config), {
    live: !advanced,
    reused: await existingResources(projectRoot),
  });
  view.begin();

  // Beginner Mode: raw provider output goes to the log file, not the screen.
  if (!advanced) logger.setConsoleSuppressed(true);
  let succeeded = false;
  try {
    const result = await deploy({
      projectRoot,
      target,
      dryRun: false,
      assumeYes: false,
      force: false,
      onProgress: (event) => view.handle(event),
      ...engine,
    });
    succeeded = true;
    return result;
  } finally {
    logger.setConsoleSuppressed(false);
    view.end(succeeded);
  }
}

// ---------------------------------------------------------------------------
// The whole flow
// ---------------------------------------------------------------------------

export async function runGuidedDeploy(options: GuidedDeployOptions): Promise<number> {
  const projectRoot = options.cwd;
  const target = options.target ?? 'production';

  blank();
  say('🔎 Looking at your project...');
  const analysis = await analyzeProject(projectRoot);

  if (!analysis.hasApp) {
    blank();
    caution("I couldn't find an app in this folder.");
    say(colors.dim(`  Looked in: ${projectRoot}`));
    say(colors.dim('  Open the folder that contains your package.json, then run vibe-deploy again.'));
    blank();
    return 1;
  }

  let config = await resolveConfig(projectRoot, analysis);
  if (!config) return 0;

  // --- Git -----------------------------------------------------------------
  // With github.push: false nothing is committed or pushed, so git needs no setup.
  if (config.github?.push !== false) {
    const git = await ensureGitReady(projectRoot, config.services.github);
    if (git.stop) return 0;
    if (git.github !== config.services.github) {
      config = await updateServices(projectRoot, analysis, config, { ...config.services, github: git.github });
    }
  }

  // --- Accounts ------------------------------------------------------------
  const connected = await resolveMissingProviders(projectRoot, analysis, config);
  if (!connected) return 0;
  config = connected;

  // --- Secrets ---------------------------------------------------------------
  await askForMissingSecrets(config);

  blank();
  done('Everything is connected.');

  // --- Final check ---------------------------------------------------------
  const checked = await finalCheck(projectRoot, analysis, config, options.offlinePreflight ?? false, options.installPackage, target);
  if (!checked) return 0;
  config = checked;

  // --- Deploy, with recovery -----------------------------------------------
  for (;;) {
    try {
      const result = await deployWithProgress(projectRoot, config, target, options.engine);
      await showSuccess(projectRoot, config, await readState(projectRoot), result);
      return 0;
    } catch (error) {
      if (error instanceof CancelledError) throw error;

      const state = await readState(projectRoot);
      const decision = await runRecovery(projectRoot, error, state.lastAttempt, config);

      if (decision.action === 'stop') return 1;
      if (decision.action === 'reconnect') {
        const outcome = await connectProvider(decision.provider, { allowSkip: false });
        if (outcome !== 'connected') return 1;
      }
      if (decision.action === 'skip') {
        config = await updateServices(projectRoot, analysis, config, withoutProvider(config.services, decision.provider));
      }
      blank();
      say(colors.dim('Retrying - everything that already worked will be reused.'));
    }
  }
}
