/**
 * Auto-deploy on push (deployment.autoDeploy): the config schema, linking and
 * unlinking the Vercel project, linking a repository vibe-deploy never pushes
 * to (github.push: false), what the dry run and `status` say, and the
 * vercel.json switch `vibe-deploy ci` adds and removes.
 *
 * No test reaches a real API: Vercel client methods are mocked, GitHub is a
 * fake Octokit, and git runs only against throwaway folders.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  /** Whether `vercel` is "installed". */
  vercelCli: false,
  /** Every git command run, as "git <args>". */
  git: [] as string[],
  octokit: null as unknown,
}));

vi.mock('../src/utils/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/exec.js')>();
  return {
    ...actual,
    hasCommand: vi.fn(async (command: string) => (command === 'vercel' ? fakes.vercelCli : actual.hasCommand(command))),
    run: vi.fn(async (command: string, args: string[] = [], options?: Parameters<typeof actual.run>[2]) => {
      if (command === 'git') fakes.git.push(`git ${args.join(' ')}`);
      return actual.run(command, args, options);
    }),
  };
});

vi.mock('../src/providers/github/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/github/client.js')>();
  return {
    ...actual,
    githubClient: vi.fn(async () => ({
      octokit: fakes.octokit,
      credentials: { method: 'token', token: `ghp_${'a'.repeat(36)}`, login: 'acme' },
    })),
  };
});

import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Octokit } from '@octokit/rest';
import { parseConfig, productionBranch, pushesToGitHub, usesGitHub, validateConsistency, vercelAutoDeploy } from '../src/config/schema.js';
import { saveCredentials } from '../src/credentials/manager.js';
import { VercelClient, linkedRepository, type VercelProject } from '../src/providers/vercel/client.js';
import { vercelProvider } from '../src/providers/vercel/index.js';
import { githubProvider } from '../src/providers/github/index.js';
import { buildPlan, buildSteps } from '../src/deployment/plan.js';
import { writeState, readState, type ProjectState } from '../src/deployment/state.js';
import {
  deploysDisabledFor,
  describeAutoDeploy,
  disableVercelProductionDeploys,
  restoreVercelProductionDeploys,
} from '../src/deployment/auto-deploy.js';
import { statusCommand } from '../src/cli/commands/status.js';
import { buildConfig } from '../src/cli/commands/init.js';
import { detectProject } from '../src/detection/detect.js';
import { ciCommand } from '../src/cli/commands/ci.js';
import { WORKFLOW_PATH, renderWorkflow } from '../src/ci/workflow.js';
import { logger } from '../src/core/logger.js';
import * as ui from '../src/core/ui.js';
import { VibeError } from '../src/utils/errors.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore, writeProjectFile } from './helpers.js';

const TOOL = `git+https://github.com/kid/vibe-deploy.git#${'a'.repeat(40)}`;
const dirs: string[] = [];
let output: string[] = [];

beforeEach(async () => {
  useIsolatedStore();
  output = [];
  logger.setSink((line) => output.push(line));
  fakes.vercelCli = false;
  fakes.git.length = 0;
  fakes.octokit = null;
  await saveCredentials('vercel', { method: 'token', token: 'vercel_token_123456789', teamId: null } as never);
});

afterEach(async () => {
  logger.setSink(null);
  ui.setPromptDriver(null);
  vi.restoreAllMocks();
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('vibe-autodeploy-');
  dirs.push(dir);
  return dir;
}

// eslint-disable-next-line no-control-regex
const printed = () => output.join('\n').replace(/\u001b\[[0-9;]*m/g, '');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
}

const REPO_STATE: ProjectState = { version: 1, github: { owner: 'acme', repo: 'test-app', fullName: 'acme/test-app' } };

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

describe('the config schema', () => {
  it('leaves autoDeploy out by default, which means on when there is a repository', () => {
    const config = makeConfig();
    expect(config.deployment.autoDeploy).toBeUndefined();
    expect(vercelAutoDeploy(config)).toBe(true);
    expect(vercelAutoDeploy(makeConfig({ deployment: { provider: 'vercel', autoDeploy: false } }))).toBe(false);
    expect(vercelAutoDeploy(makeConfig({ services: { github: false }, github: undefined }))).toBe(false);
  });

  it('takes the production branch from deployment, then github.defaultBranch, then "main"', () => {
    expect(productionBranch(makeConfig({ github: undefined, services: { github: false } }))).toBe('main');
    expect(productionBranch(makeConfig({ github: { repository: 'acme/test-app', defaultBranch: 'trunk' } }))).toBe('trunk');
    expect(
      productionBranch(makeConfig({ github: { defaultBranch: 'trunk' }, deployment: { provider: 'vercel', productionBranch: 'release' } })),
    ).toBe('release');
  });

  it('push: false needs the repository as owner/repo', () => {
    expect(parseConfig({ projectName: 'a', github: { push: false } }).issues[0]).toMatchObject({ path: 'github.repository' });
    expect(parseConfig({ projectName: 'a', github: { repository: 'just-a-name', push: false } }).success).toBe(false);
    const config = parseConfig({ projectName: 'a', services: { github: false }, github: { repository: 'acme/site', push: false } }).config!;
    expect(usesGitHub(config)).toBe(true);
    expect(pushesToGitHub(config)).toBe(false);
    expect(vercelAutoDeploy(config)).toBe(true);
    expect(validateConsistency(config)).toEqual([]);
  });

  it('init writes autoDeploy out for a new project and keeps an existing file as it is', async () => {
    const dir = await tempDir();
    await writeProjectFile(dir, 'package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }));
    const detection = await detectProject(dir);
    const services = { ...detection.suggestion, github: true };
    expect((await buildConfig(dir, detection, services, { interactive: false })).deployment.autoDeploy).toBe(true);
    expect((await buildConfig(dir, detection, services, { interactive: false, current: makeConfig() })).deployment.autoDeploy).toBeUndefined();
    const linkOnly = makeConfig({ services: { github: false }, github: { repository: 'acme/site', push: false } });
    const rebuilt = await buildConfig(dir, detection, { ...services, github: false }, { interactive: false, current: linkOnly });
    expect(rebuilt.github).toMatchObject({ repository: 'acme/site', push: false });
  });

  it('rejects autoDeploy where it cannot apply', () => {
    const noRepo = makeConfig({ services: { github: false }, github: undefined, deployment: { provider: 'vercel', autoDeploy: true } });
    expect(validateConsistency(noRepo).map((issue) => issue.path)).toContain('deployment.autoDeploy');
    const noWebsite = makeConfig({
      deployment: { provider: 'none', autoDeploy: false },
      backend: { render: { runtime: 'docker' } },
      services: { github: true },
      database: undefined,
      payments: undefined,
      storage: undefined,
      email: undefined,
    });
    expect(validateConsistency(noWebsite).map((issue) => issue.path)).toContain('deployment.autoDeploy');
  });
});

// ---------------------------------------------------------------------------
// Linking the Vercel project
// ---------------------------------------------------------------------------

function project(link?: VercelProject['link']): VercelProject {
  return { id: 'prj_1', name: 'test-app', link: link ?? null };
}

function githubLink(repo: string, productionBranchName = 'main'): VercelProject['link'] {
  const [org, name] = repo.split('/');
  return { type: 'github', org, repo: name, productionBranch: productionBranchName };
}

function mockVercel(projects: Array<VercelProject | null>) {
  const getProject = vi.spyOn(VercelClient.prototype, 'getProject');
  for (const next of projects) getProject.mockResolvedValueOnce(next);
  getProject.mockResolvedValue(projects.at(-1) ?? null);
  vi.spyOn(VercelClient.prototype, 'listDomains').mockResolvedValue([]);
  vi.spyOn(VercelClient.prototype, 'setWebAnalytics').mockResolvedValue(true);
  return {
    getProject,
    link: vi.spyOn(VercelClient.prototype, 'linkRepository').mockResolvedValue(undefined),
    unlink: vi.spyOn(VercelClient.prototype, 'unlinkRepository').mockResolvedValue(undefined),
    create: vi.spyOn(VercelClient.prototype, 'createProject').mockResolvedValue(project()),
  };
}

async function provision(overrides: Record<string, unknown> = {}, state: ProjectState = REPO_STATE) {
  const context = makeContext(await tempDir(), makeConfig(overrides), structuredClone(state));
  await vercelProvider.provision(context);
  return context;
}

describe('linking the repository on deploy', () => {
  it('links an unlinked project and records the production branch', async () => {
    const vercel = mockVercel([project(), project(githubLink('acme/test-app'))]);
    const context = await provision();
    expect(vercel.link).toHaveBeenCalledWith('prj_1', 'acme/test-app');
    expect(context.state.vercel?.git).toMatchObject({ status: 'linked', repo: 'acme/test-app', productionBranch: 'main' });
    expect(printed()).toContain('Linked acme/test-app: auto-deploy on');
  });

  it('treats a link to the same repository (any case) as success', async () => {
    const vercel = mockVercel([project(githubLink('Acme/Test-App'))]);
    const context = await provision();
    expect(vercel.link).not.toHaveBeenCalled();
    expect(context.state.vercel?.git?.status).toBe('linked');
  });

  it('leaves a link to another repository alone and names both', async () => {
    const vercel = mockVercel([project(githubLink('someone/else'))]);
    const context = await provision();
    expect(vercel.link).not.toHaveBeenCalled();
    expect(vercel.unlink).not.toHaveBeenCalled();
    expect(context.state.vercel?.git).toMatchObject({ status: 'other-repo', repo: 'someone/else', expected: 'acme/test-app' });
    expect(printed()).toMatch(/linked to someone\/else, not acme\/test-app/);
  });

  it('reports a repository Vercel cannot see, and the deploy continues', async () => {
    const vercel = mockVercel([project(), project()]);
    vercel.link.mockRejectedValue(
      new VibeError('Vercel API error (400)', { reason: 'To link a GitHub repository, you need to install the GitHub integration first.', status: 400 }),
    );
    const context = await provision();
    expect(context.state.vercel?.git).toMatchObject({ status: 'no-access', expected: 'acme/test-app' });
    expect(context.state.vercel?.projectId).toBe('prj_1');
    expect(printed()).toContain("Vercel can't see acme/test-app");
    expect(printed()).toContain('GitHub → Settings → Applications → Vercel → Repository access');
  });

  it('a failed request that linked anyway is success', async () => {
    const vercel = mockVercel([project(), project(githubLink('acme/test-app'))]);
    vercel.link.mockRejectedValue(new VibeError('Vercel API error (409)', { status: 409 }));
    const context = await provision();
    expect(context.state.vercel?.git?.status).toBe('linked');
    expect(printed()).not.toContain("can't see");
  });

  it('does not claim a link that the project does not show after the request', async () => {
    mockVercel([project(), project()]);
    const context = await provision();
    expect(context.state.vercel?.git).toMatchObject({ status: 'no-access', expected: 'acme/test-app' });
    expect(printed()).toContain("Vercel can't see acme/test-app");
  });

  it("warns when Vercel's production branch differs", async () => {
    mockVercel([project(githubLink('acme/test-app', 'master'))]);
    await provision();
    expect(printed()).toMatch(/Vercel builds production from "master", but this project's production branch is "main"/);
  });

  it('creates a new project with the repository only when auto-deploy is on', async () => {
    let vercel = mockVercel([null, null]);
    await provision();
    expect(vercel.create.mock.calls[0][0].gitRepository).toEqual({ type: 'github', repo: 'acme/test-app' });

    vi.restoreAllMocks();
    fakes.vercelCli = true;
    vercel = mockVercel([null, null]);
    await provision({ deployment: { provider: 'vercel', autoDeploy: false } });
    expect(vercel.create.mock.calls[0][0].gitRepository).toBeUndefined();
  });
});

describe('unlinking when auto-deploy is off', () => {
  const OFF = { deployment: { provider: 'vercel', autoDeploy: false } };

  it('unlinks after a yes, and says so', async () => {
    fakes.vercelCli = true;
    const vercel = mockVercel([project(githubLink('acme/test-app'))]);
    const asked: string[] = [];
    ui.setPromptDriver((request) => {
      asked.push(request.message);
      return true;
    });
    const context = await provision(OFF);
    expect(asked[0]).toMatch(/linked to acme\/test-app.*Unlink it\?/);
    expect(vercel.unlink).toHaveBeenCalledWith('prj_1');
    expect(context.state.vercel?.git?.status).toBe('unlinked');
    expect(printed()).toContain('Unlinked acme/test-app from the Vercel project');
  });

  it('keeps the link after a no', async () => {
    fakes.vercelCli = true;
    const vercel = mockVercel([project(githubLink('acme/test-app'))]);
    ui.setPromptDriver(() => false);
    const context = await provision(OFF);
    expect(vercel.unlink).not.toHaveBeenCalled();
    expect(context.state.vercel?.git).toMatchObject({ status: 'linked', repo: 'acme/test-app' });
    expect(printed()).toContain('Kept the link to acme/test-app');
  });

  it('a run that cannot ask follows vibe.config.ts', async () => {
    fakes.vercelCli = true;
    const vercel = mockVercel([project(githubLink('acme/test-app'))]);
    await provision(OFF);
    expect(vercel.unlink).toHaveBeenCalled();
  });

  it('stops before changing Vercel when there is no other way to deploy', async () => {
    const vercel = mockVercel([project(githubLink('acme/test-app'))]);
    const error = await provision(OFF).catch((caught: unknown) => caught as VibeError);
    expect(error).toBeInstanceOf(VibeError);
    expect((error as VibeError).message).toBe('No way to deploy the website with auto-deploy off');
    expect((error as VibeError).fix.join('\n')).toMatch(/npm i -g vercel[\s\S]*autoDeploy to true/);
    expect(vercel.unlink).not.toHaveBeenCalled();
  });

  it('never touches a link when no repository is known and autoDeploy is left out', async () => {
    const vercel = mockVercel([project(githubLink('acme/test-app'))]);
    const context = await provision({ services: { github: false }, github: undefined }, { version: 1 });
    expect(vercel.link).not.toHaveBeenCalled();
    expect(vercel.unlink).not.toHaveBeenCalled();
    expect(context.state.vercel?.git).toMatchObject({ status: 'linked', repo: 'acme/test-app' });
  });

  it('reads the repository out of a GitHub link', () => {
    expect(linkedRepository({ type: 'github', org: 'acme', repo: 'site' })).toBe('acme/site');
    expect(linkedRepository({ type: 'gitlab', repo: 'site' })).toBeNull();
    expect(linkedRepository(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// github.push: false
// ---------------------------------------------------------------------------

function fakeOctokit(found: boolean): { octokit: Octokit; calls: string[] } {
  const calls: string[] = [];
  const octokit = {
    rest: {
      repos: {
        get: async ({ owner, repo }: { owner: string; repo: string }) => {
          calls.push(`get ${owner}/${repo}`);
          if (!found) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: { full_name: 'acme/site', name: 'site', owner: { login: 'acme' }, default_branch: 'main' } };
        },
        createForAuthenticatedUser: async () => {
          calls.push('create');
          throw new Error('must not create');
        },
      },
    },
  } as unknown as Octokit;
  return { octokit, calls };
}

describe('github.push: false', () => {
  const LINK_ONLY = { services: { github: false }, github: { repository: 'acme/site', push: false } };

  it('looks the repository up and records it, with no commit, push or remote change', async () => {
    const dir = await tempDir();
    git(dir, 'init', '-q');
    await writeProjectFile(dir, 'index.html', 'uncommitted');
    const github = fakeOctokit(true);
    fakes.octokit = github.octokit;
    fakes.git.length = 0;

    const context = makeContext(dir, makeConfig(LINK_ONLY));
    expect(githubProvider.isEnabled(context.config)).toBe(true);
    await githubProvider.provision(context);

    expect(github.calls).toEqual(['get acme/site']);
    expect(context.state.github).toMatchObject({ owner: 'acme', repo: 'site', fullName: 'acme/site', defaultBranch: 'main' });
    expect(fakes.git.filter((command) => /^git (add|commit|push|init|remote (add|set-url)|checkout)\b/.test(command))).toEqual([]);
    expect(git(dir, 'status', '--porcelain')).toContain('index.html');
    expect(printed()).toContain('github.push is false - nothing committed or pushed');
  });

  it('works the same with services.github on', async () => {
    const dir = await tempDir();
    fakes.octokit = fakeOctokit(true).octokit;
    const context = makeContext(dir, makeConfig({ github: { repository: 'acme/site', push: false } }));
    await githubProvider.provision(context);
    expect(context.state.github?.fullName).toBe('acme/site');
    expect(fakes.git.filter((command) => /^git (add|commit|push)\b/.test(command))).toEqual([]);
  });

  it('stops, changing nothing, when the repository cannot be found', async () => {
    const github = fakeOctokit(false);
    fakes.octokit = github.octokit;
    const error = await githubProvider
      .provision(makeContext(await tempDir(), makeConfig(LINK_ONLY)))
      .catch((caught: unknown) => caught as VibeError);
    expect((error as VibeError).message).toBe('Repository acme/site was not found');
    expect((error as VibeError).changesMade).toBe(false);
    expect(github.calls).not.toContain('create');
  });

  it('plans a lookup and skips commit and push', async () => {
    const context = makeContext(await tempDir(), makeConfig(LINK_ONLY));
    const titles = (await githubProvider.plan(context)).map((action) => action.title);
    expect(titles).toEqual(['Look up repository acme/site through the GitHub API', 'Skip commit and push (github.push is false)']);
    expect(buildSteps(context.config, true)[0]).toBe('Look up GitHub repository acme/site (no commit or push)');
  });
});

// ---------------------------------------------------------------------------
// The dry run
// ---------------------------------------------------------------------------

describe('the dry-run plan', () => {
  it('lists the link step and warns about migrations Vercel would skip', async () => {
    const plan = await buildPlan(makeContext(await tempDir(), makeConfig(), structuredClone(REPO_STATE)));
    const titles = plan.actions.map((action) => action.title);
    expect(titles).toContain('Link acme/test-app (auto-deploy on: pushes to main deploy production, other branches previews)');
    expect(plan.steps).toContain('Link the GitHub repository to Vercel (auto-deploy: pushes to main deploy production)');
    expect(plan.warnings.join('\n')).toMatch(/Auto-deploy is on and migrations are enabled: Vercel's own deploys don't run migrations/);
    expect(plan.warnings.join('\n')).toContain('vibe-deploy ci');
  });

  it('lists the unlink step when auto-deploy is off and the project is linked', async () => {
    fakes.vercelCli = true;
    const state: ProjectState = {
      ...structuredClone(REPO_STATE),
      vercel: { projectId: 'prj_1', git: { status: 'linked', repo: 'acme/test-app', checkedAt: '2026-12-01T00:00:00Z' } },
    };
    const plan = await buildPlan(makeContext(await tempDir(), makeConfig({ deployment: { provider: 'vercel', autoDeploy: false } }), state));
    expect(plan.actions.map((action) => action.title)).toContain('Unlink acme/test-app (auto-deploy off; asks first)');
    expect(plan.steps).toContain('Unlink the GitHub repository from Vercel, if linked (auto-deploy off)');
    // Judged as the deploy leaves it: unlinked, so no migration warning.
    expect(plan.warnings.join('\n')).not.toMatch(/migrations are enabled/);
  });

  it('warns that auto-deploy off without the Vercel CLI cannot deploy', async () => {
    const plan = await buildPlan(makeContext(await tempDir(), makeConfig({ deployment: { provider: 'vercel', autoDeploy: false } })));
    expect(plan.warnings.join('\n')).toMatch(/Auto-deploy is off and the Vercel CLI is not installed/);
  });

  it('no migration warning once vercel.json leaves production to GitHub Actions', async () => {
    const dir = await tempDir();
    await writeProjectFile(dir, 'vercel.json', JSON.stringify({ git: { deploymentEnabled: { main: false } } }));
    const plan = await buildPlan(makeContext(dir, makeConfig(), structuredClone(REPO_STATE)));
    expect(plan.warnings.join('\n')).not.toMatch(/migrations are enabled/);
  });
});

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

async function statusOf(raw: Record<string, unknown>, state: ProjectState): Promise<string> {
  const dir = await tempDir();
  await writeProjectFile(dir, 'vibe.config.json', JSON.stringify(raw));
  await writeState(dir, state);
  output = [];
  await statusCommand({ cwd: dir, offline: true });
  return printed();
}

const STATUS_CONFIG = {
  projectName: 'test-app',
  deployment: { provider: 'vercel' },
  services: { github: true },
  github: { repository: 'acme/test-app' },
};
const linked = (status: 'linked' | 'unlinked' | 'no-access', extra: Record<string, string> = {}): ProjectState => ({
  version: 1,
  vercel: { projectId: 'prj_1', productionUrl: 'https://test-app.vercel.app', git: { status, checkedAt: '2026-12-01T00:00:00Z', ...extra } },
});

describe('status', () => {
  it('shows auto-deploy on with the production branch', async () => {
    const text = await statusOf(STATUS_CONFIG, linked('linked', { repo: 'acme/test-app', productionBranch: 'main' }));
    expect(text).toMatch(/Auto-deploy\s+on, main → production/);
  });

  it('shows off', async () => {
    const text = await statusOf({ ...STATUS_CONFIG, deployment: { provider: 'vercel', autoDeploy: false } }, linked('unlinked'));
    expect(text).toMatch(/Auto-deploy\s+off/);
  });

  it('shows a link that is not working, with the fix', async () => {
    const text = await statusOf(STATUS_CONFIG, linked('no-access', { expected: 'acme/test-app' }));
    expect(text).toMatch(/Auto-deploy\s+not working - Vercel can't see acme\/test-app/);
    expect(text).toContain('Repository access');
  });

  it('warns about migrations when auto-deploy is on', async () => {
    const text = await statusOf(
      { ...STATUS_CONFIG, services: { github: true, database: 'neon', orm: 'drizzle' }, database: { neon: {} } },
      linked('linked', { repo: 'acme/test-app' }),
    );
    expect(text).toContain("Vercel's own deploys don't run migrations");
  });

  it('describes a project not deployed yet from its config', () => {
    expect(describeAutoDeploy(makeConfig(), { version: 1 }, false)?.line).toBe('on, main → production (from the next deploy)');
    expect(describeAutoDeploy(makeConfig({ deployment: { provider: 'none' }, backend: { render: { runtime: 'docker' } } }), { version: 1 }, false)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// vercel.json (vibe-deploy ci)
// ---------------------------------------------------------------------------

describe('vercel.json git.deploymentEnabled', () => {
  it('adds the production branch rule and keeps every other key, then takes only that rule out', async () => {
    const dir = await tempDir();
    const original = { crons: [{ path: '/api/cron', schedule: '0 5 * * *' }], git: { deploymentEnabled: { dev: false } }, cleanUrls: true };
    await writeProjectFile(dir, 'vercel.json', JSON.stringify(original));

    const result = await disableVercelProductionDeploys(dir, makeConfig());
    expect(result).toEqual({ status: 'changed', record: { path: 'vercel.json', branch: 'main', createdFile: false } });
    const merged = JSON.parse(await readFile(join(dir, 'vercel.json'), 'utf8'));
    expect(merged).toEqual({ ...original, git: { deploymentEnabled: { dev: false, main: false } } });

    expect(await restoreVercelProductionDeploys(dir, { path: 'vercel.json', branch: 'main', createdFile: false })).toBe('restored');
    expect(JSON.parse(await readFile(join(dir, 'vercel.json'), 'utf8'))).toEqual(original);
  });

  it('creates the file in the Root Directory, and deletes it again when nothing else is in it', async () => {
    const dir = await tempDir();
    const config = makeConfig({ deployment: { provider: 'vercel', rootDirectory: 'apps/web', productionBranch: 'release' } });
    const result = await disableVercelProductionDeploys(dir, config);
    expect(result).toEqual({ status: 'changed', record: { path: 'apps/web/vercel.json', branch: 'release', createdFile: true } });
    expect(JSON.parse(await readFile(join(dir, 'apps/web/vercel.json'), 'utf8'))).toEqual({ git: { deploymentEnabled: { release: false } } });
    if (result.status !== 'changed') throw new Error('unreachable');
    expect(await restoreVercelProductionDeploys(dir, result.record)).toBe('deleted');
    expect(await readFile(join(dir, 'apps/web/vercel.json'), 'utf8').catch(() => null)).toBeNull();
  });

  it('turns "true for every branch" into rules that keep the other branches on', async () => {
    const dir = await tempDir();
    await writeProjectFile(dir, 'vercel.json', JSON.stringify({ git: { deploymentEnabled: true } }));
    await disableVercelProductionDeploys(dir, makeConfig());
    expect(JSON.parse(await readFile(join(dir, 'vercel.json'), 'utf8'))).toEqual({ git: { deploymentEnabled: { main: false } } });
  });

  it('leaves a file it cannot parse alone', async () => {
    const dir = await tempDir();
    await writeProjectFile(dir, 'vercel.json', '{ not json');
    expect((await disableVercelProductionDeploys(dir, makeConfig())).status).toBe('invalid');
    expect(await readFile(join(dir, 'vercel.json'), 'utf8')).toBe('{ not json');
  });

  it("follows Vercel's matching: any matching true rule deploys", () => {
    expect(deploysDisabledFor({ git: { deploymentEnabled: false } }, 'main')).toBe(true);
    expect(deploysDisabledFor({ git: { deploymentEnabled: { '*': false } } }, 'main')).toBe(true);
    expect(deploysDisabledFor({ git: { deploymentEnabled: { main: false, 'ma*': true } } }, 'main')).toBe(false);
    expect(deploysDisabledFor({ git: { deploymentEnabled: { 'feature/*': false } } }, 'main')).toBe(false);
    expect(deploysDisabledFor(null, 'main')).toBe(false);
  });
});

describe('vibe-deploy ci and auto-deploy', () => {
  async function ciProject(): Promise<string> {
    const dir = await tempDir();
    await writeProjectFile(dir, 'vibe.config.json', JSON.stringify(STATUS_CONFIG));
    await writeProjectFile(dir, 'vercel.json', JSON.stringify({ cleanUrls: true }));
    await writeState(dir, { version: 1, github: { owner: 'acme', repo: 'test-app', fullName: 'acme/test-app' } });
    return dir;
  }

  it('with --yes, turns off Vercel production deploys and builds with the CLI in the workflow; --remove undoes it', async () => {
    const dir = await ciProject();
    expect(await ciCommand({ cwd: dir, yes: true, secret: false, toolSource: TOOL })).toBe(0);

    expect(JSON.parse(await readFile(join(dir, 'vercel.json'), 'utf8'))).toEqual({ cleanUrls: true, git: { deploymentEnabled: { main: false } } });
    expect(await readFile(join(dir, WORKFLOW_PATH), 'utf8')).toContain('npm install --global vercel\n');
    expect((await readState(dir)).ci?.vercelJson).toEqual({ path: 'vercel.json', branch: 'main', createdFile: false });
    expect(printed()).toMatch(/Commit and push \.github\/workflows\/vibe-deploy\.yml and vercel\.json/);

    const octokit = { rest: { actions: { deleteRepoSecret: async () => ({ status: 204 }) } } } as unknown as Octokit;
    expect(await ciCommand({ cwd: dir, yes: true, remove: true, octokit })).toBe(0);
    expect(JSON.parse(await readFile(join(dir, 'vercel.json'), 'utf8'))).toEqual({ cleanUrls: true });
    expect((await readState(dir)).ci).toBeUndefined();
  });

  it('asks first, and a no leaves vercel.json and the workflow without the CLI', async () => {
    const dir = await ciProject();
    const asked: string[] = [];
    ui.setPromptDriver((request) => {
      asked.push(request.message);
      return false;
    });
    expect(await ciCommand({ cwd: dir, secret: false, toolSource: TOOL })).toBe(0);
    expect(asked[0]).toMatch(/Turn off Vercel's own deploys of "main" in vercel\.json/);
    expect(JSON.parse(await readFile(join(dir, 'vercel.json'), 'utf8'))).toEqual({ cleanUrls: true });
    expect(await readFile(join(dir, WORKFLOW_PATH), 'utf8')).not.toContain('--global vercel');
  });

  it('a run that cannot ask changes no vercel.json', async () => {
    const dir = await ciProject();
    expect(await ciCommand({ cwd: dir, secret: false, toolSource: TOOL })).toBe(0);
    expect(JSON.parse(await readFile(join(dir, 'vercel.json'), 'utf8'))).toEqual({ cleanUrls: true });
    expect(printed()).toMatch(/turning them off needs a yes/);
  });

  it('the workflow installs the Vercel CLI only when asked to', () => {
    const base = { branch: 'main', toolSource: TOOL, install: null };
    expect(renderWorkflow(base)).not.toContain('--global vercel');
    expect(renderWorkflow({ ...base, vercelCli: true })).toContain('npm install --global vercel');
  });
});
