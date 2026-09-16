# Troubleshooting

Start here:

```bash
vibe-deploy doctor
```

It checks the toolchain, the credential store, and every configured provider,
and prints the fix for anything it finds. Add `--debug` to any command for a
stack trace.

---

## Installation

### `vibe-deploy: command not found`

`npm link` did not put the binary on your PATH, or the build has not run.

```bash
npm install
npm run build
npm link
```

Check where npm puts global binaries and that it is on your PATH:

```bash
npm bin -g
```

On Windows this is usually `%APPDATA%\npm`.

### `Node 20+ is required`

Check with `node -v`. Install 20.9 or newer from <https://nodejs.org>. The
toolkit uses the global `fetch` and other APIs that older versions lack.

---

## Setup

### "No OS keychain was found on this machine"

You are on a system without a Secret Service daemon - typically a headless
Linux box or a container. Secrets fall back to an encrypted file.

Strengthen it with a passphrase:

```bash
export VIBE_DEPLOY_PASSPHRASE='a long passphrase you do not use elsewhere'
vibe-deploy setup
```

Set the same variable whenever you run `vibe-deploy` afterwards. See
[SECURITY.md](SECURITY.md#the-encrypted-file-fallback).

### "This credential store was created with VIBE_DEPLOY_PASSPHRASE set"

The store was written with a passphrase and you are now running without it (or
the reverse). Set the variable again, or start fresh:

```bash
rm ~/.vibe-deploy/credentials.enc
vibe-deploy setup
```

### GitHub: "The token was rejected (401 Unauthorized)"

The token is wrong, expired, or revoked. Create a new one at
<https://github.com/settings/tokens>:

- Classic token: tick **repo**.
- Fine-grained token: **Contents** read/write and **Administration**
  read/write on the target repositories.

Then `vibe-deploy setup --only github --reconfigure`.

### GitHub: "Token is missing the 'repo' scope"

The token authenticates but cannot create repositories. Regenerate it with the
`repo` scope. Fine-grained tokens report no scopes at all, so this warning does
not appear for them - permissions surface when they are used.

### Vercel: "Signed in to the Vercel CLI, but its token could not be read"

The CLI is authenticated but its token file is not where we looked. Create an
access token at <https://vercel.com/account/tokens> and paste it when asked.
Everything else works identically.

### Stripe: "That is a live key, but test mode was selected"

Deliberate. Mixing test and live credentials is how a test transaction becomes
a real charge. Switch the Stripe dashboard to the matching mode - the
test/live toggle changes which keys it shows - and copy the key again.

### Cloudflare: "The R2 access keys were rejected"

Three common causes:

1. You used a **Cloudflare account API token** instead of an **R2 API token**.
   They are different. Create an R2 token at *R2 → Manage R2 API Tokens*; it
   gives you an Access Key ID and a Secret Access Key.
2. The Account ID belongs to a different account than the token.
3. The token lacks *Object Read & Write*.

### Resend: "No domains configured"

Not an error. Until you verify a domain you can only send from
`onboarding@resend.dev`, which setup offers as the default. Verify a domain at
<https://resend.com/domains> when you are ready, then re-run
`vibe-deploy setup --only resend --reconfigure`.

---

## Project configuration

### "This project is not configured for vibe-deploy"

There is no `vibe.config.ts` in the directory.

```bash
vibe-deploy init
```

Use `--cwd` if you are running from elsewhere.

### "vibe.config.ts is inconsistent"

A service is selected but its configuration block is missing - for example
`services.email: "resend"` with no `email` block.

```bash
vibe-deploy init          # regenerate the blocks
vibe-deploy init --force  # start from scratch
```

### "Could not read vibe.config.ts"

The default export is not a plain object literal. The loader handles
`export default {…}`, `export default defineConfig({…})` and
`const config = {…}; export default config` - but not computed values or
imports that affect the object.

Simplify it, rename it to `vibe.config.json`, or regenerate with
`vibe-deploy init --force`.

### "env.public must not contain secret-looking keys"

Exactly what it says: `vibe.config.ts` is committed to git, so the schema
refuses to hold anything secret-shaped. Real secrets belong in the credential
store, and `vibe-deploy deploy` pushes them to Vercel for you.

---

## Deployment

### "Missing credentials"

An enabled provider has no credentials on this machine.

```bash
vibe-deploy setup
```

`vibe-deploy deploy --dry-run` still works and will show you the full plan
plus exactly what is missing.

### "Git has no commit identity configured"

```bash
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
```

### "git push failed"

Usually the remote has commits you do not:

```bash
git pull --rebase origin main
vibe-deploy deploy
```

Otherwise check you have write access: `git remote -v`, then confirm the
repository in GitHub.

### "Build failed"

The last 40 lines of build output are printed. Reproduce locally:

```bash
npm run build
```

Most common causes: a TypeScript error, a missing dependency, or code that
reads an environment variable at module scope which is not set at build time.
For the last one, read it inside a function instead.

### "vercel pull failed"

The linked project is out of sync, or the token lost access to the scope. Try:

```bash
npx vercel pull --yes
```

The full output will name the cause. If the project was deleted in the
dashboard, remove `.vibe-deploy/state.json` and re-deploy to create a new one.

### "Vercel deployment error"

The remote build failed. The inspector URL is printed - open it for the full
log. Check that the environment variables arrived:

```bash
vibe-deploy env
```

### Deployment succeeded but "Could not verify the deployment"

The deploy worked; the health check did not answer. Either your app has no
`/api/health` route (harmless - set `healthCheckPath` in `vibe.config.ts` or
ignore the warning), or it is returning an error.

```bash
vibe-deploy status
```

Then open the URL in a browser and check the runtime logs in Vercel.

---

## Database

### "Neon database provisioning failed - Invalid Neon API key"

```bash
vibe-deploy setup --only neon --reconfigure
```

Get a fresh key from
<https://console.neon.tech/app/settings/api-keys>.

### "Neon project has no branches" / "has no databases"

The project exists but is empty or still initialising. Open the Neon console
and check its state. If it was created by hand, make sure the branch and
database names match `vibe.config.ts` (`main` and `neondb` by default).

### "This migration contains destructive statements"

Working as designed. The offending statements are listed with the file they
came from. Your options:

- **Edit the schema** to avoid the loss - rename in two steps (add the new
  column, backfill, drop the old one in a later deploy) rather than in one.
- **Accept it** by confirming at the prompt.
- **Non-interactively**: `vibe-deploy deploy --force`. Only do this when you
  are certain the data is expendable.

Declining leaves the database untouched.

### "drizzle-kit generate failed"

A schema error. Reproduce it directly:

```bash
npx drizzle-kit generate --config drizzle.config.ts
```

### Migrations are skipped

Three reasons, each reported by name: migrations are disabled in
`vibe.config.ts`, there is no `drizzle.config.ts`, or `drizzle-kit` is not a
project dependency.

```bash
npm install -D drizzle-kit
```

### "too many connections"

You are using the direct connection string at runtime. Serverless functions
need the pooled one. Check `database.neon.pooled` is `true` (the default) and
that your app reads `DATABASE_URL`, not `DATABASE_URL_UNPOOLED` - the latter
exists for migrations.

---

## Stripe

### "A webhook endpoint exists for this URL, but its signing secret is not on this machine"

Stripe reveals a signing secret only once, at creation, and has no API to read
it back. If you deployed from a different machine, or cleared your credentials,
we no longer have it - and without it your app cannot verify webhooks.

Answering **yes** deletes the endpoint and creates an equivalent one, giving a
fresh secret. No events are lost: Stripe retries failed deliveries.

Answering no keeps the endpoint and leaves `STRIPE_WEBHOOK_SECRET` unchanged.

### Duplicate products or prices

Should not happen: products carry a `vibe_deploy_key` metadata tag and prices
are matched on amount, currency and interval. If you created products by hand
and want them adopted, add the metadata key in the Stripe dashboard, or set
`createProducts: false` and reference price ids directly.

### Webhook events arrive but signature verification fails

Verify against the **raw** request body. Parsing the JSON first changes the
bytes and every check fails. See
`examples/demo-saas/app/api/stripe/webhook/route.ts`.

---

## Storage

### "R2 bucket exists but is not accessible"

The name is taken within your account by a bucket your token cannot reach, or
the token's permissions are too narrow. Either widen the token, or set
`storage.r2.bucket` to a bucket you own.

### Uploads work but files are not reachable

A private bucket is the default, so objects are served through short-lived
signed URLs rather than public links. To make a bucket public, set
`storage.r2.publicAccess: "public"`. Without a Cloudflare API token stored,
you will be given the one manual dashboard step to take.

---

## Environment variables

### "A server-only secret is about to be exposed to the browser"

A `sensitive` variable carries a `NEXT_PUBLIC_` (or `VITE_`, `PUBLIC_`,
`REACT_APP_`) prefix. Next.js inlines those into the client bundle, so the
secret would be served to every visitor permanently.

Rename it without the public prefix. The only Stripe value that belongs in the
browser is the publishable key.

### `vibe-deploy env` shows nothing

Nothing has been provisioned yet. Run `vibe-deploy deploy` (or
`vibe-deploy deploy --provision-only` to set everything up without building).

### ".gitignore does not cover .env.local - refusing to write secrets"

`env pull` will not write real secrets into a file git could commit. Add
`.env.local` to `.gitignore` and retry.

---

## Idempotency

### A duplicate resource appeared

Please report it - this is a bug. As a workaround, pin the existing resource
in `vibe.config.ts` (`database.neon.projectId`, `storage.r2.bucket`,
`github.repository`) so the lookup cannot miss.

### I deleted a resource in a dashboard and now deploys fail

`.vibe-deploy/state.json` still records the old id. Delete the file and
re-deploy; everything is looked up by name again and recreated as needed.

```bash
rm -rf .vibe-deploy
vibe-deploy deploy
```

---

## Non-interactive / CI

### "Cannot prompt for X in non-interactive mode"

`--yes` was passed (or stdin is not a TTY, or `CI=true`) and a value has no
default. Supply it through the matching environment variable - see the table
in [SETUP.md](SETUP.md#non-interactive-setup-ci).

### "Refusing to perform a destructive action in non-interactive mode"

Intentional. `--yes` does not authorise data loss. Re-run interactively, or
pass `--force` if you are certain.

---

## Still stuck

```bash
vibe-deploy doctor --json
vibe-deploy status --json
vibe-deploy deploy --dry-run --debug
```

The last deployment's full log - already masked - is at
`.vibe-deploy/last-deploy.log`. It is safe to share.
