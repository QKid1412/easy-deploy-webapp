/**
 * Stripe helpers.
 *
 * STRIPE_SECRET_KEY is read here, in server-only code. It must never be
 * imported from a Client Component - only NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
 * is safe in the browser, and Stripe designs it to be public.
 */
import 'server-only';
import Stripe from 'stripe';

let client: Stripe | null = null;

export function getStripe(): Stripe {
  if (client) return client;

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw new Error(
      'STRIPE_SECRET_KEY is not set. Run `vibe-deploy deploy` to configure Stripe.',
    );
  }

  client = new Stripe(secretKey, { maxNetworkRetries: 2, timeout: 20_000 });
  return client;
}

export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

/** True when the app is talking to Stripe in test mode. */
export function isTestMode(): boolean {
  return (process.env.STRIPE_SECRET_KEY ?? '').startsWith('sk_test_');
}

/**
 * Verifies a webhook signature.
 *
 * Skipping this check would let anyone POST a fake "payment succeeded" event
 * to the endpoint, so the handler treats a missing secret as a hard failure
 * rather than falling back to trusting the payload.
 */
export function constructWebhookEvent(payload: string, signature: string | null): Stripe.Event {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!secret) {
    throw new Error(
      'STRIPE_WEBHOOK_SECRET is not set. Run `vibe-deploy deploy` to create the webhook endpoint.',
    );
  }
  if (!signature) {
    throw new Error('Missing stripe-signature header');
  }

  return getStripe().webhooks.constructEvent(payload, signature, secret);
}

export interface CheckoutInput {
  /** Existing Stripe price id, when the catalogue is managed in vibe.config.ts. */
  priceId?: string;
  /** Otherwise: an ad-hoc amount in cents. */
  amount?: number;
  currency?: string;
  productName?: string;
  quantity?: number;
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string;
}

/** Creates a Checkout Session for either a catalogue price or an ad-hoc amount. */
export async function createCheckoutSession(input: CheckoutInput): Promise<Stripe.Checkout.Session> {
  const stripe = getStripe();
  const quantity = input.quantity ?? 1;

  const lineItem: Stripe.Checkout.SessionCreateParams.LineItem = input.priceId
    ? { price: input.priceId, quantity }
    : {
        quantity,
        price_data: {
          currency: input.currency ?? 'usd',
          unit_amount: input.amount ?? 1000,
          product_data: { name: input.productName ?? 'Demo product' },
        },
      };

  return stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: [lineItem],
    success_url: `${input.successUrl}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: input.cancelUrl,
    customer_email: input.customerEmail,
  });
}
