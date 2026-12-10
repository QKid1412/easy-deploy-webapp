# Demo SaaS

A Next.js reference app for `vibe-deploy` that uses every service:

| Layer | Service | Where to look |
| --- | --- | --- |
| Hosting, source control | Vercel, GitHub | `vibe.config.ts` |
| Database | Neon PostgreSQL | `src/db/` |
| ORM / migrations | Drizzle | `drizzle.config.ts`, `src/db/schema.ts`, `drizzle/` |
| Payments | Stripe | `app/api/checkout/`, `app/api/stripe/webhook/` |
| Storage | Cloudflare R2 | `src/lib/storage.ts`, `app/api/uploads/` |
| Email | Resend | `src/lib/email.ts`, `app/api/email/` |
| Health check | - | `app/api/health/` |
| SEO | - | `app/layout.tsx`, `app/sitemap.ts`, `app/robots.ts` |

## Deploy it

Install `vibe-deploy` first ([README](../../README.md#install)), then:

```bash
cd examples/demo-saas
npm install
vibe-deploy deploy --dry-run   # see the plan; changes nothing
vibe-deploy                    # guided deploy (connects accounts if needed)
```

`vibe.config.ts` is already written; run `vibe-deploy init` only to change
which services the demo uses.

## Local development

```bash
npm install
vibe-deploy env pull     # writes .env.local from the provisioned services
npm run dev
```

`env pull` refuses to write unless git ignores `.env.local` and does not
track it.

Without a deployment the app still runs: checkout, uploads and email answer
503 "… is not configured", and notes report that `DATABASE_URL` is not set,
instead of crashing.

## What each route demonstrates

| Route | Shows |
| --- | --- |
| `app/api/notes/route.ts` | A typed Drizzle schema against Neon, with input validation |
| `app/api/uploads/route.ts` | The file goes to R2; only its key, size and content type go to Postgres. Private files are served through 15-minute signed URLs; filenames are sanitised before use as object keys |
| `app/api/checkout/route.ts` | The secret key stays on the server; the browser is sent to Stripe's hosted Checkout |
| `app/api/stripe/webhook/route.ts` | The signature is verified against the raw body. This is where fulfilment belongs (the demo logs each event), because a success-page redirect can be faked and a signed webhook cannot |
| `app/api/email/route.ts` | One fixed template to one recipient - an endpoint that sends arbitrary HTML to arbitrary addresses is an open relay |

## Migrations

```bash
npm run db:generate   # write SQL from the schema
npm run db:migrate    # apply it
```

`vibe-deploy deploy` does both, and stops for a typed confirmation before
applying anything that drops, truncates or deletes data.

## Test cards

In Stripe test mode: `4242 4242 4242 4242`, any future expiry, any CVC.
