# Setup

Everything in this document happens once per machine.

```bash
npm install
npm run build
npm link

vibe-deploy setup
```

`setup` shows where credentials will be stored, asks which providers you want,
then walks through each one. You can re-run it any time - already-configured
providers are left alone unless you ask to reconfigure them.

```bash
vibe-deploy setup --only stripe,resend   # configure a subset
vibe-deploy setup --reconfigure          # redo everything
vibe-deploy setup --offline              # skip live API validation
```

---

## GitHub

```text
GitHub Setup
────────────────────────

Authentication:

> GitHub CLI
  Personal Access Token

Default repository visibility:

> Private
  Public
```

**GitHub CLI** (recommended). If `gh` is installed but not signed in,
`vibe-deploy` runs `gh auth login` for you. No token is copied into our
store - it is read from `gh` on demand, so signing out of `gh` revokes our
access too.

**Personal Access Token.** Create one at
<https://github.com/settings/tokens>.

- Classic token: tick the **repo** scope.
- Fine-grained token: **Contents** read/write and **Administration**
  read/write on the repositories (or organisation) you deploy to.

The token is validated against `GET /user`, and missing scopes are reported
before you rely on them.

---

## Vercel

```text
Vercel Setup
────────────────────────

How would you like to authenticate?

> Vercel CLI login
  Vercel API Token

Vercel Team:
[Personal Account ▼]
```

**Vercel CLI login** runs `vercel login`, then reuses the token that CLI
session stored, so you do not have to paste anything. If the token cannot be
read from disk, you are asked for an API token instead - `vibe-deploy` never
guesses at CLI internals.

**API Token.** Create one at <https://vercel.com/account/tokens>. Give it
access to the scope (personal or team) you deploy into.

After validation you pick the scope:

```text
✓ Vercel authentication successful
✓ Account detected: your-username
✓ Team/project access confirmed (personal account)
```

Installing the Vercel CLI (`npm i -g vercel`) is optional but recommended: it
lets `vibe-deploy` build **locally**, so build errors appear in your terminal
instead of in a web dashboard. Without it, deployments are triggered from your
GitHub repository and built on Vercel.

---

## Neon

```text
Neon PostgreSQL
────────────────────────

Authentication method:

> Neon API Key
  Neon CLI Login

Organization:
[Personal ▼]

Default region:
[US East (Ohio) ▼]
```

Create an API key at
<https://console.neon.tech/app/settings/api-keys>.

The Neon CLI option runs `neonctl auth` for convenience, but the CLI stores a
browser session rather than a reusable key, so you are still asked for an API
key - that is what lets deployments run unattended.

Available regions include US East (Virginia/Ohio), US West, **Canada
(Central)**, Europe (Frankfurt/London), Asia Pacific (Singapore/Sydney) and
two Azure regions.

Per project, `vibe-deploy init` asks whether to create a new database or
attach to an existing Neon project. Connection strings are fetched fresh on
every deploy and never written into your project.

---

## Stripe

```text
Stripe Setup
────────────────────────

Stripe environment:

◉ Test
◯ Live

Authentication:

> Stripe CLI login
  Secret API Key
```

You can configure **test**, **live**, or both. They are stored separately and
never mixed: pasting an `sk_live_` key while "Test" is selected is rejected
with an explanation rather than silently accepted.

Keys come from <https://dashboard.stripe.com/apikeys>. Make sure the dashboard
is in the mode you are configuring - the test/live toggle changes which keys
it shows.

For each environment you provide:

- **Secret key** (`sk_test_…` / `sk_live_…`) - server-side only
- **Publishable key** (`pk_test_…` / `pk_live_…`) - optional, safe for the
  browser

The **Stripe CLI login** option runs `stripe login` and then reads the key
from your CLI configuration when it can.

After validation:

```text
✓ Stripe authentication successful
✓ Account: My Stripe Account
✓ Test mode available
```

Per project, `vibe-deploy init` asks which environment to use, whether to
create products automatically, and whether to configure the webhook.

---

## Cloudflare R2

```text
Cloudflare R2
────────────────────────

Account ID:
[********************************]

Access Key ID:
[********************************]

Secret Access Key:
[********************************]
```

Create an **R2 API token** at
<https://dash.cloudflare.com/?to=/:account/r2/api-tokens> with *Object Read &
Write* permission. Cloudflare shows you an Access Key ID and a Secret Access
Key - these are S3-compatible credentials, which is what R2's S3 API expects.

The **Account ID** is the 32-character hex string in your Cloudflare dashboard
URL.

The optional **Cloudflare API Token** is only needed to turn on R2's managed
public URL (`pub-….r2.dev`) automatically. Without it, public buckets require
one manual click in the dashboard, and `vibe-deploy` prints exactly where.

Default public access is **private**: objects are served through short-lived
signed URLs rather than being world-readable.

---

## Resend

```text
Resend Setup
────────────────────────

API Key:
[********************************]

Default From Email:
[hello@example.com]
```

Create a key at <https://resend.com/api-keys>.

The key is validated by listing your domains, and the CLI warns if your
sender address uses a domain that is not verified - the most common reason
email silently fails in production.

Without a verified domain you can only send from `onboarding@resend.dev`,
which is offered as the default.

---

## Where credentials are stored

| OS | Backend |
| --- | --- |
| macOS | Keychain, via the built-in `security` tool |
| Windows | DPAPI per-user encryption (same mechanism as Credential Manager) |
| Linux | Secret Service / libsecret, via `secret-tool` |
| Fallback | AES-256-GCM encrypted file |

No native modules are compiled, so `npm install` is fast and works on every
Node version.

Check what is configured:

```bash
vibe-deploy credentials        # which providers, and where secrets live
vibe-deploy credentials test   # validate each one against its API
```

Neither command ever prints a secret value.

See [SECURITY.md](SECURITY.md) for the threat model, and for how to strengthen
the fallback store with `VIBE_DEPLOY_PASSPHRASE`.

---

## Removing credentials

```bash
vibe-deploy logout                 # pick interactively
vibe-deploy logout stripe resend   # specific providers
vibe-deploy logout --all           # everything
```

This deletes the local copy. It does **not** revoke the tokens - do that in
each provider's dashboard.

---

## Non-interactive setup (CI)

Every prompt has an environment variable equivalent:

| Variable | Provider |
| --- | --- |
| `GITHUB_TOKEN` | GitHub |
| `VERCEL_TOKEN` | Vercel |
| `NEON_API_KEY` | Neon |
| `STRIPE_TEST_SECRET_KEY`, `STRIPE_TEST_PUBLISHABLE_KEY` | Stripe (test) |
| `STRIPE_LIVE_SECRET_KEY`, `STRIPE_LIVE_PUBLISHABLE_KEY` | Stripe (live) |
| `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Cloudflare R2 |
| `CLOUDFLARE_API_TOKEN` | Cloudflare (optional) |
| `RESEND_API_KEY`, `RESEND_FROM_EMAIL` | Resend |

```bash
vibe-deploy setup --yes --only vercel,neon
vibe-deploy deploy --yes
```

`--yes` also engages automatically when stdin is not a TTY or `CI=true`.
Destructive migrations still refuse to run non-interactively unless you pass
`--force`.
