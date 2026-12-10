# Growth Engine

How the marketing features are built, what they deliberately do not do, and
the audit that shaped them. User-facing behaviour:
[MARKETING_READINESS.md](MARKETING_READINESS.md) and the area guides it links.

## Principles

1. **Deploying stays the core.** Growth features are optional and never fail
   a deploy.
2. **Detect, then let the user decide.** Detection only reports. Only what is
   configured is provisioned, and it shows in `deploy --dry-run` first.
3. **Check, don't refactor.** `--fix` creates missing files (plus one edit,
   for Vercel Analytics), each shown first and approved.
4. **No new infrastructure.** No hosted backend, no database, no telemetry.
   `vibe-deploy/analytics` and `vibe-deploy/seo` import nothing.

## Layout

```text
src/marketing/
  project-files.ts   one cached, bounded walk of the project (skips node_modules, dist, .git...)
  types.ts           MarketingCheck, statuses, areas
  seo.ts             framework detection, Discovery checks, robots/sitemap/llms generators
  analytics.ts       provider catalogue, detection, checks, public env specs
  engagement.ts      email kinds, newsletter, sending-domain checks
  monetization.ts    pricing-model detection, payment-safety heuristics
  distribution.ts    share/referral detection, launch kit
  readiness.ts       runs the areas, --verify lookups, score, recommendations
  fixes.ts           fix plans, create-only apply, line diff
  integrations.ts    env specs + dry-run plan line for the deploy engine
src/analytics/vercel-analytics.ts   @vercel/analytics detection and wiring
src/guided/marketing-check.ts       report, fix flow, analytics-check, menu entry
src/runtime/analytics/              vibe-deploy/analytics (runs in the user's app)
src/runtime/seo/                    vibe-deploy/seo (runs in the user's app)
```

## How it reuses the deployment engine

There is no separate marketing engine.

- **Environment.** Configured analytics ids (and `marketing.siteUrl`) become
  `EnvVarSpec`s with `source: 'marketing'`, `app: 'web'`, `sensitive: false`,
  built by `marketingEnvSpecs()`. The engine, `buildPlan` and
  `vibe-deploy env` all call it, so they get the same validation and routing
  as provider variables.
- **Plan.** `marketingPlanActions()` adds "Give the website its analytics
  settings" to the dry-run plan; the Resend domain step comes from Resend's own
  `plan()`.
- **Providers.** The Resend sending domain and the Stripe live-mode
  confirmation live in those providers' `provision()`. The domain follows the
  usual idempotency (look up by name, create only if missing, record its id in
  `.vibe-deploy/state.json`).
- **Credentials.** `--verify` reads the Resend key through the credential
  manager. Nothing new is stored; analytics ids live in `vibe.config.ts`.

## Extending

- **A check** is a `MarketingCheck` (`{ id, area, label, status, advice?,
  technical?, fix?, weight? }`) returned by the area's `*Checks()` function.
  Weight defaults to 1; optional checks never count.
- **A fix** is a `planFix()` case returning a `FixPlan` whose changes are
  `kind: 'create'`; set the check's `fix` to its id. `applyFix()` writes it
  and skips files that appeared meanwhile.
- **An analytics provider** needs an `ANALYTICS_PROVIDERS` entry (setup URL,
  install-docs URL, steps, id pattern, packages, code marker), a schema field
  under `marketing.analytics`, and cases in `envNames()`, `namesInCode()`,
  `analyticsEnvSpecs()`, `verifyLiveSite()` and the id mapping in
  `analyticsSetupCommand()`.

## Audit (before this work)

| Area | Existed | Gap |
| --- | --- | --- |
| Deploy engine | Dry-run, state, step tracking, recovery, idempotent providers | - |
| Vercel Analytics | Enabled on the project by default | No check that the app loads `@vercel/analytics` |
| SEO | Nothing | No detection, robots/sitemap or structured data |
| Other analytics | Nothing | No PostHog / GA4 / Clarity config or env wiring |
| Event tracking | Nothing | No typed events or attribution |
| Resend | Key validation, warning if the sender domain is unverified | No domain creation, DNS records or state |
| Stripe | Products, prices, webhook, test/live separation | No confirmation before live-mode creation; no review of app payment code |
| Distribution | Nothing | No social preview checks or launch material |
| CLI / menu | Deploy-focused | No readiness command or menu entry |

## Decisions

- **Analytics ids in config, not the keychain.** They are public and end up in
  the page; storing them as secrets would mislead and complicate CI.
- **Analytics providers are not provisioned.** PostHog, GA4 and Clarity need
  the user's own account and consent screens; the setup flow opens the right
  page and validates the pasted id instead.
- **Heuristics are labelled.** Payment and email checks pattern-match source
  code, say "detected" / "not detected", show the file in Advanced Mode, and
  never call entitlements more than "configured, not verified".
- **The launch kit is a local draft.** Posting to Product Hunt, Hacker News or
  anywhere else is never automated.
- **A/B testing is out of scope**; PostHog feature flags cover it.

## Limitations

- Detection is static: code generated at runtime, or SEO set by a CMS, is not
  seen. `--verify` only reads the live page's HTML and the Resend domain
  status.
- Fixes cover the Next.js App Router, Vite, Astro, Create React App and
  static HTML; other frameworks get checks only.
- Sitemaps list static routes; dynamic routes (`/blog/[slug]`) are left to
  the app.
- The consent check detects a consent mechanism, not whether it is compliant.
  Not legal advice.
- DNS records for the Resend domain must be added by the user.
