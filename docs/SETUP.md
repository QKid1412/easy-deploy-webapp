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

For GitHub Actions, use `vibe-deploy ci` instead (next section).

---

## Deploying from GitHub Actions

Run once in the project, on the computer you deploy from:

```bash
vibe-deploy ci
```

It writes `.github/workflows/vibe-deploy.yml`, lists the credentials that go
into the repository secret `VIBE_DEPLOY_CREDENTIALS` (names only), asks, and
uploads them encrypted. Commit and push the workflow file: from then on every
push to the production branch (`deployment.productionBranch`, default
`github.defaultBranch`, else `main`) deploys from GitHub, so deploys come from
one place. Pushing a workflow file needs the `workflow` permission
(`gh auth refresh -s workflow`, or a token with the `workflow` scope).

**Vercel auto-deploy.** With auto-deploy on
([Vercel](PROVIDERS.md#vercel)), Vercel would also deploy each push to the
production branch itself, without migrating. `vibe-deploy ci` asks (default
yes; `--yes` agrees; a run that cannot ask leaves it on and says so) to add
`"git": { "deploymentEnabled": { "<branch>": false } }` to `vercel.json`,
merged into an existing file without touching its other keys. Other branches
keep their Vercel previews. The file goes in `deployment.rootDirectory` when
set (Vercel reads it from the project's Root Directory), else next to
`vibe.config.ts`; commit and push it with the workflow. The workflow then
installs the Vercel CLI and builds the website in the job (`vercel build`,
`vercel deploy --prebuilt`), which `deploymentEnabled` does not affect; it does
the same when Vercel's own deploys are already off or auto-deploy is off.
`vibe-deploy ci --remove` takes out only the rule it added (and deletes
`vercel.json` if it created it and nothing else is left).

| Command | What it does |
| --- | --- |
| `vibe-deploy ci --no-secret` | Write the workflow only |
| `vibe-deploy ci --refresh` | Upload the credentials again, after they changed on this computer |
| `vibe-deploy ci --remove` | Delete the secret and the generated workflow file, and undo the `vercel.json` rule (asks first) |
| `vibe-deploy ci --tool-source <spec>` | Install vibe-deploy from another npm spec, e.g. `git+https://github.com/<owner>/<repo>.git#<commit>` |
| `vibe-deploy ci --force` | Replace a workflow file that differs from the generated one |

Uploading always needs an explicit yes: the prompt, or `--yes` when nothing
can ask. Your GitHub token needs the `repo` scope (classic) or *Secrets: Read
and write* on the repository (fine-grained). What is uploaded and who can use
it: [SECURITY.md](SECURITY.md#github-actions).

**The workflow.** On a push to the production branch, or a manual run
(*Actions → vibe-deploy → Run workflow*) of that branch: Ubuntu, Node 22, the
app's dependencies when migrations run (drizzle-kit or prisma needs them), the
Vercel CLI when the job builds the website (above), then vibe-deploy itself at the commit this computer runs
(`npm install --global git+https://github.com/<owner>/<repo>.git#<sha>`; its
`prepare` script builds it), then `vibe-deploy deploy --production`. Deploys
never overlap (a `concurrency` group), and the job has read-only access to the
repository.

**What differs from a deploy on your computer.**

- Credentials are read-only. Anything that would change one stops the job:
  make the change on your computer, then `vibe-deploy ci --refresh`.
- Nothing is committed or pushed: the commit is already on GitHub. The
  uploaded GitHub credentials hold no token.
- The Stripe webhook is reused with the secret that was uploaded. CI never
  creates or recreates it (it could not keep the new secret): deploy once from
  your computer before the first CI run.
- There is no `.vibe-deploy/state.json`, so which migrations are applied is
  read from the database (`drizzle.__drizzle_migrations`, Drizzle's own
  record). Only new files are checked and backed up. If drizzle.config sets
  another migrations table or schema, every file counts as new. A destructive
  migration stops the job: run that deploy from your computer. A schema change
  without a committed migration file stops it too: run `drizzle-kit generate`
  locally and commit the result. With Prisma, the record is `_prisma_migrations`;
  a migration it shows as failed stops the job
  ([Prisma ORM](PROVIDERS.md#prisma-orm)).
- Neon backup branches made in CI are not recorded anywhere, so
  `migrations.keepBackups` cannot delete them: remove old `vibe-backup-…`
  branches in the Neon console now and then.
- When a deploy on your computer changes a value CI holds a copy of (a new
  webhook secret, a reconnected account, a project secret), it warns:
  run `vibe-deploy ci --refresh`.
- `vibe-deploy rollback` runs on your computer only: a CI run has none of the
  versions and backups `.vibe-deploy/state.json` records. After a rollback,
  the next push deploys and moves production forward again (on Vercel it also
  promotes the new deployment, as Vercel requires after a rollback), though
  `status` on your computer shows the rollback until you deploy from there.
  Backups taken in CI are not offered by `rollback --database`; the plan says
  so.
- `doctor` and `status` work in the job: GitHub shows as connected without a
  token, and services the bundle lacks point to `vibe-deploy ci --refresh`.

Once CI deploys the project, a production deploy from your computer also asks
the database which migrations are applied (CI's are not in your
`.vibe-deploy/state.json`), and falls back to that record when the database
cannot be read.

**Pull requests** are not deployed by this workflow. Vercel's GitHub
integration already builds a preview of each one (with auto-deploy on), Render
has a single environment, and secrets are not given to workflows run from
forks.

**Private vibe-deploy repository.** If the repository vibe-deploy is
installed from is private, the job cannot fetch it with its own token. Store a
token that can read it (fine-grained: *Contents: Read* on that repository) as
the repository secret `VIBE_DEPLOY_TOOL_TOKEN`, and add this step before
*Install vibe-deploy* (a later `vibe-deploy ci` then needs `--force`, and the
step re-added):

```yaml
      - name: Allow access to the vibe-deploy repository
        run: git config --global url."https://x-access-token:${{ secrets.VIBE_DEPLOY_TOOL_TOKEN }}@github.com/".insteadOf "https://github.com/"
```
