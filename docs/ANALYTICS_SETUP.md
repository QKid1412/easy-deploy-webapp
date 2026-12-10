# Analytics

`vibe-deploy analytics-check [--verify]` runs the Analytics part of
[marketing-check](MARKETING_READINESS.md), then offers to connect a provider.

## Providers

All optional. Vibe Deploy never creates an analytics account and never adds
a provider's script to your code.

| Provider | For | Id format | Config |
| --- | --- | --- | --- |
| Vercel Web Analytics | Page views | none | `deployment.analytics` (default `true`) |
| PostHog | Product analytics, funnels, session replays | `phc_` + 20 or more letters/digits | `marketing.analytics.posthog.projectKey`, `.host` (`https://us.i.posthog.com`, or `https://eu.i.posthog.com` for EU cloud) |
| Google Analytics 4 | Traffic and acquisition | `G-` + 4 or more capitals/digits | `marketing.analytics.ga4.measurementId` |
| Microsoft Clarity | Heatmaps, session recordings | 6 or more lower-case letters/digits | `marketing.analytics.clarity.projectId` |

```ts
marketing: {
  analytics: {
    posthog: { projectKey: "phc_...", host: "https://us.i.posthog.com" },
    ga4: { measurementId: "G-ABCDE12345" },
    clarity: { projectId: "k2x9abcd1e" },
  },
}
```

These ids are public by design (every visitor's browser receives them), so
they live in the committed config, not the keychain. Each must match its
format, so a secret key is rejected.

## Connecting one

In a terminal, once the project has a config and a website host,
`analytics-check` asks which unconfigured providers you want, opens each
provider's page, explains where the id is, and validates what you paste. For
PostHog it asks whether the project is in the US or EU cloud and sets `host`
to match. It then writes the updated config back to its file, in that file's
format (comments in a `.ts` config are not kept), and links each new
provider's own instructions for loading it in your app.

## How the ids reach your app

Each deploy gives configured ids to the website as public variables with the
framework's public prefix (`NEXT_PUBLIC_`, `VITE_` ...). If
your code already reads a name for that provider (say
`NEXT_PUBLIC_GA4_ID`), that name is used instead. Full list:
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#growth-only-when-configured-website-only).
They show in `deploy --dry-run` as **Give the website its analytics
settings** and in `vibe-deploy env list`.

## What is checked

| Check | Status |
| --- | --- |
| Vercel Analytics | `[✓]` when the app imports `@vercel/analytics`; `[!]` when on but not loaded (a fix adds it); `[ ]` when `deployment.analytics: false`. Not shown for a project without a website |
| PostHog, GA4, Clarity | `[✓]` in the code and configured; `[!]` only one of the two (configured but not loaded links the provider's install instructions); `[ ]` neither |
| Conversion events | `[✓]` when `posthog.capture(`, `gtag('event'`, `track('`, `trackEvent(`, `clarity('event'` or `vibe-deploy/analytics` is found; `[!]` when an analytics provider is used without events |
| Campaign attribution (UTM) | `[✓]` when `utm_source/medium/campaign` or `captureAttribution(` is found; optional |
| Visitor consent | Shown only when PostHog, GA4 or Clarity is in the code: `[!]` when no consent library or code (`cookie-consent`, `gtag('consent'`, `opt_out_capturing`, `hasConsent`...) is found. Whether you need a banner depends on your visitors; this is not legal advice |

"In the code" means one of these packages, or a marker in the source:

| Provider | Packages | Markers |
| --- | --- | --- |
| PostHog | `posthog-js`, `posthog-node`, `posthog-react-native` | `posthog.init(`, `PostHogProvider`, `i.posthog.com`, `POSTHOG_KEY` |
| GA4 | `react-ga4`, `vue-gtag`, `nuxt-gtag` | `googletagmanager.com/gtag`, `gtag('config'`, `<GoogleAnalytics` (the `@next/third-parties` component), `ReactGA.initialize`, `GA_MEASUREMENT_ID` |
| Clarity | `@microsoft/clarity`, `react-microsoft-clarity` | `clarity.ms/tag`, `Clarity.init(`, `clarity('`, `CLARITY_PROJECT_ID` |

## `vibe-deploy/analytics`: one tracker for all of them

```ts
import { createTracker, posthogAdapter, ga4Adapter, clarityAdapter, captureAttribution } from 'vibe-deploy/analytics';

captureAttribution(); // once on page load

export const tracker = createTracker({
  adapters: [posthogAdapter(), ga4Adapter(), clarityAdapter()],
  consent: () => localStorage.getItem('analytics-consent') === 'yes',
});

tracker.track('signup_completed', { method: 'email' });
tracker.trackOnce('first_action_completed', { feature: 'export' });
```

- **Typed standard events:** `page_view`, `landing_page_view`,
  `referral_visit`, `signup_started`, `signup_completed`,
  `onboarding_completed`, `first_action_completed`, `feature_used`,
  `content_shared`, `pricing_viewed`, `upgrade_clicked`, `checkout_started`,
  `payment_succeeded`, `subscription_created`, `subscription_cancelled`,
  `user_returned`, `subscription_renewed`. `trackCustom()` sends any other
  name; `trackOnce()` sends once per browser, and counts as sent only once a
  provider received it (a call before consent, or before any provider loaded,
  is tried again next time).
- **Adapters never load scripts.** One whose provider is not on the page does
  nothing. Clarity events carry no properties. For Vercel, pass its `track`:
  `vercelAdapter(track)` with `track` from `@vercel/analytics`.
- **Personal data is dropped:** properties whose name suggests it (`email`,
  `name`, `phone`, `address`, `token`, `card`...) and values that look like
  email addresses.
- **Consent:** while `consent()` returns false, nothing is sent.
- **Duplicates:** the same event with the same properties within `dedupeMs`
  (default 1000 ms) is sent once.
- **Attribution:** `captureAttribution()` stores the first visit's `utm_*`
  parameters, referring host (never the full URL) and landing path in
  `localStorage`; they are added to every event unless `attribution: false`.
  Path segments that look like tokens or ids (UUIDs, long hex or random
  strings; readable slugs stay) become `[redacted]` - `redactPath()` is
  exported. `captureAttribution({ consent: () => … })` stores nothing while
  `consent()` returns false; call it again after consent.

### From the server

For events that happen in a webhook (`payment_succeeded`):

```ts
import { createServerTracker } from 'vibe-deploy/analytics';

const track = createServerTracker({
  posthog: { projectKey: process.env.NEXT_PUBLIC_POSTHOG_KEY! },
  ga4: { measurementId: process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID!, apiSecret: process.env.GA_API_SECRET! },
});
await track(user.id, 'payment_succeeded', { plan: 'pro', value: 19, currency: 'usd' });
```

The first argument is your own user id, never an email. The GA4 Measurement
Protocol `apiSecret` is a real secret: declare `GA_API_SECRET` under
`secrets` in `vibe.config.ts` and store it with
`vibe-deploy secrets set GA_API_SECRET`.
