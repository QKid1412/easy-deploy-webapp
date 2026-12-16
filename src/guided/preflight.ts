/**
 * The Final Check before a deploy.
 *
 *   🔎 Final Check
 *
 *   Project    ✓ Next.js   ✓ Git repository
 *   Services   ✓ Vercel    ✓ Neon ...
 *   Database   ✓ Connection available   ✓ Migration safe
 *   Security   ✓ Secrets not committed  ✓ Production variables configured
 *   Build      ✓ Build script found
 *
 * Every check is read-only. Problems carry a `fix` the flow can offer
 * ("✓ Fix automatically") instead of just stopping.
 */
import { join } from 'node:path';
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced } from '../core/mode.js';
import { migratesPreviewBranch, usesGitHub, type VibeConfig } from '../config/schema.js';
import { GITIGNORE_ENTRIES, ensureGitignore } from '../config/generate.js';
import { listConfiguredProviders } from '../credentials/manager.js';
import type { ProviderId } from '../credentials/types.js';
import { readState } from '../deployment/state.js';
import type { ProjectAnalysis } from '../detection/requirements.js';
import { analyzeSqlFiles } from '../migrations/safety.js';
import { detectDrizzle, pendingMigrations, drizzleRoot, readMigrationFiles } from '../migrations/drizzle.js';
import {
  detectPrisma,
  prismaProviderProblem,
  prismaRoot,
  prismaVariableWarning,
  readPrismaMigrations,
  schemaNewerThanMigrations,
} from '../migrations/prisma.js';
import { enabledProviders, getProvider } from '../providers/registry.js';
import { PROVIDER_GUIDES } from '../guide/catalog.js';
import { hasCommand, run, runCapture } from '../utils/exec.js';
import { readText } from '../utils/fs.js';
import { readGitState } from '../utils/git.js';
import { inspectAnalytics, manualInstructions } from '../analytics/vercel-analytics.js';
import { backendDatabaseWarnings, backendSettingsWarnings, configuredNames } from '../deployment/backend-checks.js';
import { blank, say } from './shared.js';

export type CheckStatus = 'ok' | 'warn' | 'fail';

export type FixKind =
  | { kind: 'connect'; provider: ProviderId }
  | { kind: 'untrack-env'; files: string[] }
  | { kind: 'gitignore' }
  | { kind: 'enable-github' }
  | { kind: 'enable-service'; provider: ProviderId }
  | { kind: 'add-analytics' };

export interface PreflightCheck {
  group: 'Project' | 'Services' | 'Database' | 'Security' | 'Build';
  label: string;
  status: CheckStatus;
  /** Plain-English explanation, shown under a warning/failure. */
  detail?: string;
  /** Extra detail only shown in Advanced Mode. */
  technical?: string;
  fix?: FixKind;
  fixLabel?: string;
}

export interface PreflightReport {
  checks: PreflightCheck[];
  blockers: PreflightCheck[];
  warnings: PreflightCheck[];
  ready: boolean;
}

export interface PreflightOptions {
  /** Call each provider's validate() (network). Default true. */
  live?: boolean;
  /** The deploy being checked. A preview deploy migrates the Neon preview branch. Default production. */
  target?: 'production' | 'preview';
}

// ---------------------------------------------------------------------------
// Secret scanning
// ---------------------------------------------------------------------------

const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'Stripe secret key', pattern: /\b[sr]k_live_[0-9A-Za-z]{10,}/ },
  { name: 'Stripe test key', pattern: /\b[sr]k_test_[0-9A-Za-z]{20,}/ },
  { name: 'Stripe webhook secret', pattern: /\bwhsec_[0-9A-Za-z]{20,}/ },
  { name: 'Resend API key', pattern: /\bre_[0-9A-Za-z]{20,}/ },
  { name: 'GitHub token', pattern: /\b(gh[pousr]_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{30,})/ },
  { name: 'AWS/R2 access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'database password', pattern: /postgres(?:ql)?:\/\/[^\s:@/'"]+:[^\s@/'"]{8,}@(?!localhost|127\.0\.0\.1|host|db\b)[^\s/'"]+/ },
];

const ENV_FILE = /(^|\/)\.env(\.[\w.-]+)?$/;
const SAFE_ENV_FILE = /\.(example|sample|template|defaults?)$/;
const TEXT_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|json|env|ya?ml|toml|md|txt|py|sh|html|vue|svelte|astro)$|(^|\/)\.env/;

export interface SecretFinding {
  file: string;
  kind: string;
}

/** Tracked .env files that hold real values (not .env.example). */
export async function trackedEnvFiles(projectRoot: string): Promise<string[]> {
  const listing = await runCapture('git', ['ls-files'], { cwd: projectRoot });
  if (!listing) return [];
  return listing
    .split('\n')
    .map((line) => line.trim())
    .filter((file) => ENV_FILE.test(file) && !SAFE_ENV_FILE.test(file));
}

/**
 * Scans tracked files for things that look like live credentials. Reports
 * file names and the KIND of secret only - never the value.
 */
export async function findCommittedSecrets(projectRoot: string, limit = 2000): Promise<SecretFinding[]> {
  const listing = await runCapture('git', ['ls-files'], { cwd: projectRoot });
  if (!listing) return [];

  const findings: SecretFinding[] = [];
  const files = listing
    .split('\n')
    .map((line) => line.trim())
    .filter((file) => file && TEXT_FILE.test(file) && !file.includes('node_modules/') && !/package-lock\.json$/.test(file))
    .slice(0, limit);

  for (const file of files) {
    const text = await readText(join(projectRoot, file));
    if (!text || text.length > 256_000) continue;
    for (const { name, pattern } of SECRET_PATTERNS) {
      if (pattern.test(text)) {
        findings.push({ file, kind: name });
        break;
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

async function projectChecks(
  projectRoot: string,
  config: VibeConfig,
  analysis: ProjectAnalysis,
): Promise<PreflightCheck[]> {
  const checks: PreflightCheck[] = [];
  const backend = analysis.detection.backend;
  if (backend) checks.push({ group: 'Project', label: `${backend.label} backend`, status: 'ok', technical: backend.evidence.join(', ') });
  // A backend-only project has no website framework to look for.
  if (config.deployment.provider !== 'none') checks.push(
    analysis.frameworkLabel
      ? { group: 'Project', label: analysis.frameworkLabel, status: 'ok' }
      : {
          group: 'Project',
          label: 'Framework',
          status: 'warn',
          detail: "I couldn't tell which framework this is - Vercel will try to work it out.",
        },
  );

  const git = await readGitState(projectRoot);
  if (git.isRepository && git.hasCommits) {
    checks.push({ group: 'Project', label: 'Git repository', status: 'ok', technical: git.branch ?? undefined });
  } else if (config.services.github) {
    checks.push({
      group: 'Project',
      label: 'Git repository',
      status: 'warn',
      detail: 'Not set up yet - it will be created during the deploy.',
    });
  }

  if (config.deployment.provider === 'vercel' && !usesGitHub(config) && !(await hasCommand('vercel'))) {
    checks.push({
      group: 'Project',
      label: 'A way to upload your code',
      status: 'fail',
      detail: 'Without GitHub, Vercel needs its helper program to receive your code.',
      technical: 'Neither GitHub nor the `vercel` CLI is available as a build source.',
      fix: { kind: 'enable-github' },
      fixLabel: '✓ Use GitHub (Recommended)',
    });
  }
  return checks;
}

/**
 * The code uses something the project has switched off - e.g. it reads a
 * database address but no database is set up. Offered as "Fix automatically".
 */
function unmetNeeds(config: VibeConfig, analysis: ProjectAnalysis): PreflightCheck[] {
  const rules: Array<{ need: 'database' | 'payments' | 'storage' | 'email'; off: boolean; provider: ProviderId; beginner: string }> = [
    {
      need: 'database',
      off: config.services.database === 'none',
      provider: 'neon',
      beginner: 'Your app needs a database address, but no database is set up. I can create one with Neon.',
    },
    {
      need: 'payments',
      off: config.services.payments === 'none',
      provider: 'stripe',
      beginner: "Your app takes payments, but payments are turned off, so checkout won't work online.",
    },
    {
      need: 'storage',
      off: config.services.storage === 'none',
      provider: 'cloudflare-r2',
      beginner: "Your app accepts uploads, but file storage is turned off, so uploads won't be saved online.",
    },
    {
      need: 'email',
      off: config.services.email === 'none',
      provider: 'resend',
      beginner: "Your app sends email, but email is turned off, so no emails will be sent online.",
    },
  ];

  return rules
    .filter((rule) => rule.off && analysis.needs[rule.need].detected)
    .map((rule) => ({
      group: 'Services' as const,
      label: `${PROVIDER_GUIDES[rule.provider].name} is off`,
      status: 'warn' as const,
      detail: rule.beginner,
      technical: `detected: ${analysis.needs[rule.need].evidence.slice(0, 2).join('; ')}`,
      fix: { kind: 'enable-service' as const, provider: rule.provider },
      fixLabel: `✓ Fix automatically (set up ${PROVIDER_GUIDES[rule.provider].name})`,
    }));
}

async function serviceChecks(config: VibeConfig, live: boolean): Promise<PreflightCheck[]> {
  const checks: PreflightCheck[] = [];
  const configured = new Set(await listConfiguredProviders());

  const validate = async (id: ProviderId) => {
    try {
      return await getProvider(id).validate();
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), checks: [], warnings: [] };
    }
  };

  const providers = enabledProviders(config);
  const results = new Map<ProviderId, Awaited<ReturnType<typeof validate>>>();
  if (live) {
    await ui.withSpinner('Checking your connections', async () => {
      await Promise.all(
        providers
          .filter((provider) => configured.has(provider.id))
          .map(async (provider) => results.set(provider.id, await validate(provider.id))),
      );
    });
  }

  for (const provider of providers) {
    const guide = PROVIDER_GUIDES[provider.id];
    if (!configured.has(provider.id)) {
      checks.push({
        group: 'Services',
        label: guide.name,
        status: 'fail',
        detail: `${guide.name} isn't connected yet.`,
        fix: { kind: 'connect', provider: provider.id },
        fixLabel: `🔧 Connect ${guide.name}`,
      });
      continue;
    }
    const result = results.get(provider.id);
    if (result && !result.ok) {
      checks.push({
        group: 'Services',
        label: guide.name,
        status: 'fail',
        detail: `I couldn't connect to ${guide.name} - the login may have expired.`,
        technical: result.error,
        fix: { kind: 'connect', provider: provider.id },
        fixLabel: `🔧 Reconnect ${guide.name}`,
      });
      continue;
    }
    checks.push({ group: 'Services', label: guide.name, status: 'ok', technical: result && 'account' in result ? result.account : undefined });
  }
  return checks;
}

async function databaseChecks(
  projectRoot: string,
  config: VibeConfig,
  target: 'production' | 'preview',
): Promise<PreflightCheck[]> {
  if (config.services.database !== 'neon') return [];
  const checks: PreflightCheck[] = [{ group: 'Database', label: 'Connection available', status: 'ok' }];
  // The backend must install a PostgreSQL driver and name it in the URL.
  for (const warning of await backendDatabaseWarnings(projectRoot, config)) {
    checks.push({
      group: 'Database',
      label: 'Backend database driver',
      status: 'warn',
      detail: warning,
    });
  }

  if (config.services.orm === 'none') return checks;

  let files: Array<{ path: string; sql: string }>;
  if (config.services.orm === 'prisma') {
    const prisma = await detectPrisma(projectRoot, config);
    if (!prisma.schemaPath || !prisma.hasPrismaCli) {
      checks.push({
        group: 'Database',
        label: 'Database updates',
        status: 'warn',
        detail: "Your database won't be updated automatically (Prisma isn't fully set up in this project).",
        technical: !prisma.schemaPath ? 'No Prisma schema found.' : 'prisma is not a dependency.',
      });
      return checks;
    }
    const problem = prismaProviderProblem(prisma);
    if (problem) {
      checks.push({
        group: 'Database',
        label: 'Database type',
        status: 'fail',
        detail: "Your Prisma schema is set up for a different kind of database, so its updates can't run on Neon (PostgreSQL).",
        technical: problem,
      });
      return checks;
    }
    const root = await prismaRoot(projectRoot, config);
    const prismaFiles = prisma.migrationsDir ? await readPrismaMigrations(root, prisma.migrationsDir) : [];
    const variables = prismaVariableWarning(prisma, config);
    if (variables) {
      checks.push({
        group: 'Database',
        label: 'Database address names',
        status: 'warn',
        detail: "Your app looks for its database address under a name I don't set yet.",
        technical: variables,
      });
    }
    if (prismaFiles.length === 0 || (await schemaNewerThanMigrations(root, prisma, prismaFiles))) {
      checks.push({
        group: 'Database',
        label: 'Database changes saved',
        status: 'warn',
        detail:
          prismaFiles.length === 0
            ? 'Your app has no saved database changes (Prisma migrations) yet. Ask your AI assistant to run "npx prisma migrate dev --name init" and commit the result.'
            : 'Your database design changed after the last saved database change. If you changed a model, ask your AI assistant to run "npx prisma migrate dev" and commit the result.',
        technical: `${prisma.schemaPath} vs ${prisma.migrationsDir}/`,
      });
    }
    files = prismaFiles;
  } else {
    const drizzle = await detectDrizzle(projectRoot, config);
    if (!drizzle.configPath || !drizzle.hasDrizzleKit) {
      checks.push({
        group: 'Database',
        label: 'Database updates',
        status: 'warn',
        detail: "Your database won't be updated automatically (Drizzle isn't fully set up in this project).",
        technical: !drizzle.configPath ? 'No drizzle.config.ts found.' : 'drizzle-kit is not a dependency.',
      });
      return checks;
    }
    files = drizzle.migrationsDir ? await readMigrationFiles(await drizzleRoot(projectRoot, config), drizzle.migrationsDir) : [];
  }

  const state = await readState(projectRoot);
  // Same rule as the deploy: only files not applied yet (to the database this
  // deploy migrates) are checked.
  const previous = migratesPreviewBranch(config, target) ? state.neon?.previewMigrations : state.migrations;
  const pending = pendingMigrations(files, previous);
  const analysis = analyzeSqlFiles(pending);
  const alreadyApplied = files.length > 0 && pending.length === 0;

  if (analysis.destructive.length > 0) {
    checks.push({
      group: 'Database',
      label: 'Migration safe',
      status: 'warn',
      detail: `An update would delete data (${analysis.destructive.length} change${analysis.destructive.length === 1 ? '' : 's'}). I'll stop and ask you before running it.`,
      technical: analysis.destructive.map((finding) => `${finding.file ?? ''}: ${finding.statement}`).join('\n'),
    });
  } else {
    checks.push({
      group: 'Database',
      label: 'Migration safe',
      status: 'ok',
      technical: alreadyApplied ? 'Already applied' : `${analysis.statementCount} statement(s), none destructive`,
    });
  }
  return checks;
}

async function securityChecks(projectRoot: string, config: VibeConfig, analysis: ProjectAnalysis): Promise<PreflightCheck[]> {
  const checks: PreflightCheck[] = [];
  // Names vibe.config.ts already supplies, and required backend settings
  // (reported on their own below, with what to do), are not "unmanaged".
  const configured = configuredNames(config);
  const settingWarnings = await backendSettingsWarnings(projectRoot, config);
  const required = new Set(analysis.requiredSettings.map((setting) => setting.key));
  const reported = new Set(settingWarnings.map((warning) => warning.key));
  const unmanaged = analysis.unmanagedEnvVars.filter((name) => !configured.has(name) && !required.has(name) && !reported.has(name));

  const gitignore = (await readText(join(projectRoot, '.gitignore'))) ?? '';
  const missingIgnores = GITIGNORE_ENTRIES.filter((entry) => entry.startsWith('.env') && !gitignore.includes(entry));

  const envFiles = await trackedEnvFiles(projectRoot);
  const secrets = (await findCommittedSecrets(projectRoot)).filter((finding) => !envFiles.includes(finding.file));

  if (envFiles.length > 0) {
    checks.push({
      group: 'Security',
      label: 'Secrets not committed',
      status: 'fail',
      detail: `Your secret settings file (${envFiles.join(', ')}) would be uploaded with your code.`,
      fix: { kind: 'untrack-env', files: envFiles },
      fixLabel: '✓ Fix automatically (keeps the file on your computer)',
    });
  } else if (secrets.length > 0) {
    checks.push({
      group: 'Security',
      label: 'Secrets not committed',
      status: 'warn',
      detail: `Something that looks like a secret key is written in your code: ${secrets
        .slice(0, 3)
        .map((finding) => `${finding.file} (${finding.kind})`)
        .join(', ')}. Ask your AI assistant to move it out of the code - Vibe Deploy provides these automatically.`,
    });
  } else if (missingIgnores.length > 0) {
    checks.push({
      group: 'Security',
      label: 'Secrets not committed',
      status: 'warn',
      detail: 'Secret files are not protected from being uploaded yet.',
      technical: `.gitignore is missing: ${missingIgnores.join(', ')}`,
      fix: { kind: 'gitignore' },
      fixLabel: '✓ Fix automatically',
    });
  } else {
    checks.push({ group: 'Security', label: 'Secrets not committed', status: 'ok' });
  }

  for (const warning of settingWarnings) {
    checks.push({ group: 'Security', label: `${warning.key} not set`, status: 'warn', detail: warning.message });
  }

  if (unmanaged.length > 0) {
    checks.push({
      group: 'Security',
      label: 'Production variables configured',
      status: 'warn',
      detail: `Your app also uses ${unmanaged.length} setting${unmanaged.length === 1 ? '' : 's'} I can't create (${unmanaged.slice(0, 4).join(', ')}${unmanaged.length > 4 ? ', ...' : ''}). The app will deploy, but features that need ${unmanaged.length === 1 ? 'it' : 'them'} won't work until ${unmanaged.length === 1 ? "it's" : "they're"} added. List ${unmanaged.length === 1 ? 'it' : 'them'} under "secrets" in vibe.config.ts and I'll ask for the value${unmanaged.length === 1 ? '' : 's'} on the next deploy.`,
    });
  } else if (settingWarnings.length === 0) {
    checks.push({ group: 'Security', label: 'Production variables configured', status: 'ok' });
  }
  return checks;
}

function websiteBuildCheck(analysis: ProjectAnalysis): PreflightCheck {
  const scripts = analysis.detection.packageJson?.scripts ?? {};
  if (scripts.build) {
    return { group: 'Build', label: 'Build script found', status: 'ok', technical: scripts.build };
  }
  if (!analysis.detection.packageJson) {
    return { group: 'Build', label: 'Static site (no build needed)', status: 'ok' };
  }
  return {
    group: 'Build',
    label: 'Build script',
    status: 'warn',
    detail: 'package.json has no "build" script - Vercel will use its default for your framework.',
  };
}

async function backendBuildCheck(projectRoot: string, config: VibeConfig): Promise<PreflightCheck | null> {
  const render = config.backend?.render;
  if (!render) return null;
  if (render.runtime === 'docker') {
    const dockerfile = join(projectRoot, render.rootDirectory, render.dockerfilePath ?? 'Dockerfile');
    return (await readText(dockerfile)) !== null
      ? {
          group: 'Build',
          label: 'Dockerfile found (built on Render)',
          status: 'ok',
          technical: render.dockerCommand ?? 'image CMD',
        }
      : {
          group: 'Build',
          label: 'Dockerfile',
          status: 'fail',
          detail: `There is no Dockerfile at ${[render.rootDirectory, render.dockerfilePath ?? 'Dockerfile'].filter(Boolean).join('/')}.`,
        };
  }
  return {
    group: 'Build',
    label: 'Backend build and start commands',
    status: 'ok',
    technical: `${render.buildCommand} → ${render.startCommand}`,
  };
}

/** Web Analytics is on but the code does not load it: nothing would be counted. */
async function analyticsCheck(projectRoot: string, config: VibeConfig): Promise<PreflightCheck | null> {
  if (config.deployment.provider !== 'vercel' || !config.deployment.analytics) return null;
  const status = await inspectAnalytics(projectRoot, config);
  if (status.wired) return { group: 'Build', label: 'Vercel Analytics', status: 'ok' };
  return {
    group: 'Build',
    label: 'Vercel Analytics not added to your app yet',
    status: 'warn',
    detail: status.target
      ? 'Analytics is on, but your app needs a small addition to count visits. I can add it for you.'
      : `Analytics is on, but your app needs a small addition to count visits. ${manualInstructions(status.packageManager).join(' ')}`,
    technical: status.target ? `${status.target.kind}: ${status.target.file}` : undefined,
    fix: status.target ? { kind: 'add-analytics' } : undefined,
    fixLabel: status.target ? '✓ Add Vercel Analytics for me' : undefined,
  };
}

async function buildChecks(projectRoot: string, config: VibeConfig, analysis: ProjectAnalysis): Promise<PreflightCheck[]> {
  const checks: PreflightCheck[] = [];
  if (config.deployment.provider === 'vercel') checks.push(websiteBuildCheck(analysis));
  const backend = await backendBuildCheck(projectRoot, config);
  if (backend) checks.push(backend);
  const analytics = await analyticsCheck(projectRoot, config);
  if (analytics) checks.push(analytics);
  return checks;
}

/** Runs every check. Read-only apart from the network calls in validate(). */
export async function runPreflight(
  projectRoot: string,
  config: VibeConfig,
  analysis: ProjectAnalysis,
  options: PreflightOptions = {},
): Promise<PreflightReport> {
  const checks = [
    ...(await projectChecks(projectRoot, config, analysis)),
    ...(await serviceChecks(config, options.live ?? true)),
    ...unmetNeeds(config, analysis),
    ...(await databaseChecks(projectRoot, config, options.target ?? 'production')),
    ...(await securityChecks(projectRoot, config, analysis)),
    ...(await buildChecks(projectRoot, config, analysis)),
  ];
  const blockers = checks.filter((check) => check.status === 'fail');
  const warnings = checks.filter((check) => check.status === 'warn');
  return { checks, blockers, warnings, ready: blockers.length === 0 };
}

export function renderPreflight(report: PreflightReport): void {
  blank();
  say(colors.bold('🔎 Final Check'));

  const groups: PreflightCheck['group'][] = ['Project', 'Services', 'Database', 'Security', 'Build'];
  for (const group of groups) {
    const items = report.checks.filter((check) => check.group === group);
    if (items.length === 0) continue;
    blank();
    say(colors.bold(group));
    for (const check of items) {
      const mark = check.status === 'ok' ? colors.green('✓') : check.status === 'warn' ? colors.yellow('⚠') : colors.red('✗');
      const tech = isAdvanced() && check.technical ? colors.dim(`  (${check.technical.split('\n')[0]})`) : '';
      say(`${mark} ${check.label}${tech}`);
      if (check.detail && check.status !== 'ok') say(colors.dim(`    ${check.detail}`));
    }
  }

  blank();
  if (report.ready && report.warnings.length === 0) say('Everything looks ready.');
  else if (report.ready) say('Ready to go - the notes above are worth a look, but nothing blocks the deploy.');
  else say(`${report.blockers.length} thing${report.blockers.length === 1 ? '' : 's'} need${report.blockers.length === 1 ? 's' : ''} fixing first.`);
}

/**
 * Applies a fix that needs no questions (gitignore, untrack-env). The caller
 * handles the interactive ones (connect, enable-*, add-analytics).
 */
export async function applyFix(projectRoot: string, fix: FixKind): Promise<boolean> {
  switch (fix.kind) {
    case 'gitignore':
      await ensureGitignore(projectRoot);
      return true;
    case 'untrack-env': {
      await ensureGitignore(projectRoot);
      // --cached removes the file from Git only; it stays on disk.
      const result = await run('git', ['rm', '--cached', '--quiet', '--', ...fix.files], { cwd: projectRoot });
      return result.ok;
    }
    default:
      return false;
  }
}
