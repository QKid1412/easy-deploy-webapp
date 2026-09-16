/**
 * `vibe.config.ts` schema.
 *
 * The project config describes WHAT a project uses. It never contains
 * credentials - those live in the OS keychain, per machine. The schema below
 * actively rejects anything that looks like a secret so a bad copy/paste is
 * caught before it can be committed.
 */
import { z } from 'zod';

export const DATABASE_PROVIDERS = ['neon', 'none'] as const;
export const ORM_PROVIDERS = ['drizzle', 'none'] as const;
export const PAYMENT_PROVIDERS = ['stripe', 'none'] as const;
export const STORAGE_PROVIDERS = ['r2', 'none'] as const;
export const EMAIL_PROVIDERS = ['resend', 'none'] as const;
export const DEPLOYMENT_PROVIDERS = ['vercel'] as const;

/** Keys that must never appear in a committed config file. */
const SECRET_KEY_PATTERN =
  /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|API_KEY|APIKEY|CREDENTIAL|DATABASE_URL)/i;

/** Values that look like a live credential regardless of their key name. */
const SECRET_VALUE_PATTERN =
  /^(sk_(live|test)_|rk_(live|test)_|whsec_|re_[A-Za-z0-9]{16,}|gh[pousr]_|github_pat_)|:\/\/[^\s:@/]+:[^\s@/]+@/;

const publicEnvSchema = z
  .record(z.string())
  .refine(
    (record) => Object.keys(record).every((key) => !SECRET_KEY_PATTERN.test(key)),
    {
      message:
        'env.public must not contain secret-looking keys (SECRET/TOKEN/PASSWORD/API_KEY/DATABASE_URL). Secrets belong in the credential store, not in vibe.config.ts.',
    },
  )
  .refine(
    (record) => Object.values(record).every((value) => !SECRET_VALUE_PATTERN.test(value)),
    {
      message:
        'env.public contains a value that looks like a live credential. Remove it: vibe.config.ts is committed to git.',
    },
  );

export const stripePriceSchema = z.object({
  /** Amount in the currency's smallest unit (cents). */
  amount: z.number().int().nonnegative(),
  currency: z.string().length(3).default('usd'),
  /** Omit for a one-time price. */
  interval: z.enum(['day', 'week', 'month', 'year']).optional(),
  nickname: z.string().optional(),
});

export const stripeProductSchema = z.object({
  /** Stable key used for idempotent lookup via product metadata. */
  key: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  prices: z.array(stripePriceSchema).default([]),
});

export const vibeConfigSchema = z.object({
  /** Schema version, so future releases can migrate old files. */
  version: z.literal(1).default(1),

  projectName: z
    .string()
    .min(1, 'projectName is required')
    .max(100, 'projectName must be 100 characters or fewer'),

  deployment: z
    .object({
      provider: z.enum(DEPLOYMENT_PROVIDERS).default('vercel'),
      /** Detected framework preset, e.g. 'nextjs'. */
      framework: z.string().nullable().optional(),
      /** Subdirectory containing the app, relative to the repo root. */
      rootDirectory: z.string().optional(),
      buildCommand: z.string().nullable().optional(),
      installCommand: z.string().nullable().optional(),
      outputDirectory: z.string().nullable().optional(),
      /** Optional custom domains. The default *.vercel.app always works. */
      domains: z.array(z.string()).default([]),
    })
    .default({ provider: 'vercel', domains: [] }),

  services: z
    .object({
      github: z.boolean().default(true),
      database: z.enum(DATABASE_PROVIDERS).default('none'),
      orm: z.enum(ORM_PROVIDERS).default('none'),
      payments: z.enum(PAYMENT_PROVIDERS).default('none'),
      storage: z.enum(STORAGE_PROVIDERS).default('none'),
      email: z.enum(EMAIL_PROVIDERS).default('none'),
    })
    .default({
      github: true,
      database: 'none',
      orm: 'none',
      payments: 'none',
      storage: 'none',
      email: 'none',
    }),

  github: z
    .object({
      /** 'owner/repo'. Left empty, the repo is derived from projectName. */
      repository: z.string().optional(),
      visibility: z.enum(['private', 'public']).default('private'),
      /** When false, deploy fails instead of creating a repository. */
      createIfMissing: z.boolean().default(true),
      defaultBranch: z.string().default('main'),
    })
    .optional(),

  database: z
    .object({
      neon: z
        .object({
          /** Set after the first deploy so the project is reused, not recreated. */
          projectId: z.string().optional(),
          projectName: z.string().optional(),
          region: z.string().default('aws-us-east-2'),
          /** Neon branch to deploy against. */
          branch: z.string().default('main'),
          databaseName: z.string().default('neondb'),
          /** Use the pooled (PgBouncer) connection string. */
          pooled: z.boolean().default(true),
        })
        .default({ region: 'aws-us-east-2', branch: 'main', databaseName: 'neondb', pooled: true }),
    })
    .optional(),

  payments: z
    .object({
      stripe: z
        .object({
          environment: z.enum(['test', 'live']).default('test'),
          /** Create/reuse the products below during deploy. */
          createProducts: z.boolean().default(false),
          products: z.array(stripeProductSchema).default([]),
          webhook: z
            .object({
              enabled: z.boolean().default(true),
              /** Path appended to the deployment URL. */
              path: z.string().default('/api/stripe/webhook'),
              events: z
                .array(z.string())
                .default([
                  'checkout.session.completed',
                  'customer.subscription.created',
                  'customer.subscription.updated',
                  'customer.subscription.deleted',
                  'invoice.payment_succeeded',
                  'invoice.payment_failed',
                ]),
            })
            .default({ enabled: true, path: '/api/stripe/webhook', events: [] }),
        })
        .default({ environment: 'test', createProducts: false, products: [] }),
    })
    .optional(),

  storage: z
    .object({
      r2: z
        .object({
          bucket: z.string().optional(),
          publicAccess: z.enum(['private', 'public']).default('private'),
          /** Public base URL when the bucket is fronted by a custom domain. */
          publicUrl: z.string().optional(),
          createIfMissing: z.boolean().default(true),
        })
        .default({ publicAccess: 'private', createIfMissing: true }),
    })
    .optional(),

  email: z
    .object({
      resend: z
        .object({
          fromEmail: z.string().optional(),
          /** Domain to verify in Resend. Informational - never auto-verified. */
          domain: z.string().optional(),
        })
        .default({}),
    })
    .optional(),

  migrations: z
    .object({
      enabled: z.boolean().default(true),
      /** Path to drizzle.config.ts, relative to the project root. */
      configPath: z.string().optional(),
      /** Directory holding generated SQL migrations. */
      directory: z.string().default('drizzle'),
      /** Generate migrations from the schema before applying them. */
      generate: z.boolean().default(true),
      /**
       * Destructive statements always require an explicit confirmation.
       * This flag can never be set from config - it exists so the type is
       * honest about the default.
       */
      allowDestructive: z.literal(false).default(false),
    })
    .optional(),

  env: z
    .object({
      /** Non-secret values pushed to every environment, e.g. feature flags. */
      public: publicEnvSchema.default({}),
      /** Extra variables the project needs that vibe-deploy cannot derive. */
      required: z.array(z.string()).default([]),
    })
    .optional(),

  /** Health check path probed after deployment. */
  healthCheckPath: z.string().default('/api/health'),
});

export type VibeConfig = z.infer<typeof vibeConfigSchema>;
export type VibeConfigInput = z.input<typeof vibeConfigSchema>;
export type ServiceSelection = VibeConfig['services'];
export type StripeProduct = z.infer<typeof stripeProductSchema>;

/**
 * Identity helper giving editors full type-checking inside `vibe.config.ts`:
 *
 *   import { defineConfig } from 'vibe-deploy';
 *   export default defineConfig({ ... });
 */
export function defineConfig(config: VibeConfigInput): VibeConfigInput {
  return config;
}

export interface ConfigValidationIssue {
  path: string;
  message: string;
}

export interface ConfigParseResult {
  success: boolean;
  config?: VibeConfig;
  issues: ConfigValidationIssue[];
}

/** Validates an unknown value against the schema, collecting every issue. */
export function parseConfig(value: unknown): ConfigParseResult {
  const result = vibeConfigSchema.safeParse(value);
  if (result.success) {
    return { success: true, config: result.data, issues: [] };
  }

  return {
    success: false,
    issues: result.error.issues.map((issue) => ({
      path: issue.path.join('.') || '(root)',
      message: issue.message,
    })),
  };
}

/** Cross-field rules that the shape-level schema cannot express. */
export function validateConsistency(config: VibeConfig): ConfigValidationIssue[] {
  const issues: ConfigValidationIssue[] = [];

  if (config.services.orm === 'drizzle' && config.services.database === 'none') {
    issues.push({
      path: 'services.orm',
      message: 'Drizzle is enabled but no database is selected. Set services.database to "neon".',
    });
  }

  if (config.services.database === 'neon' && !config.database) {
    issues.push({
      path: 'database',
      message: 'services.database is "neon" but the database block is missing.',
    });
  }

  if (config.services.payments === 'stripe' && !config.payments) {
    issues.push({
      path: 'payments',
      message: 'services.payments is "stripe" but the payments block is missing.',
    });
  }

  if (config.services.storage === 'r2' && !config.storage) {
    issues.push({
      path: 'storage',
      message: 'services.storage is "r2" but the storage block is missing.',
    });
  }

  if (config.services.email === 'resend' && !config.email) {
    issues.push({
      path: 'email',
      message: 'services.email is "resend" but the email block is missing.',
    });
  }

  if (
    config.payments?.stripe.webhook.enabled &&
    !config.payments.stripe.webhook.path.startsWith('/')
  ) {
    issues.push({
      path: 'payments.stripe.webhook.path',
      message: 'Webhook path must start with "/".',
    });
  }

  return issues;
}
