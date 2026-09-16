/**
 * Drizzle Kit configuration.
 *
 * Migrations connect through DATABASE_URL_UNPOOLED. Running DDL over Neon's
 * pooled (PgBouncer) endpoint is unreliable - PgBouncer's transaction pooling
 * does not preserve the session state some DDL needs. vibe-deploy provisions
 * both variables and passes the direct one to drizzle-kit.
 */
import type { Config } from 'drizzle-kit';

const url =
  process.env.DATABASE_URL_UNPOOLED ??
  process.env.DATABASE_URL ??
  '';

export default {
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: { url },
  strict: true,
  verbose: true,
} satisfies Config;
