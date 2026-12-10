/**
 * Engagement & email: is a provider configured, can it send from a real
 * domain, and which kinds of email does the app actually have?
 *
 * Three things are kept apart: provisioning the provider (Resend), the app's
 * own email code (welcome, reset...), and campaigns (newsletters). Configuring
 * Resend never counts as having a newsletter.
 */
import type { VibeConfig } from '../config/schema.js';
import type { ProjectState } from '../deployment/state.js';
import type { ProjectFiles } from './project-files.js';
import type { MarketingCheck } from './types.js';

const EMAIL_KINDS: Array<{ id: string; label: string; pattern: RegExp }> = [
  { id: 'welcome', label: 'Welcome email', pattern: /welcome[-_ ]?email|WelcomeEmail|subject:\s*['"`][^'"`]*welcome/i },
  { id: 'reset', label: 'Password reset email', pattern: /reset[-_ ]?password|password[-_ ]?reset|ResetPassword(Email)?/i },
  { id: 'verify', label: 'Email verification', pattern: /verify[-_ ]?email|email[-_ ]?verification|magic[-_ ]?link|VerificationEmail/i },
  { id: 'receipt', label: 'Receipts and billing emails', pattern: /receipt|invoice[-_ ]?email|payment[-_ ]?(failed|succeeded)[-_ ]?email|PaymentFailed/i },
];

const SENDING = /resend\.emails\.send|resend\.Emails\.send|sendEmail\(|send_mail\(|nodemailer|@react-email|sgMail\.send|postmark/;

export interface EngagementDetection {
  sendsEmail: string | null;
  kinds: Record<string, string | null>;
  newsletter: string | null;
  unsubscribe: string | null;
  scheduler: string | null;
}

export async function detectEngagement(files: ProjectFiles): Promise<EngagementDetection> {
  const kinds: Record<string, string | null> = {};
  for (const kind of EMAIL_KINDS) {
    kinds[kind.id] = files.paths.find((path) => kind.pattern.test(path) && /\.(tsx?|jsx?|py|html)$/.test(path)) ?? (await files.find(kind.pattern));
  }
  return {
    sendsEmail: await files.find(SENDING),
    kinds,
    newsletter:
      files.paths.find((path) => /(newsletter|subscribe)/i.test(path) && /\.(tsx?|jsx?|py|vue|svelte|astro)$/.test(path)) ??
      (await files.find(/newsletter|audiences?\.(create|contacts)|contacts\.create\(|mailing[-_ ]?list/i)),
    unsubscribe: await files.find(/unsubscribe|List-Unsubscribe/i),
    scheduler:
      files.first(['vercel.json']) && (await files.find(/"crons"\s*:/, /vercel\.json$/))
        ? 'vercel.json (crons)'
        : files.hasDependency('node-cron', 'cron', 'bullmq', 'agenda', 'inngest', '@trigger.dev/sdk', '@upstash/qstash', 'apscheduler', 'celery'),
  };
}

function domainOf(email: string | undefined): string | undefined {
  return email?.split('@')[1]?.toLowerCase();
}

export function engagementChecks(
  config: VibeConfig | null,
  state: ProjectState,
  detection: EngagementDetection,
  resendConnected: boolean,
): MarketingCheck[] {
  const checks: MarketingCheck[] = [];
  const resend = config?.services.email === 'resend';
  const from = config?.email?.resend.fromEmail ?? state.resend?.fromEmail;
  const domain = config?.email?.resend.domain;

  if (!resend && !detection.sendsEmail) {
    checks.push({
      id: 'email.provider',
      area: 'engagement',
      label: 'Email provider',
      status: 'optional',
      advice: 'No email sending found. Optional - add Resend when the app needs signup, reset or receipt emails.',
      weight: 0,
    });
  } else {
    checks.push({
      id: 'email.provider',
      area: 'engagement',
      label: 'Resend configured',
      status: resend && resendConnected ? 'ok' : 'warn',
      advice: !resend
        ? 'The app sends email, but no provider is set up. Turn on Email (Resend) in "Configure this project".'
        : resendConnected
          ? undefined
          : 'Resend is selected but not connected on this computer. Run: vibe-deploy setup',
      technical: detection.sendsEmail ?? undefined,
      weight: 2,
    });

    // Sender identity and domain
    const verified = state.resend?.domainVerified === true && (!domain || state.resend?.domain === domain);
    if (!from) {
      checks.push({ id: 'email.sender', area: 'engagement', label: 'Sender address', status: 'missing', advice: 'Set email.resend.fromEmail, e.g. hello@yourdomain.com.', weight: 2 });
    } else if (/@resend\.dev$/i.test(from)) {
      checks.push({
        id: 'email.domain',
        area: 'engagement',
        label: 'Sending domain',
        status: 'warn',
        advice: 'Mail is sent from onboarding@resend.dev, which only delivers to your own address. Set email.resend.domain and fromEmail to your domain.',
        technical: from,
        weight: 3,
      });
    } else if (!domain) {
      checks.push({
        id: 'email.domain',
        area: 'engagement',
        label: 'Sending domain',
        status: 'warn',
        advice: `Set email.resend.domain to "${domainOf(from)}" - the next deploy adds it to Resend and shows the DNS records to verify it.`,
        technical: from,
        weight: 3,
      });
    } else {
      checks.push({
        id: 'email.domain',
        area: 'engagement',
        label: verified ? 'Sending domain verified' : 'Sending domain not verified',
        status: verified ? 'ok' : 'unverified',
        advice: verified
          ? undefined
          : `Add the DNS records Resend lists for ${domain} at your domain provider, then deploy again (or run: vibe-deploy marketing-check --verify).`,
        technical: `${domain}${state.resend?.domainStatus ? ` (${state.resend.domainStatus})` : ''}`,
        weight: 3,
      });
      if (domainOf(from) && domainOf(from) !== domain.toLowerCase() && !domainOf(from)!.endsWith(`.${domain.toLowerCase()}`)) {
        checks.push({ id: 'email.sender', area: 'engagement', label: 'Sender matches domain', status: 'warn', advice: `fromEmail (${from}) is not on ${domain}; Resend only sends from verified domains.`, weight: 1 });
      }
    }
  }

  for (const kind of EMAIL_KINDS) {
    const found = detection.kinds[kind.id];
    checks.push({
      id: `email.${kind.id}`,
      area: 'engagement',
      label: found ? `${kind.label} detected` : `${kind.label} not detected`,
      status: found ? 'ok' : 'optional',
      advice: found ? undefined : 'Needs app code - Vibe Deploy configures the provider, not the email itself.',
      technical: found ?? undefined,
      weight: 0,
    });
  }

  checks.push({
    id: 'email.newsletter',
    area: 'engagement',
    label: detection.newsletter ? 'Newsletter detected' : 'Newsletter not detected',
    status: detection.newsletter ? (detection.unsubscribe ? 'ok' : 'warn') : 'optional',
    advice: !detection.newsletter
      ? 'Optional. A newsletter needs app code (signup form, stored consent, unsubscribe) - configuring Resend does not create one.'
      : detection.unsubscribe
        ? undefined
        : 'Newsletter code found, but no unsubscribe link or List-Unsubscribe header. Marketing email needs one.',
    technical: detection.newsletter ?? undefined,
    weight: detection.newsletter ? 2 : 0,
  });

  const lifecycle = detection.kinds.receipt || /trial|reminder|inactive/i.test(Object.values(detection.kinds).join(' '));
  checks.push({
    id: 'email.scheduler',
    area: 'engagement',
    label: detection.scheduler ? 'Scheduled jobs' : 'Scheduled emails',
    status: detection.scheduler ? 'ok' : 'optional',
    advice: detection.scheduler
      ? undefined
      : `Optional. Reminder, inactivity and trial-ending emails need a scheduler (Vercel Cron in vercel.json${config?.backend ? ', or a Render cron job' : ''}). ${lifecycle ? '' : 'None needed yet.'}`.trim(),
    technical: typeof detection.scheduler === 'string' ? detection.scheduler : undefined,
    weight: 0,
  });
  return checks;
}
