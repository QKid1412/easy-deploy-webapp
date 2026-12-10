/**
 * `vibe-deploy marketing-check` (and its focused views `seo-check` and
 * `analytics-check`): the readiness report, safe fixes, and connecting
 * analytics providers.
 *
 * Checking never deploys and never changes anything. `--fix` shows every
 * change before making it and can be cancelled; `analytics-check` writes only
 * the public ids the user pastes, into vibe.config.ts.
 */
import { colors, logger } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced } from '../core/mode.js';
import { openUrl } from '../core/browser.js';
import { loadConfig } from '../config/load.js';
import { writeConfigFile } from '../config/generate.js';
import { parseConfig, type VibeConfig } from '../config/schema.js';
import type { PackageInstaller } from '../analytics/vercel-analytics.js';
import { runReadiness, type ReadinessOptions, type ReadinessReport } from '../marketing/readiness.js';
import { applyFix, lineDiff, planFix, type FixPlan } from '../marketing/fixes.js';
import { ANALYTICS_PROVIDERS, type ConfigurableProvider } from '../marketing/analytics.js';
import { marketingEnvSpecs } from '../marketing/integrations.js';
import type { Area, MarketingCheck } from '../marketing/types.js';
import { blank, caution, done, say } from './shared.js';

export interface MarketingCheckOptions {
  cwd: string;
  areas?: Area[];
  /** Plan and apply safe fixes. */
  fix?: boolean;
  /** Allow network checks (own live site, Resend domain status). */
  verify?: boolean;
  json?: boolean;
  /** Apply fixes without asking (scripts). */
  yes?: boolean;
  /** Title for the report. */
  title?: string;
  installPackage?: PackageInstaller;
  readiness?: Pick<ReadinessOptions, 'fetchPage' | 'domainStatus'>;
}

const MARK: Record<MarketingCheck['status'], string> = {
  ok: colors.green('[✓]'),
  warn: colors.yellow('[!]'),
  missing: colors.yellow('[!]'),
  unverified: colors.cyan('[?]'),
  optional: colors.dim('[ ]'),
};

const PLAIN_INTRO: Partial<Record<Area, string>> = {
  discovery: 'Can search engines and AI assistants find and understand your site?',
  analytics: 'Can you see who visits and what they do?',
  engagement: 'Can your app email people from your own domain?',
  monetization: 'Can people pay you, safely?',
  distribution: 'Is your app easy to share and ready to launch?',
};

export function renderReport(report: ReadinessReport, title = 'MARKETING READINESS'): void {
  blank();
  say(colors.bold(`VIBE DEPLOY — ${title}`));
  if (isAdvanced()) {
    say(colors.dim(`framework: ${report.framework}${report.webRoot ? `, website in ${report.webRoot}/` : ''}${report.siteUrl ? `, site: ${report.siteUrl}` : ''}`));
  }

  for (const area of report.areas) {
    blank();
    say(colors.bold(area.title.toUpperCase()));
    if (!isAdvanced() && PLAIN_INTRO[area.area]) say(colors.dim(PLAIN_INTRO[area.area] as string));
    for (const check of area.checks) {
      say(`${MARK[check.status]} ${check.label}`);
      if (isAdvanced() && check.technical) say(colors.dim(`      ${check.technical}`));
    }
  }

  blank();
  say(colors.dim('-'.repeat(32)));
  blank();
  if (report.score !== null) {
    say(colors.bold(`${title}: ${report.score}%`));
    say(colors.dim('A checklist score, not a prediction of marketing results.'));
  }
  if (!report.verified) say(colors.dim('Checked locally. Add --verify to also check your live site and email domain.'));

  const top = report.recommendations.slice(0, isAdvanced() ? 10 : 5);
  if (top.length > 0) {
    blank();
    say(colors.bold('Recommendations:'));
    top.forEach((check, index) => say(`${index + 1}. ${check.advice}`));
  }
  if (report.recommendations.some((check) => check.fix)) {
    blank();
    say('Run:');
    say(colors.cyan(`vibe-deploy ${title === 'SEO READINESS' ? 'seo-check' : 'marketing-check'} --fix`));
  }
  blank();
  say(colors.dim('[✓] ready  [!] needs attention  [?] configured, not verified  [ ] optional'));
  blank();
}

function reportJson(report: ReadinessReport) {
  return {
    score: report.score,
    framework: report.framework,
    webRoot: report.webRoot,
    siteUrl: report.siteUrl ?? null,
    verified: report.verified,
    areas: report.areas.map((area) => ({
      area: area.area,
      checks: area.checks.map(({ id, label, status, advice, technical, fix }) => ({ id, label, status, advice: advice ?? null, technical: technical ?? null, fix: fix ?? null })),
    })),
    recommendations: report.recommendations.map((check) => check.id),
  };
}

function showPlan(plan: FixPlan): void {
  blank();
  say(colors.bold(plan.title));
  say(colors.dim(plan.why));
  if (plan.install) say(`  ${colors.dim('installs')} ${plan.install}`);
  for (const change of plan.changes) {
    say(`  ${change.kind === 'create' ? colors.green('new file') : colors.yellow('edits')} ${change.path}`);
    const diff = lineDiff(change.before, change.after);
    const shown = diff.slice(0, 30);
    for (const line of shown) say(colors.dim(`    ${line}`));
    if (diff.length > shown.length) say(colors.dim(`    ... ${diff.length - shown.length} more line(s)`));
  }
}

/** Plans every available fix, shows it, and applies what the user accepts. */
async function runFixes(report: ReadinessReport, config: VibeConfig | null, options: MarketingCheckOptions): Promise<void> {
  const ids = [...new Set(report.areas.flatMap((area) => area.checks).filter((check) => check.fix).map((check) => check.fix as string))];
  const context = { projectRoot: options.cwd, webRoot: report.webRoot, config, siteUrl: report.siteUrl };
  const plans = (await Promise.all(ids.map((id) => planFix(id, context)))).filter((plan): plan is FixPlan => plan !== null);

  if (plans.length === 0) {
    say('No safe automatic fixes apply. The recommendations above need a decision or app code.');
    blank();
    return;
  }

  blank();
  say(colors.bold(`${plans.length} safe fix${plans.length === 1 ? '' : 'es'} available`));
  say(colors.dim('Existing files are never overwritten. Nothing changes until you say so.'));

  if (!ui.isInteractive() && !options.yes) {
    for (const plan of plans) showPlan(plan);
    blank();
    say('Nothing was changed. Re-run with --yes to apply these, or run it in a terminal to choose.');
    blank();
    return;
  }

  for (const plan of plans) {
    showPlan(plan);
    if (!options.yes) {
      const choice = await ui.select<'apply' | 'skip' | 'cancel'>({
        message: `Apply "${plan.title}"?`,
        options: [
          { value: 'apply', label: 'Apply' },
          { value: 'skip', label: 'Skip this one' },
          { value: 'cancel', label: 'Cancel - change nothing else' },
        ],
        initialValue: 'apply',
        fallback: 'skip',
      });
      if (choice === 'cancel') {
        say('Cancelled. No further changes were made.');
        return;
      }
      if (choice === 'skip') continue;
    }
    const result = await applyFix(plan, context, options.installPackage);
    for (const path of result.applied) done(`Wrote ${path}`);
    for (const skipped of result.skipped) caution(`Skipped ${skipped.path}: ${skipped.reason}`);
  }
  blank();
  say(colors.dim('Review the new files, then commit them. They go live with your next deploy.'));
  blank();
}

export async function marketingCheckCommand(options: MarketingCheckOptions): Promise<number> {
  const report = await runReadiness(options.cwd, { areas: options.areas, verify: options.verify, ...options.readiness });
  if (options.json) {
    logger.json(reportJson(report));
    return 0;
  }
  renderReport(report, options.title);
  if (options.fix) {
    const loaded = await loadConfig(options.cwd).catch(() => null);
    await runFixes(report, loaded?.config ?? null, options);
  }
  return 0;
}

/** "📈 Marketing readiness" from the main menu: the report, then what to do about it. */
export async function runMarketingMenu(cwd: string): Promise<void> {
  await marketingCheckCommand({ cwd });
  const choice = await ui.select<'fix' | 'analytics' | 'back'>({
    message: 'What next?',
    options: [
      { value: 'fix', label: '🔧 Show me the safe fixes', hint: 'you approve each one' },
      { value: 'analytics', label: '📊 Connect PostHog, Google Analytics or Clarity', hint: 'optional' },
      { value: 'back', label: '← Back' },
    ],
    initialValue: 'fix',
    fallback: 'back',
  });
  if (choice === 'fix') {
    const report = await runReadiness(cwd);
    const loaded = await loadConfig(cwd).catch(() => null);
    await runFixes(report, loaded?.config ?? null, { cwd });
  } else if (choice === 'analytics') {
    await analyticsSetupCommand({ cwd });
  }
}

// ---------------------------------------------------------------------------
// analytics-check: connect PostHog / GA4 / Clarity
// ---------------------------------------------------------------------------

/** Asks for one provider's public id. Returns null when skipped. */
async function askForId(provider: ConfigurableProvider): Promise<string | null> {
  const info = ANALYTICS_PROVIDERS[provider];
  blank();
  say(colors.bold(info.name));
  say(`${info.name} is for ${info.what}.`);
  blank();
  say(`Here's where to find your ${info.valueName}:`);
  info.steps.forEach((step, index) => say(`  ${index + 1}. ${step}`));
  blank();
  await openUrl(info.setupUrl, info.name);
  blank();
  say(colors.dim(`This id is public (it is sent to every visitor's browser), so it is saved in vibe.config.ts, not the keychain.`));
  const value = await ui.text({
    message: `${info.name} ${info.valueName} (leave empty to skip)`,
    placeholder: info.example,
    defaultValue: '',
    validate: (input) => (!input.trim() || info.pattern.test(input.trim()) ? undefined : `That doesn't look like a ${info.valueName} (e.g. ${info.example}).`),
  });
  return value.trim() || null;
}

export const POSTHOG_HOSTS = { us: 'https://us.i.posthog.com', eu: 'https://eu.i.posthog.com' } as const;

/** PostHog keeps US and EU projects apart: events sent to the wrong one are lost. */
async function askPosthogHost(): Promise<string> {
  const region = await ui.select<'us' | 'eu'>({
    message: 'Which PostHog cloud is your project in? (the address you sign in at)',
    options: [
      { value: 'us', label: 'US cloud', hint: 'us.posthog.com' },
      { value: 'eu', label: 'EU cloud', hint: 'eu.posthog.com' },
    ],
    initialValue: 'us',
    fallback: 'us',
  });
  return POSTHOG_HOSTS[region === 'eu' ? 'eu' : 'us'];
}

export async function analyticsSetupCommand(options: MarketingCheckOptions): Promise<number> {
  const code = await marketingCheckCommand({ ...options, areas: ['analytics'], title: 'ANALYTICS', fix: false });
  if (options.json || !ui.isInteractive()) return code;

  const loaded = await loadConfig(options.cwd).catch(() => null);
  if (!loaded) {
    say('Set the project up first (choose "Deploy this app" or run vibe-deploy init), then connect analytics here.');
    return 0;
  }
  const config = loaded.config;
  if (config.deployment.provider === 'none') return 0;

  const current = config.marketing?.analytics ?? {};
  const missing = (Object.keys(ANALYTICS_PROVIDERS) as ConfigurableProvider[]).filter((id) => !current[id]);
  if (missing.length === 0) return 0;

  const chosen = await ui.multiselect<ConfigurableProvider>({
    message: 'Which would you like to connect? (all optional; space to select)',
    options: missing.map((id) => ({ value: id, label: ANALYTICS_PROVIDERS[id].name, hint: ANALYTICS_PROVIDERS[id].what })),
    initialValues: [],
    fallback: [],
  });
  if (chosen.length === 0) return 0;

  const analytics: Record<string, unknown> = { ...current };
  for (const id of chosen) {
    const value = await askForId(id);
    if (!value) continue;
    analytics[id] = id === 'posthog' ? { projectKey: value, host: await askPosthogHost() } : id === 'ga4' ? { measurementId: value } : { projectId: value };
  }

  const parsed = parseConfig({ ...config, marketing: { ...config.marketing, analytics } });
  if (!parsed.success || !parsed.config) {
    caution('That configuration is not valid; nothing was saved.');
    return 1;
  }
  await writeConfigFile(options.cwd, parsed.config);
  blank();
  done('Saved to vibe.config.ts - your next deploy gives these ids to your website.');
  if (isAdvanced()) {
    // The exact names a deploy will use (framework prefix, or names the code already reads).
    const specs = await marketingEnvSpecs(options.cwd, parsed.config);
    if (specs.length > 0) say(colors.dim(`  ${specs.map((spec) => spec.key).join(', ')}`));
  }
  say(colors.dim('Your app still has to load each one. Each provider explains how:'));
  for (const id of chosen) {
    if (analytics[id] !== current[id]) say(colors.dim(`  ${ANALYTICS_PROVIDERS[id].name}: ${ANALYTICS_PROVIDERS[id].installUrl}`));
  }
  blank();
  return 0;
}
