/**
 * Monetization & payment safety.
 *
 * Reads the code for the pieces a paid product needs (checkout, webhook,
 * subscription sync, billing portal, entitlements) and for the classic
 * payment-security mistakes. These are static heuristics: a finding means
 * "review this", not proof - the report says so.
 */
import type { VibeConfig } from '../config/schema.js';
import type { ProjectFiles } from './project-files.js';
import type { MarketingCheck } from './types.js';

const CODE = /\.(tsx?|jsx?|mjs|py|vue|svelte|astro)$/;

export type BusinessModel = 'subscription' | 'one-time' | 'credits' | 'free';

export interface MonetizationDetection {
  stripe: string | null;
  checkout: string | null;
  pricingPage: string | null;
  webhookRoutes: string[];
  signatureVerified: string | null;
  idempotentWebhook: string | null;
  subscriptionSync: string | null;
  billingPortal: string | null;
  entitlements: string | null;
  clientPrice: string | null;
  secretInClient: string | null;
  untrustedSuccess: string | null;
  models: BusinessModel[];
}

export async function detectMonetization(files: ProjectFiles): Promise<MonetizationDetection> {
  const webhookRoutes: string[] = [];
  for (const path of files.paths.filter((candidate) => /webhook/i.test(candidate) && CODE.test(candidate))) {
    if (/stripe/i.test(path) || /stripe|constructEvent|checkout\.session/i.test((await files.read(path)) ?? '')) webhookRoutes.push(path);
  }

  // Handlers often delegate to a helper (lib/stripe.ts), so look everywhere,
  // not only in the route file.
  const signatureVerified = webhookRoutes.length > 0 ? await files.find(/constructEvent(Async)?\(|Webhook\.construct_event/, CODE) : null;
  const idempotentWebhook = webhookRoutes.length > 0 ? await files.find(/event\.id\b|processed[-_ ]?events|idempotenc|onConflictDoNothing|ON CONFLICT/i, CODE) : null;
  const subscriptionSync = await files.find(/customer\.subscription\.(updated|deleted)/, CODE);

  // A success page that grants access from the URL instead of asking Stripe.
  let untrustedSuccess: string | null = null;
  for (const path of files.paths.filter((candidate) => /success/i.test(candidate) && CODE.test(candidate))) {
    const text = (await files.read(path)) ?? '';
    if (/session_id/.test(text) && /(update|insert|set|grant|upgrade|isPro|plan\s*=)/i.test(text) && !/sessions\.retrieve|checkout\.Session\.retrieve/.test(text)) {
      untrustedSuccess = path;
      break;
    }
  }

  // The secret key read in code that also runs in the browser.
  let secretInClient: string | null = null;
  for (const path of await files.grep(/STRIPE_SECRET_KEY|sk_(live|test)_[A-Za-z0-9]{8,}/, /\.(tsx?|jsx?|vue|svelte)$/)) {
    const text = (await files.read(path)) ?? '';
    if (/^\s*['"]use client['"]/m.test(text) || /NEXT_PUBLIC_[A-Z_]*STRIPE_SECRET|VITE_[A-Z_]*STRIPE_SECRET/.test(text) || /sk_(live|test)_[A-Za-z0-9]{8,}/.test(text)) {
      secretInClient = path;
      break;
    }
  }

  const models: BusinessModel[] = [];
  if (await files.find(/mode:\s*['"]subscription['"]|subscriptions\.create|recurring/, CODE)) models.push('subscription');
  if (await files.find(/mode:\s*['"]payment['"]|paymentIntents\.create/, CODE)) models.push('one-time');
  if (await files.find(/\bcredits?\b.*(balance|remaining|deduct|add)|creditBalance|credits_remaining/i, CODE)) models.push('credits');

  return {
    stripe: files.hasDependency('stripe', '@stripe/stripe-js', '@stripe/react-stripe-js') ?? (await files.find(/import stripe|from stripe|require\(['"]stripe['"]\)/, CODE)),
    checkout: await files.find(/checkout\.sessions\.create|checkout\.Session\.create|redirectToCheckout|buy\.stripe\.com|paymentLinks/, CODE),
    pricingPage: files.paths.find((path) => /(^|\/)(pricing|plans)(\/|\.|\/page\.)/i.test(path) && CODE.test(path)) ?? null,
    webhookRoutes,
    signatureVerified,
    idempotentWebhook,
    subscriptionSync,
    billingPortal: await files.find(/billingPortal\.sessions\.create|billing_portal\.Session\.create/, CODE),
    entitlements: await files.find(/subscriptionStatus|subscription_status|isPro|hasActiveSubscription|entitlement|plan\s*===?\s*['"](pro|premium|paid)/i, CODE),
    clientPrice: await files.find(/(unit_amount|amount)\s*:\s*(body|req\.body|request\.body|data|input|params)\.\w+/, CODE),
    secretInClient,
    untrustedSuccess,
    models: models.length > 0 ? models : [],
  };
}

export function monetizationChecks(config: VibeConfig | null, detection: MonetizationDetection, stripeConnected: boolean): MarketingCheck[] {
  const stripe = config?.services.payments === 'stripe';
  if (!stripe && !detection.stripe) {
    return [
      {
        id: 'pay.provider',
        area: 'monetization',
        label: 'Payments',
        status: 'optional',
        advice: 'No payment code found. Optional - Stripe can be added when the app needs to charge.',
        weight: 0,
      },
    ];
  }

  const subscriptions = detection.models.includes('subscription');
  const live = config?.payments?.stripe.environment === 'live';
  const checks: MarketingCheck[] = [
    {
      id: 'pay.provider',
      area: 'monetization',
      label: 'Stripe configured',
      status: stripe && stripeConnected ? 'ok' : 'warn',
      advice: !stripe
        ? 'The code uses Stripe, but payments are off for this project. Turn on Payments in "Configure this project".'
        : stripeConnected
          ? undefined
          : 'Stripe is selected but not connected on this computer. Run: vibe-deploy setup',
      technical: detection.models.length > 0 ? `model: ${detection.models.join(', ')}` : undefined,
      weight: 2,
    },
    {
      id: 'pay.mode',
      area: 'monetization',
      label: live ? 'Stripe live mode' : 'Stripe test mode',
      status: live ? 'ok' : 'warn',
      advice: live ? undefined : 'Payments are in test mode - real customers cannot pay yet. Switch to live in Advanced settings when you are ready.',
      weight: 1,
    },
    {
      id: 'pay.checkout',
      area: 'monetization',
      label: detection.checkout ? 'Checkout flow detected' : 'Checkout flow',
      status: detection.checkout ? 'ok' : 'missing',
      advice: detection.checkout ? undefined : 'No checkout was found (Stripe Checkout or a Payment Link).',
      technical: detection.checkout ?? undefined,
      weight: 2,
    },
    {
      id: 'pay.pricing',
      area: 'monetization',
      label: detection.pricingPage ? 'Pricing page' : 'Pricing page not detected',
      status: detection.pricingPage ? 'ok' : 'optional',
      advice: detection.pricingPage ? undefined : 'Optional - a /pricing page helps visitors decide.',
      technical: detection.pricingPage ?? undefined,
      weight: detection.pricingPage ? 1 : 0,
    },
    {
      id: 'pay.webhook',
      area: 'monetization',
      label: detection.webhookRoutes.length > 0 ? 'Webhook endpoint detected' : 'Webhook endpoint',
      status: detection.webhookRoutes.length > 0 ? 'ok' : 'missing',
      advice: detection.webhookRoutes.length > 0 ? undefined : 'Without a webhook the app never hears that a payment succeeded or a subscription ended.',
      technical: detection.webhookRoutes.join(', ') || undefined,
      weight: 3,
    },
  ];

  // --- Payment security (review items, heuristic) ---------------------------
  if (detection.webhookRoutes.length > 0) {
    checks.push(
      {
        id: 'pay.signature',
        area: 'monetization',
        label: 'Webhook signature verification',
        status: detection.signatureVerified ? 'ok' : 'warn',
        advice: detection.signatureVerified ? undefined : 'The webhook does not appear to call stripe.webhooks.constructEvent - anyone could fake a "payment succeeded" event.',
        technical: detection.signatureVerified ?? detection.webhookRoutes.join(', '),
        weight: 3,
      },
      {
        id: 'pay.idempotent',
        area: 'monetization',
        label: 'Duplicate webhook events handled',
        status: detection.idempotentWebhook ? 'ok' : 'warn',
        advice: detection.idempotentWebhook ? undefined : 'Stripe can deliver an event more than once. Needs review: record event.id (or upsert) so a retry does not double-grant.',
        weight: 1,
      },
    );
  }
  if (subscriptions) {
    checks.push(
      {
        id: 'pay.sync',
        area: 'monetization',
        label: 'Subscription changes synced',
        status: detection.subscriptionSync ? 'ok' : 'warn',
        advice: detection.subscriptionSync ? undefined : 'Handle customer.subscription.updated/deleted so cancellations and failed renewals remove access.',
        weight: 2,
      },
      {
        id: 'pay.portal',
        area: 'monetization',
        label: detection.billingPortal ? 'Billing portal' : 'Billing portal not detected',
        status: detection.billingPortal ? 'ok' : 'warn',
        advice: detection.billingPortal ? undefined : 'Subscribers need a way to cancel and update their card - the Stripe customer portal (billingPortal.sessions.create) does it.',
        weight: 1,
      },
      {
        id: 'pay.entitlements',
        area: 'monetization',
        label: 'Entitlement checks',
        status: detection.entitlements ? 'unverified' : 'warn',
        advice: detection.entitlements
          ? 'Access checks found - needs review: make sure paid features are checked on the server, from your database, not from the browser.'
          : 'No server-side check of who has paid was found. Needs review.',
        technical: detection.entitlements ?? undefined,
        weight: 2,
      },
    );
  }
  if (detection.clientPrice) {
    checks.push({
      id: 'pay.price',
      area: 'monetization',
      label: 'Prices set on the server',
      status: 'warn',
      advice: 'The checkout amount appears to come from the request - a visitor could change the price. Look prices up on the server (a Price ID).',
      technical: detection.clientPrice,
      weight: 3,
    });
  }
  if (detection.untrustedSuccess) {
    checks.push({
      id: 'pay.trust',
      area: 'monetization',
      label: 'Payment success confirmed with Stripe',
      status: 'warn',
      advice: 'The success page seems to grant access from the URL alone. Confirm with Stripe (sessions.retrieve) or rely on the webhook.',
      technical: detection.untrustedSuccess,
      weight: 3,
    });
  }
  if (detection.secretInClient) {
    checks.push({
      id: 'pay.secret',
      area: 'monetization',
      label: 'Secret key kept on the server',
      status: 'warn',
      advice: 'The Stripe secret key appears in code that can reach the browser. Use it only in server code.',
      technical: detection.secretInClient,
      weight: 5,
    });
  }
  return checks;
}
