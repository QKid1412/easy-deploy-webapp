# Setup

Once per machine: connect the accounts vibe-deploy deploys with. What each
provider then does during a deploy is in [PROVIDERS.md](PROVIDERS.md).

```bash
npm install && npm run build && npm link
vibe-deploy setup
```

In an interactive terminal in Beginner Mode, `setup` runs the guided wizard.
Any of these flags, Advanced Mode (`vibe-deploy --advanced setup`, which
replaces `setup --classic`), or no TTY runs the compact provider-by-provider
flow instead - the same code as `credentials --add`:

```bash
vibe-deploy setup --only stripe,resend   # just these providers
vibe-deploy setup --reconfigure          # redo already-configured providers
vibe-deploy setup --offline              # skip live API validation
```

Each credential is validated against the provider's API (unless `--offline`)
and stored in the OS keychain - see [SECURITY.md](SECURITY.md#where-secrets-live).
Already-configured providers are left alone unless you choose to reconfigure.

In **Beginner Mode** (the default) the questions marked *Advanced* below are
not asked; they take the default shown. `vibe-deploy mode advanced` shows them.

---

## GitHub

| | |
| --- | --- |
| Credential | `gh` CLI session, or a Personal Access Token |
| Get it | <https://github.com/settings/tokens> - classic: **repo** scope; fine-grained: **Contents** and **Administration** read/write on the target repositories |
| Asks | Auth method *(Advanced; default: token)*, token, default repository visibility *(Advanced; default: private)* |

With **GitHub CLI**, `gh auth login` runs if needed. The token is read from
`gh` on demand and never copied into the store, so `gh auth logout` revokes
access too. A token is checked with `GET /user`; a classic token missing
`repo` gets a warning. Fine-grained tokens report no scopes, so they are
checked only when used.

## Vercel

| | |
| --- | --- |
| Credential | API token, or the token of a `vercel login` session |
| Get it | <https://vercel.com/account/tokens>, with access to the scope you deploy into |
| Asks | Auth method *(Advanced; default: token)*, token, team *(Advanced, only if you have teams; default: personal account)* |

**Vercel CLI login** runs `vercel login` if needed, then reuses the CLI's
stored token. If that token cannot be read from disk, you are asked for an API
token instead. Installing the CLI (`npm i -g vercel`) also enables local
builds - see [PROVIDERS.md](PROVIDERS.md#vercel).

## Render

| | |
| --- | --- |
| Credential | API key |
| Get it | <https://dashboard.render.com/u/settings#api-keys>, signed in to the workspace that should own the service |
| Asks | API key, workspace (only if the key sees more than one; with `--offline`, its `tea-`/`usr-` id) |

Also connect GitHub once at
<https://dashboard.render.com/u/settings#git-providers> and allow the
repository - Render builds from it.

## Neon

| | |
| --- | --- |
| Credential | API key |
| Get it | <https://console.neon.tech/app/settings/api-keys> |
| Asks | Auth method *(Advanced; default: API key)*, API key, organisation *(Advanced, only if you have any; default: personal)*, default region *(Advanced; default: US East (Ohio), `aws-us-east-2`)* |

**Neon CLI Login** runs `neonctl auth`, but the CLI keeps a browser session,
not a reusable key, so you are still asked for an API key.

## Stripe

| | |
| --- | --- |
| Credential | Secret key per environment (`sk_` or restricted `rk_`); publishable key (`pk_`) optional |
| Get it | <https://dashboard.stripe.com/apikeys> - the dashboard's test/live toggle decides which keys it shows |
| Asks | Environments: test, live or both *(Advanced; default: test)*, auth method *(Advanced; default: secret key)*, then per environment the secret key and optional publishable key |

Test and live keys are stored separately. A key whose prefix does not match
the environment being configured is rejected. **Stripe CLI login** runs
`stripe login` if needed and reads each mode's key from `stripe config
--list`; if it cannot, you paste the key. Without a publishable key,
`NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` is not set. A live account that cannot
accept charges yet gets a warning.

## Cloudflare R2

| | |
| --- | --- |
| Credential | Account ID + an **R2 API token's** Access Key ID and Secret Access Key (S3-compatible); optional Cloudflare API token |
| Get it | <https://dash.cloudflare.com/?to=/:account/r2/api-tokens>, with *Object Read & Write*. The Account ID is the 32-character hex id in your dashboard URL. |
| Asks | Account ID, Access Key ID, Secret Access Key, Cloudflare API token *(Advanced, optional)*, default public access *(Advanced; default: private)* |

The Cloudflare API token is only used to turn on a bucket's managed public URL
(`pub-….r2.dev`) automatically; without it, the deploy prints the manual step.

## Resend

| | |
| --- | --- |
| Credential | API key (`re_…`) |
| Get it | <https://resend.com/api-keys> - a full-access key if vibe-deploy should add your sending domain |
| Asks | API key, default From address *(Advanced; default: `onboarding@resend.dev`; when asked, it suggests `hello@<your domain>`)* |

Setup lists your domains and warns when there are none: until a domain is
verified you can only send from `onboarding@resend.dev`.
`vibe-deploy credentials --test` warns when the From address's domain is not
verified.

---

## Managing connections

`credentials` does everything, from a menu or with flags:

```bash
vibe-deploy credentials                       # menu: see, test, add, reconnect, remove
vibe-deploy credentials show                  # which providers, and where secrets live
vibe-deploy credentials --test                # validate each against its API (or: credentials test)
vibe-deploy credentials --add stripe          # connect, or reconnect if already connected
vibe-deploy credentials --remove stripe,resend # remove these (asks you to type REMOVE)
vibe-deploy credentials --remove-all          # remove everything
```

`logout stripe resend` and `logout --all` are shortcuts for the two remove
forms. `credentials` never prints a secret value. Removing deletes only the
local copy (`--force` skips the confirmation); revoke tokens in each
provider's dashboard. It keeps project secrets (`vibe-deploy secrets`):
remove those in each project with `vibe-deploy secrets remove KEY`.

---

## Non-interactive setup (CI)

Non-interactive when `--yes` or `--json` is passed, stdin is not a TTY,
`CI=true`, or `VIBE_DEPLOY_NON_INTERACTIVE=1`. Every secret prompt then reads
an environment variable - the list, and the defaults used for the other
questions, are in
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#answers-to-setup-prompts).

```bash
VERCEL_TOKEN=… NEON_API_KEY=… vibe-deploy setup --yes --only vercel,neon
vibe-deploy deploy --yes
```

On a machine with no OS keychain, set `VIBE_DEPLOY_PASSPHRASE` first - see
[SECURITY.md](SECURITY.md#the-encrypted-file-fallback). A destructive
migration still refuses to run non-interactively unless you pass `--force`.
