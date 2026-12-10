# Environment Variable Reference

Two kinds: variables vibe-deploy **gives your app** on its host (Vercel,
Render), and variables **vibe-deploy reads itself**.

`vibe-deploy env list [--app web|backend]` shows what one app will get, with
secret values masked.

## Given to your app

**App** is where the value goes. "Default" means the website, or the backend
when there is no website (`deployment.provider: "none"`). Vercel receives every
variable for development, preview and production; Render receives those for the
target being deployed.

| Variable | From | Sensitive | App | Set when |
| --- | --- | --- | --- | --- |
| `DATABASE_URL` | Neon, pooled (direct if `pooled: false`); [which branch](#which-database-each-target-gets); the backend's copy in `database.neon.urlScheme` ([Python backends](PROVIDERS.md#python-backends-sqlalchemy)) | yes | `database.neon.app` (default web) | Neon enabled |
| `DATABASE_URL_UNPOOLED` | Neon, direct - for migrations | yes | same | `pooled` is true (the default) |
| `DIRECT_URL` (Prisma) | the direct URL above, under the name a Prisma schema's `directUrl = env("DIRECT_URL")` reads: `init` sets `database.neon.variables.direct` to it ([Prisma ORM](PROVIDERS.md#prisma-orm)) | yes | same | as `DATABASE_URL_UNPOOLED`, which it replaces |
| `STRIPE_SECRET_KEY` | Stripe, the project's environment | yes | `payments.stripe.app` (default) | Stripe enabled |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook endpoint | yes | same | webhook enabled and its signing secret is on this machine |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | Stripe | no | same, plus the website when that is `"backend"` | a publishable key was stored at setup |
| `R2_ENDPOINT`, `R2_BUCKET_NAME` | Cloudflare R2 | no | `storage.r2.app` (default) | R2 enabled |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Cloudflare R2 | yes | same | R2 enabled |
| `R2_PUBLIC_URL` | `storage.r2.publicUrl` or the managed `r2.dev` URL | no | same | a public URL is known |
| `RESEND_API_KEY` | Resend | yes | `email.resend.app` (default) | Resend enabled |
| `RESEND_FROM_EMAIL` | `email.resend.fromEmail`, else the setup default | no | same | Resend enabled |
| `NEXT_PUBLIC_APP_URL` | the Vercel production URL | no | default | Vercel enabled and the URL is known |
| your `secrets` | `vibe-deploy secrets set KEY` (OS keychain) | yes | `secrets[].app` (default web) | value stored (a missing required one stops the deploy) |
| your `env.public` / `env.backend` | `vibe.config.ts`; `{{web.url}}` / `{{backend.url}}` filled in ([connecting the apps](#connecting-the-website-and-the-backend)) | no | web / backend | declared |

The `app` settings take `"web"`, `"backend"` or `"both"`; naming an app the
project does not have is a config error. The Neon names are configurable:
`database.neon.variables.pooled` / `.direct`.
`NEXT_PUBLIC_APP_URL` and the Stripe publishable key always use the
`NEXT_PUBLIC_` prefix, whatever the framework.

### Connecting the website and the backend

`env.public` and `env.backend` values may contain `{{web.url}}` (the
website's production address) and `{{backend.url}}` (the Render service's
address), without a trailing slash, anywhere in the value. The backend is
created and its environment pushed before the website's, so the website's
build already has the backend's address. Render has one environment, so a
preview deploy's backend still gets the production `{{web.url}}`.

When a project has both a website and a backend, `init` writes:

| The code reads | Written |
| --- | --- |
| a public variable for the API address: `<prefix>` + a name with `API`, `BACKEND` or `SERVER`, ending in `URL`, `URI`, `ORIGIN`, `HOST`, `ENDPOINT`, `BASE` or `ROOT` (`VITE_API_BASE_URL`, `NEXT_PUBLIC_API_URL`...; not `..._DEV_...`, `..._KEY`) | `env.public.<NAME>: "{{backend.url}}"` |
| a backend setting for allowed origins: `CORS_ORIGINS`, `CORS_ORIGIN`, `CORS_ALLOW(ED)_ORIGINS`, `BACKEND_CORS_ORIGINS`, `ALLOWED_ORIGINS`, `FRONTEND_URL`, `WEB_URL`, `CLIENT_URL` (and `_ORIGIN`) - from `.env.example`, `os.environ` or a pydantic-settings field, any case | `env.backend.<NAME>: "{{web.url}}"` |
| the same, as a pydantic-settings field typed `list[...]`, `set[...]`, `tuple[...]` (decoded as JSON before validators run) | `env.backend.<NAME>: '["{{web.url}}"]'` |

These are not reported as settings you must provide, nor are Vite's
built-ins (`DEV`, `PROD`, `MODE`, `BASE_URL`, `SSR`), `NODE_ENV`, names with
a `DEV` word, or variables only tests set. A configuration missing them gets
a `deploy --dry-run` warning with the line to add.

### Which database each target gets

| Target | Neon branch in `DATABASE_URL` / `DATABASE_URL_UNPOOLED` |
| --- | --- |
| production (Vercel) | `database.neon.branch` (default `main`) |
| preview (Vercel), development (`env pull`) | `database.neon.previewBranch` (default `preview`) |
| Render backend (one environment) | production's |

With `previewBranch: false`, every target gets production's. Otherwise Vercel
holds each of these variables twice: one for production, one for preview and
development. See [PROVIDERS.md](PROVIDERS.md#neon-postgresql).

### Growth (only when configured, website only)

`<prefix>` is the framework's public prefix: `NEXT_PUBLIC_` (Next.js, and the
fallback), `VITE_` (Vite, Remix, React Router 7), `REACT_APP_` (Create React
App), `PUBLIC_` (Astro, SvelteKit), `NUXT_PUBLIC_` (Nuxt). For the three analytics providers, a name your code already reads for
that provider is used instead of the default name.

| Variable | From |
| --- | --- |
| `<prefix>POSTHOG_KEY`, `<prefix>POSTHOG_HOST` | `marketing.analytics.posthog.projectKey` / `.host` |
| `<prefix>GA_MEASUREMENT_ID` | `marketing.analytics.ga4.measurementId` |
| `<prefix>CLARITY_PROJECT_ID` | `marketing.analytics.clarity.projectId` |
| `<prefix>SITE_URL` | `marketing.siteUrl` |

All are non-sensitive. Nothing is added for a project without a website.

## Secrets never get a public prefix

Variables with these prefixes are built into the JavaScript every visitor
downloads: `NEXT_PUBLIC_`, `NUXT_PUBLIC_`, `PUBLIC_`, `VITE_`, `VUE_APP_`,
`REACT_APP_`, `GATSBY_`, `EXPO_PUBLIC_`, `NG_APP_`, `STORYBOOK_`,
`SANITY_STUDIO_`, `REDWOOD_ENV_`. Before anything is pushed, each app's
variables are checked and the deploy stops on:

- a sensitive variable with one of those prefixes;
- a variable with one of those prefixes whose name looks secret (contains
  `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `PRIVATE`, `SERVICE_ROLE`,
  `ACCESS_KEY`, `API_KEY`, `APIKEY`, `CREDENTIAL`, `DATABASE_URL` or
  `CONNECTION_STRING`), unless the name contains `PUBLISHABLE`;
- a variable with one of those prefixes whose value looks like a credential:
  any shape the [privacy scan](SECURITY.md#the-privacy-gate) knows (except
  Google `AIza` browser keys, which are public by design), or a Supabase
  `service_role` JWT;
- a name that is not letters, digits and underscores;
- a name listed in `env.required` that no provider, secret or setting supplies.

There is no flag to turn this off. `env.public` and `env.backend` in
`vibe.config.ts` get the same name and value checks when the config loads -
see [SECURITY.md](SECURITY.md#configuration-files-cannot-hold-secrets).

## Read by vibe-deploy

| Variable | Effect |
| --- | --- |
| `VIBE_DEPLOY_MODE` | `advanced` or `beginner` for this run (a `--advanced` / `--beginner` flag wins) |
| `VIBE_DEPLOY_HOME` | Global directory (default `~/.vibe-deploy`): settings, credential index, encrypted-file store |
| `VIBE_DEPLOY_CREDENTIAL_BACKEND` | `encrypted-file` forces the encrypted-file store; `memory` keeps nothing (tests) |
| `VIBE_DEPLOY_CREDENTIALS` | Set: credentials are read, read-only, from this JSON bundle instead of the OS store. The workflow `vibe-deploy ci` writes sets it from the Actions secret of the same name - see [SETUP.md](SETUP.md#deploying-from-github-actions) |
| `VIBE_DEPLOY_PASSPHRASE` | Passphrase for the encrypted-file store - see [SECURITY.md](SECURITY.md#the-encrypted-file-fallback) |
| `VIBE_DEPLOY_NON_INTERACTIVE` | `1`: never prompt |
| `VIBE_DEPLOY_NO_BROWSER` | `1`: never open a browser |
| `VIBE_DEPLOY_DEBUG` | `1`: full error details and stack traces |
| `CI` | `true`: never prompt, never open a browser |
| `VERCEL_CONFIG_DIR` | Extra place to look for the Vercel CLI's `auth.json` |
| `VIBE_DEPLOY_START_COMMAND` | Backend start command, when `init` cannot detect one |

### Answers to setup prompts

A prompt with a variable below takes the variable's value whenever it is set,
interactive or not, and skips the question.

| Variable | Prompt |
| --- | --- |
| `GITHUB_TOKEN` | GitHub Personal Access Token |
| `VERCEL_TOKEN` | Vercel API token |
| `NEON_API_KEY` | Neon API key |
| `RENDER_API_KEY` | Render API key |
| `STRIPE_TEST_SECRET_KEY`, `STRIPE_TEST_PUBLISHABLE_KEY` | Stripe test keys |
| `STRIPE_LIVE_SECRET_KEY`, `STRIPE_LIVE_PUBLISHABLE_KEY` | Stripe live keys |
| `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Cloudflare R2 |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token (optional) |
| `RESEND_API_KEY`, `RESEND_FROM_EMAIL` | Resend |
| the secret's own name | `vibe-deploy secrets set KEY`, and missing secrets during a guided deploy |

Without a TTY, the non-secret choices take their defaults: the auth method is
the token/key option, except GitHub, which uses the `gh` CLI when it is
installed (then `GITHUB_TOKEN` is not read); Stripe configures test mode only.
See [SETUP.md](SETUP.md#non-interactive-setup-ci).
