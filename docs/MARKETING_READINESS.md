# Marketing Readiness

Can people find the app, can you see what they do, can it email them, can
they pay, and is it ready to share?

```bash
vibe-deploy marketing-check            # report only, changes nothing
vibe-deploy marketing-check --fix      # offer safe fixes, one at a time
vibe-deploy marketing-check --verify   # also check the live site and email domain
vibe-deploy marketing-check --only seo # some areas only: seo, analytics, email, payments, launch
vibe-deploy analytics-check [--verify] # Analytics only, then connect a provider
```

`--only` takes a comma-separated list; the area ids (`discovery`,
`engagement`, `monetization`, `distribution`) work too. The old
`seo-check [--fix]` still runs `--only seo`.

Also in the main menu as **📈 Marketing readiness**. `--json` prints the
report as JSON (score, framework, checks with id/status/advice, and
recommendation ids) and runs no fixes.

Checking is separate from deploying: a deploy never fails because of a
marketing check, and the check never deploys.

## Example

Output for [examples/demo-saas](../examples/demo-saas) (some areas shortened):

```text
VIBE DEPLOY — MARKETING READINESS

DISCOVERY
Can search engines and AI assistants find and understand your site?
[✓] SEO title and description
[✓] Sitemap
[✓] Robots.txt
[✓] Canonical URLs
[✓] Open Graph metadata
[!] Open Graph image
[ ] Structured data
[!] Favicon
[✓] Production URL
[ ] llms.txt (AI search readiness)

ANALYTICS
Can you see who visits and what they do?
[!] Vercel Analytics
[ ] PostHog
...

MONETIZATION
Can people pay you, safely?
[!] Stripe configured
[!] Stripe test mode
[✓] Checkout flow detected
[ ] Pricing page not detected
[✓] Webhook endpoint detected
[✓] Webhook signature verification
[!] Duplicate webhook events handled
[!] Prices set on the server
...

--------------------------------

MARKETING READINESS: 53%
A checklist score, not a prediction of marketing results.
Checked locally. Add --verify to also check your live site and email domain.

Recommendations:
1. The checkout amount appears to come from the request - a visitor could change the price. Look prices up on the server (a Price ID).
2. Add app/opengraph-image.png (1200x630) - shared links then show a picture.
3. Analytics is on, but the app does not load @vercel/analytics, so no visits are counted.
4. Resend is selected but not connected on this computer. Run: vibe-deploy setup
5. Set email.resend.fromEmail, e.g. hello@yourdomain.com.

Run:
vibe-deploy marketing-check --fix

[✓] ready  [!] needs attention  [?] configured, not verified  [ ] optional
```

Advanced Mode (`vibe-deploy mode advanced`) drops the one-line area
questions and adds the framework, website folder and site address, where each
finding came from (files, env names, ids), and up to 10 recommendations
instead of 5.

A project with no website reports Discovery and Distribution as not
applicable and has no Vercel Analytics check.

## Statuses and score

| Mark | Status | Score credit |
| --- | --- | --- |
| `[✓]` | ready | full |
| `[!]` | needs attention (missing, or set up in a way that will not work) | none |
| `[?]` | configured, not verified | half |
| `[ ]` | optional | not counted |

The score is the weighted share of the checks that count. Weights run from 1
to 5: a Stripe secret key in browser code weighs 5; a missing webhook, an
unverified webhook signature, client-set prices, a success page that trusts
the URL, a robots file that hides the site, and the sending domain weigh 3;
most checks weigh 2. Optional extras (llms.txt, email kinds, share buttons,
the launch kit) weigh 0 and never count, even when present. 100% does not
mean the app will sell.

Recommendations list items that need attention first, then unverified ones,
then optional items that have a fix; heavier checks first within each group.

Nothing is reported ready that was not seen: a sending domain is `[?]` until
Resend says it is verified, and entitlement checks are at best `[?]`.

## Local by default; `--verify` uses the network

The check reads the project folder, `vibe.config.ts` and
`.vibe-deploy/state.json`. Nothing is sent anywhere; there is no telemetry.

`--verify` adds two network checks:

1. Fetch the production page (`marketing.siteUrl`, else the last deploy's
   address) and look for each ready analytics provider's id in the HTML
   (`/_vercel/insights` for Vercel). A miss turns it `[?]`, since a provider
   loaded only from client JavaScript does not show in the HTML.
2. Ask Resend for the status of `email.resend.domain`, with the key already
   in your keychain.

`analytics-check --verify` does only the first.

## Fixes

`--fix` lists the fixes that apply, shows each change as a diff, and asks
**Apply / Skip this one / Cancel** for each. With `--only`, only the fixes
for those areas are offered. Paths are inside the website folder
(`deployment.rootDirectory`), except the launch kit.

| Fix | Offered when | Creates |
| --- | --- | --- |
| Robots | no robots file; Next.js App Router, Vite, Astro, Create React App or static HTML | See [SEO_SETUP.md](SEO_SETUP.md#files-the-fixes-create) |
| Sitemap | no sitemap; App Router, or the others once the site address is known | See [SEO_SETUP.md](SEO_SETUP.md#files-the-fixes-create) |
| llms.txt | no llms.txt; same frameworks as Robots | See [SEO_SETUP.md](SEO_SETUP.md#files-the-fixes-create) |
| Launch kit | no `marketing/launch-kit.md` | `marketing/launch-kit.md` at the project root: drafts for Product Hunt, Hacker News (Show HN), Indie Hackers, BetaList, a launch announcement, and a pre-launch checklist |
| Vercel Analytics | `deployment.analytics` is on and the app does not load `@vercel/analytics` | Installs `@vercel/analytics`, then adds `<Analytics />` to the App Router root layout or Pages Router `_app` (creating `_app` if missing), or `inject()` to a Vite/React/Vue entry (`src/main.*` / `src/index.*`). An App Router layout without exactly one `<body>`, or that already has `<Analytics>`, is left unchanged with a note to add it by hand |

Rules every fix follows:

- **Never overwrites.** A file to create is re-checked before writing; if it
  appeared meanwhile, the fix is skipped. The only edit to an existing file is
  the Vercel Analytics wiring, shown as a diff first.
- **Nothing without a yes.** Without a terminal (CI, piped input), `--fix`
  prints the plans and changes nothing unless `--yes` is passed; `--yes`
  applies every fix without asking.
- **Drafts, not content.** Generated text comes from your README and
  `package.json`, says it is a draft, and leaves TODOs where facts are
  missing. Nothing is ever posted or submitted.

## Area guides

- [SEO_SETUP.md](SEO_SETUP.md) - Discovery
- [ANALYTICS_SETUP.md](ANALYTICS_SETUP.md) - Analytics and `trackEvent`
- [EMAIL_AND_ENGAGEMENT.md](EMAIL_AND_ENGAGEMENT.md) - Resend and your sending domain
- [STRIPE_MONETIZATION.md](STRIPE_MONETIZATION.md) - payment safety
- [GROWTH_ENGINE.md](GROWTH_ENGINE.md) - how it is built, and its limits
