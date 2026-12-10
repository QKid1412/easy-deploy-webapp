# Payments and Payment Safety

Vibe Deploy provisions Stripe (products, prices, webhook, keys) as described
in [PROVIDERS.md](PROVIDERS.md#stripe), including the confirmation before
creating anything in live mode. The Monetization part of
[marketing-check](MARKETING_READINESS.md) reviews how your code uses it,
because most payment bugs are in the app, not in Stripe.

## What is checked

Without Stripe in the config or the code, a single optional "Payments" line
is shown. Otherwise:

| Check | Weight | Status |
| --- | --- | --- |
| Stripe configured | 2 | `[✓]` when `services.payments` is `stripe` and its key is on this computer |
| Stripe test / live mode | 1 | Test mode is `[!]`: right while building, but customers cannot pay yet |
| Checkout flow | 2 | `checkout.sessions.create`, `redirectToCheckout`, a Payment Link (`buy.stripe.com`, `paymentLinks`) |
| Pricing page | 1 | A `pricing` or `plans` route (optional) |
| Webhook endpoint | 3 | A file with `webhook` in its path that mentions Stripe, `constructEvent` or `checkout.session` |
| Webhook signature verification | 3 | `constructEvent` (or Python `Webhook.construct_event`) somewhere in the code; else anyone can POST a fake "paid" event |
| Duplicate webhook events handled | 1 | `event.id`, a processed-events table, `onConflictDoNothing` or `ON CONFLICT`: Stripe retries |
| Subscription changes synced | 2 | Handles `customer.subscription.updated` / `deleted`, so cancelled users lose access |
| Billing portal | 1 | `billingPortal.sessions.create`, so customers can cancel and update cards |
| Entitlement checks | 2 | Access decided from stored subscription state. At best `[?]`: found, but needs review |
| Prices set on the server | 3 | `[!]` when `amount` / `unit_amount` comes from `body`, `req.body`, `params`...: a visitor can change the price |
| Payment success confirmed with Stripe | 3 | `[!]` when a `success` page reads `session_id` and grants access without `sessions.retrieve` |
| Secret key kept on the server | 5 | `[!]` when `STRIPE_SECRET_KEY` is read in a `'use client'` file, a `NEXT_PUBLIC_`/`VITE_` variable holds it, or an `sk_live_`/`sk_test_` key is hard-coded |

The two webhook-safety rows appear only when a webhook endpoint is found; the
subscription rows (sync, portal, entitlements) only when subscriptions are
detected; the last three only when the problem is found.

These are heuristics over your source (including a separate backend folder):
they can miss things and flag safe code. Advanced Mode shows the file behind
most findings, and the pricing model detected (subscription, one-time,
credits). The check never changes prices or code.
