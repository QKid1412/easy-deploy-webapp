/**
 * Storage abstraction for application code.
 *
 * Import this from your app instead of talking to R2 directly:
 *
 *   import { createStorage } from 'vibe-deploy/storage';
 *   const storage = createStorage();          // reads R2_* env vars
 *   await storage.upload({ key, body, contentType });
 *
 * Swapping R2 for S3, B2 or MinIO then means changing one factory call - the
 * rest of the application only knows about `StorageProvider`.
 *
 * File bytes belong in object storage; your database should store only the
 * key, size, content type and (optionally) a public URL.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';

export interface UploadInput {
  key: string;
  body: Uint8Array | Buffer | string | Readable;
  contentType?: string;
  /** Cache-Control header stored with the object. */
  cacheControl?: string;
  /** Arbitrary metadata persisted alongside the object. */
  metadata?: Record<string, string>;
}

export interface UploadResult {
  key: string;
  size?: number;
  contentType?: string;
  /** Public URL, when the bucket is served publicly. */
  url?: string;
  etag?: string;
}

export interface DownloadResult {
  key: string;
  body: Uint8Array;
  contentType?: string;
  size?: number;
}

export interface ObjectInfo {
  key: string;
  size?: number;
  contentType?: string;
  lastModified?: Date;
  metadata?: Record<string, string>;
}

export interface SignedUrlOptions {
  /** Seconds until the URL expires. Default: 900 (15 minutes). */
  expiresIn?: number;
  /** 'get' for downloads, 'put' for direct browser uploads. */
  operation?: 'get' | 'put';
  contentType?: string;
}

/**
 * The contract application code depends on.
 * Any object store that can do these four things can back the application.
 */
export interface StorageProvider {
  readonly name: string;
  upload(input: UploadInput): Promise<UploadResult>;
  download(key: string): Promise<DownloadResult>;
  delete(key: string): Promise<void>;
  getSignedUrl(key: string, options?: SignedUrlOptions): Promise<string>;
  head(key: string): Promise<ObjectInfo | null>;
  publicUrl(key: string): string | null;
}

export interface S3StorageOptions {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  /** Public base URL, when the bucket is publicly readable. */
  publicUrlBase?: string;
  /** Escape hatch for advanced SDK configuration. */
  clientConfig?: Partial<S3ClientConfig>;
}

/** S3-compatible implementation - works with R2, S3, MinIO, B2 and friends. */
export class S3CompatibleStorage implements StorageProvider {
  readonly name: string;
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly publicUrlBase?: string;

  constructor(options: S3StorageOptions, name = 'r2') {
    this.name = name;
    this.bucket = options.bucket;
    this.publicUrlBase = options.publicUrlBase?.replace(/\/$/, '');
    this.client = new S3Client({
      region: options.region ?? 'auto',
      endpoint: options.endpoint,
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
      ...options.clientConfig,
    });
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const response = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: input.body as PutObjectCommand['input']['Body'],
        ContentType: input.contentType,
        CacheControl: input.cacheControl,
        Metadata: input.metadata,
      }),
    );

    return {
      key: input.key,
      contentType: input.contentType,
      size: typeof input.body === 'string' ? Buffer.byteLength(input.body) : byteLength(input.body),
      url: this.publicUrl(input.key) ?? undefined,
      etag: response.ETag,
    };
  }

  async download(key: string): Promise<DownloadResult> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );

    const body = response.Body;
    if (!body) throw new Error(`Object "${key}" has no body`);

    return {
      key,
      body: await body.transformToByteArray(),
      contentType: response.ContentType,
      size: response.ContentLength,
    };
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async getSignedUrl(key: string, options: SignedUrlOptions = {}): Promise<string> {
    const expiresIn = options.expiresIn ?? 900;

    const command =
      options.operation === 'put'
        ? new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: options.contentType })
        : new GetObjectCommand({ Bucket: this.bucket, Key: key });

    return getSignedUrl(this.client, command, { expiresIn });
  }

  async head(key: string): Promise<ObjectInfo | null> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        key,
        size: response.ContentLength,
        contentType: response.ContentType,
        lastModified: response.LastModified,
        metadata: response.Metadata,
      };
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404) return null;
      throw error;
    }
  }

  publicUrl(key: string): string | null {
    if (!this.publicUrlBase) return null;
    return `${this.publicUrlBase}/${encodeURI(key)}`;
  }
}

function byteLength(body: UploadInput['body']): number | undefined {
  if (typeof body === 'string') return Buffer.byteLength(body);
  if (body instanceof Uint8Array) return body.byteLength;
  return undefined;
}

export class MissingStorageConfigError extends Error {
  constructor(missing: string[]) {
    super(
      `Storage is not configured. Missing environment variable(s): ${missing.join(', ')}. ` +
        'Run `vibe-deploy deploy` to provision R2, or `vibe-deploy env pull` for local development.',
    );
    this.name = 'MissingStorageConfigError';
  }
}

/**
 * Builds a storage provider from the standard R2 environment variables that
 * `vibe-deploy` provisions.
 */
export function createStorage(env: NodeJS.ProcessEnv = process.env): StorageProvider {
  const required = ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'];
  const missing = required.filter((key) => !env[key]);
  if (missing.length > 0) throw new MissingStorageConfigError(missing);

  return new S3CompatibleStorage({
    endpoint: env.R2_ENDPOINT as string,
    bucket: env.R2_BUCKET_NAME as string,
    accessKeyId: env.R2_ACCESS_KEY_ID as string,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY as string,
    publicUrlBase: env.R2_PUBLIC_URL,
  });
}

/** Builds a storage key that cannot collide and cannot escape its prefix. */
export function buildObjectKey(prefix: string, filename: string): string {
  const safe = filename
    .replace(/[^\w.\-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(-120);
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  return `${cleanPrefix}/${unique}-${safe || 'file'}`;
}
