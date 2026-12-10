/**
 * `vibe-deploy doctor` - diagnose the local toolchain, then test every
 * connection with the same check `credentials --test` runs.
 *
 * Each failed check prints exactly how to fix it; the exit code is non-zero
 * only when something is actually broken (a provider you have not configured
 * is a warning, not an error).
 */
import { logger, colors } from '../../core/logger.js';
import { commandVersion, hasCommand } from '../../utils/exec.js';
import { isGitInstalled } from '../../utils/git.js';
import { getBackend, isUsingFallbackStore } from '../../credentials/store.js';
import { EncryptedFileBackend } from '../../credentials/backends/encrypted-file.js';
import { isSetupComplete } from '../../config/global.js';
import { checkConnections } from '../../credentials/connections.js';

interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail?: string;
  fix?: string[];
}

export interface DoctorOptions {
  json?: boolean;
}

const MIN_NODE_MAJOR = 20;

export async function doctorCommand(options: DoctorOptions = {}): Promise<number> {
  const results: CheckResult[] = [];

  // --- Toolchain -----------------------------------------------------------
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  results.push({
    name: `Node.js ${process.versions.node}`,
    status: nodeMajor >= MIN_NODE_MAJOR ? 'ok' : 'fail',
    detail: nodeMajor >= MIN_NODE_MAJOR ? undefined : `Node ${MIN_NODE_MAJOR}+ is required.`,
    fix: nodeMajor >= MIN_NODE_MAJOR ? undefined : ['Install Node 20 or newer from https://nodejs.org'],
  });

  const npmVersion = await commandVersion('npm');
  results.push({
    name: npmVersion ? `npm ${npmVersion}` : 'npm',
    status: npmVersion ? 'ok' : 'fail',
    fix: npmVersion ? undefined : ['Install Node.js, which bundles npm.'],
  });

  const gitInstalled = await isGitInstalled();
  const gitVersion = gitInstalled ? await commandVersion('git') : null;
  results.push({
    name: gitVersion ? `Git ${gitVersion}` : 'Git',
    status: gitInstalled ? 'ok' : 'fail',
    fix: gitInstalled ? undefined : ['Install git from https://git-scm.com/downloads'],
  });

  // --- Optional CLIs -------------------------------------------------------
  for (const [command, label, install] of [
    ['vercel', 'Vercel CLI', 'npm i -g vercel'],
    ['gh', 'GitHub CLI', 'https://cli.github.com'],
    ['stripe', 'Stripe CLI', 'https://stripe.com/docs/stripe-cli'],
  ] as const) {
    const present = await hasCommand(command);
    results.push({
      name: `${label}${present ? '' : ' (optional)'}`,
      status: present ? 'ok' : 'warn',
      detail: present ? undefined : 'Not installed.',
      fix: present ? undefined : [`Install with: ${install}`],
    });
  }

  // --- Credential storage --------------------------------------------------
  const backend = await getBackend();
  const fallback = await isUsingFallbackStore();
  results.push({
    name: `Credential storage: ${backend.label}`,
    status: fallback && !EncryptedFileBackend.usingPassphrase() ? 'warn' : 'ok',
    detail: backend.location,
    fix:
      fallback && !EncryptedFileBackend.usingPassphrase()
        ? [
            'No OS keychain was detected; secrets use a machine-bound key.',
            'Set VIBE_DEPLOY_PASSPHRASE for passphrase-based encryption.',
            'See docs/SECURITY.md.',
          ]
        : undefined,
  });

  // CI (VIBE_DEPLOY_CREDENTIALS): the bundle holds this project's connections
  // only, and nothing is set up or reconnected on the runner.
  const readOnly = backend.readOnly === true;

  if (!readOnly && !(await isSetupComplete())) {
    results.push({
      name: 'First-time setup',
      status: 'warn',
      detail: 'vibe-deploy setup has not been completed on this machine.',
      fix: ['Run: vibe-deploy setup'],
    });
  }

  // --- Connections (the same test as `credentials --test`) -----------------
  for (const check of await checkConnections()) {
    const reconnect = readOnly
      ? `On your computer: vibe-deploy credentials --add ${check.id}, then: vibe-deploy ci --refresh`
      : `Run: vibe-deploy credentials --add ${check.id}`;
    if (!check.configured) {
      if (readOnly) continue;
      results.push({ name: `${check.title} not configured`, status: 'warn', fix: [reconnect] });
    } else if (check.ok) {
      results.push({ name: `${check.title} authenticated${check.account ? ` (${check.account})` : ''}`, status: 'ok' });
      for (const warning of check.warnings) results.push({ name: `${check.title}: ${warning}`, status: 'warn' });
    } else if (check.thrown !== undefined) {
      results.push({ name: `${check.title} check errored`, status: 'fail', detail: check.error, fix: [reconnect] });
    } else {
      results.push({ name: `${check.title} authentication failed`, status: 'fail', detail: check.error, fix: check.fix });
    }
  }

  // --- Output --------------------------------------------------------------
  if (options.json) {
    logger.json({ results });
    return results.some((result) => result.status === 'fail') ? 1 : 0;
  }

  logger.heading('Doctor');

  for (const result of results) {
    if (result.status === 'ok') logger.success(result.name);
    else if (result.status === 'warn') logger.warn(result.name);
    else logger.failure(result.name);

    if (result.detail && result.status !== 'ok') {
      logger.print(`    ${colors.dim(result.detail)}`);
    }
    if (result.fix && result.status !== 'ok') {
      for (const line of result.fix) logger.print(`    ${colors.dim(line)}`);
    }
  }

  const failures = results.filter((result) => result.status === 'fail').length;
  const warnings = results.filter((result) => result.status === 'warn').length;

  logger.print('');
  if (failures === 0 && warnings === 0) {
    logger.success('Everything looks good.');
  } else {
    logger.print(
      `${failures} problem(s), ${warnings} warning(s). Fix the problems above, then re-run: ${colors.cyan('vibe-deploy doctor')}`,
    );
  }
  logger.print('');

  return failures > 0 ? 1 : 0;
}
