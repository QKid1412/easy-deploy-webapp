/**
 * "📊 Show deployment status" in plain English. Advanced Mode uses the full
 * `vibe-deploy status` report instead; both gather their data with the same
 * helpers (productionTarget, serviceStatuses).
 */
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { loadConfig } from '../config/load.js';
import { readState } from '../deployment/state.js';
import { describeRollback } from '../deployment/rollback.js';
import { describeAutoDeploy, productionDeploysOff } from '../deployment/auto-deploy.js';
import { verifyDeployment } from '../deployment/verify.js';
import { productionTarget, serviceStatuses } from '../cli/commands/status.js';
import { PROVIDER_GUIDES } from '../guide/catalog.js';
import { describeAttempt, hostsOf } from './recovery.js';
import { bad, blank, caution, done, say, todo } from './shared.js';

export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} days ago`;
}

export async function friendlyStatus(projectRoot: string, options: { offline?: boolean } = {}): Promise<number> {
  const loaded = await loadConfig(projectRoot).catch(() => null);
  blank();
  say(colors.bold('📊 Deployment status'));
  blank();

  if (!loaded) {
    todo("This app hasn't been set up for deployment yet.");
    say(colors.dim('  Choose "🚀 Deploy this app" to get started.'));
    blank();
    return 0;
  }

  const { config } = loaded;
  const state = await readState(projectRoot);
  say(`${colors.dim('App:')}           ${config.projectName}`);

  const { url, healthPath, options: probeOptions } = productionTarget(config, state);
  if (url) say(`${colors.dim('Live at:')}       ${colors.cyan(url)}`);
  else say(`${colors.dim('Live at:')}       ${colors.dim('not deployed yet')}`);
  if (state.lastDeployAt) {
    say(`${colors.dim('Last deployed:')} ${timeAgo(state.lastDeployAt)} ${colors.dim(`(${state.lastDeployTarget ?? 'production'})`)}`);
  }
  const rolledBack = describeRollback(state.lastRollback);
  if (rolledBack) say(`${colors.dim('Rolled back:')}   ${colors.yellow(rolledBack)}`);
  const autoDeploy = describeAutoDeploy(config, state, await productionDeploysOff(projectRoot, config));
  if (autoDeploy) {
    say(`${colors.dim('Auto-deploy:')}   ${autoDeploy.ok ? autoDeploy.line : colors.yellow(autoDeploy.line)}`);
    for (const warning of autoDeploy.warnings) caution(warning);
  }
  blank();

  if (url && !options.offline) {
    const health = await ui.withSpinner('Checking your website', () => verifyDeployment(url, healthPath, probeOptions));
    if (health.reachable) done('Website is up and responding');
    else caution("Website isn't responding right now - it may be waking up. Try again in a minute.");
    blank();
  }

  say(colors.bold('Services'));
  for (const service of (await serviceStatuses(config)).filter((candidate) => candidate.enabledInProject)) {
    const guide = PROVIDER_GUIDES[service.id];
    if (service.configured) done(guide.name);
    else bad(`${guide.name} ${colors.dim("- not connected on this computer")}`);
  }

  if (state.lastAttempt && state.lastAttempt.succeeded === false) {
    blank();
    caution('The last deployment did not finish:');
    for (const line of describeAttempt(state.lastAttempt, hostsOf(config))) say(colors.dim(`  ${line}`));
    say(colors.dim('  Choose "🚀 Deploy this app" to retry - finished steps are reused.'));
  }
  blank();
  return 0;
}
