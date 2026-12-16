/**
 * A push to an SSH `origin` that fails is retried over HTTPS with the stored
 * GitHub token, passed through a credential helper: never in the URL, never
 * on the command line, never printed.
 *
 * `git push` is faked; every other git command runs in a throwaway folder.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TOKEN = `ghp_${'s'.repeat(36)}`;

const pushes = vi.hoisted(() => ({
  calls: [] as Array<{ args: string[]; env?: NodeJS.ProcessEnv }>,
  /** Whether the HTTPS attempt succeeds. */
  httpsOk: true,
}));

vi.mock('../src/utils/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/exec.js')>();
  return {
    ...actual,
    run: vi.fn(async (command: string, args: string[] = [], options?: Parameters<typeof actual.run>[2]) => {
      if (command !== 'git' || !args.includes('push')) return actual.run(command, args, options);
      pushes.calls.push({ args, env: options?.env });
      const overHttps = args.includes('credential.helper=');
      const ok = overHttps && pushes.httpsOk;
      return {
        code: ok ? 0 : 128,
        stdout: '',
        stderr: ok ? '' : overHttps ? 'remote: Permission to acme/test-app.git denied.' : 'git@github.com: Permission denied (publickey).',
        ok,
        command: `git ${args.join(' ')}`,
      };
    }),
  };
});

vi.mock('../src/providers/github/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/github/client.js')>();
  return {
    ...actual,
    githubClient: vi.fn(async () => ({
      octokit: { rest: { repos: { get: async () => ({ data: { default_branch: 'main' } }) } } },
      credentials: { method: 'token', token: TOKEN, login: 'acme' },
    })),
  };
});

import { execFileSync } from 'node:child_process';
import { githubProvider } from '../src/providers/github/index.js';
import { GIT_TOKEN_ENV, httpsPushArgs, isGitHubSshRemote } from '../src/utils/git.js';
import { logger } from '../src/core/logger.js';
import { VibeError } from '../src/utils/errors.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore, writeProjectFile } from './helpers.js';

const dirs: string[] = [];
let output: string[] = [];

beforeEach(() => {
  useIsolatedStore();
  output = [];
  logger.setSink((line) => output.push(line));
  pushes.calls.length = 0;
  pushes.httpsOk = true;
});

afterEach(async () => {
  logger.setSink(null);
  vi.restoreAllMocks();
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function sshProject(): Promise<string> {
  const dir = await makeTempDir('vibe-push-');
  dirs.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'checkout', '-q', '-B', 'main');
  git(dir, 'config', 'user.name', 'Tester');
  git(dir, 'config', 'user.email', 'tester@example.com');
  git(dir, 'remote', 'add', 'origin', 'git@github.com:acme/test-app.git');
  await writeProjectFile(dir, 'index.html', 'hello');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

describe('pushing an SSH remote', () => {
  it('recognises GitHub SSH remotes only', () => {
    expect(isGitHubSshRemote('git@github.com:acme/app.git')).toBe(true);
    expect(isGitHubSshRemote('ssh://git@github.com/acme/app.git')).toBe(true);
    expect(isGitHubSshRemote('https://github.com/acme/app.git')).toBe(false);
    expect(isGitHubSshRemote('git@gitlab.com:acme/app.git')).toBe(false);
  });

  it('builds a command with no token in it, that resets the user credential helpers', () => {
    const args = httpsPushArgs('origin', 'main');
    expect(args.join(' ')).not.toContain('ghp_');
    expect(args.slice(0, 2)).toEqual(['-c', 'credential.helper=']);
    expect(args.join(' ')).toContain(`$${GIT_TOKEN_ENV}`);
    expect(args.slice(-4)).toEqual(['push', '-u', 'origin', 'main']);
  });

  it('retries over HTTPS with the token in the environment only', async () => {
    const dir = await sshProject();
    const context = makeContext(dir, makeConfig());
    context.dryRun = false;
    await githubProvider.provision(context);

    expect(pushes.calls).toHaveLength(2);
    const [ssh, https] = pushes.calls;
    expect(ssh.args).toEqual(['push', '-u', 'origin', 'main']);
    expect(https.args.join(' ')).not.toContain(TOKEN);
    expect(https.env?.[GIT_TOKEN_ENV]).toBe(TOKEN);
    expect(https.env?.GIT_TERMINAL_PROMPT).toBe('0');
    // The remote keeps its SSH address.
    expect(git(dir, 'remote', 'get-url', 'origin')).toBe('git@github.com:acme/test-app.git');
    const text = output.join('\n');
    expect(text).toContain('Pushed main to origin over HTTPS');
    expect(text).not.toContain(TOKEN);
  });

  it('reports both failures when HTTPS fails too', async () => {
    pushes.httpsOk = false;
    const dir = await sshProject();
    const error = await githubProvider.provision(makeContext(dir, makeConfig())).catch((caught: unknown) => caught as VibeError);
    expect((error as VibeError).message).toBe('git push failed');
    expect((error as VibeError).reason).toMatch(/publickey[\s\S]*Over HTTPS: remote: Permission/);
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it('does not retry an HTTPS remote', async () => {
    const dir = await sshProject();
    git(dir, 'remote', 'set-url', 'origin', 'https://github.com/acme/test-app.git');
    await githubProvider.provision(makeContext(dir, makeConfig())).catch(() => undefined);
    expect(pushes.calls).toHaveLength(1);
  });
});
