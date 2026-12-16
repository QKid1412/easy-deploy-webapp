/**
 * Auto-deploy on push (deployment.autoDeploy): what `status` and the dry run
 * say about it, and the vercel.json switch `vibe-deploy ci` uses so GitHub
 * Actions (which migrates first) is the only production deployer.
 *
 * vercel.json `git.deploymentEnabled` is a boolean, or an object of branch
 * names / minimatch patterns to booleans; a branch is deployed when any rule
 * that matches it is true (https://vercel.com/docs/project-configuration/git-configuration).
 * Vercel reads vercel.json from the project's Root Directory.
 */
import { join, relative } from 'node:path';
import { productionBranch, runsMigrations, vercelAutoDeploy, type VibeConfig } from '../config/schema.js';
import { readText, removePath, writeText } from '../utils/fs.js';
import type { CiState, ProjectState } from './state.js';

/** Where the Vercel GitHub app's repository list is. */
export const VERCEL_APP_ACCESS = 'GitHub → Settings → Applications → Vercel → Repository access';

/** vercel.json: in deployment.rootDirectory when set (Vercel's Root Directory), else the project root. */
export function vercelJsonPath(projectRoot: string, config: VibeConfig): string {
  return join(projectRoot, config.deployment.rootDirectory ?? '', 'vercel.json');
}

interface VercelJson {
  /** The parsed object, or null when there is no file. */
  data: Record<string, unknown> | null;
  /** Set when the file exists but is not a JSON object. */
  invalid?: string;
}

async function readVercelJson(path: string): Promise<VercelJson> {
  const text = await readText(path);
  if (text === null) return { data: null };
  try {
    const parsed: unknown = JSON.parse(text.replace(/^﻿/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { data: null, invalid: 'it is not a JSON object' };
    return { data: parsed as Record<string, unknown> };
  } catch (error) {
    return { data: null, invalid: error instanceof Error ? error.message : String(error) };
  }
}

/** A minimatch-style pattern ("*", "**", "?") as a regular expression. */
function branchPattern(pattern: string): RegExp {
  const source = pattern
    .split(/(\*\*|\*|\?)/)
    .map((part) => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}$`);
}

/** True when `git.deploymentEnabled` stops Vercel's own deploys of `branch`. */
export function deploysDisabledFor(data: Record<string, unknown> | null, branch: string): boolean {
  const git = data?.git as { deploymentEnabled?: unknown } | undefined;
  const value = git?.deploymentEnabled;
  if (value === false) return true;
  if (!value || typeof value !== 'object') return false;
  const rules = Object.entries(value as Record<string, unknown>).filter(([pattern]) => branchPattern(pattern).test(branch));
  return rules.length > 0 && rules.every(([, enabled]) => enabled === false);
}

/** True when vercel.json turns off Vercel's own deploys of the production branch. */
export async function productionDeploysOff(projectRoot: string, config: VibeConfig): Promise<boolean> {
  const { data } = await readVercelJson(vercelJsonPath(projectRoot, config));
  return deploysDisabledFor(data, productionBranch(config));
}

export type DisableResult =
  | { status: 'changed'; record: NonNullable<CiState['vercelJson']> }
  | { status: 'already-off' }
  | { status: 'invalid'; path: string; reason: string };

/**
 * Adds `git.deploymentEnabled.<production branch>: false` to vercel.json,
 * keeping every other key. Creates the file when there is none.
 */
export async function disableVercelProductionDeploys(projectRoot: string, config: VibeConfig): Promise<DisableResult> {
  const path = vercelJsonPath(projectRoot, config);
  const branch = productionBranch(config);
  const file = await readVercelJson(path);
  if (file.invalid) return { status: 'invalid', path, reason: file.invalid };
  if (deploysDisabledFor(file.data, branch)) return { status: 'already-off' };

  const data = file.data ?? {};
  const git = data.git && typeof data.git === 'object' && !Array.isArray(data.git) ? (data.git as Record<string, unknown>) : {};
  const current = git.deploymentEnabled;
  const rules = current && typeof current === 'object' && !Array.isArray(current) ? (current as Record<string, unknown>) : {};
  // `true` (or nothing) means every branch: keep that meaning for the others.
  git.deploymentEnabled = { ...rules, [branch]: false };
  data.git = git;
  await writeText(path, `${JSON.stringify(data, null, 2)}\n`);
  return {
    status: 'changed',
    record: { path: relative(projectRoot, path).replace(/\\/g, '/'), branch, createdFile: file.data === null },
  };
}

/**
 * Undoes disableVercelProductionDeploys: removes the branch rule it added
 * (when it is still `false`), then empty `deploymentEnabled` / `git` objects,
 * then the file itself if vibe-deploy created it and nothing else is left.
 */
export async function restoreVercelProductionDeploys(
  projectRoot: string,
  record: NonNullable<CiState['vercelJson']>,
): Promise<'restored' | 'deleted' | 'unchanged'> {
  const path = join(projectRoot, record.path);
  const file = await readVercelJson(path);
  const git = file.data?.git as Record<string, unknown> | undefined;
  const rules = git?.deploymentEnabled as Record<string, unknown> | undefined;
  if (!file.data || !git || !rules || typeof rules !== 'object' || rules[record.branch] !== false) return 'unchanged';

  delete rules[record.branch];
  if (Object.keys(rules).length === 0) delete git.deploymentEnabled;
  if (Object.keys(git).length === 0) delete file.data.git;
  if (record.createdFile && Object.keys(file.data).length === 0) {
    await removePath(path);
    return 'deleted';
  }
  await writeText(path, `${JSON.stringify(file.data, null, 2)}\n`);
  return 'restored';
}

export interface AutoDeployReport {
  /** "on, main → production", "off", "not working - ...". */
  line: string;
  ok: boolean;
  /** Problems worth a warning, in the what / why / fix style. */
  warnings: string[];
}

/** Auto-deploy is (or, before the first deploy, will be) on. */
export function autoDeployActive(config: VibeConfig, state: ProjectState): boolean {
  const git = state.vercel?.git;
  return git ? git.status === 'linked' : vercelAutoDeploy(config);
}

/** The warning for auto-deploy plus migrations, or null when it does not apply. */
export function migrationRiskWarning(config: VibeConfig, state: ProjectState, productionOff: boolean): string | null {
  if (config.deployment.provider !== 'vercel' || !runsMigrations(config) || productionOff) return null;
  if (!autoDeployActive(config, state)) return null;
  return (
    "Auto-deploy is on and migrations are enabled: Vercel's own deploys don't run migrations, so a pushed commit with a new migration " +
    'goes live before the database has it. Run `vibe-deploy ci` (GitHub Actions migrates first, then deploys), or run `vibe-deploy deploy` ' +
    'to migrate before merging.'
  );
}

/**
 * What `status` shows for auto-deploy, from the state the last deploy
 * recorded (or the config, before that). Null without a Vercel website.
 */
export function describeAutoDeploy(config: VibeConfig, state: ProjectState, productionOff: boolean): AutoDeployReport | null {
  if (config.deployment.provider !== 'vercel') return null;
  const git = state.vercel?.git;
  const branch = git?.productionBranch ?? productionBranch(config);
  const viaCi = productionOff ? " (through GitHub Actions: Vercel's own production deploys are off in vercel.json)" : '';
  const warnings: string[] = [];
  const risk = migrationRiskWarning(config, state, productionOff);
  if (risk) warnings.push(risk);

  if (!git) {
    if (!vercelAutoDeploy(config)) return { line: config.deployment.autoDeploy === false ? 'off' : 'off (no GitHub repository)', ok: true, warnings };
    return { line: `on, ${branch} → production${viaCi} (from the next deploy)`, ok: true, warnings };
  }

  switch (git.status) {
    case 'no-access':
      return {
        line: `not working - Vercel can't see ${git.expected ?? 'the repository'}`,
        ok: false,
        warnings: [
          ...warnings,
          `Auto-deploy is not working: Vercel can't see ${git.expected ?? 'the repository'}. Its GitHub app has no access to it (common for private repositories). ` +
            `Give the Vercel GitHub app access in ${VERCEL_APP_ACCESS}, then run: vibe-deploy deploy`,
        ],
      };
    case 'other-repo':
      return {
        line: `not working - the Vercel project is linked to ${git.repo}, not ${git.expected}`,
        ok: false,
        warnings: [
          ...warnings,
          `The Vercel project is linked to ${git.repo}, not ${git.expected}, so pushes to ${git.expected} deploy nothing. vibe-deploy never re-points a link. ` +
            'Disconnect it in Vercel (project → Settings → Git) and deploy again, or set deployment.autoDeploy to false.',
        ],
      };
    case 'linked': {
      if (git.productionBranch && git.productionBranch !== productionBranch(config)) {
        warnings.push(
          `Vercel builds production from "${git.productionBranch}", but this project's production branch is "${productionBranch(config)}". ` +
            `Change it in Vercel (project → Settings → Git → Production Branch), or set deployment.productionBranch to "${git.productionBranch}".`,
        );
      }
      const kept = config.deployment.autoDeploy === false ? ' (deployment.autoDeploy is false, but unlinking was declined)' : '';
      return { line: `on, ${branch} → production${viaCi}${kept}`, ok: true, warnings };
    }
    default:
      return { line: 'off', ok: true, warnings };
  }
}
