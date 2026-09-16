/**
 * Email helpers (Resend).
 *
 * RESEND_API_KEY is server-only. A Resend key in the browser bundle lets
 * anyone send mail as your domain, which is why vibe-deploy refuses to
 * publish it under a NEXT_PUBLIC_ name.
 */
import 'server-only';
import { Resend } from 'resend';

let client: Resend | null = null;

function getResend(): Resend {
  if (client) return client;

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error('RESEND_API_KEY is not set. Run `vibe-deploy deploy` to configure Resend.');
  }

  client = new Resend(apiKey);
  return client;
}

export function isEmailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL);
}

export interface SendEmailInput {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
}

export interface SendEmailResult {
  id: string;
}

export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const from = process.env.RESEND_FROM_EMAIL;
  if (!from) {
    throw new Error('RESEND_FROM_EMAIL is not set.');
  }

  const response = await getResend().emails.send({
    from,
    to: input.to,
    subject: input.subject,
    html: input.html,
    text: input.text ?? stripHtml(input.html),
    replyTo: input.replyTo,
  });

  if (response.error) {
    throw new Error(`Resend rejected the message: ${response.error.message}`);
  }
  if (!response.data?.id) {
    throw new Error('Resend returned no message id');
  }

  return { id: response.data.id };
}

/** Minimal welcome email used by the demo. */
export function welcomeTemplate(name: string, appUrl: string): { subject: string; html: string } {
  return {
    subject: `Welcome to Demo SaaS, ${name}`,
    html: [
      '<div style="font-family:system-ui,sans-serif;line-height:1.6;color:#111">',
      `<h1 style="font-size:20px;margin:0 0 12px">Welcome, ${escapeHtml(name)}</h1>`,
      '<p>Your account is ready. This message was sent through Resend by an app deployed with vibe-deploy.</p>',
      `<p><a href="${escapeHtml(appUrl)}" style="color:#2563eb">Open the app</a></p>`,
      '</div>',
    ].join(''),
  };
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
