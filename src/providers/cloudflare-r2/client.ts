/**
 * Cloudflare R2 access.
 *
 * Bucket and object operations go through R2's S3-compatible API using the
 * official AWS SDK, which is the integration path Cloudflare documents.
 * The Cloudflare REST API is used only for the one thing S3 cannot express:
 * turning on the managed public URL for a bucket.
 */
import {
  CreateBucketCommand,
  HeadBucketCommand,
  ListBucketsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { HttpClient } from '../../utils/http.js';
import { AuthError, VibeError } from '../../utils/errors.js';
import { registerSecret } from '../../utils/mask.js';
import { requireCredentials } from '../../credentials/manager.js';
import type { CloudflareR2Credentials } from '../../credentials/types.js';

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
export const R2_TOKENS_URL = 'https://dash.cloudflare.com/?to=/:account/r2/api-tokens';

/** R2's S3 endpoint for an account. */
export function r2Endpoint(accountId: string): string {
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

export function createR2Client(credentials: CloudflareR2Credentials): S3Client {
  registerSecret(credentials.secretAccessKey);

  return new S3Client({
    // R2 ignores the region but the SDK requires one; 'auto' is Cloudflare's
    // documented value.
    region: 'auto',
    endpoint: r2Endpoint(credentials.accountId),
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
    },
  });
}

export interface BucketCheck {
  exists: boolean;
  accessible: boolean;
  error?: string;
}

/** HEAD the bucket to learn whether it exists and we may use it. */
export async function checkBucket(client: S3Client, bucket: string): Promise<BucketCheck> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return { exists: true, accessible: true };
  } catch (cause) {
    const error = cause as { name?: string; $metadata?: { httpStatusCode?: number }; message?: string };
    const status = error.$metadata?.httpStatusCode;

    if (status === 404 || error.name === 'NotFound' || error.name === 'NoSuchBucket') {
      return { exists: false, accessible: false };
    }
    if (status === 403) {
      return { exists: true, accessible: false, error: 'Access denied for these R2 credentials.' };
    }
    return { exists: false, accessible: false, error: error.message ?? String(cause) };
  }
}

export async function createBucket(client: S3Client, bucket: string): Promise<void> {
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (cause) {
    const error = cause as { name?: string; message?: string };
    // Another deploy (or a previous run) already created it - that is success.
    if (error.name === 'BucketAlreadyOwnedByYou' || error.name === 'BucketAlreadyExists') return;

    throw new VibeError(`Could not create R2 bucket "${bucket}"`, {
      provider: 'cloudflare-r2',
      reason: error.message ?? String(cause),
      fix: [
        'Check that your R2 API token has "Object Read & Write" permission for this account.',
        `Bucket names must be 3-63 characters, lowercase letters, digits and hyphens.`,
      ],
      cause,
    });
  }
}

export async function listBuckets(client: S3Client): Promise<string[]> {
  const response = await client.send(new ListBucketsCommand({}));
  return (response.Buckets ?? []).map((bucket) => bucket.Name ?? '').filter(Boolean);
}

/** Verifies credentials by listing buckets. */
export async function verifyCredentials(
  credentials: CloudflareR2Credentials,
): Promise<{ buckets: string[] }> {
  const client = createR2Client(credentials);

  try {
    return { buckets: await listBuckets(client) };
  } catch (cause) {
    const error = cause as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
    const status = error.$metadata?.httpStatusCode;

    if (status === 401 || status === 403 || error.name === 'InvalidAccessKeyId') {
      throw new AuthError('Cloudflare R2', 'The R2 access keys were rejected.', {
        fix: [
          `Create a new R2 API token at ${R2_TOKENS_URL}`,
          'Use the Access Key ID and Secret Access Key it shows (not the Cloudflare account API token).',
          'Check that the Account ID matches the account the token belongs to.',
        ],
        cause,
      });
    }

    throw new VibeError('Could not reach Cloudflare R2', {
      provider: 'cloudflare-r2',
      reason: error.message ?? String(cause),
      fix: ['Verify the Account ID and your network connection.'],
      cause,
    });
  }
}

/**
 * Enables R2's managed public URL (`pub-<hash>.r2.dev`) for a bucket.
 * Requires a Cloudflare API token with R2 edit permission; returns null when
 * no token is configured so the caller can print a manual instruction instead.
 */
export async function enableManagedPublicUrl(
  credentials: CloudflareR2Credentials,
  bucket: string,
): Promise<string | null> {
  if (!credentials.apiToken) return null;
  registerSecret(credentials.apiToken);

  const http = new HttpClient({
    baseUrl: CLOUDFLARE_API,
    provider: 'Cloudflare',
    headers: { authorization: `Bearer ${credentials.apiToken}` },
  });

  const path = `accounts/${credentials.accountId}/r2/buckets/${bucket}/domains/managed`;

  const current = await http
    .get<{ result?: { enabled?: boolean; domain?: string } }>(path)
    .catch(() => null);

  if (current?.result?.enabled && current.result.domain) {
    return `https://${current.result.domain}`;
  }

  const updated = await http
    .put<{ result?: { domain?: string } }>(path, { enabled: true })
    .catch(() => null);

  const domain = updated?.result?.domain ?? current?.result?.domain;
  return domain ? `https://${domain}` : null;
}

/** Builds an S3 client from the stored credentials. */
export async function r2Client(): Promise<{
  client: S3Client;
  credentials: CloudflareR2Credentials;
}> {
  const credentials = await requireCredentials('cloudflare-r2');
  return { client: createR2Client(credentials), credentials };
}
