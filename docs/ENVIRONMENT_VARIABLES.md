# Environment Variable Reference

Two kinds: variables Vibe Deploy **gives your app** on the host (Vercel,
Render), and variables that **change how Vibe Deploy itself runs**.

`vibe-deploy env list [--app web|backend]` shows exactly what one app will
get, with secret values masked.

## Given to your app

| Variable | From | Sensitive | App |
| --- | --- | --- | --- |
| `DATABASE_URL` | Neon (pooled) | yes | where the database is used |
| `DATABASE_URL_UNPOOLED` | Neon (direct, for migrations) | yes | same |
| `STRIPE_SECRET_KEY` | Stripe | yes | server |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook | yes | server |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | Stripe | no (public by design) | web |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Cloudflare R2 | yes | server |
| `R2_BUCKET_NAME`, `R2_ENDPOINT`, `R2_PUBLIC_URL` | Cloudflare R2 | no | server |
| `RESEND_API_KEY` | Resend | yes | server |
| `RESEND_FROM_EMAIL` | Resend / `email.resend.fromEmail` | no | server |
| `NEXT_PUBLIC_APP_URL` | The production address | no | web |
| Your `secrets` | `vibe-deploy secrets set KEY` (keychain) | yes | as configured |
| Your `env.public` / `env.backend` | `vibe.config.ts`, with `{{web.url}}` / `{{backend.url}}` filled in | no | web / backend |

### Growth (only when configured)

`<prefix>` is the framework's public prefix: `NEXT_PUBLIC_` (Next.js),
`VITE_` (Vite), `PUBLIC_` (Astro, SvelteKit), `NUXT_PUBLIC_` (Nuxt). A name
your code already reads for the same provider wins over these defaults.

| Variable | From | Sensitive | App |
| --- | --- | --- | --- |
| `<prefix>POSTHOG_KEY` | `marketing.analytics.posthog.projectKey` | no | web |
| `<prefix>POSTHOG_HOST` | `marketing.analytics.posthog.host` | no | web |
| `<prefix>GA_MEASUREMENT_ID` | `marketing.analytics.ga4.measurementId` | no | web |
| `<prefix>CLARITY_PROJECT_ID` | `marketing.analytics.clarity.projectId` | no | web |
| `<prefix>SITE_URL` | `marketing.siteUrl` | no | web |

Growth variables are never given to a backend, and nothing is added for a
project without a website.

### The one rule that stops a deploy

A secret with a public prefix (`NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`,
`REACT_APP_`, `GATSBY_`, `EXPO_PUBLIC_`) is an error: those values are built
into the JavaScript every visitor downloads. So is a public variable whose
name looks secret (`NEXT_PUBLIC_API_KEY`), except Stripe's `PUBLISHABLE` key.

## Read by Vibe Deploy

| Variable | Effect |
| --- | --- |
| `VIBE_DEPLOY_MODE` | `advanced` or `beginner` for this run |
| `VIBE_DEPLOY_HOME` | Where global settings and the encrypted-file store live |
| `VIBE_DEPLOY_CREDENTIAL_BACKEND` | Force a credential backend (e.g. the encrypted file in CI) |
| `VIBE_DEPLOY_PASSPHRASE` | Passphrase for the encrypted-file credential backend |
| `VIBE_DEPLOY_NON_INTERACTIVE` | `1`: never prompt or show menus |
| `VIBE_DEPLOY_NO_BROWSER` | `1`: never open a browser |
| `VIBE_DEPLOY_DEBUG` | `1`: full error details and stack traces |
| `CI` | `true`: non-interactive, no browser |

In a non-interactive `setup`, each question reads its answer from a named
variable instead (for example `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`).
See [SETUP.md](SETUP.md).
