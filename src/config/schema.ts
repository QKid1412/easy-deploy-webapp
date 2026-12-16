/**
 * `vibe.config.ts` schema.
 *
 * The project config describes WHAT a project uses. It never contains
 * credentials - those live in the OS keychain, per machine. The schema rejects
 * secret-looking keys and values in env.public / env.backend so a bad
 * copy/paste is caught before it can be committed.
 */
import { z } from 'zod';
import { looksSecret, secretValueKind } from '../environment/manifest.js';

export const DATABASE_PROVIDERS = ['neon', 'none'] as const;
export const ORM_PROVIDERS = ['drizzle', 'prisma', 'none'] as const;
export const PAYMENT_PROVIDERS = ['stripe', 'none'] as const;
export const STORAGE_PROVIDERS = ['r2', 'none'] as const;
export const EMAIL_PROVIDERS = ['resend', 'none'] as const;
/** Web hosting. 'none' = the app has no separate website (e.g. one backend container). */
export const DEPLOYMENT_PROVIDERS = ['vercel', 'none'] as const;
export const BACKEND_PROVIDERS = ['render'] as const;
export const RENDER_RUNTIMES = ['python', 'node', 'docker'] as const;
export const RENDER_REGIONS = ['oregon', 'ohio', 'virginia', 'frankfurt', 'singapore'] as const;

/** Which deployed app receives a value: the website, the backend service, or both. */
export const APP_TARGETS = ['web', 'backend', 'both'] as const;
export type AppTarget = (typeof APP_TARGETS)[number];

/** A GitHub repository named as "owner/repo". */
const REPOSITORY_FULL_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;

/** Environment variable names: upper-case letters, digits and underscores. */
const ENV_KEY = z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'Use UPPER_SNAKE_CASE names, e.g. CLERK_SECRET_KEY');

/** Values that look like a live credential regardless of their key name. */
const SECRET_VALUE_PATTERN =
  /^(sk_(live|test)_|rk_(live|test)_|whsec_|re_[A-Za-z0-9]{16,}|gh[pousr]_|github_pat_)|:\/\/[^\s:@/]+:[^\s@/]+@/;

const publicEnvSchema = z
  .record(z.string(), z.string())
  .refine(
    // The same name rule a deploy applies to public variables.
    (record) => Object.keys(record).every((key) => !looksSecret(key)),
    {
      message:
        'env.public must not contain secret-looking keys (SECRET/TOKEN/PASSWORD/API_KEY/DATABASE_URL). Secrets belong in the credential store, not in vibe.config.ts.',
    },
  )
  .refine(
    (record) => Object.values(record).every((value) => !SECRET_VALUE_PATTERN.test(value) && !secretValueKind(value)),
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

/**
 * A secret the project needs that no integrated provider can supply (an auth
 * provider's secret key, an AI API key, an admin password...). Only the NAME
 * lives here; the value is entered once with `vibe-deploy secrets set` and kept
 * in the OS keychain, per project.
 */
export const projectSecretSchema = z.object({
  key: ENV_KEY,
  /** Where the value is injected. */
  app: z.enum(APP_TARGETS).default('web'),
  /** Shown when asking for the value. */
  description: z.string().optional(),
  /** Where to get the value, shown when asking for it. */
  url: z.string().url().optional(),
  /** Optional secrets may be left unset; required ones block the deploy. */
  optional: z.boolean().default(false),
});

export const renderServiceSchema = z
  .object({
    /** Render service name; defaults to "<projectName>-api" (or the project name with no website). */
    serviceName: z.string().min(1).max(100).optional(),
    /** Subdirectory of the repository holding the backend, e.g. "api". Empty = repo root. */
    rootDirectory: z.string().default(''),
    runtime: z.enum(RENDER_RUNTIMES),
    /** Native runtimes (python/node). */
    buildCommand: z.string().optional(),
    startCommand: z.string().optional(),
    /** Docker runtime. Paths are relative to rootDirectory. */
    dockerfilePath: z.string().optional(),
    dockerContext: z.string().optional(),
    /** Overrides the image's CMD, e.g. to listen on Render's $PORT. */
    dockerCommand: z.string().optional(),
    /** Runs before each release, e.g. database migrations. */
    preDeployCommand: z.string().optional(),
    /**
     * Path Render probes before routing traffic to a new deploy (any 2xx/3xx
     * passes). Left out, Render only checks that the port accepts connections.
     */
    healthCheckPath: z.string().startsWith('/').optional(),
    /**
     * Render plan for a NEW service ("free", "starter", ...). Left out: "free"
     * (charges nothing, sleeps when idle), or "starter" when the service uses
     * a disk or preDeployCommand, which only paid plans have.
     */
    plan: z.string().optional(),
    region: z.enum(RENDER_REGIONS).default('oregon'),
    numInstances: z.number().int().min(1).default(1),
    /** Persistent disk (paid plans). Data outside it is lost on every deploy. */
    disk: z
      .object({
        name: z.string().min(1).default('data'),
        mountPath: z.string().startsWith('/'),
        sizeGB: z.number().int().min(1).default(1),
      })
      .optional(),
    /** Let Render also deploy on every push. Off by default: vibe-deploy deploys explicitly. */
    autoDeploy: z.boolean().default(false),
  })
  .superRefine((value, ctx) => {
    if (value.runtime !== 'docker' && (!value.buildCommand || !value.startCommand)) {
      ctx.addIssue({
        code: 'custom',
        message: `buildCommand and startCommand are required for the "${value.runtime}" runtime`,
        path: [value.buildCommand ? 'startCommand' : 'buildCommand'],
      });
    }
  })
  .transform((value) => ({
    ...value,
    plan: value.plan ?? (value.disk || value.preDeployCommand ? 'starter' : 'free'),
  }));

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
      /**
       * Vercel Web Analytics (visitors and page views). On by default: the
       * deploy turns it on for the project, and the final check offers to add
       * the `@vercel/analytics` component the app needs to report visits.
       */
      analytics: z.boolean().default(true),
      /**
       * Vercel deploys every push through its GitHub app: the production
       * branch to production, other branches as previews. Each deploy links
       * the repository when on and unlinks it when off. Left out: on whenever
       * a GitHub repository is known, which is what earlier versions did.
       */
      autoDeploy: z.boolean().optional(),
      /** The branch that is production. Left out: github.defaultBranch, else "main". */
      productionBranch: z.string().trim().min(1).optional(),
    })
    .prefault({ provider: 'vercel', domains: [], analytics: true }),

  services: z
    .object({
      github: z.boolean().default(true),
      database: z.enum(DATABASE_PROVIDERS).default('none'),
      orm: z.enum(ORM_PROVIDERS).default('none'),
      payments: z.enum(PAYMENT_PROVIDERS).default('none'),
      storage: z.enum(STORAGE_PROVIDERS).default('none'),
      email: z.enum(EMAIL_PROVIDERS).default('none'),
    })
    .prefault({
      github: true,
      database: 'none',
      orm: 'none',
      payments: 'none',
      storage: 'none',
      email: 'none',
    }),

  /**
   * A backend service hosted separately from the website (an API, a worker
   * with a database, a whole app in one container). Hosted on Render.
   */
  backend: z
    .object({
      provider: z.enum(BACKEND_PROVIDERS).default('render'),
      render: renderServiceSchema,
    })
    .optional(),

  /** Secrets entered once per machine and kept in the OS keychain (names only here). */
  secrets: z.array(projectSecretSchema).default([]),

  github: z
    .object({
      /** 'owner/repo'. Left empty, the repo is derived from projectName. */
      repository: z.string().optional(),
      visibility: z.enum(['private', 'public']).default('private'),
      /** When false, deploy fails instead of creating a repository. */
      createIfMissing: z.boolean().default(true),
      /** Branch for `git init`, and the production branch unless deployment.productionBranch names another. */
      defaultBranch: z.string().default('main'),
      /**
       * false: vibe-deploy never commits or pushes. The repository named in
       * `repository` ("owner/repo", must exist) is only looked up, so Vercel
       * can be linked to it and Render can build from it.
       */
      push: z.boolean().default(true),
    })
    .superRefine((value, ctx) => {
      if (value.push === false && !REPOSITORY_FULL_NAME.test(value.repository ?? '')) {
        ctx.addIssue({
          code: 'custom',
          path: ['repository'],
          message: 'With push: false, name the repository as "owner/repo": vibe-deploy only looks it up, it never creates one.',
        });
      }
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
          /**
           * Branch the website's preview and development settings use, created
           * from the production branch. `false` gives every target production.
           */
          previewBranch: z.union([z.literal(false), z.string().trim().min(1)]).default('preview'),
          databaseName: z.string().default('neondb'),
          /** Use the pooled (PgBouncer) connection string. */
          pooled: z.boolean().default(true),
          /** Which app connects to the database. A separate API usually does; the website then needs no URL. */
          app: z.enum(APP_TARGETS).default('web'),
          /**
           * Scheme for the backend's connection strings, e.g. "postgresql+psycopg"
           * (SQLAlchemy picks its driver from it). "postgresql+asyncpg" also turns
           * sslmode into ssl=require and drops channel_binding, which asyncpg
           * rejects. The website always gets "postgresql://".
           */
          urlScheme: z
            .string()
            .regex(/^postgres(?:ql)?(?:\+[a-z0-9_]+)?$/, 'Use a scheme like "postgresql+psycopg" (no "://")')
            .optional(),
          /** Variable names the app reads. */
          variables: z
            .object({
              pooled: ENV_KEY.default('DATABASE_URL'),
              direct: ENV_KEY.default('DATABASE_URL_UNPOOLED'),
            })
            .prefault({ pooled: 'DATABASE_URL', direct: 'DATABASE_URL_UNPOOLED' }),
        })
        .prefault({
          region: 'aws-us-east-2',
          branch: 'main',
          previewBranch: 'preview',
          databaseName: 'neondb',
          pooled: true,
          app: 'web',
          variables: { pooled: 'DATABASE_URL', direct: 'DATABASE_URL_UNPOOLED' },
        }),
    })
    .optional(),

  payments: z
    .object({
      stripe: z
        .object({
          environment: z.enum(['test', 'live']).default('test'),
          /** Which app gets the Stripe keys. Default: the website (the backend when there is none). */
          app: z.enum(APP_TARGETS).optional(),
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
            // Parsed through the object above, so its defaults (including the
            // six events) apply when the block is left out.
            .prefault({}),
        })
        .prefault({ environment: 'test', createProducts: false, products: [] }),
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
          /** Which app gets the R2 keys. Default: the website (the backend when there is none). */
          app: z.enum(APP_TARGETS).optional(),
        })
        .prefault({ publicAccess: 'private', createIfMissing: true }),
    })
    .optional(),

  email: z
    .object({
      resend: z
        .object({
          fromEmail: z.string().optional(),
          /**
           * Sending domain, e.g. "mail.example.com". Each deploy adds it to
           * Resend if missing and checks verification; the DNS records it
           * prints must be added at your domain provider.
           */
          domain: z.string().optional(),
          /** Which app gets the Resend key. Default: the website (the backend when there is none). */
          app: z.enum(APP_TARGETS).optional(),
        })
        .prefault({}),
    })
    .optional(),

  migrations: z
    .object({
      enabled: z.boolean().default(true),
      /**
       * Drizzle: path to drizzle.config.ts. Prisma: path to the schema file or
       * folder. Relative to the project root; detected when left out.
       */
      configPath: z.string().optional(),
      /** Directory holding the SQL migrations. Detected when left out (Drizzle: "drizzle"). */
      directory: z.string().optional(),
      /** Drizzle only: generate migrations from the schema before applying them. */
      generate: z.boolean().default(true),
      /**
       * Destructive statements always require an explicit confirmation.
       * This flag can never be true - it exists so the type is honest about
       * the default.
       */
      allowDestructive: z.literal(false).default(false),
      /**
       * Neon only: copy the database to a backup branch
       * ("vibe-backup-<UTC time>", no compute) right before pending
       * migrations are applied. If the copy fails, nothing is migrated.
       */
      backup: z.boolean().default(true),
      /** Backups kept per database (production, preview); older ones vibe-deploy made are deleted. */
      keepBackups: z.number().int().min(1).max(10).default(2),
    })
    .optional(),

  env: z
    .object({
      /**
       * Non-secret values for the website, e.g. feature flags. May reference
       * {{web.url}} and {{backend.url}}, filled in during the deploy.
       */
      public: publicEnvSchema.prefault({}),
      /** Non-secret values for the backend service. Same rules and placeholders. */
      backend: publicEnvSchema.prefault({}),
      /**
       * Variable names that must be set for the website or the backend (by a
       * provider, a secret, or env.public / env.backend). A missing one stops the deploy.
       */
      required: z.array(z.string()).default([]),
    })
    .optional(),

  /** The privacy check that runs before every push. */
  privacy: z
    .object({
      /** Repo-relative globs to skip, for harmless look-alikes such as fake keys in tests. */
      allow: z.array(z.string()).default([]),
    })
    .prefault({ allow: [] }),

  /**
   * Growth integrations. Every value here is public by design - it ships in
   * the browser bundle - so this block is safe to commit. Real secrets (e.g.
   * a GA4 Measurement Protocol API secret) belong in `secrets`.
   */
  marketing: z
    .object({
      /** Canonical production address, e.g. your custom domain. Defaults to the deployed URL. */
      siteUrl: z.string().url().optional(),
      analytics: z
        .object({
          posthog: z
            .object({
              /** Project API key (Project settings), starts with "phc_". */
              projectKey: z.string().regex(/^phc_[A-Za-z0-9]{20,}$/, 'A PostHog project API key starts with "phc_"'),
              host: z.string().url().default('https://us.i.posthog.com'),
            })
            .optional(),
          ga4: z
            .object({
              /** Web stream Measurement ID, e.g. "G-ABC123XYZ9". */
              measurementId: z.string().regex(/^G-[A-Z0-9]{4,}$/, 'A GA4 Measurement ID looks like G-ABC123XYZ9'),
            })
            .optional(),
          clarity: z
            .object({
              /** Project ID from the Clarity setup page, e.g. "k2x9abcd1e". */
              projectId: z.string().regex(/^[a-z0-9]{6,}$/, 'A Clarity project ID is lower-case letters and digits'),
            })
            .optional(),
        })
        .prefault({}),
    })
    .optional(),

  /** Website health check path probed after deployment (the backend uses backend.render.healthCheckPath). */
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

/**
 * The project uses a GitHub repository: vibe-deploy pushes to it
 * (services.github), or only looks it up (github.push: false).
 */
export function usesGitHub(config: VibeConfig): boolean {
  return config.services.github || config.github?.push === false;
}

/** vibe-deploy commits and pushes to GitHub during a deploy. */
export function pushesToGitHub(config: VibeConfig): boolean {
  return config.services.github && config.github?.push !== false;
}

/** The branch that is production (Vercel, a new Render service, the CI workflow, the push guard). */
export function productionBranch(config: VibeConfig): string {
  return config.deployment.productionBranch ?? config.github?.defaultBranch ?? 'main';
}

/**
 * Vercel should deploy every push (deployment.autoDeploy): on unless set to
 * false, for a Vercel website with a GitHub repository.
 */
export function vercelAutoDeploy(config: VibeConfig): boolean {
  return config.deployment.provider === 'vercel' && usesGitHub(config) && config.deployment.autoDeploy !== false;
}

/** Migrations run on deploy: the ORM is Drizzle or Prisma and migrations are not switched off. */
export function runsMigrations(config: VibeConfig): boolean {
  return config.services.orm !== 'none' && config.migrations?.enabled !== false;
}

/** The Neon branch for preview and development settings, or null when switched off. */
export function neonPreviewBranch(config: VibeConfig): string | null {
  if (config.services.database !== 'neon') return null;
  const name = config.database?.neon.previewBranch ?? 'preview';
  return name === false ? null : name;
}

/**
 * True when a deploy to `target` migrates the preview branch instead of
 * production: a preview deploy whose website uses the database. A backend-only
 * database stays on production (Render has one environment).
 */
export function migratesPreviewBranch(config: VibeConfig, target: 'production' | 'preview'): boolean {
  return target === 'preview' && neonPreviewBranch(config) !== null && (config.database?.neon.app ?? 'web') !== 'backend';
}

/**
 * How many Neon backup branches to keep per database when migrations are
 * backed up first (migrations.backup), or null when they are not: backups are
 * off, migrations do not run, or the database is not Neon.
 */
export function migrationBackups(config: VibeConfig): { keep: number } | null {
  if (!runsMigrations(config) || config.services.database !== 'neon' || config.migrations?.backup === false) return null;
  return { keep: config.migrations?.keepBackups ?? 2 };
}

export function validateConsistency(config: VibeConfig): ConfigValidationIssue[] {
  const issues: ConfigValidationIssue[] = [];

  if (config.deployment.provider === 'none' && !config.backend) {
    issues.push({
      path: 'deployment.provider',
      message: 'Nothing to deploy: there is no website host and no backend. Set deployment.provider to "vercel" or add a backend block.',
    });
  }

  if (config.backend && !usesGitHub(config)) {
    issues.push({
      path: 'services.github',
      message: 'The backend is built from your GitHub repository, so GitHub must be enabled.',
    });
  }

  if (config.deployment.provider !== 'vercel' && config.deployment.autoDeploy !== undefined) {
    issues.push({ path: 'deployment.autoDeploy', message: 'There is no Vercel website, so there is nothing to auto-deploy. Remove it.' });
  }

  if (config.deployment.autoDeploy === true && !usesGitHub(config) && config.deployment.provider === 'vercel') {
    issues.push({
      path: 'deployment.autoDeploy',
      message:
        'Auto-deploy needs a GitHub repository. Set services.github to true, or name one with github: { repository: "owner/repo", push: false }.',
    });
  }

  const render = config.backend?.render;
  if (render?.plan === 'free' && render.disk) {
    issues.push({
      path: 'backend.render.disk',
      message: 'Free Render services cannot have a disk. Use plan "starter" or larger, or remove the disk.',
    });
  }
  if (render?.plan === 'free' && render.preDeployCommand) {
    issues.push({
      path: 'backend.render.preDeployCommand',
      message:
        'Render runs pre-deploy commands only on paid plans. Use plan "starter" or larger, or move the command to the end of buildCommand (e.g. "... && alembic upgrade head").',
    });
  }

  if (config.deployment.provider === 'none') {
    for (const secret of config.secrets) {
      if (secret.app === 'web') {
        issues.push({ path: `secrets.${secret.key}`, message: 'This secret targets the website, but there is no website host.' });
      }
    }
    if (config.services.database === 'neon' && (config.database?.neon.app ?? 'web') === 'web') {
      issues.push({ path: 'database.neon.app', message: 'There is no website host; set database.neon.app to "backend".' });
    }
    if (Object.keys(config.env?.public ?? {}).length > 0) {
      issues.push({ path: 'env.public', message: 'There is no website host; put these values in env.backend.' });
    }
  }

  if (!config.backend) {
    for (const secret of config.secrets) {
      if (secret.app === 'backend') {
        issues.push({ path: `secrets.${secret.key}`, message: 'This secret targets the backend, but no backend is configured.' });
      }
    }
    if (config.database?.neon.app === 'backend') {
      issues.push({ path: 'database.neon.app', message: 'database.neon.app is "backend" but no backend is configured.' });
    }
    if (Object.keys(config.env?.backend ?? {}).length > 0) {
      issues.push({ path: 'env.backend', message: 'env.backend is set but no backend is configured.' });
    }
  }

  for (const [path, target] of [
    ['payments.stripe.app', config.payments?.stripe.app],
    ['storage.r2.app', config.storage?.r2.app],
    ['email.resend.app', config.email?.resend.app],
  ] as const) {
    if ((target === 'backend' || target === 'both') && !config.backend) {
      issues.push({ path, message: `${path} is "${target}" but no backend is configured.` });
    }
    if ((target === 'web' || target === 'both') && config.deployment.provider === 'none') {
      issues.push({ path, message: `${path} is "${target}" but there is no website host.` });
    }
  }

  const seen = new Set<string>();
  for (const secret of config.secrets) {
    if (seen.has(secret.key)) issues.push({ path: `secrets.${secret.key}`, message: 'Declared twice.' });
    seen.add(secret.key);
  }

  for (const [where, record] of [['env.public', config.env?.public ?? {}], ['env.backend', config.env?.backend ?? {}]] as const) {
    for (const [key, value] of Object.entries(record)) {
      for (const match of value.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)) {
        if (match[1] !== 'web.url' && match[1] !== 'backend.url') {
          issues.push({ path: `${where}.${key}`, message: `Unknown placeholder {{${match[1]}}}. Use {{web.url}} or {{backend.url}}.` });
        }
        if (match[1] === 'web.url' && config.deployment.provider === 'none') {
          issues.push({ path: `${where}.${key}`, message: '{{web.url}} is used but there is no website host.' });
        }
        if (match[1] === 'backend.url' && !config.backend) {
          issues.push({ path: `${where}.${key}`, message: '{{backend.url}} is used but no backend is configured.' });
        }
      }
    }
  }

  if (config.services.orm !== 'none' && config.services.database === 'none') {
    issues.push({
      path: 'services.orm',
      message: `${config.services.orm === 'prisma' ? 'Prisma' : 'Drizzle'} is enabled but no database is selected. Set services.database to "neon".`,
    });
  }

  if (config.services.database === 'neon' && !config.database) {
    issues.push({
      path: 'database',
      message: 'services.database is "neon" but the database block is missing.',
    });
  }

  if (config.database?.neon.urlScheme && config.database.neon.app === 'web') {
    issues.push({
      path: 'database.neon.urlScheme',
      message: 'urlScheme only changes the backend\'s connection strings, but database.neon.app is "web". Set app to "backend" or "both", or remove urlScheme.',
    });
  }

  const previewBranch = neonPreviewBranch(config);
  if (previewBranch !== null && previewBranch ===(config.database?.neon.branch ?? 'main')) {
    issues.push({
      path: 'database.neon.previewBranch',
      message: `The preview branch must differ from the production branch ("${previewBranch}"). Pick another name, or set it to false.`,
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
