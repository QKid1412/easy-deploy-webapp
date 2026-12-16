/**
 * Git helpers.
 *
 * Deliberately read-mostly: the only mutating operations are the ones the user
 * explicitly approves during deploy (init, commit, remote add, push). Nothing
 * here rewrites history, force-pushes, or discards work.
 */
import { run, runCapture, hasCommand } from './exec.js';

export interface GitState {
  installed: boolean;
  isRepository: boolean;
  root: string | null;
  branch: string | null;
  hasCommits: boolean;
  /** Files with uncommitted changes (staged or not). */
  dirtyFiles: string[];
  remotes: Record<string, string>;
  /** Parsed 'owner/repo' when origin points at GitHub. */
  githubRepo: { owner: string; repo: string } | null;
  /** True when the current branch has an upstream configured. */
  hasUpstream: boolean;
}

export async function isGitInstalled(): Promise<boolean> {
  return hasCommand('git');
}

/** Parses owner/repo out of any GitHub remote URL form. */
export function parseGitHubRemote(url: string): { owner: string; repo: string } | null {
  const cleaned = url.trim().replace(/\.git$/, '');

  // git@github.com:owner/repo
  const ssh = cleaned.match(/^git@([^:]+):([^/]+)\/(.+)$/);
  if (ssh && ssh[1].includes('github.com')) {
    return { owner: ssh[2], repo: ssh[3] };
  }

  // https://github.com/owner/repo  |  ssh://git@github.com/owner/repo
  try {
    const parsed = new URL(cleaned);
    if (!parsed.hostname.includes('github.com')) return null;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length < 2) return null;
    return { owner: segments[0], repo: segments[1] };
  } catch {
    return null;
  }
}

export async function readGitState(cwd: string): Promise<GitState> {
  const installed = await isGitInstalled();
  if (!installed) {
    return {
      installed: false,
      isRepository: false,
      root: null,
      branch: null,
      hasCommits: false,
      dirtyFiles: [],
      remotes: {},
      githubRepo: null,
      hasUpstream: false,
    };
  }

  const root = await runCapture('git', ['rev-parse', '--show-toplevel'], { cwd });
  if (!root) {
    return {
      installed: true,
      isRepository: false,
      root: null,
      branch: null,
      hasCommits: false,
      dirtyFiles: [],
      remotes: {},
      githubRepo: null,
      hasUpstream: false,
    };
  }

  // symbolic-ref also works before the first commit (rev-parse fails there); it
  // fails only on a detached HEAD, which has no branch.
  const branch = await runCapture('git', ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd });
  const headOk = await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd });
  const porcelain = (await runCapture('git', ['status', '--porcelain'], { cwd })) ?? '';
  const remoteLines = (await runCapture('git', ['remote', '-v'], { cwd })) ?? '';

  const remotes: Record<string, string> = {};
  for (const line of remoteLines.split('\n')) {
    const match = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)$/);
    if (match) remotes[match[1]] = match[2];
  }

  const upstream = await run('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
    cwd,
  });

  return {
    installed: true,
    isRepository: true,
    root: root.replace(/\\/g, '/'),
    branch: branch && branch !== 'HEAD' ? branch : null,
    hasCommits: headOk.ok,
    dirtyFiles: porcelain
      .split('\n')
      .map((line) => line.slice(3).trim())
      .filter(Boolean),
    remotes,
    githubRepo: remotes.origin ? parseGitHubRemote(remotes.origin) : null,
    hasUpstream: upstream.ok,
  };
}

export async function gitInit(cwd: string, defaultBranch = 'main'): Promise<void> {
  await run('git', ['init'], { cwd });
  // `git init -b` is unsupported on older git; set the branch explicitly.
  await run('git', ['checkout', '-B', defaultBranch], { cwd });
}

export async function gitAddAll(cwd: string): Promise<void> {
  await run('git', ['add', '-A'], { cwd });
}

export async function gitCommit(cwd: string, message: string): Promise<boolean> {
  const result = await run('git', ['commit', '-m', message], { cwd });
  return result.ok;
}

export async function gitSetRemote(cwd: string, name: string, url: string): Promise<void> {
  const existing = await runCapture('git', ['remote', 'get-url', name], { cwd });
  if (existing) {
    await run('git', ['remote', 'set-url', name, url], { cwd });
  } else {
    await run('git', ['remote', 'add', name, url], { cwd });
  }
}

export interface PushResult {
  ok: boolean;
  message: string;
}

export async function gitPush(cwd: string, remote: string, branch: string): Promise<PushResult> {
  const result = await run('git', ['push', '-u', remote, branch], { cwd, timeout: 180_000 });
  return {
    ok: result.ok,
    message: result.ok ? result.stdout || 'Pushed.' : result.stderr || result.stdout,
  };
}

/** True for an SSH remote on github.com (git@github.com:owner/repo, ssh://git@github.com/owner/repo). */
export function isGitHubSshRemote(url: string): boolean {
  return /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)/i.test(url.trim());
}

/** The environment variable the HTTPS credential helper reads the token from. */
export const GIT_TOKEN_ENV = 'VIBE_DEPLOY_GIT_TOKEN';

/**
 * Arguments for pushing an SSH GitHub remote over HTTPS. The token is in no
 * URL, argument or file: the credential helper reads it from the
 * environment. The user's own helpers are switched off for this one command
 * (an empty credential.helper resets the list), so none of them stores it.
 * The remote's URL and upstream stay as they are.
 */
export function httpsPushArgs(remote: string, branch: string): string[] {
  const helper = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$${GIT_TOKEN_ENV}"; }; f`;
  return [
    '-c',
    'credential.helper=',
    '-c',
    `credential.helper=${helper}`,
    '-c',
    'url.https://github.com/.pushInsteadOf=git@github.com:',
    '-c',
    'url.https://github.com/.pushInsteadOf=ssh://git@github.com/',
    'push',
    '-u',
    remote,
    branch,
  ];
}

/** Pushes an SSH GitHub remote over HTTPS with a token (see httpsPushArgs). */
export async function gitPushOverHttps(cwd: string, remote: string, branch: string, token: string): Promise<PushResult> {
  const result = await run('git', httpsPushArgs(remote, branch), {
    cwd,
    timeout: 180_000,
    env: { [GIT_TOKEN_ENV]: token, GIT_TERMINAL_PROMPT: '0' },
  });
  return {
    ok: result.ok,
    message: result.ok ? result.stdout || 'Pushed.' : result.stderr || result.stdout,
  };
}

/** True when a commit author identity is configured (user.name + user.email). */
export async function hasGitIdentity(cwd: string): Promise<boolean> {
  const name = await runCapture('git', ['config', 'user.name'], { cwd });
  const email = await runCapture('git', ['config', 'user.email'], { cwd });
  return Boolean(name && email);
}
