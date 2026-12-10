# Security

## What this tool holds

Credentials for up to six services, on your machine. Between them they can
create repositories, deploy code, provision databases, move money and send
email as your domain. That is worth being careful with.

---

## Where secrets live

| Platform | Backend | Mechanism |
| --- | --- | --- |
| macOS | Keychain | `security -i` (`add-generic-password -X`, value on stdin), service `vibe-deploy` |
| Windows | DPAPI | PowerShell `ConvertFrom-SecureString`, bound to your Windows user |
| Linux | Secret Service | `secret-tool` (libsecret): GNOME Keyring, KWallet, KeePassXC |
| Fallback | Encrypted file | AES-256-GCM at `~/.vibe-deploy/credentials.enc` |

Backends are tried in that order; the first available one is used.
`vibe-deploy credentials` tells you which is active.

No secret is ever passed as a command-line argument, where any process on the
machine could read it from the process list: the keychain backends receive
values on stdin, and the Vercel CLI receives its token in `VERCEL_TOKEN`.

Secrets are **never** written to:

- your project directory
- `vibe.config.ts`
- `.vibe-deploy/state.json`
- generated README or documentation files
- any file git could commit

`vibe-deploy env pull` is the single exception: it writes real values to
`.env.local` because local development needs them. It refuses to run unless
`.gitignore` covers that path.

---

## The encrypted-file fallback

Used only when no OS keychain is available - a headless Linux box, a
container, a locked-down CI image.

**With `VIBE_DEPLOY_PASSPHRASE` set**, the AES-256-GCM key is derived from
your passphrase with scrypt (N=16384, r=8, p=1). This is real encryption:
without the passphrase the file is useless.

```bash
export VIBE_DEPLOY_PASSPHRASE='a long passphrase you do not use elsewhere'
vibe-deploy setup
```

**Without it**, the key is derived from a random 32-byte machine key at
`~/.vibe-deploy/machine.key` (mode 0600), mixed with hostname and username.

Be clear about what that second tier does and does not do:

- ✅ Protects against the credential file being copied to another machine,
  synced to a cloud drive, or recovered from a stale disk image.
- ❌ Does **not** protect against anyone who can already read files as your
  user. The key is right there next to the ciphertext.

`vibe-deploy doctor` warns when this tier is in use. If the machine matters,
set a passphrase.

---

## Project secrets

Values no provider supplies (`vibe-deploy secrets set KEY`) are stored in the
same OS keychain, one entry per project (`project:<name>`). The project file
holds names only, and every value read is registered with the masker.

## The privacy gate

Every deploy that pushes to GitHub first checks what the push would publish
(`vibe-deploy privacy` runs the same check on its own):

- files about to be committed (tracked, plus untracked files that are not
  ignored) and every line ever added in history, on all branches;
- private files (`.env`, `.env.*` except examples, keys, `.vibe-deploy/`);
- credential shapes: private keys, database URLs with a real password
  (placeholders like `USER:PASSWORD` are recognised), Stripe, OpenAI,
  Anthropic, GitHub, AWS, Google, Slack, Render, Resend, Hugging Face;
- the exact values of this project's stored secrets, which catches keys with
  no recognisable shape.

Findings block the push and name file, line and kind - never the value.
Harmless look-alikes (fake keys in tests) go in `privacy.allow`. A finding in
an earlier commit cannot be fixed by deleting the file: rotate the key and
rewrite history first. For a public repository it also warns when commits carry
personal email addresses.

## Masking

Every line of output passes through a masker. Two layers:

**Known values.** Any secret read out of the credential store is registered
and redacted wherever it appears. This is what catches opaque credentials -
a Neon API key looks like nothing in particular.

**Known shapes.** Patterns for `sk_live_…`, `sk_test_…`, `rk_…`, `whsec_…`,
`ghp_…`, `github_pat_…`, `re_…`, `postgres://user:pass@host`,
`Bearer <token>`, and `*_SECRET=` / `*_TOKEN=` / `*_API_KEY=` assignments.
This catches secrets we have never seen - such as one echoed back inside a
provider's own error message.

```text
DATABASE_URL=postgres://owner:********@ep-x.aws.neon.tech/neondb
STRIPE_SECRET_KEY=sk_live_********
R2_SECRET_ACCESS_KEY=********
```

Where a value must be identifiable - telling two credentials apart -
`previewSecret()` shows the prefix and last four characters only. The output
is not reversible.

---

## Server secrets never reach the browser

Next.js inlines any variable prefixed `NEXT_PUBLIC_` into the client bundle.
A secret there is served to every visitor, permanently; rotating the key is
the only remedy.

So the environment manifest is validated before it is pushed:

- `sensitive: true` + a client-exposed prefix → **hard error**, deploy stops
- a public-prefixed variable whose *name* looks secret → **hard error**,
  unless the name contains `PUBLISHABLE`

Client-exposed prefixes: `NEXT_PUBLIC_`, `PUBLIC_`, `VITE_`, `REACT_APP_`,
`GATSBY_`, `EXPO_PUBLIC_`.

There is no flag to disable this.

Correct split for the standard stack:

| Server only | Safe in the browser |
| --- | --- |
| `DATABASE_URL` | `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` |
| `STRIPE_SECRET_KEY` | `NEXT_PUBLIC_APP_URL` |
| `STRIPE_WEBHOOK_SECRET` | `R2_BUCKET_NAME` |
| `R2_ACCESS_KEY_ID` | `R2_PUBLIC_URL` |
| `R2_SECRET_ACCESS_KEY` | `R2_ENDPOINT` |
| `RESEND_API_KEY` | `RESEND_FROM_EMAIL` |

---

## Configuration files cannot hold secrets

`vibe.config.ts` is validated against a schema that rejects:

- keys matching `SECRET|TOKEN|PASSWORD|PRIVATE_KEY|ACCESS_KEY|API_KEY|CREDENTIAL|DATABASE_URL`
- values shaped like a live credential (`sk_live_…`, `re_…`, `ghp_…`, a
  connection string with a password)

A bad paste fails at `init` or `deploy`, before it can be committed.

`init` also ensures `.gitignore` covers `.env`, `.env.local`, `.env.*.local`,
`.env.production`, `.vibe-deploy/`, `.vercel`, `*.pem` and `*.key`.

---

## Destructive operations

**Migrations.** Generated SQL is analysed before it runs. Statements that drop
a table, schema, database, column or type, that truncate, or that delete
without a `WHERE` clause stop the deploy and require explicit confirmation.
There is no config flag that turns this off - `allowDestructive` is typed as
`false` and the schema rejects `true`.

Under `--yes`, a destructive migration still refuses to run. Only `--force`,
typed by a human who meant it, proceeds.

**Credential removal.** `vibe-deploy logout` always confirms, and removing
everything requires `--all`. It deletes the local copy only - it does not
revoke tokens. Do that in each provider's dashboard.

**Existing resources.** `vibe-deploy` adopts rather than replaces. It will not
create a second repository when the project already has a GitHub remote, will
not re-point an existing Vercel git link, and will not delete a bucket,
database or project it did not create.

---

## Process execution

Provider CLIs are invoked with `shell: false` and an argument array, so
nothing in an argument is ever interpreted by a shell. On Windows, `.cmd`
shims must go through `cmd.exe`, so arguments are escaped twice - once for
`CommandLineToArgvW` and once for cmd's own metacharacters.

Secrets reach child processes over stdin wherever the tool supports it
(Windows DPAPI, libsecret), keeping them out of the process list.

One known exception: the macOS `security` command takes the secret as an
argument, so it is briefly visible to `ps` on a multi-user machine during
`vibe-deploy setup`. There is no stdin interface for non-interactive writes.

---

## Network

Only documented, official endpoints:

| Provider | Endpoint |
| --- | --- |
| GitHub | `api.github.com` via `@octokit/rest` |
| Vercel | `api.vercel.com` (REST API v2-v13) |
| Neon | `console.neon.tech/api/v2` |
| Stripe | `api.stripe.com` via the official SDK |
| Cloudflare R2 | `<account>.r2.cloudflarestorage.com` (S3 API) + `api.cloudflare.com` |
| Resend | `api.resend.com` via the official SDK |

All HTTPS. No undocumented endpoints, no scraping, no telemetry, no analytics.
`vibe-deploy` makes no network call that is not required by the command you
ran.

---

## Errors

Provider errors are surfaced, not swallowed - but they pass through the masker
first, because APIs sometimes echo a credential back in a message. Stack
traces appear only with `--debug`.

---

## If a credential leaks

1. Revoke it in the provider's dashboard. That is the only step that actually
   stops an attacker.
2. Remove the local copy: `vibe-deploy logout <provider>`.
3. Re-run `vibe-deploy setup` with a fresh credential.
4. Re-deploy so Vercel gets the new value: `vibe-deploy deploy`.

For Stripe webhooks, rotate in the Stripe dashboard and re-run
`vibe-deploy deploy`; the endpoint is recreated and the new signing secret is
pushed.

---

## Reporting

Found a way to make this tool leak a credential, print one, or commit one?
Please open a security advisory on the repository rather than a public issue.
