# Demo SaaS

Reference application for `vibe-deploy`. It exercises the whole stack:

| Layer | Service | Where to look |
| --- | --- | --- |
| Hosting | Vercel | `vibe.config.ts` |
| Source control | GitHub | `vibe.config.ts` |
| Database | Neon PostgreSQL | `src/db/` |
| ORM / migrations | Drizzle | `drizzle.config.ts`, `src/db/schema.ts` |
| Payments | Stripe | `app/api/checkout/`, `app/api/stripe/webhook/` |
| Storage | Cloudflare R2 | `src/lib/storage.ts`, `app/api/uploads/` |
| Email | Resend | `src/lib/email.ts`, `app/api/email/` |
| Health check | - | `app/api/health/` |
| SEO | - | `app/layout.tsx`, `app/sitemap.ts`, `app/robots.ts` |

## Deploy it

From the repository root, once:

```bash
npm install
npm run build
npm link
vibe-deploy setup
```

Then:

```bash
cd examples/demo-saas
npm install
vibe-deploy deploy --dry-run
vibe-deploy deploy
```

`vibe.config.ts` is already written, so `vibe-deploy init` is optional here -
run it if you want to change which services the demo uses.

## Local development

```bash
npm install
vibe-deploy env pull     # writes .env.local from the provisioned services
npm run dev
```

`env pull` refuses to write unless `.env.local` is covered by `.gitignore`.

Without a deployment you can still run the app: every route degrades to a 503
with a message naming the missing variable, rather than crashing.

## What each example demonstrates

**Database** (`app/api/notes/route.ts`) - a typed Drizzle schema against Neon,
with parameterised queries and validation at the edge.

**Storage** (`app/api/uploads/route.ts`) - the file goes to R2, and only the
key, size and content type go to Postgres. Private objects are served through
15-minute signed URLs. Filenames are sanitised before use as object keys.

**Payments** (`app/api/checkout/route.ts`) - the secret key stays on the
server; the browser is redirected to Stripe's hosted Checkout page.

**Webhooks** (`app/api/stripe/webhook/route.ts`) - the signature is verified
against the raw request body, and fulfilment happens here rather than on the
success page, because a redirect can be faked and a signed webhook cannot.

**Email** (`app/api/email/route.ts`) - one fixed template to one recipient. An
endpoint that forwards arbitrary HTML to an arbitrary address is an open relay.

## Migrations

```bash
npm run db:generate   # write SQL from the schema
npm run db:migrate    # apply it
```

`vibe-deploy deploy` does both for you, and stops to ask before applying
anything that would drop a table or a column.

## Test cards

In Stripe test mode: `4242 4242 4242 4242`, any future expiry, any CVC.
