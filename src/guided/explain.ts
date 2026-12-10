/**
 * `vibe-deploy explain` - "What do I need?"
 *
 * Reads the project and answers in plain English which services the app
 * needs and why, without configuring or provisioning anything.
 */
import { logger, colors } from '../core/logger.js';
import { isAdvanced } from '../core/mode.js';
import { analyzeProject, type NeedId, type ProjectAnalysis } from '../detection/requirements.js';
import { CAPABILITIES, PROVIDER_GUIDES } from '../guide/catalog.js';
import { blank, caution, done, say, todo } from './shared.js';

/** The needs `explain` lists, in order; titles and emoji come from the catalog. */
const NEED_LINES = ['hosting', 'database', 'payments', 'storage', 'email'] as const;

function evidence(analysis: ProjectAnalysis, need: NeedId): void {
  if (!isAdvanced()) return;
  for (const item of analysis.needs[need].evidence.slice(0, 4)) {
    say(colors.dim(`     found: ${item}`));
  }
}

/** Detected / Recommended / Optional, as shown before any deploy. */
export function renderAnalysis(analysis: ProjectAnalysis): void {
  blank();
  say(colors.bold('Detected'));
  blank();
  if (analysis.detected.length === 0) {
    say(colors.dim('  Nothing specific - this looks like a simple website.'));
  }
  for (const item of analysis.detected) done(`${item} detected`);

  blank();
  say(colors.bold('Recommended'));
  blank();
  for (const item of analysis.recommended) {
    done(`${item.name}${colors.dim(` - ${item.reason.charAt(0).toLowerCase()}${item.reason.slice(1)}`)}`);
  }

  const missingNames: Record<string, string> = {
    database: 'A database',
    payments: 'Payments',
    storage: 'File uploads',
    email: 'Email',
  };
  const notDetected = analysis.notDetected.map((id) => missingNames[id]);
  if (notDetected.length > 0) {
    blank();
    say(colors.dim(`${notDetected.join(', ')} ${notDetected.length === 1 ? 'was' : 'were'} not detected.`));
  }

  if (analysis.optional.length > 0) {
    blank();
    say(colors.bold('Optional'));
    blank();
    for (const item of analysis.optional) todo(`${item.name}${colors.dim(` - ${item.why}`)}`);
  }

  if (analysis.unmanagedEnvVars.length > 0) {
    blank();
    caution(
      `Your app also uses ${analysis.unmanagedEnvVars.length} setting${analysis.unmanagedEnvVars.length === 1 ? '' : 's'} I can't create for you.`,
    );
    if (isAdvanced()) say(colors.dim(`  ${analysis.unmanagedEnvVars.join(', ')}`));
    else say(colors.dim('  I will point them out before you deploy.'));
  }
}

/** The `explain` output: needs, providers, and reassurance. */
export function renderNeeds(analysis: ProjectAnalysis): void {
  blank();
  say(colors.bold('Your app appears to need:'));
  blank();

  for (const need of NEED_LINES) {
    if (!analysis.needs[need].detected) continue;
    const capability = CAPABILITIES[need];
    say(`${capability.emoji} ${colors.bold(capability.name)}`);
    if (need === 'hosting') {
      const { hosting, backend } = analysis.detection;
      if (hosting === 'vercel') say(`   Vercel ${colors.dim('- your website')}`);
      if (backend) say(`   Render ${colors.dim(`- your ${backend.label} backend`)}`);
    } else {
      // The recommendation carries the display name, e.g. "Neon PostgreSQL".
      say(`   ${analysis.recommended.find((item) => item.capability === need)?.name ?? PROVIDER_GUIDES[capability.provider].name}`);
    }
    evidence(analysis, need);
    blank();
  }

  if (analysis.needs.auth.detected) {
    say(`🔑 ${colors.bold('Sign-in')}`);
    say(`   ${analysis.needs.auth.evidence[0]} ${colors.dim('(you manage its keys)')}`);
    blank();
  }
  if (analysis.needs.ai.detected) {
    say(`🤖 ${colors.bold('AI')}`);
    say(`   ${analysis.needs.ai.evidence[0]} ${colors.dim('(you manage its keys)')}`);
    blank();
  }

  say("You don't need to configure these manually.");
  blank();
  say('Vibe Deploy can do it for you.');
  blank();
  say(`Run ${colors.cyan('vibe-deploy')} and choose ${colors.bold('🚀 Deploy this app')}.`);
}

/** The analysis for `explain --json`: what was found, never any values. */
export function analysisJson(analysis: ProjectAnalysis) {
  return {
    projectRoot: analysis.projectRoot,
    hasApp: analysis.hasApp,
    framework: analysis.frameworkLabel,
    language: analysis.language,
    hosting: analysis.detection.hosting,
    backend: analysis.detection.backend ? analysis.detection.backend.label : null,
    detected: analysis.detected,
    needs: Object.fromEntries(
      Object.values(analysis.needs).map((need) => [need.id, { detected: need.detected, evidence: need.evidence }]),
    ),
    recommended: analysis.recommended,
    optional: analysis.optional,
    notDetected: analysis.notDetected,
    sellsProducts: analysis.sellsProducts,
    unmanagedEnvVars: analysis.unmanagedEnvVars,
    apiRoutes: analysis.apiRoutes,
    services: analysis.services,
  };
}

export async function explainCommand(cwd: string): Promise<number> {
  if (logger.isJsonMode()) {
    const analysis = await analyzeProject(cwd);
    logger.json(analysisJson(analysis));
    return analysis.hasApp ? 0 : 1;
  }

  logger.print('');
  say('🔎 Looking at your project...');

  const analysis = await analyzeProject(cwd);
  if (!analysis.hasApp) {
    blank();
    caution("I couldn't find an app in this folder.");
    say(colors.dim(`  Looked in: ${cwd}`));
    say(colors.dim('  Open the folder that contains your package.json, then run this again.'));
    blank();
    return 1;
  }

  renderAnalysis(analysis);
  renderNeeds(analysis);
  blank();
  return 0;
}
