/**
 * The success screen.
 *
 *   ╭──────────────────────────────────────────────╮
 *   │              🎉 You're Live!                 │
 *   ╰──────────────────────────────────────────────╯
 *
 *   Your application:
 *   https://my-app.vercel.app
 *
 *   ✓ Website deployed
 *   ✓ Database connected ...
 *
 *   ❯ 🌐 Open my website / 📊 Open Vercel / ... / Done
 */
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced } from '../core/mode.js';
import { openUrl } from '../core/browser.js';
import { deploymentLogPath } from '../core/paths.js';
import type { VibeConfig } from '../config/schema.js';
import type { ProjectState } from '../deployment/state.js';
import type { DeployResult } from '../deployment/engine.js';
import { readText } from '../utils/fs.js';
import { PROVIDER_GUIDES } from '../guide/catalog.js';
import { runReadiness } from '../marketing/readiness.js';
import { rollback } from '../deployment/rollback.js';
import { explainError } from '../guide/friendly-errors.js';
import { blank, caution, done, renderFriendlyError, say } from './shared.js';

function dashboardUrl(id: keyof typeof PROVIDER_GUIDES, config: VibeConfig, state: ProjectState): string {
  switch (id) {
    case 'neon':
      return state.neon?.projectId
        ? `https://console.neon.tech/app/projects/${state.neon.projectId}`
        : PROVIDER_GUIDES.neon.dashboardUrl;
    case 'stripe':
      return config.payments?.stripe.environment === 'live'
        ? 'https://dashboard.stripe.com/payments'
        : 'https://dashboard.stripe.com/test/payments';
    case 'github':
      return state.github?.fullName ? `https://github.com/${state.github.fullName}` : PROVIDER_GUIDES.github.dashboardUrl;
    case 'render':
      return state.render?.serviceId
        ? `https://dashboard.render.com/web/${state.render.serviceId}`
        : PROVIDER_GUIDES.render.dashboardUrl;
    default:
      return PROVIDER_GUIDES[id].dashboardUrl;
  }
}

/** Something was live before this deploy, so there may be a version to go back to. */
function hadPreviousVersion(state: ProjectState): boolean {
  return Boolean(state.vercel?.projectId || state.render?.serviceId);
}

/** "Go back to the previous version": the same rollback as `vibe-deploy rollback`, with its confirmation. */
async function goBack(projectRoot: string): Promise<void> {
  try {
    await rollback({ projectRoot });
  } catch (error) {
    renderFriendlyError(explainError(error));
    blank();
  }
}

/** Resource ids, for Advanced Mode only. */
function renderResources(state: ProjectState): void {
  const rows: Array<[string, string | undefined]> = [
    ['GitHub repository', state.github?.fullName],
    ['Vercel project', state.vercel?.projectId],
    ['Vercel deployment', state.vercel?.latestDeploymentId],
    ['Neon project', state.neon?.projectId],
    ['Neon branch', state.neon?.branchId],
    ['Stripe webhook', state.stripe?.test?.webhookEndpointId ?? state.stripe?.live?.webhookEndpointId],
    ['R2 bucket', state.r2?.bucket],
  ];
  const present = rows.filter(([, value]) => value);
  if (present.length === 0) return;
  blank();
  say(colors.dim('Resources:'));
  for (const [label, value] of present) say(colors.dim(`  ${label.padEnd(18)} ${value}`));
}

/** "What's left to grow": the readiness score and its top recommendations. Local and best-effort. */
async function renderGrowthHints(projectRoot: string): Promise<void> {
  try {
    const report = await runReadiness(projectRoot);
    if (report.score === null) return;
    blank();
    say(`${colors.bold('Marketing readiness:')} ${report.score}%`);
    for (const check of report.recommendations.filter((candidate) => candidate.status !== 'optional').slice(0, 3)) {
      say(colors.dim(`  • ${check.advice}`));
    }
    say(colors.dim(`  Details and safe fixes: ${colors.cyan('vibe-deploy marketing-check')}`));
  } catch {
    // A readiness hint must never spoil a successful deploy.
  }
}

export async function showSuccess(
  projectRoot: string,
  config: VibeConfig,
  state: ProjectState,
  result: DeployResult,
): Promise<void> {
  ui.banner("🎉 You're Live!");

  say('Your application:');
  blank();
  say(colors.cyan(colors.bold(result.url ?? '(no URL returned)')));
  blank();

  const website = config.deployment.provider === 'vercel';
  if (website) done('Website deployed');
  if (config.backend) {
    done(`Backend deployed${website && result.backendUrl ? colors.dim(` (${result.backendUrl})`) : ''}`);
  }
  if (config.services.database === 'neon') done('Database connected');
  if (config.services.payments === 'stripe') done('Payments connected');
  if (config.services.storage === 'r2') done('File storage connected');
  if (config.services.email === 'resend') done('Email connected');
  if (config.services.github) done('Code saved to GitHub');

  // A production deploy that does not answer may have broken a working app.
  const offerRollback = result.healthy === false && result.target === 'production' && hadPreviousVersion(state);
  if (result.healthy === false) {
    blank();
    caution("Your app hasn't answered yet - new apps can take a minute to wake up.");
    if (offerRollback) say(colors.dim('If it worked before this deploy, you can go back to the previous version below.'));
  }
  if (config.services.payments === 'stripe' && config.payments?.stripe.environment !== 'live') {
    blank();
    say(colors.dim('Payments are in test mode: try them with the card 4242 4242 4242 4242.'));
  }

  await renderGrowthHints(projectRoot);

  if (isAdvanced()) renderResources(state);

  const options: Array<ui.SelectOption<string>> = [
    ...(offerRollback ? [{ value: 'rollback', label: '⏪ Go back to the previous version' }] : []),
    ...(result.url ? [{ value: 'site', label: '🌐 Open my website' }] : []),
    ...(website ? [{ value: 'vercel', label: '📊 Open Vercel' }] : []),
    ...(config.backend ? [{ value: 'render', label: '🖥️  Open Render' }] : []),
    ...(config.services.github ? [{ value: 'github', label: '🐙 Open GitHub' }] : []),
    ...(config.services.payments === 'stripe' ? [{ value: 'stripe', label: '💳 Open Stripe' }] : []),
    ...(config.services.database === 'neon' ? [{ value: 'neon', label: '🗄️  Open Neon' }] : []),
    ...(config.services.storage === 'r2' ? [{ value: 'cloudflare-r2', label: '📁 Open Cloudflare' }] : []),
    ...(config.services.email === 'resend' ? [{ value: 'resend', label: '📧 Open Resend' }] : []),
    { value: 'logs', label: '📜 View detailed logs' },
    { value: 'done', label: 'Done' },
  ];

  for (;;) {
    blank();
    const choice = await ui.select<string>({
      message: 'What would you like to do?',
      options,
      // Enter never rolls back: going back is always an explicit choice.
      initialValue: options.find((option) => option.value !== 'rollback')!.value,
      fallback: 'done',
    });

    if (choice === 'done') break;
    if (choice === 'rollback') {
      await goBack(projectRoot);
      return;
    }
    if (choice === 'site' && result.url) {
      await openUrl(result.url, 'your website');
    } else if (choice === 'logs') {
      const log = await readText(deploymentLogPath(projectRoot));
      blank();
      if (log) for (const line of log.trim().split('\n')) say(colors.dim(line));
      else say(colors.dim('No log was saved for this deployment.'));
    } else {
      const id = choice as keyof typeof PROVIDER_GUIDES;
      await openUrl(dashboardUrl(id, config, state), PROVIDER_GUIDES[id].name);
    }
  }

  blank();
  say(`Next time, just run ${colors.cyan('vibe-deploy')} again - your changes go live in one step.`);
  blank();
}
