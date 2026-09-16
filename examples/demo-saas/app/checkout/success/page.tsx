/**
 * Checkout return page.
 *
 * Deliberately does NOT treat "the user reached this page" as proof of
 * payment - anyone can open this URL. Fulfilment belongs in the webhook
 * handler, which Stripe signs and which runs even if the customer closes the
 * tab before being redirected.
 */
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Checkout complete',
  robots: { index: false, follow: false },
};

export default async function CheckoutSuccessPage({
  searchParams,
}: {
  searchParams: Promise<{ session_id?: string }>;
}) {
  const { session_id: sessionId } = await searchParams;

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold text-white">Thanks - checkout complete</h1>

      <p className="max-w-xl text-slate-400">
        Stripe redirected you here after the payment sheet. Your order is fulfilled by the webhook
        at <code className="font-mono text-slate-300">/api/stripe/webhook</code>, not by this page:
        a redirect can be faked, a signed webhook cannot.
      </p>

      {sessionId ? (
        <p className="font-mono text-xs text-slate-600">session: {sessionId}</p>
      ) : null}

      <a href="/" className="inline-block text-sm text-slate-300 underline hover:text-white">
        Back to the app
      </a>
    </div>
  );
}
