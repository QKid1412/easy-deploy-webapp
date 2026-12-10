# Marketing Readiness

Deploying puts an app online. This check answers the next question: **can
people find it, can you see what they do, can it email them, can they pay, and
is it ready to share?**

```bash
vibe-deploy marketing-check            # report only, changes nothing
vibe-deploy marketing-check --fix      # offer safe fixes, one at a time
vibe-deploy marketing-check --verify   # also look at the live site and email domain
vibe-deploy seo-check                  # just the Discovery part
vibe-deploy analytics-check            # just Analytics, and connect a provider
```

Or choose **📈 Marketing readiness** from the main menu.

It is separate from deploying on purpose. A deploy never fails because of a
marketing check, and the check never deploys anything.

## What it looks like

This is the real output for [examples/demo-saas](../examples/demo-saas):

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
[ ] Google Analytics 4
[ ] Microsoft Clarity
[ ] Conversion events
[ ] Campaign attribution (UTM)

ENGAGEMENT
Can your app email people from your own domain?
[!] Resend configured
[!] Sender address
[✓] Welcome email detected
[ ] Password reset email not detected
[ ] Email verification not detected
[✓] Receipts and billing emails detected
[ ] Newsletter not detected
[ ] Scheduled emails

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

DISTRIBUTION
Is your app easy to share and ready to launch?
[!] Social previews
[ ] Share buttons not detected
[ ] Referral system not detected
[ ] Launch kit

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

In Advanced Mode (`vibe-deploy mode advanced`) each line also shows where it
was found (file paths, framework, the exact id) and the full advice.
`--json` prints the same report as JSON for scripts.

## The five statuses

| Mark | Meaning | Counts toward the score |
| --- | --- | --- |
| `[✓]` | Ready | full |
| `[!]` | Needs attention: missing, or set up in a way that will not work | none |
| `[?]` | Configured, but not verified (e.g. an email domain waiting for DNS) | half |
| `[ ]` | Optional: not needed for this app, or a nice-to-have | not counted |

The score is the weighted share of applicable checks that are ready. Checks
that protect money (webhook signatures, server-side prices) weigh more. It is
a checklist, nothing more: 100% does not mean the app will sell.

The report never calls something ready that it has not seen. A sending domain
is `[?]` until Resend says it is verified; analytics configured in
`vibe.config.ts` is `[?]` under `--verify` until the id is seen on the live
page.

## What is checked locally, and what uses the network

By default everything is read from your project folder and
`.vibe-deploy/state.json`. Nothing is sent anywhere, and there is no
telemetry.

`--verify` adds exactly two network checks:

1. Fetch your own production page (from the last deploy, or
   `marketing.siteUrl`) and look for the analytics ids you configured.
2. Ask Resend for your sending domain's status, using the key already in your
   keychain.

## Fixes

`--fix` lists what it can safely do, shows each change as a diff, and asks
**Apply / Skip / Cancel** for each one:

| Fix | What it does |
| --- | --- |
| Robots | Creates `app/robots.ts` (Next.js) or `robots.txt`. Allows everything in production, blocks preview deployments, keeps private routes (`/dashboard`, `/admin`, ...) out |
| Sitemap | Creates `app/sitemap.ts` (Next.js) or `sitemap.xml` from the public static routes it found |
| llms.txt | Creates `llms.txt` from your README and package description |
| Launch kit | Creates `marketing/launch-kit.md`: drafts for Product Hunt, Hacker News, BetaList, Reddit and social posts |
| Vercel Analytics | Installs `@vercel/analytics` and adds `<Analytics />` to the root layout |

Rules every fix follows:

- **It never overwrites a file.** Fixes create files; if the file appears
  between planning and applying, the fix is skipped. The one edit (Vercel
  Analytics) inserts two lines and shows them first.
- **Nothing happens without a yes.** Without a keyboard (CI, piped input), a
  fix run shows the plan and changes nothing unless you pass `--yes`.
- **No made-up content.** Drafts come from your README and `package.json`, and
  say clearly that they are drafts. Nothing is ever posted or submitted
  anywhere.

## Related guides

- [SEO_SETUP.md](SEO_SETUP.md) - Discovery
- [ANALYTICS_SETUP.md](ANALYTICS_SETUP.md) - Analytics and `trackEvent`
- [EMAIL_AND_ENGAGEMENT.md](EMAIL_AND_ENGAGEMENT.md) - Resend and your domain
- [STRIPE_MONETIZATION.md](STRIPE_MONETIZATION.md) - payments and payment safety
- [GROWTH_ENGINE.md](GROWTH_ENGINE.md) - how it is built, and its limits
