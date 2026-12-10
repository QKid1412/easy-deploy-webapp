/**
 * GitHub Actions repository secrets.
 *
 * GitHub accepts a secret only encrypted to the repository's public key with
 * a libsodium sealed box (X25519 + XSalsa20-Poly1305). Node's crypto module
 * has X25519 but neither XSalsa20 nor the BLAKE2b-192 nonce, so this uses
 * libsodium-wrappers, as GitHub's own documentation does:
 * https://docs.github.com/en/rest/guides/encrypting-secrets-for-the-rest-api
 *
 * Endpoints (https://docs.github.com/en/rest/actions/secrets):
 *   GET    /repos/{owner}/{repo}/actions/secrets/public-key
 *   PUT    /repos/{owner}/{repo}/actions/secrets/{secret_name}
 *   DELETE /repos/{owner}/{repo}/actions/secrets/{secret_name}
 * A classic token needs the `repo` scope; a fine-grained token needs the
 * repository permission "Secrets: Read and write".
 */
import sodium from 'libsodium-wrappers';
import type { Octokit } from '@octokit/rest';
import { VibeError, errorMessage } from '../utils/errors.js';

/** Encrypts `value` so only the holder of the repository's private key (GitHub) can read it. */
export async function sealForGitHub(publicKeyBase64: string, value: string): Promise<string> {
  await sodium.ready;
  const key = sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL);
  const sealed = sodium.crypto_box_seal(sodium.from_string(value), key);
  return sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
}

function accessError(error: unknown, repository: string, action: string): VibeError {
  const status = (error as { status?: number }).status;
  if (status === 401 || status === 403 || status === 404) {
    return new VibeError(`Could not ${action} the GitHub Actions secret`, {
      provider: 'github',
      reason:
        status === 404
          ? `GitHub says ${repository} was not found: your stored GitHub token cannot manage this repository's secrets.`
          : `GitHub refused (${status}): your stored GitHub token cannot manage ${repository}'s Actions secrets.`,
      fix: [
        'A classic token needs the "repo" scope; a fine-grained token needs the repository permission "Secrets: Read and write".',
        'Reconnect GitHub with a token that has it: vibe-deploy credentials --add github',
        'Or, with the GitHub CLI: gh auth refresh -s repo',
      ],
      changesMade: false,
      status,
      cause: error,
    });
  }
  return new VibeError(`Could not ${action} the GitHub Actions secret`, {
    provider: 'github',
    reason: errorMessage(error),
    fix: ['Check your network connection and try again.'],
    changesMade: false,
    status,
    cause: error,
  });
}

export interface SecretTarget {
  owner: string;
  repo: string;
  name: string;
}

/** Creates or replaces a repository secret. Returns true when it already existed. */
export async function putRepoSecret(octokit: Octokit, target: SecretTarget, value: string): Promise<boolean> {
  const repository = `${target.owner}/${target.repo}`;
  try {
    const { data } = await octokit.rest.actions.getRepoPublicKey({ owner: target.owner, repo: target.repo });
    const encrypted = await sealForGitHub(data.key, value);
    const response = await octokit.rest.actions.createOrUpdateRepoSecret({
      owner: target.owner,
      repo: target.repo,
      secret_name: target.name,
      encrypted_value: encrypted,
      key_id: data.key_id,
    });
    // 201 created, 204 updated.
    return (response.status as number) === 204;
  } catch (error) {
    throw accessError(error, repository, 'upload');
  }
}

/** Deletes a repository secret. Returns false when it did not exist. */
export async function deleteRepoSecret(octokit: Octokit, target: SecretTarget): Promise<boolean> {
  try {
    await octokit.rest.actions.deleteRepoSecret({ owner: target.owner, repo: target.repo, secret_name: target.name });
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 404) {
      // Either already gone or no access: tell them apart.
      const visible = await octokit.rest.actions
        .getRepoPublicKey({ owner: target.owner, repo: target.repo })
        .then(() => true)
        .catch(() => false);
      if (visible) return false;
    }
    throw accessError(error, `${target.owner}/${target.repo}`, 'delete');
  }
}
