/**
 * Cloudflare R2 provider.
 *
 * Buckets are addressed by a deterministic name derived from the project, so a
 * repeated deploy finds the existing bucket instead of creating a new one.
 * Object data lives in R2; the application database should store only metadata
 * and keys (see src/runtime/storage).
 */
import type { VibeConfig } from '../../config/schema.js';
import { getCredentials, saveCredentials } from '../../credentials/manager.js';
import type { CloudflareR2Credentials } from '../../credentials/types.js';
import { logger } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { VibeError } from '../../utils/errors.js';
import { registerSecret } from '../../utils/mask.js';
import { bucketName as deriveBucketName } from '../../utils/slug.js';
import type { EnvVarSpec } from '../../environment/manifest.js';
import type {
  DeploymentContext,
  PlannedAction,
  Provider,
  SetupOptions,
  ValidationResult,
} from '../types.js';
import {
  checkBucket,
  createBucket,
  createR2Client,
  enableManagedPublicUrl,
  listBuckets,
  r2Client,
  r2Endpoint,
  verifyCredentials,
  R2_TOKENS_URL,
} from './client.js';

class CloudflareR2Provider implements Provider {
  readonly id = 'cloudflare-r2' as const;
  readonly title = 'Cloudflare R2';
  readonly category = 'storage' as const;
  readonly docsUrl = 'https://developers.cloudflare.com/r2/api/s3/api/';
  readonly summary = 'Object storage: S3-compatible bucket for user uploads and assets.';

  isEnabled(config: VibeConfig): boolean {
    return config.services.storage === 'r2';
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------

  async authenticate(options: SetupOptions): Promise<void> {
    ui.heading('Cloudflare R2');

    const existing = await getCredentials('cloudflare-r2');
    if (existing && !options.reconfigure) {
      logger.success('Already configured');
      return;
    }

    logger.info(`Create an R2 API token at ${R2_TOKENS_URL}`);
    logger.print('  It gives you an Account ID, an Access Key ID and a Secret Access Key.');

    const accountId = await ui.text({
      message: 'Account ID',
      envVar: 'CLOUDFLARE_ACCOUNT_ID',
      validate: (value) =>
        /^[a-f0-9]{32}$/i.test(value.trim()) ? undefined : 'Account IDs are 32 hexadecimal characters.',
    });

    const accessKeyId = await ui.password({
      message: 'Access Key ID',
      envVar: 'R2_ACCESS_KEY_ID',
      validate: (value) => (value.length < 16 ? 'That key looks too short.' : undefined),
    });

    const secretAccessKey = await ui.password({
      message: 'Secret Access Key',
      envVar: 'R2_SECRET_ACCESS_KEY',
      validate: (value) => (value.length < 32 ? 'That secret looks too short.' : undefined),
    });

    registerSecret(accessKeyId);
    registerSecret(secretAccessKey);

    const apiToken = await ui.password({
      message: 'Cloudflare API Token (optional - enables public bucket URLs)',
      advanced: true,
      envVar: 'CLOUDFLARE_API_TOKEN',
      optional: true,
    });
    if (apiToken) registerSecret(apiToken);

    const defaultPublicAccess = await ui.select<'private' | 'public'>({
      message: 'Default public access for new buckets',
      advanced: true,
      options: [
        { value: 'private', label: 'Private', hint: 'served through signed URLs (recommended)' },
        { value: 'public', label: 'Public', hint: 'objects readable by anyone with the URL' },
      ],
      initialValue: 'private',
      fallback: 'private',
    });

    const record: CloudflareR2Credentials = {
      accountId: accountId.trim(),
      accessKeyId,
      secretAccessKey,
      apiToken: apiToken || undefined,
      defaultPublicAccess,
    };

    if (!options.skipValidation) {
      const result = await ui.withSpinner('Validating Cloudflare R2 credentials', async () =>
        verifyCredentials(record),
      );

      logger.success('Cloudflare R2 authentication successful');
      logger.success(`Account: ${record.accountId.slice(0, 8)}...`);
      logger.success(`Bucket access confirmed (${result.buckets.length} existing bucket(s))`);
    }

    await saveCredentials('cloudflare-r2', record, {
      account: `${record.accountId.slice(0, 8)}...`,
      details: { publicAccess: defaultPublicAccess, apiToken: apiToken ? 'provided' : 'not provided' },
    });

    logger.success('Cloudflare R2 credentials stored securely');
  }

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  async validate(): Promise<ValidationResult> {
    const credentials = await getCredentials('cloudflare-r2');
    if (!credentials) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: 'Cloudflare R2 is not configured',
        fix: ['Run: vibe-deploy setup'],
      };
    }

    try {
      const client = createR2Client(credentials);
      const buckets = await listBuckets(client);

      return {
        ok: true,
        account: `${credentials.accountId.slice(0, 8)}...`,
        checks: [
          'Cloudflare R2 authenticated',
          `Buckets visible: ${buckets.length}`,
          `Endpoint: ${r2Endpoint(credentials.accountId)}`,
        ],
        warnings: credentials.apiToken
          ? []
          : ['No Cloudflare API token stored - public bucket URLs must be enabled manually.'],
      };
    } catch (error) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: error instanceof Error ? error.message : String(error),
        fix:
          error instanceof VibeError && error.fix.length > 0
            ? error.fix
            : ['Run: vibe-deploy setup', 'Then reconfigure Cloudflare R2.'],
      };
    }
  }

  // -------------------------------------------------------------------------
  // Deployment
  // -------------------------------------------------------------------------

  private resolveBucketName(config: VibeConfig): string {
    return config.storage?.r2.bucket ?? deriveBucketName(config.projectName);
  }

  async plan(context: DeploymentContext): Promise<PlannedAction[]> {
    const settings = context.config.storage?.r2;
    if (!settings) return [];

    const bucket = this.resolveBucketName(context.config);
    const known = context.state.r2?.bucket === bucket;

    const actions: PlannedAction[] = [
      {
        provider: 'cloudflare-r2',
        kind: known ? 'reuse' : settings.createIfMissing ? 'create' : 'verify',
        title: known
          ? `Reuse R2 bucket "${bucket}"`
          : settings.createIfMissing
            ? `Create or reuse R2 bucket "${bucket}"`
            : `Verify R2 bucket "${bucket}" exists`,
        detail: `Access: ${settings.publicAccess}`,
      },
      {
        provider: 'cloudflare-r2',
        kind: 'update',
        title: 'Configure storage credentials as environment variables',
      },
    ];

    if (settings.publicAccess === 'public') {
      actions.push({
        provider: 'cloudflare-r2',
        kind: 'update',
        title: 'Enable the managed public URL for the bucket',
        detail: 'Requires a Cloudflare API token; otherwise a manual step is printed.',
      });
    }

    return actions;
  }

  async provision(context: DeploymentContext): Promise<void> {
    const settings = context.config.storage?.r2;
    if (!settings) return;

    const { client, credentials } = await r2Client();
    const bucket = this.resolveBucketName(context.config);

    const check = await checkBucket(client, bucket);

    if (check.exists && check.accessible) {
      logger.success(`Bucket ready: ${bucket} (reusing existing)`);
    } else if (check.exists && !check.accessible) {
      throw new VibeError(`R2 bucket "${bucket}" exists but is not accessible`, {
        provider: 'cloudflare-r2',
        reason: check.error ?? 'The stored credentials were denied access.',
        fix: [
          'Check that the R2 API token covers this bucket.',
          `Or set storage.r2.bucket in vibe.config.ts to a bucket you own.`,
        ],
        changesMade: false,
      });
    } else if (!settings.createIfMissing) {
      throw new VibeError(`R2 bucket "${bucket}" does not exist`, {
        provider: 'cloudflare-r2',
        reason: 'storage.r2.createIfMissing is false, so it was not created.',
        fix: [
          'Create the bucket in the Cloudflare dashboard.',
          'Or set storage.r2.createIfMissing to true in vibe.config.ts.',
        ],
        changesMade: false,
      });
    } else {
      await ui.withSpinner(`Creating R2 bucket "${bucket}"`, async () => createBucket(client, bucket));
      logger.success(`Bucket ready: ${bucket}`);

      await context.saveState((state) => {
        state.r2 = { ...state.r2, createdByVibeDeploy: true };
      });
    }

    let publicUrl = settings.publicUrl ?? credentials.publicUrlBase;

    if (settings.publicAccess === 'public' && !publicUrl) {
      const managed = await enableManagedPublicUrl(credentials, bucket).catch(() => null);
      if (managed) {
        publicUrl = managed;
        logger.success(`Public URL enabled: ${managed}`);
      } else {
        logger.warn('Could not enable the managed public URL automatically.');
        logger.print('  Manual step: Cloudflare dashboard > R2 > ' + bucket + ' > Settings > Public access');
        logger.print('  Then set storage.r2.publicUrl in vibe.config.ts.');
      }
    }

    await context.saveState((state) => {
      state.r2 = {
        ...state.r2,
        bucket,
        accountId: credentials.accountId,
        publicUrl,
      };
    });

    logger.success('Storage credentials configured');
  }

  async configureEnvironment(context: DeploymentContext): Promise<EnvVarSpec[]> {
    const settings = context.config.storage?.r2;
    if (!settings) return [];

    const credentials = await getCredentials('cloudflare-r2');
    if (!credentials) return [];

    const bucket = context.state.r2?.bucket ?? this.resolveBucketName(context.config);
    const publicUrl = context.state.r2?.publicUrl ?? settings.publicUrl;

    const specs: EnvVarSpec[] = [
      {
        key: 'R2_ENDPOINT',
        value: r2Endpoint(credentials.accountId),
        targets: ['production', 'preview', 'development'],
        sensitive: false,
        source: 'cloudflare-r2',
        description: 'S3-compatible endpoint for this Cloudflare account.',
      },
      {
        key: 'R2_ACCESS_KEY_ID',
        value: credentials.accessKeyId,
        targets: ['production', 'preview', 'development'],
        sensitive: true,
        source: 'cloudflare-r2',
        description: 'R2 access key id. Server-side only.',
      },
      {
        key: 'R2_SECRET_ACCESS_KEY',
        value: credentials.secretAccessKey,
        targets: ['production', 'preview', 'development'],
        sensitive: true,
        source: 'cloudflare-r2',
        description: 'R2 secret access key. Server-side only.',
      },
      {
        key: 'R2_BUCKET_NAME',
        value: bucket,
        targets: ['production', 'preview', 'development'],
        sensitive: false,
        source: 'cloudflare-r2',
        description: 'Bucket that stores uploaded files.',
      },
    ];

    if (publicUrl) {
      specs.push({
        key: 'R2_PUBLIC_URL',
        value: publicUrl,
        targets: ['production', 'preview', 'development'],
        sensitive: false,
        source: 'cloudflare-r2',
        description: 'Public base URL for objects in the bucket.',
      });
    }

    return specs;
  }
}

export const cloudflareR2Provider = new CloudflareR2Provider();
