# Payments and Payment Safety

Vibe Deploy already provisions Stripe (products, prices, webhook, keys; see
[PROVIDERS.md](PROVIDERS.md#stripe)). The marketing check adds a review of
**how your code uses it**, because most payment bugs are in the app, not in
Stripe.

## Live mode asks first

Creating a product or price in **live** mode now asks once per deploy:

```text
? Create products and prices in Stripe LIVE mode? Customers will pay real money. (y/N)
```

Declining skips creation and leaves everything else alone. Reusing existing
products never asks. Scripts must pass `--yes` (or `--force`). Test mode
never asks.

## What the check looks for

| Check | Why it matters |
| --- | --- |
| Stripe configured / mode | Test mode is flagged as "needs attention": right while building, but real customers cannot pay yet |
| Checkout flow | `checkout.sessions.create` or Payment Links |
| Pricing page | Visitors need to see what they pay before they click |
| **Webhook endpoint** | Payments complete asynchronously; without one, the app never hears about them |
| **Webhook signature** | `constructEvent` must verify every request. Without it anyone can POST a fake "paid" event |
| Duplicate events | Stripe retries. Handlers should record `event.id` and skip repeats |
| Subscription sync | Handles `customer.subscription.updated/deleted` so cancelled users lose access |
| Billing portal | Lets customers cancel and update cards themselves (optional) |
| Entitlements | Access decided from stored subscription state (reported as "configured, not verified") |
| **Prices set on the server** | An `amount` / `unit_amount` from the request body means a visitor can change the price |
| **Secret key in browser code** | `STRIPE_SECRET_KEY` in a client component, or a public-prefixed secret |
| **Success page trusts the URL** | Granting access because `?session_id=` is present, instead of on the webhook |

The bold checks weigh more in the score. These are heuristics read from your
source code: they can miss things and flag safe code. Advanced Mode shows the
file each finding comes from.

## Pricing models

Detected from your code: subscriptions, one-time payments and credits (any
combination). Advanced Mode shows which. Nothing about your prices is changed
by the check.
