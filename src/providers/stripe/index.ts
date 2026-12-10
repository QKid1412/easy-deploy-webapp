/**
 * Stripe provider.
 *
 * Idempotency is the hard part here, and it is handled three ways:
 *
 *  - products/prices carry a `vibe_deploy_key` metadata tag, so the same
 *    catalogue entry is found again instead of being duplicated;
 *  - webhook endpoints are looked up by URL before anything is created;
 *  - the webhook signing secret (which Stripe reveals only once) is kept in
 *    the credential store so a repeat deploy can reuse the existing endpoint.
 */
import type Stripe from 'stripe';
import type { StripeProduct, VibeConfig } from '../../config/schema.js';
import { getCredentials, saveCredentials } from '../../credentials/manager.js';
import { isReadOnlyStore } from '../../credentials/store.js';
import type { StripeCredentials } from '../../credentials/types.js';
import { logger } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { VibeError } from '../../utils/errors.js';
import { registerSecret } from '../../utils/mask.js';
import { priceKey } from '../../deployment/state.js';
import type { EnvVarSpec } from '../../environment/manifest.js';
import type {
  DeploymentContext,
  PlannedAction,
  Provider,
  SetupOptions,
  ValidationResult,
} from '../types.js';
import {
  assertKeyEnvironment,
  assertPublishableKey,
  environmentCredentials,
  fetchAccount,
  readStripeCliKey,
  runStripeLogin,
  stripeClient,
  STRIPE_API_KEYS_URL,
  VIBE_KEY_METADATA,
  type StripeEnvironment,
} from './client.js';
import { hasCommand } from '../../utils/exec.js';

/** Key under which a project's webhook signing secret is stored. */
export function webhookSecretKey(projectName: string, environment: StripeEnvironment): string {
  return `${projectName}:${environment}`;
}

class StripeProvider implements Provider {
  readonly id = 'stripe' as const;
  readonly title = 'Stripe';
  readonly category = 'payments' as const;
  readonly docsUrl = 'https://stripe.com/docs/api';
  readonly summary = 'Payments: keys, products, prices and a deduplicated webhook endpoint.';

  isEnabled(config: VibeConfig): boolean {
    return config.services.payments === 'stripe';
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------

  async authenticate(options: SetupOptions): Promise<void> {
    ui.heading('Stripe Setup');

    const existing = (await getCredentials('stripe')) ?? {
      defaultEnvironment: 'test' as StripeEnvironment,
    };

    if (existing.test && existing.live && !options.reconfigure) {
      logger.success('Already configured (test and live)');
      return;
    }

    const environments = await ui.multiselect<StripeEnvironment>({
      message: 'Stripe environment (configure one or both)',
      advanced: true,
      options: [
        { value: 'test', label: 'Test', hint: 'sk_test_... - safe to experiment with' },
        { value: 'live', label: 'Live', hint: 'sk_live_... - real money' },
      ],
      initialValues: ['test'],
      required: true,
      fallback: ['test'],
    });

    const cliAvailable = await hasCommand('stripe');
    const method = await ui.select<'cli' | 'key'>({
      message: 'Authentication',
      advanced: true,
      options: [
        {
          value: 'cli',
          label: 'Stripe CLI login',
          hint: cliAvailable ? 'reuses your `stripe login` session' : '`stripe` is not installed',
        },
        { value: 'key', label: 'Secret API Key', hint: 'paste keys from the dashboard' },
      ],
      initialValue: cliAvailable ? 'cli' : 'key',
      fallback: 'key',
    });

    if (method === 'cli' && cliAvailable) {
      const loggedIn = await readStripeCliKey('test');
      if (!loggedIn) {
        logger.info('Launching `stripe login` - confirm the pairing code in your browser.');
        await runStripeLogin();
      }
    }

    const record: StripeCredentials = { ...existing };
    let accountName = existing.accountName ?? '';
    let accountId = existing.accountId ?? '';

    for (const environment of environments) {
      logger.print('');
      logger.print(`  ${environment === 'live' ? 'Live' : 'Test'} mode`);

      let secretKey = method === 'cli' ? await readStripeCliKey(environment) : null;

      if (secretKey) {
        logger.step(`Found a ${environment}-mode key in your Stripe CLI configuration`);
      } else {
        if (method === 'cli') {
          logger.warn(`Could not read a ${environment}-mode key from the Stripe CLI.`);
        }
        logger.info(`Copy your keys from ${STRIPE_API_KEYS_URL}`);
        secretKey = await ui.password({
          message: `Secret Key (${environment})`,
          envVar: environment === 'live' ? 'STRIPE_LIVE_SECRET_KEY' : 'STRIPE_TEST_SECRET_KEY',
          validate: (value) =>
            /^(sk|rk)_(test|live)_/.test(value) ? undefined : 'Expected a key starting with sk_ or rk_.',
        });
      }

      assertKeyEnvironment(secretKey, environment);
      registerSecret(secretKey);

      const publishableKey = await ui.password({
        message: `Publishable Key (${environment}) - optional`,
        envVar:
          environment === 'live'
            ? 'STRIPE_LIVE_PUBLISHABLE_KEY'
            : 'STRIPE_TEST_PUBLISHABLE_KEY',
        optional: true,
        validate: (value) =>
          !value || /^pk_(test|live)_/.test(value) ? undefined : 'Expected a key starting with pk_.',
      });

      if (publishableKey) assertPublishableKey(publishableKey, environment);

      if (!options.skipValidation) {
        const account = await ui.withSpinner(`Validating Stripe ${environment} account`, async () =>
          fetchAccount(secretKey as string),
        );
        accountName = account.name;
        accountId = account.id;

        logger.success('Stripe authentication successful');
        logger.success(`Account: ${account.name}`);
        logger.success(`${environment === 'live' ? 'Live' : 'Test'} mode available`);

        if (environment === 'live' && !account.chargesEnabled) {
          logger.warn('This account cannot accept charges yet - complete Stripe onboarding first.');
        }
      }

      record[environment] = { secretKey, publishableKey: publishableKey || undefined };
    }

    record.accountId = accountId || undefined;
    record.accountName = accountName || undefined;
    record.defaultEnvironment = environments.includes('test') ? 'test' : 'live';

    await saveCredentials('stripe', record, {
      account: accountName || undefined,
      details: {
        test: record.test ? 'configured' : 'not configured',
        live: record.live ? 'configured' : 'not configured',
      },
    });

    logger.success('Stripe credentials stored securely');
  }

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  async validate(): Promise<ValidationResult> {
    const credentials = await getCredentials('stripe');
    if (!credentials || (!credentials.test && !credentials.live)) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: 'Stripe is not configured',
        fix: ['Run: vibe-deploy setup'],
      };
    }

    const checks: string[] = [];
    const warnings: string[] = [];
    let account = credentials.accountName;

    for (const environment of ['test', 'live'] as StripeEnvironment[]) {
      const record = credentials[environment];
      if (!record) {
        warnings.push(`${environment} mode is not configured.`);
        continue;
      }

      try {
        const info = await fetchAccount(record.secretKey);
        account = info.name;
        checks.push(`Stripe ${environment} mode authenticated (${info.name})`);
        if (!record.publishableKey) {
          warnings.push(
            `No ${environment} publishable key stored - NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY will not be set.`,
          );
        }
      } catch (error) {
        return {
          ok: false,
          checks,
          warnings,
          error: `${environment} key rejected: ${error instanceof Error ? error.message : String(error)}`,
          fix: ['Run: vibe-deploy setup', 'Then reconfigure Stripe with fresh keys.'],
        };
      }
    }

    return { ok: checks.length > 0, checks, warnings, account };
  }

  // -------------------------------------------------------------------------
  // Deployment
  // -------------------------------------------------------------------------

  private environmentFor(config: VibeConfig): StripeEnvironment {
    return config.payments?.stripe.environment ?? 'test';
  }

  async plan(context: DeploymentContext): Promise<PlannedAction[]> {
    const settings = context.config.payments?.stripe;
    if (!settings) return [];

    const environment = this.environmentFor(context.config);
    const actions: PlannedAction[] = [
      {
        provider: 'stripe',
        kind: 'verify',
        title: `Use Stripe ${environment} mode`,
        detail: 'Secret key stays server-side; only the publishable key is exposed to the browser.',
      },
    ];

    if (settings.createProducts && settings.products.length > 0) {
      actions.push({
        provider: 'stripe',
        kind: 'reuse',
        title: `Create or reuse ${settings.products.length} product(s)`,
        detail: 'Matched by metadata so repeated deploys never duplicate them.',
      });
    }

    if (settings.webhook.enabled) {
      const url = context.deploymentUrl
        ? `${context.deploymentUrl}${settings.webhook.path}`
        : `https://<deployment-url>${settings.webhook.path}`;
      const known = context.state.stripe?.[environment]?.webhookEndpointId;
      actions.push({
        provider: 'stripe',
        kind: known ? 'reuse' : 'create',
        title: known ? 'Reuse existing webhook endpoint' : 'Create webhook endpoint',
        detail: url,
      });
    }

    return actions;
  }

  async provision(context: DeploymentContext): Promise<void> {
    const settings = context.config.payments?.stripe;
    if (!settings) return;

    const environment = this.environmentFor(context.config);
    const { stripe } = await stripeClient(environment);

    logger.success(`Stripe configured (${environment} mode)`);

    if (settings.createProducts && settings.products.length > 0) {
      await this.ensureProducts(context, stripe, environment, settings.products);
    }

    if (settings.webhook.enabled) {
      await this.ensureWebhook(context, stripe, environment);
    }
  }

  /** Creates or reuses catalogue entries, matching on metadata. */
  private async ensureProducts(
    context: DeploymentContext,
    stripe: Stripe,
    environment: StripeEnvironment,
    products: StripeProduct[],
  ): Promise<void> {
    const stateForEnvironment = context.state.stripe?.[environment] ?? {};
    const productIds: Record<string, string> = { ...(stateForEnvironment.productIds ?? {}) };
    const priceIds: Record<string, string> = { ...(stateForEnvironment.priceIds ?? {}) };

    // Creating catalogue entries in live mode is real money: ask once, and only
    // when something would actually be created. Scripts need --yes or --force.
    let liveApproved: boolean | undefined;
    const mayCreate = async (what: string): Promise<boolean> => {
      if (environment !== 'live') return true;
      liveApproved ??= await ui.confirm({
        message: 'Create products and prices in Stripe LIVE mode? Customers will pay real money.',
        initialValue: false,
        fallback: context.assumeYes || context.force,
      });
      if (!liveApproved) logger.warn(`Skipped creating ${what} in Stripe live mode (not confirmed).`);
      return liveApproved;
    };

    // Saved after every create: a later failure must not lose the new id, or a
    // retry would create a duplicate (product search is eventually consistent).
    const persist = () =>
      context.saveState((state) => {
        state.stripe = state.stripe ?? {};
        state.stripe[environment] = { ...state.stripe[environment], productIds: { ...productIds }, priceIds: { ...priceIds } };
      });

    for (const product of products) {
      let productId: string | undefined = productIds[product.key];

      // Confirm the recorded product still exists before trusting it.
      if (productId) {
        const existing = await stripe.products.retrieve(productId).catch(() => null);
        if (!existing || existing.deleted) productId = undefined;
      }

      if (!productId) {
        const search = await stripe.products
          .search({ query: `metadata['${VIBE_KEY_METADATA}']:'${product.key}'`, limit: 1 })
          .catch(() => null);

        const found = search?.data?.[0];
        if (found) {
          productId = found.id;
          logger.step(`Reusing product "${product.name}"`);
        } else {
          if (!(await mayCreate(`product "${product.name}"`))) continue;
          const created = await stripe.products.create({
            name: product.name,
            description: product.description,
            metadata: { [VIBE_KEY_METADATA]: product.key },
          });
          productId = created.id;
          productIds[product.key] = productId;
          await persist();
          logger.success(`Product created: ${product.name}`);
        }
        productIds[product.key] = productId;
      } else {
        logger.step(`Reusing product "${product.name}"`);
      }

      for (const price of product.prices) {
        const key = priceKey(product.key, price.amount, price.currency, price.interval);
        const recorded = priceIds[key];

        if (recorded) {
          const existing = await stripe.prices.retrieve(recorded).catch(() => null);
          if (existing && existing.active) continue;
        }

        // Look for a matching active price before creating another one.
        const list = await stripe.prices.list({ product: productId, active: true, limit: 100 });
        const match = list.data.find(
          (candidate) =>
            candidate.unit_amount === price.amount &&
            candidate.currency === price.currency.toLowerCase() &&
            (candidate.recurring?.interval ?? undefined) === price.interval,
        );

        if (match) {
          priceIds[key] = match.id;
          continue;
        }

        if (!(await mayCreate(`a price for "${product.name}"`))) continue;
        const created = await stripe.prices.create({
          product: productId,
          unit_amount: price.amount,
          currency: price.currency.toLowerCase(),
          nickname: price.nickname,
          ...(price.interval ? { recurring: { interval: price.interval } } : {}),
          metadata: { [VIBE_KEY_METADATA]: key },
        });
        priceIds[key] = created.id;
        await persist();
        logger.success(
          `Price created: ${product.name} ${(price.amount / 100).toFixed(2)} ${price.currency.toUpperCase()}${
            price.interval ? `/${price.interval}` : ''
          }`,
        );
      }
    }

    await persist();
  }

  /**
   * Creates the webhook endpoint, or reuses the one already pointing at this
   * deployment. Never creates a second endpoint for the same URL.
   */
  private async ensureWebhook(
    context: DeploymentContext,
    stripe: Stripe,
    environment: StripeEnvironment,
  ): Promise<void> {
    const settings = context.config.payments?.stripe;
    if (!settings) return;

    // With no website the webhook goes to the backend; its address is only
    // known once the Render service exists, so its first deploy skips this.
    const base =
      context.config.deployment.provider === 'none'
        ? (context.backendUrl ?? context.state.render?.url)
        : (context.deploymentUrl ?? context.state.vercel?.productionUrl);
    if (!base) {
      logger.warn('Deployment URL is not known yet - skipping webhook configuration this run; the next deploy sets it up.');
      return;
    }

    const url = `${base.replace(/\/$/, '')}${settings.webhook.path}`;
    const events = settings.webhook.events.length > 0 ? settings.webhook.events : undefined;

    const credentials = await getCredentials('stripe');
    if (!credentials) return;

    const secretStoreKey = webhookSecretKey(context.config.projectName, environment);
    const storedSecret = credentials.webhookSecrets?.[secretStoreKey];

    // The stored secret belongs to one endpoint. Older versions did not record
    // which, so fall back to the endpoint this project last used.
    const secretEndpointId =
      credentials.webhookEndpointIds?.[secretStoreKey] ?? context.state.stripe?.[environment]?.webhookEndpointId;
    const endpoints = await stripe.webhookEndpoints.list({ limit: 100 }).autoPagingToArray({ limit: 10_000 });
    const owned = secretEndpointId ? endpoints.find((endpoint) => endpoint.id === secretEndpointId) : undefined;
    const existing = owned ?? endpoints.find((endpoint) => endpoint.url === url);
    // Reuse only when the secret on this machine is the one for this endpoint:
    // another machine (or the dashboard) may have recreated it since.
    const secretMatches = Boolean(storedSecret && existing && (!secretEndpointId || existing.id === secretEndpointId));

    if (existing && secretMatches) {
      logger.success('Stripe webhook already configured');
      logger.step('Reusing existing webhook');

      // Keep the address and subscribed events in sync without recreating the
      // endpoint (recreating would change its signing secret).
      const currentEvents = new Set(existing.enabled_events);
      const wantedEvents = settings.webhook.events;
      const eventsChanged =
        wantedEvents.length > 0 && wantedEvents.some((event) => !currentEvents.has(event as Stripe.WebhookEndpointUpdateParams.EnabledEvent));
      const urlChanged = existing.url !== url;

      if (eventsChanged || urlChanged) {
        await stripe.webhookEndpoints.update(existing.id, {
          ...(urlChanged ? { url } : {}),
          ...(eventsChanged ? { enabled_events: wantedEvents as Stripe.WebhookEndpointUpdateParams.EnabledEvent[] } : {}),
        });
        if (urlChanged) logger.step(`Webhook moved to ${url}`);
        if (eventsChanged) logger.step('Webhook event list updated');
      }

      if (!credentials.webhookEndpointIds?.[secretStoreKey] && !(await isReadOnlyStore())) {
        await saveCredentials('stripe', {
          ...credentials,
          webhookEndpointIds: { ...(credentials.webhookEndpointIds ?? {}), [secretStoreKey]: existing.id },
        });
      }
      await context.saveState((state) => {
        state.stripe = state.stripe ?? {};
        state.stripe[environment] = {
          ...state.stripe[environment],
          webhookEndpointId: existing.id,
          webhookUrl: url,
        };
      });
      return;
    }

    // CI reads its credentials from a read-only bundle: a new signing secret
    // could not be saved, so every later run would recreate the endpoint again.
    if (await isReadOnlyStore()) {
      throw new VibeError(
        existing
          ? "The Stripe webhook's signing secret in VIBE_DEPLOY_CREDENTIALS does not match the endpoint"
          : 'The Stripe webhook endpoint does not exist yet',
        {
          provider: 'stripe',
          reason: existing
            ? 'The endpoint was recreated (on a computer or in the Stripe dashboard) after the credentials were uploaded to GitHub. CI never recreates it: the new secret could not be saved.'
            : `No endpoint matches ${url}. CI never creates one: its signing secret could not be saved, so every run would make another.`,
          fix: [
            'Run on your computer: vibe-deploy deploy  (it reuses or creates the endpoint and keeps its secret)',
            'Then upload the current values: vibe-deploy ci --refresh',
            'Then re-run this workflow.',
          ],
          changesMade: true,
        },
      );
    }

    if (existing) {
      // Stripe will not reveal an existing endpoint's signing secret, and the
      // application cannot verify webhooks without it.
      logger.warn(
        storedSecret
          ? 'The webhook endpoint was recreated elsewhere (another computer or the Stripe dashboard); the signing secret on this machine no longer matches it.'
          : 'A webhook endpoint exists for this URL, but its signing secret is not on this machine.',
      );
      const recreate = await ui.confirm({
        message: 'Recreate the endpoint to obtain a new signing secret?',
        advanced: true,
        initialValue: true,
        fallback: true,
      });

      if (!recreate) {
        logger.warn('Keeping the existing endpoint. STRIPE_WEBHOOK_SECRET will not be updated.');
        await context.saveState((state) => {
          state.stripe = state.stripe ?? {};
          state.stripe[environment] = {
            ...state.stripe[environment],
            webhookEndpointId: existing.id,
            webhookUrl: url,
          };
        });
        return;
      }

      await stripe.webhookEndpoints.del(existing.id);
      logger.step('Removed the previous endpoint');
    }

    const created = await stripe.webhookEndpoints.create({
      url,
      enabled_events: (events ?? ['checkout.session.completed']) as Stripe.WebhookEndpointCreateParams.EnabledEvent[],
      description: `vibe-deploy: ${context.config.projectName}`,
      metadata: { [VIBE_KEY_METADATA]: context.config.projectName },
    });

    const secret = created.secret;
    if (!secret) {
      throw new VibeError('Stripe did not return a webhook signing secret', {
        provider: 'stripe',
        fix: ['Create the endpoint manually in the Stripe dashboard and re-run the deploy.'],
        changesMade: true,
      });
    }

    registerSecret(secret);
    logger.success('Stripe webhook configured');

    const updated: StripeCredentials = {
      ...credentials,
      webhookSecrets: { ...(credentials.webhookSecrets ?? {}), [secretStoreKey]: secret },
      webhookEndpointIds: { ...(credentials.webhookEndpointIds ?? {}), [secretStoreKey]: created.id },
    };
    await saveCredentials('stripe', updated, {
      account: credentials.accountName,
      details: {
        test: updated.test ? 'configured' : 'not configured',
        live: updated.live ? 'configured' : 'not configured',
      },
    });

    await context.saveState((state) => {
      state.stripe = state.stripe ?? {};
      state.stripe[environment] = {
        ...state.stripe[environment],
        webhookEndpointId: created.id,
        webhookUrl: url,
      };
    });
  }

  async configureEnvironment(context: DeploymentContext): Promise<EnvVarSpec[]> {
    const settings = context.config.payments?.stripe;
    if (!settings) return [];

    const environment = this.environmentFor(context.config);
    const credentials = await getCredentials('stripe');
    if (!credentials) return [];

    const record = environmentCredentials(credentials, environment);
    const specs: EnvVarSpec[] = [
      {
        key: 'STRIPE_SECRET_KEY',
        value: record.secretKey,
        targets: ['production', 'preview', 'development'],
        sensitive: true,
        source: 'stripe',
        description: `Stripe ${environment}-mode secret key. Server-side only.`,
      },
    ];

    if (record.publishableKey) {
      specs.push({
        key: 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY',
        value: record.publishableKey,
        targets: ['production', 'preview', 'development'],
        // Publishable keys are designed to be public - this is the one Stripe
        // value that may safely reach the browser.
        sensitive: false,
        source: 'stripe',
        description: 'Stripe publishable key (safe for client-side use).',
      });
    }

    const secret = credentials.webhookSecrets?.[webhookSecretKey(context.config.projectName, environment)];
    if (settings.webhook.enabled && secret) {
      specs.push({
        key: 'STRIPE_WEBHOOK_SECRET',
        value: secret,
        targets: ['production', 'preview', 'development'],
        sensitive: true,
        source: 'stripe',
        description: 'Signing secret used to verify incoming Stripe webhooks.',
      });
    }

    return specs;
  }
}

export const stripeProvider = new StripeProvider();
