# Email and Engagement

The usual email failure is quiet: sending "works", but mail only reaches you
or lands in spam because the sending domain was never verified.

## Your sending domain

```ts
email: {
  resend: {
    fromEmail: "hello@acme.dev",
    domain: "acme.dev",
  },
}
```

With `domain` set, each deploy adds it to Resend if missing, asks Resend to
re-check DNS, and prints the records still pending (details:
[PROVIDERS.md](PROVIDERS.md#resend)):

```text
⚠ Sending domain acme.dev is not verified yet (pending). Add these DNS records at your domain provider:
⚠   TXT  send  v=spf1 include:amazonses.com ~all
⚠   MX  send  feedback-smtp.us-east-1.amazonses.com
⚠   TXT  resend._domainkey  p=MIGfMA0GCSqGSIb3DQEB...
⚠ DNS changes can take a while; the next deploy checks again.
```

Adding the records at your domain provider is up to you. A pending domain, or
a Resend error here, never fails a deploy. Managing domains needs a
full-access Resend key; a sending-only key gets a warning.

## What is checked

The Engagement part of [marketing-check](MARKETING_READINESS.md). Without
Resend and without any email-sending code, it shows a single optional
"Email provider" line instead of the first three rows.

| Check | Status |
| --- | --- |
| Resend configured | `[✓]` when `services.email` is `resend` and its key is on this computer; `[!]` otherwise (including email-sending code with no provider) |
| Sender address | `[!]` when `email.resend.fromEmail` is not set |
| Sending domain | `[!]` when sending from `@resend.dev` (delivers only to your own address) or when `domain` is not set; otherwise `[?]` until a deploy records it verified. `--verify` asks Resend directly: `[✓]` verified, else `[!]` |
| Sender matches domain | `[!]` when `fromEmail` is not on `domain` or a subdomain of it |
| Welcome, password reset, verification, receipts | Detected from file names and code patterns; reported only, never generated or scored |
| Newsletter | Detected from `newsletter` / `subscribe` files, Resend audiences/contacts, or a mailing list. `[!]` when found without an unsubscribe link or `List-Unsubscribe` header |
| Scheduled emails | `[✓]` with `crons` in `vercel.json` or a scheduler package (`node-cron`, `bullmq`, `inngest`, `@trigger.dev/sdk`, `@upstash/qstash`, `celery`...); optional |

Configuring Resend never counts as having a newsletter, and nothing here
creates one.

## Lifecycle emails

Reminders and re-engagement need something that runs on a schedule. Vibe
Deploy runs no scheduler or hosted service: use your host's (Vercel Cron, a
Render cron job) to call your own email code.
