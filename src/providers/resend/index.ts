/**
 * Resend provider.
 *
 * Email is the simplest integration in the toolkit: nothing is created
 * remotely, there is only a key to validate and two environment variables to
 * publish.
 *
 * The API key is server-only. It is never exposed through a public variable -
 * a Resend key in the browser bundle lets anyone send mail as your domain.
 */
import { Resend } from 'resend';
import type { VibeConfig } from '../../config/schema.js';
import { getCredentials, saveCredentials } from '../../credentials/manager.js';
import type { ResendCredentials } from '../../credentials/types.js';
import { logger } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { AuthError, VibeError } from '../../utils/errors.js';
import { registerSecret } from '../../utils/mask.js';
import { isEmail } from '../../utils/slug.js';
import type { EnvVarSpec } from '../../environment/manifest.js';
import type {
  DeploymentContext,
  PlannedAction,
  Provider,
  SetupOptions,
  ValidationResult,
} from '../types.js';

export const RESEND_API_KEYS_URL = 'https://resend.com/api-keys';

export interface ResendCheck {
  domains: Array<{ name: string; status: string }>;
}

/**
 * Verifies a key by listing domains - a read-only call that works for both
 * full-access and sending-only keys.
 */
export async function verifyResendKey(apiKey: string): Promise<ResendCheck> {
  registerSecret(apiKey);
  const resend = new Resend(apiKey);

  const response = await resend.domains.list();

  if (response.error) {
    const message = response.error.message ?? String(response.error);
    if (/api key|unauthorized|invalid/i.test(message)) {
      throw new AuthError('Resend', 'The API key was rejected.', {
        fix: [`Create a new key at ${RESEND_API_KEYS_URL}`, 'Then re-run: vibe-deploy setup'],
      });
    }
    throw new VibeError('Could not reach the Resend API', {
      provider: 'resend',
      reason: message,
      fix: ['Check your network connection and try again.'],
    });
  }

  const data = response.data as unknown as
    | { data?: Array<{ name: string; status: string }> }
    | Array<{ name: string; status: string }>
    | null;

  const domains = Array.isArray(data) ? data : (data?.data ?? []);
  return { domains };
}

class ResendProvider implements Provider {
  readonly id = 'resend' as const;
  readonly title = 'Resend';
  readonly category = 'email' as const;
  readonly docsUrl = 'https://resend.com/docs/api-reference';
  readonly summary = 'Transactional email: API key and verified sender address.';

  isEnabled(config: VibeConfig): boolean {
    return config.services.email === 'resend';
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------

  async authenticate(options: SetupOptions): Promise<void> {
    ui.heading('Resend Setup');

    const existing = await getCredentials('resend');
    if (existing && !options.reconfigure) {
      logger.success('Already configured');
      return;
    }

    logger.info(`Create an API key at ${RESEND_API_KEYS_URL}`);

    const apiKey = await ui.password({
      message: 'API Key',
      envVar: 'RESEND_API_KEY',
      validate: (value) =>
        value.startsWith('re_') ? undefined : 'Resend API keys start with "re_".',
    });
    registerSecret(apiKey);

    let domains: ResendCheck['domains'] = [];
    if (!options.skipValidation) {
      const result = await ui.withSpinner('Validating Resend credentials', async () =>
        verifyResendKey(apiKey),
      );
      domains = result.domains;

      logger.success('Resend authentication successful');
      if (domains.length > 0) {
        const verified = domains.filter((domain) => domain.status === 'verified');
        logger.success(`Domains: ${domains.length} (${verified.length} verified)`);
      } else {
        logger.warn('No domains configured - you can only send from onboarding@resend.dev for now.');
      }
    }

    const suggested =
      domains.find((domain) => domain.status === 'verified')?.name ??
      domains[0]?.name;

    const fromEmail = await ui.text({
      message: 'Default From Email',
      advanced: true,
      placeholder: suggested ? `hello@${suggested}` : 'onboarding@resend.dev',
      initialValue: suggested ? `hello@${suggested}` : 'onboarding@resend.dev',
      fallback: 'onboarding@resend.dev',
      envVar: 'RESEND_FROM_EMAIL',
      validate: (value) => (isEmail(value) ? undefined : 'Enter a valid email address.'),
    });

    const record: ResendCredentials = { apiKey, fromEmail };
    await saveCredentials('resend', record, {
      account: fromEmail,
      details: { domains: String(domains.length) },
    });

    logger.success('Resend credentials stored securely');
  }

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  async validate(): Promise<ValidationResult> {
    const credentials = await getCredentials('resend');
    if (!credentials) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: 'Resend is not configured',
        fix: ['Run: vibe-deploy setup'],
      };
    }

    try {
      const { domains } = await verifyResendKey(credentials.apiKey);
      const warnings: string[] = [];

      const domainOfSender = credentials.fromEmail.split('@')[1];
      const verified = domains.filter((domain) => domain.status === 'verified');

      if (
        domainOfSender &&
        domainOfSender !== 'resend.dev' &&
        !verified.some((domain) => domain.name === domainOfSender)
      ) {
        warnings.push(
          `Sender domain "${domainOfSender}" is not verified in Resend - delivery will fail.`,
        );
      }

      return {
        ok: true,
        account: credentials.fromEmail,
        checks: [
          'Resend authenticated',
          `From: ${credentials.fromEmail}`,
          `Verified domains: ${verified.length}`,
        ],
        warnings,
      };
    } catch (error) {
      return {
        ok: false,
        checks: [],
        warnings: [],
        error: error instanceof Error ? error.message : String(error),
        fix:
          error instanceof VibeError && error.fix.length > 0
            ? error.fix
            : ['Run: vibe-deploy setup', 'Then reconfigure Resend.'],
      };
    }
  }

  // -------------------------------------------------------------------------
  // Deployment
  // -------------------------------------------------------------------------

  async plan(context: DeploymentContext): Promise<PlannedAction[]> {
    if (!context.config.email) return [];
    const credentials = await getCredentials('resend');
    const from = context.config.email.resend.fromEmail ?? credentials?.fromEmail ?? '(not set)';

    return [
      {
        provider: 'resend',
        kind: 'update',
        title: 'Configure Resend environment variables',
        detail: `From: ${from}`,
      },
    ];
  }

  async provision(context: DeploymentContext): Promise<void> {
    const credentials = await getCredentials('resend');
    if (!credentials) return;

    const from = context.config.email?.resend.fromEmail ?? credentials.fromEmail;
    await context.saveState((state) => {
      state.resend = { ...state.resend, fromEmail: from };
    });

    logger.success('Email configured');
  }

  async configureEnvironment(context: DeploymentContext): Promise<EnvVarSpec[]> {
    const credentials = await getCredentials('resend');
    if (!credentials) return [];

    const from = context.config.email?.resend.fromEmail ?? credentials.fromEmail;

    return [
      {
        key: 'RESEND_API_KEY',
        value: credentials.apiKey,
        targets: ['production', 'preview', 'development'],
        sensitive: true,
        source: 'resend',
        description: 'Resend API key. Server-side only - never expose to the browser.',
      },
      {
        key: 'RESEND_FROM_EMAIL',
        value: from,
        targets: ['production', 'preview', 'development'],
        sensitive: false,
        source: 'resend',
        description: 'Default sender address.',
      },
    ];
  }
}

export const resendProvider = new ResendProvider();
