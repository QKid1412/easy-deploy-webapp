/**
 * Health check.
 *
 * `vibe-deploy deploy` probes this path after every deployment, and
 * `vibe-deploy status` uses it to decide whether production is healthy.
 *
 * It reports which services are wired up WITHOUT revealing any value - the
 * response is public, so it must never leak a key, a bucket name or a host.
 */
import { NextResponse } from 'next/server';
import { getDb } from '@/db';
import { sql } from 'drizzle-orm';
import { isStorageConfigured } from '@/lib/storage';
import { isStripeConfigured, isTestMode } from '@/lib/stripe';
import { isEmailConfigured } from '@/lib/email';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface ServiceStatus {
  configured: boolean;
  healthy?: boolean;
  detail?: string;
}

async function checkDatabase(): Promise<ServiceStatus> {
  if (!process.env.DATABASE_URL) return { configured: false };

  try {
    await getDb().execute(sql`select 1`);
    return { configured: true, healthy: true };
  } catch {
    // The error text can contain the connection string - never return it.
    return { configured: true, healthy: false, detail: 'query failed' };
  }
}

export async function GET() {
  const startedAt = Date.now();
  const database = await checkDatabase();

  const services: Record<string, ServiceStatus> = {
    database,
    storage: { configured: isStorageConfigured() },
    payments: {
      configured: isStripeConfigured(),
      detail: isStripeConfigured() ? (isTestMode() ? 'test mode' : 'live mode') : undefined,
    },
    email: { configured: isEmailConfigured() },
  };

  const healthy = database.configured ? database.healthy === true : true;

  return NextResponse.json(
    {
      status: healthy ? 'ok' : 'degraded',
      version: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? 'local',
      environment: process.env.VERCEL_ENV ?? 'development',
      services,
      durationMs: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
    },
    {
      status: healthy ? 200 : 503,
      headers: { 'cache-control': 'no-store' },
    },
  );
}
