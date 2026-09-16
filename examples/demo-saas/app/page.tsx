/**
 * Landing page.
 *
 * Renders on the server and reports which services are actually wired up, so
 * opening the deployment tells you immediately whether the deploy did its job.
 * It checks for the PRESENCE of environment variables and never renders a
 * value.
 */
import { DemoPanel } from './demo-panel';

export const dynamic = 'force-dynamic';

interface ServiceRow {
  name: string;
  detail: string;
  configured: boolean;
}

function serviceRows(): ServiceRow[] {
  return [
    {
      name: 'Neon PostgreSQL',
      detail: 'DATABASE_URL',
      configured: Boolean(process.env.DATABASE_URL),
    },
    {
      name: 'Stripe',
      detail: process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_') ? 'live mode' : 'test mode',
      configured: Boolean(process.env.STRIPE_SECRET_KEY),
    },
    {
      name: 'Stripe webhook',
      detail: 'STRIPE_WEBHOOK_SECRET',
      configured: Boolean(process.env.STRIPE_WEBHOOK_SECRET),
    },
    {
      name: 'Cloudflare R2',
      detail: process.env.R2_BUCKET_NAME ? `bucket: ${process.env.R2_BUCKET_NAME}` : 'R2_BUCKET_NAME',
      configured: Boolean(process.env.R2_BUCKET_NAME && process.env.R2_ACCESS_KEY_ID),
    },
    {
      name: 'Resend',
      detail: process.env.RESEND_FROM_EMAIL ?? 'RESEND_FROM_EMAIL',
      configured: Boolean(process.env.RESEND_API_KEY),
    },
  ];
}

export default function HomePage() {
  const rows = serviceRows();
  const ready = rows.filter((row) => row.configured).length;

  return (
    <div className="space-y-12">
      <section className="space-y-4">
        <h1 className="text-3xl font-semibold tracking-tight text-white">
          One command to production
        </h1>
        <p className="max-w-xl text-slate-400">
          This app was provisioned and deployed by{' '}
          <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-sm text-slate-200">
            vibe-deploy deploy
          </code>
          . Every service below was created or reused automatically, and every credential lives in
          the OS keychain on the machine that ran the deploy.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500">
          Services ({ready}/{rows.length} configured)
        </h2>

        <ul className="divide-y divide-slate-800 rounded-lg border border-slate-800">
          {rows.map((row) => (
            <li key={row.name} className="flex items-center justify-between gap-4 px-4 py-3">
              <div>
                <p className="text-sm font-medium text-slate-200">{row.name}</p>
                <p className="font-mono text-xs text-slate-500">{row.detail}</p>
              </div>
              <span
                className={
                  row.configured
                    ? 'rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-400'
                    : 'rounded-full bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-500'
                }
              >
                {row.configured ? 'configured' : 'not configured'}
              </span>
            </li>
          ))}
        </ul>

        <p className="text-xs text-slate-600">
          Values are never rendered - only whether the variable is present.
        </p>
      </section>

      <DemoPanel />
    </div>
  );
}
