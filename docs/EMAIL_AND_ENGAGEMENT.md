# Email and Engagement

Email is how an app brings people back. The most common failure is quiet:
everything "works", but mail only reaches you, or lands in spam, because the
sending domain was never verified.

## Your own sending domain

```ts
email: {
  resend: {
    fromEmail: "hello@acme.dev",
    domain: "acme.dev",
  },
}
```

With `domain` set, every deploy:

1. Looks the domain up in Resend and **adds it if it is missing** (once - it
   is matched by name).
2. Asks Resend to check its DNS again.
3. Prints the DNS records that are still pending:

```text
! Sending domain acme.dev is not verified yet (pending). Add these DNS records at your domain provider:
!   TXT  send  v=spf1 include:amazonses.com ~all
!   MX  send  feedback-smtp.us-east-1.amazonses.com
!   TXT  resend._domainkey  p=MIGfMA0GCSqGSIb3DQEB...
! DNS changes can take a while; the next deploy checks again.
```

Adding the records is up to you: Vibe Deploy does not have access to your
domain registrar. DNS can take from minutes to a couple of days. A pending
domain, or a Resend error while setting it up, never fails a deploy.

The domain's id and status are kept in `.vibe-deploy/state.json`.
`marketing-check --verify` asks Resend for the current status.

## What the check looks for

| Check | Ready when |
| --- | --- |
| Resend configured | Selected, and its key is on this computer |
| Sender address | `fromEmail` set, on the same domain as `domain` |
| Sending domain | Verified in Resend. `onboarding@resend.dev` only delivers to your own address |
| Email kinds | Welcome, password reset, verification, receipts: detected by file names and subjects |
| Newsletter | Detected (Resend audiences/contacts, a subscribe route). With one, an unsubscribe link is required |
| Scheduled emails | Cron / queue code detected (reported, never created) |

Email kinds are only detected; nothing is generated. An app without a
newsletter is not "missing" one: the check says it does not create one and
leaves it optional.

## Lifecycle emails

Reminders and re-engagement need something that runs on a schedule. Vibe
Deploy does not run a scheduler or any hosted service. Use what your host
provides (Vercel Cron, a Render cron job) and call your own email code.
