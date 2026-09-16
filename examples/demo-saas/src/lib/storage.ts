/**
 * Storage abstraction.
 *
 * The application only ever sees `StorageProvider`. Swapping Cloudflare R2 for
 * S3, B2 or MinIO means changing `createStorage()` and nothing else.
 *
 * This mirrors the helper shipped as `vibe-deploy/storage`; it is inlined here
 * so the example stays a standalone Next.js app you can copy wholesale.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export interface UploadInput {
  key: string;
  body: Uint8Array | Buffer | string;
  contentType?: string;
  cacheControl?: string;
}

export interface UploadResult {
  key: string;
  size: number;
  contentType?: string;
  url: string | null;
}

export interface DownloadResult {
  key: string;
  body: Uint8Array;
  contentType?: string;
}

export interface SignedUrlOptions {
  expiresIn?: number;
  operation?: 'get' | 'put';
  contentType?: string;
}

export interface StorageProvider {
  upload(input: UploadInput): Promise<UploadResult>;
  download(key: string): Promise<DownloadResult>;
  delete(key: string): Promise<void>;
  getSignedUrl(key: string, options?: SignedUrlOptions): Promise<string>;
  publicUrl(key: string): string | null;
}

const REQUIRED_VARS = [
  'R2_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
] as const;

class R2Storage implements StorageProvider {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly publicBase: string | null;

  constructor() {
    const missing = REQUIRED_VARS.filter((name) => !process.env[name]);
    if (missing.length > 0) {
      throw new Error(
        `Storage is not configured. Missing: ${missing.join(', ')}. ` +
          'Run `vibe-deploy deploy` to provision R2.',
      );
    }

    this.bucket = process.env.R2_BUCKET_NAME as string;
    this.publicBase = process.env.R2_PUBLIC_URL?.replace(/\/$/, '') ?? null;
    this.client = new S3Client({
      region: 'auto',
      endpoint: process.env.R2_ENDPOINT as string,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID as string,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY as string,
      },
    });
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const size =
      typeof input.body === 'string' ? Buffer.byteLength(input.body) : input.body.byteLength;

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
        CacheControl: input.cacheControl ?? 'public, max-age=31536000, immutable',
      }),
    );

    return { key: input.key, size, contentType: input.contentType, url: this.publicUrl(input.key) };
  }

  async download(key: string): Promise<DownloadResult> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );

    if (!response.Body) throw new Error(`Object "${key}" has no body`);

    return {
      key,
      body: await response.Body.transformToByteArray(),
      contentType: response.ContentType,
    };
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async getSignedUrl(key: string, options: SignedUrlOptions = {}): Promise<string> {
    const command =
      options.operation === 'put'
        ? new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: options.contentType })
        : new GetObjectCommand({ Bucket: this.bucket, Key: key });

    return getSignedUrl(this.client, command, { expiresIn: options.expiresIn ?? 900 });
  }

  publicUrl(key: string): string | null {
    return this.publicBase ? `${this.publicBase}/${encodeURI(key)}` : null;
  }
}

let instance: StorageProvider | null = null;

export function createStorage(): StorageProvider {
  if (!instance) instance = new R2Storage();
  return instance;
}

/** True when the R2 environment variables are present. */
export function isStorageConfigured(): boolean {
  return REQUIRED_VARS.every((name) => Boolean(process.env[name]));
}

/**
 * Builds a collision-free object key that cannot escape its prefix.
 * The original filename is sanitised, never trusted.
 */
export function buildObjectKey(prefix: string, filename: string): string {
  const safe = filename
    .replace(/[^\w.\-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(-120);
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix.replace(/^\/+|\/+$/g, '')}/${unique}-${safe || 'file'}`;
}
