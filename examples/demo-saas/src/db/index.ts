/**
 * Database client.
 *
 * DATABASE_URL is provisioned by `vibe-deploy deploy` and points at Neon's
 * pooled (PgBouncer) endpoint - the right choice for serverless functions,
 * which would otherwise exhaust Postgres connections under load.
 *
 * Migrations use DATABASE_URL_UNPOOLED instead; see drizzle.config.ts.
 */
import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import * as schema from './schema';

function connectionString(): string {
  const url = process.env.DATABASE_URL;

  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. Run `vibe-deploy deploy` to provision Neon, ' +
        'or `vibe-deploy env pull` to fetch a local copy for development.',
    );
  }

  return url;
}

/** Lazily created so importing this module never fails at build time. */
let client: ReturnType<typeof drizzle<typeof schema>> | null = null;

export function getDb() {
  if (!client) {
    client = drizzle(neon(connectionString()), { schema });
  }
  return client;
}

export { schema };
export * from './schema';
