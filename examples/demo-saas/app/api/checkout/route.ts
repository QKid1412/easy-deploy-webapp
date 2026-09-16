/**
 * Stripe Checkout - the payments example.
 *
 * The browser never sees the secret key: it POSTs here, the server creates the
 * Checkout Session, and the client is redirected to Stripe's hosted page.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { createCheckoutSession, isStripeConfigured, isTestMode } from '@/lib/stripe';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const checkoutSchema = z.object({
  priceId: z.string().startsWith('price_').optional(),
  amount: z.number().int().min(50).max(99_999_99).optional(),
  currency: z.string().length(3).default('usd'),
  productName: z.string().max(200).default('Demo product'),
  quantity: z.number().int().min(1).max(99).default(1),
  email: z.string().email().optional(),
});

function baseUrl(request: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (configured) return configured.replace(/\/$/, '');
  return request.nextUrl.origin;
}

export async function POST(request: NextRequest) {
  if (!isStripeConfigured()) {
    return NextResponse.json(
      { error: 'Stripe is not configured', hint: 'Run: vibe-deploy deploy' },
      { status: 503 },
    );
  }

  const payload = await request.json().catch(() => ({}));
  const parsed = checkoutSchema.safeParse(payload);

  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request', issues: parsed.error.issues.map((issue) => issue.message) },
      { status: 422 },
    );
  }

  const origin = baseUrl(request);

  try {
    const session = await createCheckoutSession({
      priceId: parsed.data.priceId,
      amount: parsed.data.amount ?? 1900,
      currency: parsed.data.currency,
      productName: parsed.data.productName,
      quantity: parsed.data.quantity,
      customerEmail: parsed.data.email,
      successUrl: `${origin}/checkout/success`,
      cancelUrl: `${origin}/?checkout=cancelled`,
    });

    return NextResponse.json({
      id: session.id,
      url: session.url,
      testMode: isTestMode(),
    });
  } catch (error) {
    console.error('Checkout session creation failed', error);
    return NextResponse.json({ error: 'Could not start checkout' }, { status: 502 });
  }
}
