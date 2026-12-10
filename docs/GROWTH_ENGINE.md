# Growth Engine

How the marketing features are built, what they deliberately do not do, and
the audit that shaped them.

## Principles

1. **Deploying stays the core.** Reliable, repeatable, low-barrier deploys come
   first. Growth features are optional and never fail a deploy.
2. **Detect, then let the user decide.** Detection reads the project and
   reports. Provisioning happens only for what is configured, and shows in
   `deploy --dry-run` first.
3. **Check, don't refactor.** `marketing-check` reports. `--fix` only creates
   files that do not exist (plus one shown-in-advance edit for Vercel
   Analytics), after a per-fix yes.
4. **No new infrastructure.** No hosted backend, no accounts, no database, no
   telemetry, no new runtime dependencies.

## Layout

```text
src/marketing/
  project-files.ts   one cached walk of the project (ignores node_modules, dist, .git...)
  types.ts           checks, statuses, areas
  seo.ts             framework detection, SEO checks, robots/sitemap/llms generators
  analytics.ts       provider catalogue, detection, checks, public env specs
  engagement.ts      email kinds, newsletter, sending domain checks
  monetization.ts    business model detection, payment safety heuristics
  distribution.ts    share/referral detection, launch kit drafts
  readiness.ts       runs the areas, --verify fetchers, score, recommendations
  fixes.ts           fix plans, create-only apply, line diff
  integrations.ts    marketing env specs + dry-run plan actions for the engine
src/guided/marketing-check.ts   report rendering, fix flow, analytics setup, menu
src/runtime/analytics/          vibe-deploy/analytics (runs in the user's app)
src/runtime/seo/                vibe-deploy/seo (runs in the user's app)
```

## How it reuses the deployment engine

There is no separate marketing engine.

- **Environment.** Configured analytics ids become `EnvVarSpec`s with
  `source: 'marketing'`, `app: 'web'`, `sensitive: false`. They join the same
  manifest as provider variables, so they get the same validation (a secret
  with a public prefix still stops the deploy), the same per-app routing, and
  appear in `env list` / `env push`.
- **Plan.** `buildPlan` adds "Give the website its analytics settings" and
  the Resend domain step, so `--dry-run` shows them.
- **Providers.** The Resend domain and the Stripe live-mode gate are part of
  those providers' existing `provision()`, with their state in
  `.vibe-deploy/state.json` and the same idempotency rules (look up by name,
  reuse, create only if missing).
- **Credentials.** `--verify` reads the Resend key from the keychain through
  the credential manager. Nothing new is stored; public analytics ids live in
  `vibe.config.ts`.

## Extending

A new check is a function returning `MarketingCheck[]` for one `Area`:
`{ id, area, label, status, advice?, technical?, fix?, weight? }`. Add it to
the area's `*Checks()` function. A new fix is a `planFix` case returning
`FileChange[]` with `kind: 'create'`; `applyFix` handles the rest.

A new analytics provider is an entry in `ANALYTICS_PROVIDERS` (detection
pattern, packages, id format, setup URL), a config schema field, and its env
names in `envNames()`.

---

## Audit (before this work)

| Area | Existed | Gap |
| --- | --- | --- |
| Deploy engine | Dry-run, state, step tracking, recovery, idempotent providers | - |
| Vercel Analytics | Enabled on the project by default | Did not check the app loads `@vercel/analytics` |
| SEO | Nothing | No detection, no robots/sitemap, no structured data |
| Other analytics | Nothing | No PostHog / GA4 / Clarity config or env wiring |
| Event tracking | Nothing | No typed events, no attribution |
| Resend | Key validation, warning if sender domain unverified | No domain creation, no DNS records, no state |
| Stripe | Products, prices, webhook, test/live separation | No confirmation before live-mode creation; no review of app payment code |
| Distribution | Nothing | No social preview checks, no launch material |
| CLI / menu | Deploy-focused | No readiness command or menu entry |

## Decisions

- **Analytics ids in config, not the keychain.** They are public and must be
  in the page; storing them as secrets would mislead and complicate CI.
- **Analytics providers are not provisioned.** PostHog, GA4 and Clarity
  projects need the user's own account and consent screens. The setup flow
  opens the right page and validates the pasted id instead.
- **Heuristics are labelled.** Payment and email checks read source code with
  patterns. They say "detected" / "not detected", Advanced Mode shows the
  file, and entitlements are only ever "configured, not verified".
- **Launch kit is a local draft.** Submitting to Product Hunt, Hacker News or
  social networks is never automated.
- **A/B testing is out of scope** for now; PostHog feature flags cover it for
  users who need it.

## Limitations

- Detection is static: code generated at runtime, or SEO set by a CMS, is not
  seen. `--verify` covers analytics on the live page only.
- Framework support is deepest for Next.js; others get file-based checks.
- Sitemaps list static routes; dynamic routes (`/blog/[slug]`) are left for
  the app to add.
- Consent checks detect the presence of a consent mechanism, not whether it
  is compliant. Not legal advice.
- DNS records for the Resend domain must be added by the user.
