/**
 * Stripe webhook receiver.
 *
 * `vibe-deploy deploy` registers this exact path with Stripe and stores the
 * signing secret as STRIPE_WEBHOOK_SECRET.
 *
 * Two rules this handler follows:
 *
 *  1. Verify the signature against the RAW body. Parsing the JSON first would
 *     change the bytes and every signature check would fail - or worse, tempt
 *     someone to skip the check.
 *  2. Always return 2xx once the event is verified. A non-2xx makes Stripe
 *     retry, so a bug in your own handling would turn into a retry storm.
 */
import { NextResponse, type NextRequest } from 'next/server';
import type Stripe from 'stripe';
import { constructWebhookEvent } from '@/lib/stripe';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const signature = request.headers.get('stripe-signature');

  let event: Stripe.Event;
  try {
    event = constructWebhookEvent(rawBody, signature);
  } catch (error) {
    // Either the signature is wrong (someone is spoofing events) or the secret
    // is missing. Both are a 400 - never process an unverified payload.
    const message = error instanceof Error ? error.message : 'Signature verification failed';
    console.error('Rejected Stripe webhook:', message);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  try {
    await handleEvent(event);
  } catch (error) {
    // Log and acknowledge: retries will not fix a bug in our own handler.
    console.error(`Failed to handle ${event.type}`, error);
  }

  return NextResponse.json({ received: true, type: event.type });
}

async function handleEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object as Stripe.Checkout.Session;
      console.log('Checkout completed', {
        sessionId: session.id,
        amountTotal: session.amount_total,
        currency: session.currency,
      });
      // Your turn: mark the order paid, provision the account, send a receipt.
      break;
    }

    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const subscription = event.data.object as Stripe.Subscription;
      console.log('Subscription event', { id: subscription.id, status: subscription.status });
      break;
    }

    case 'invoice.payment_succeeded':
    case 'invoice.payment_failed': {
      const invoice = event.data.object as Stripe.Invoice;
      console.log('Invoice event', { id: invoice.id, status: invoice.status });
      break;
    }

    default:
      console.log('Unhandled Stripe event', event.type);
  }
}
