/**
 * GitHub API access.
 *
 * Uses the official Octokit SDK. Two authentication modes:
 *
 *   'cli'   - delegates to the `gh` CLI. We never copy the CLI's token into our
 *             own store; it is read on demand with `gh auth token`, so logging
 *             out of `gh` immediately revokes our access too.
 *   'token' - a Personal Access Token held in the OS keychain.
 */
import { Octokit } from '@octokit/rest';
import { run, runCapture, hasCommand } from '../../utils/exec.js';
import { AuthError, VibeError } from '../../utils/errors.js';
import { registerSecret } from '../../utils/mask.js';
import { requireCredentials } from '../../credentials/manager.js';
import type { GitHubCredentials } from '../../credentials/types.js';

export const GH_TOKEN_DOCS = 'https://github.com/settings/tokens';

/** True when the `gh` CLI is installed. */
export async function hasGhCli(): Promise<boolean> {
  return hasCommand('gh');
}

/** True when `gh` is installed AND authenticated. */
export async function isGhAuthenticated(): Promise<boolean> {
  if (!(await hasGhCli())) return false;
  const result = await run('gh', ['auth', 'status'], { timeout: 20_000 });
  return result.ok;
}

/** Reads the token `gh` is currently using. Returns null when logged out. */
export async function readGhToken(): Promise<string | null> {
  if (!(await hasGhCli())) return null;
  const token = await runCapture('gh', ['auth', 'token'], { timeout: 20_000 });
  if (!token) return null;
  registerSecret(token);
  return token;
}

/** Launches the interactive `gh auth login` flow, inheriting the terminal. */
export async function runGhLogin(): Promise<boolean> {
  const result = await run('gh', ['auth', 'login', '--web', '--git-protocol', 'https'], {
    stdio: 'inherit',
    timeout: 10 * 60 * 1000,
  });
  return result.ok;
}

/** Resolves the effective token for a credential record. */
export async function resolveToken(credentials: GitHubCredentials): Promise<string> {
  if (credentials.method === 'token') {
    if (!credentials.token) {
      throw new AuthError('GitHub', 'Stored credential record has no token.');
    }
    registerSecret(credentials.token);
    return credentials.token;
  }

  const token = await readGhToken();
  if (!token) {
    throw new AuthError('GitHub', 'The `gh` CLI is not authenticated on this machine.', {
      fix: ['Run: gh auth login', 'Then re-run your vibe-deploy command.'],
    });
  }
  return token;
}

export function createOctokit(token: string): Octokit {
  return new Octokit({
    auth: token,
    userAgent: 'vibe-deploy',
    request: { timeout: 30_000 },
  });
}

/** Builds an Octokit client from the stored credentials. */
export async function githubClient(): Promise<{ octokit: Octokit; credentials: GitHubCredentials }> {
  const credentials = await requireCredentials('github');
  const token = await resolveToken(credentials);
  return { octokit: createOctokit(token), credentials };
}

export interface GitHubIdentity {
  login: string;
  name: string | null;
  /** OAuth scopes reported by the API, empty for fine-grained tokens. */
  scopes: string[];
}

/** Verifies a token and reports the identity + scopes behind it. */
export async function fetchIdentity(token: string): Promise<GitHubIdentity> {
  const octokit = createOctokit(token);

  try {
    const response = await octokit.rest.users.getAuthenticated();
    const scopeHeader = response.headers['x-oauth-scopes'];
    const scopes =
      typeof scopeHeader === 'string' && scopeHeader.length > 0
        ? scopeHeader.split(',').map((scope) => scope.trim()).filter(Boolean)
        : [];

    return {
      login: response.data.login,
      name: response.data.name ?? null,
      scopes,
    };
  } catch (cause) {
    const status = (cause as { status?: number }).status;
    if (status === 401) {
      throw new AuthError('GitHub', 'The token was rejected (401 Unauthorized).', {
        fix: [
          'Create a new token at https://github.com/settings/tokens',
          'Classic tokens need the "repo" scope; fine-grained tokens need Contents: Read and write plus Administration: Read and write.',
        ],
        cause,
      });
    }
    throw new VibeError('Could not reach the GitHub API', {
      provider: 'github',
      reason: cause instanceof Error ? cause.message : String(cause),
      fix: ['Check your network connection and try again.'],
      cause,
    });
  }
}

/**
 * Classic tokens report scopes; fine-grained tokens report none. We can only
 * warn in the latter case - permissions are checked when they are used.
 */
export function missingScopes(scopes: string[], required: string[]): string[] {
  if (scopes.length === 0) return [];
  return required.filter((scope) => !scopes.includes(scope) && !scopes.includes(scope.split(':')[0]));
}
