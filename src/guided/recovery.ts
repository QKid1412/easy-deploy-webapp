/**
 * The recovery wizard, shown when a deploy stops halfway.
 *
 *   ⚠️ Deployment stopped
 *
 *   The database was created successfully,
 *   but the Vercel deployment failed.
 *
 *   Don't worry — your database is safe.
 *
 *   ❯ 🔄 Fix the problem and retry
 *     🔍 Show me what went wrong
 *     🛑 Stop
 *
 * Retrying is always safe: every resource id created so far is recorded in
 * .vibe-deploy/state.json, and the next run reuses them instead of creating
 * new ones.
 */
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { openUrl } from '../core/browser.js';
import { deploymentLogPath } from '../core/paths.js';
import type { ProviderId } from '../credentials/types.js';
import type { VibeConfig } from '../config/schema.js';
import type { DeployAttemptState } from '../deployment/state.js';
import { readText } from '../utils/fs.js';
import { PROVIDER_GUIDES } from '../guide/catalog.js';
import { explainError, type FriendlyError } from '../guide/friendly-errors.js';
import { blank, renderFriendlyError, say } from './shared.js';

export type RecoveryDecision =
  | { action: 'retry' }
  | { action: 'reconnect'; provider: ProviderId }
  | { action: 'skip'; provider: ProviderId }
  | { action: 'stop' };

/** What each finished step means to a human, for "X was created successfully". */
const ACHIEVED: Record<string, string> = {
  github: 'your code was saved to GitHub',
  vercel: 'your website project was created',
  render: 'your backend service was set up',
  neon: 'the database was created',
  stripe: 'payments were connected',
  'cloudflare-r2': 'file storage was created',
  resend: 'email was connected',
  environment: "your app's settings were configured",
  migrations: 'the database was updated',
};

const FAILED: Record<string, string> = {
  check: 'the final check',
  github: 'uploading your code to GitHub',
  vercel: 'setting up the Vercel project',
  render: 'setting up the Render backend',
  neon: 'creating the database',
  stripe: 'connecting Stripe',
  'cloudflare-r2': 'setting up file storage',
  resend: 'connecting email',
  environment: "configuring your app's settings",
  migrations: 'updating the database',
  verify: 'checking the website',
};

const STEP_PROVIDER: Record<string, ProviderId> = {
  github: 'github',
  vercel: 'vercel',
  render: 'render',
  neon: 'neon',
  stripe: 'stripe',
  'cloudflare-r2': 'cloudflare-r2',
  resend: 'resend',
  migrations: 'neon',
};

/** Which hosts a project deploys to; decides who to blame for the deploy steps. */
export interface Hosts {
  website: boolean;
  backend: boolean;
}

export function hostsOf(config: VibeConfig): Hosts {
  return { website: config.deployment.provider === 'vercel', backend: Boolean(config.backend) };
}

function failedLabel(step: string, hosts: Hosts): string {
  if (step === 'deploy') {
    return hosts.website && hosts.backend ? 'the deployment' : hosts.website ? 'the Vercel deployment' : 'the Render deployment';
  }
  return FAILED[step] ?? 'the last step';
}

/** The provider behind a step; the deploy-wide steps belong to the website host, else the backend host. */
function stepProvider(step: string, hosts: Hosts): ProviderId | undefined {
  if (step === 'environment' || step === 'deploy' || step === 'verify') return hosts.website ? 'vercel' : 'render';
  return STEP_PROVIDER[step];
}

/** Which success is most reassuring to mention first. */
const HEADLINE_ORDER = ['neon', 'cloudflare-r2', 'stripe', 'vercel', 'render', 'github', 'resend', 'environment', 'migrations'];

/**
 * "The database was created successfully, but the Vercel deployment failed."
 * Names the single most important thing that worked, and counts the rest.
 */
export function describeAttempt(
  attempt: DeployAttemptState | undefined,
  hosts: Hosts = { website: true, backend: false },
): string[] {
  if (!attempt?.failedStep) return ['The deployment did not finish.'];

  const achieved = attempt.completedSteps.filter((step) => step in ACHIEVED);
  const failed = failedLabel(attempt.failedStep, hosts);

  if (achieved.length === 0) return [`It stopped at ${failed}, before anything was set up.`];

  const headline = HEADLINE_ORDER.find((step) => achieved.includes(step)) ?? achieved[0];
  const sentence = ACHIEVED[headline];
  const others = achieved.length - 1;
  return [
    `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)} successfully${others > 0 ? `, along with ${others} other step${others === 1 ? '' : 's'}` : ''},`,
    `but ${failed} failed.`,
  ];
}

function reassurance(attempt: DeployAttemptState | undefined): string {
  const steps = attempt?.completedSteps ?? [];
  if (steps.includes('neon')) return "Don't worry — your database is safe.";
  if (steps.some((step) => step in ACHIEVED)) return "Don't worry — everything already set up is safe.";
  return "Don't worry — nothing was broken.";
}

async function showDetails(projectRoot: string, friendly: FriendlyError): Promise<void> {
  blank();
  say(colors.bold('What went wrong (technical details):'));
  blank();
  for (const line of friendly.technical.split('\n')) say(colors.dim(`  ${line}`));

  const log = await readText(deploymentLogPath(projectRoot));
  if (log) {
    blank();
    say(colors.bold('Last lines of the deployment log:'));
    for (const line of log.trim().split('\n').slice(-15)) say(colors.dim(`  ${line}`));
    blank();
    say(colors.dim(`Full log: ${deploymentLogPath(projectRoot)}`));
  }
  blank();
  say(colors.dim('Tip: paste these details into your AI coding assistant and ask it to fix the problem.'));
}

/** Shows the recovery screen and returns what the user wants to do. */
export async function runRecovery(
  projectRoot: string,
  error: unknown,
  attempt: DeployAttemptState | undefined,
  config: VibeConfig,
): Promise<RecoveryDecision> {
  const hosts = hostsOf(config);
  const failedProvider = attempt?.failedStep ? stepProvider(attempt.failedStep, hosts) : undefined;
  const friendly = explainError(error, failedProvider);
  const provider = friendly.provider ?? failedProvider;

  blank();
  say(colors.yellow(colors.bold('⚠️  Deployment stopped')));
  blank();
  for (const line of describeAttempt(attempt, hosts)) say(line);
  blank();
  say(reassurance(attempt));

  // The reassurance above already says what is safe; the error's own
  // "Nothing was changed" would contradict it after a partial deploy.
  renderFriendlyError(friendly, { showTechnical: false, showChanges: false });

  for (;;) {
    const needsReconnect =
      provider && (friendly.kind === 'auth' || friendly.kind === 'permission' || friendly.kind === 'missing-credentials');
    const name = provider ? PROVIDER_GUIDES[provider].name : '';

    const choice = await ui.select<'fix' | 'details' | 'open' | 'skip' | 'stop'>({
      message: 'What should I do?',
      options: [
        {
          value: 'fix',
          label: needsReconnect ? `🔄 Reconnect ${name} and retry` : '🔄 Fix the problem and retry',
          hint: 'reuses everything already created',
        },
        { value: 'details', label: '🔍 Show me what went wrong' },
        ...(provider && friendly.kind === 'build'
          ? [{ value: 'open' as const, label: `🌐 Open ${name}` }]
          : []),
        ...(provider && provider !== 'vercel' && provider !== 'render' && provider !== 'github' && needsReconnect
          ? [{ value: 'skip' as const, label: `Skip ${name} and retry without it` }]
          : []),
        { value: 'stop', label: '🛑 Stop' },
      ],
      initialValue: 'fix',
      fallback: 'stop',
    });

    switch (choice) {
      case 'details':
        await showDetails(projectRoot, friendly);
        continue;
      case 'open':
        if (provider) await openUrl(PROVIDER_GUIDES[provider].dashboardUrl, name);
        continue;
      case 'skip':
        return { action: 'skip', provider: provider as ProviderId };
      case 'stop':
        blank();
        say('Stopped. Everything set up so far is saved - run vibe-deploy again to pick up where you left off.');
        return { action: 'stop' };
      case 'fix':
        return needsReconnect ? { action: 'reconnect', provider: provider as ProviderId } : { action: 'retry' };
    }
  }
}
