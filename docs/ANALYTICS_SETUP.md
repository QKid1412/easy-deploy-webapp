# Analytics

```bash
vibe-deploy analytics-check            # report, then offer to connect a provider
vibe-deploy analytics-check --verify   # also confirm the ids are on the live site
```

## Providers

| Provider | Best for | Id format | Where to get it |
| --- | --- | --- | --- |
| Vercel Web Analytics | Page views, zero setup | none | on by default (`deployment.analytics`) |
| PostHog | Product analytics, funnels | `phc_...` | PostHog → Project settings → Project API key |
| Google Analytics 4 | Marketing and ads | `G-XXXXXXXXXX` | GA → Admin → Data streams → Measurement ID |
| Microsoft Clarity | Heatmaps, session recordings | 8-12 characters | Clarity → Settings → Overview → Project ID |

All of them are optional. Vibe Deploy never creates an account and never
loads a provider you did not choose.

## Connecting one

`analytics-check` asks which providers you want, opens the right page in your
browser, and asks you to paste the id. It is checked against the provider's
format and saved to `vibe.config.ts`:

```ts
marketing: {
  analytics: {
    posthog: { projectKey: "phc_...", host: "https://us.i.posthog.com" },
    ga4: { measurementId: "G-ABCDE12345" },
    clarity: { projectId: "k2x9abcd1e" },
  },
}
```

These ids are **public by design**: they are in every page's HTML. That is
why they live in your config (committed with the project) and not in the
keychain. A secret is never accepted here: a `sk_`/`phx_` key fails
validation.

## How the ids reach your app

On the next deploy they are given to the website as public environment
variables, using your framework's prefix:

| Framework | Prefix |
| --- | --- |
| Next.js | `NEXT_PUBLIC_` |
| Vite | `VITE_` |
| Astro, SvelteKit | `PUBLIC_` |
| Nuxt | `NUXT_PUBLIC_` |

| Provider | Variables |
| --- | --- |
| PostHog | `<prefix>POSTHOG_KEY`, `<prefix>POSTHOG_HOST` |
| GA4 | `<prefix>GA_MEASUREMENT_ID` |
| Clarity | `<prefix>CLARITY_PROJECT_ID` |
| Site address | `<prefix>SITE_URL` (from `marketing.siteUrl`) |

If your code already reads a different name (say
`process.env.NEXT_PUBLIC_GA4_ID`), that name is used instead. The variables
appear in `deploy --dry-run` as **Give the website its analytics settings**,
and in `vibe-deploy env list --app web`.

Vibe Deploy does not add the provider's script to your code. If the id is
configured but the script is not loaded, the check says so; `--verify`
confirms it on the live page.

## One trackEvent for all of them

`vibe-deploy/analytics` gives your app a single typed `track()` that sends to
whichever providers are loaded on the page:

```ts
import { createTracker, posthogAdapter, ga4Adapter, clarityAdapter, captureAttribution } from 'vibe-deploy/analytics';

captureAttribution(); // once on page load: remembers the first utm_* / referrer

export const tracker = createTracker({
  adapters: [posthogAdapter(), ga4Adapter(), clarityAdapter()],
  consent: () => localStorage.getItem('analytics-consent') === 'yes',
});

tracker.track('signup_completed', { method: 'email' });
tracker.trackOnce('first_action_completed', { feature: 'export' });
```

- **Standard events** are typed: `page_view`, `landing_page_view`,
  `referral_visit`, `signup_started`, `signup_completed`,
  `onboarding_completed`, `first_action_completed`, `feature_used`,
  `content_shared`, `pricing_viewed`, `upgrade_clicked`, `checkout_started`,
  `payment_succeeded`, `subscription_created`, `subscription_cancelled`,
  `user_returned`, `subscription_renewed`. `trackCustom()` sends anything else.
- **Adapters never load scripts.** One whose provider is not on the page does
  nothing.
- **Personal data is dropped.** Properties named like `email`, `name`,
  `phone`, `token`... and values that look like email addresses are removed.
- **Consent.** With `consent` returning false, nothing is sent.
- **Duplicates.** The same event with the same properties within a second is
  sent once.
- **Attribution.** UTM parameters, the referring site (host only) and the
  landing page of the first visit are added to every event.
- **Vercel.** Pass its `track`: `vercelAdapter(track)` from `@vercel/analytics`.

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

The GA4 Measurement Protocol secret is a real secret: store it with
`vibe-deploy secrets set GA_API_SECRET`, never in a public variable.

## Consent

When analytics is detected without any consent handling, the check warns.
Whether you need a banner depends on where your visitors are and what you
collect. **This is not legal advice.** Vercel Web Analytics is cookieless;
GA4 and Clarity set cookies by default.
