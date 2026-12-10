# Troubleshooting

Exact messages, their cause, and the fix. For plain-English symptoms ("my
email isn't sent"), see
[TROUBLESHOOTING_FOR_HUMANS.md](TROUBLESHOOTING_FOR_HUMANS.md).

Start with `vibe-deploy doctor`: it checks the toolchain, the credential store
and every configured provider, and prints a fix for each problem. Add
`--debug` (or `VIBE_DEPLOY_DEBUG=1`) to any command for a stack trace.

---

## Installation

| Message | Cause → fix |
| --- | --- |
| `vibe-deploy: command not found` | Not built or not linked: `npm install && npm run build && npm link`. Then check npm's global bin is on `PATH`: `npm prefix -g` (Windows: that folder, usually `%APPDATA%\npm`; macOS/Linux: its `bin/`). |
| `Node 20+ is required.` (doctor) | Install Node 20.9 or newer from <https://nodejs.org>. |

## Credentials and setup

| Message | Cause → fix |
| --- | --- |
| `No OS keychain was found on this machine.` | No Secret Service daemon (headless Linux, container); secrets use the encrypted-file fallback. Set `VIBE_DEPLOY_PASSPHRASE` before `setup` and on every later run - see [SECURITY.md](SECURITY.md#the-encrypted-file-fallback). |
| `This credential store was created with VIBE_DEPLOY_PASSPHRASE set. …` / `… created without a passphrase. …` | The passphrase setting differs from when the store was written. Restore it, or delete `~/.vibe-deploy/credentials.enc` and run `vibe-deploy setup` again. |
| `The encrypted credential store (~/.vibe-deploy/credentials.enc) has unsupported key-derivation settings.` | The file's recorded scrypt settings are out of range (edited or damaged). Delete it and run `vibe-deploy setup` again. |
| `The token was rejected (401 Unauthorized).` (GitHub) | Wrong, expired or revoked token. Create one at <https://github.com/settings/tokens> (scopes: [SETUP.md](SETUP.md#github)), then `vibe-deploy setup --only github --reconfigure`. |
| `Token is missing the "repo" scope …` | A classic token without `repo` cannot create repositories. Regenerate it with `repo`. |
| ``The `gh` CLI is not authenticated on this machine.`` | GitHub is set to use the `gh` CLI: run `gh auth login`. |
| `Signed in to the Vercel CLI, but its token could not be read automatically.` | The CLI's `auth.json` was not found. Paste a token from <https://vercel.com/account/tokens> when asked. |
| `No usable Vercel token was found.` | Run `vercel login`, or create a token and run `vibe-deploy setup --only vercel --reconfigure`. |
| `That is a live key, but test mode was selected` (or the reverse) | Deliberate: test and live never mix. Switch the Stripe dashboard to the matching mode and copy the key again. |
| `That does not look like a Stripe secret key` | Secret keys start with `sk_test_`/`sk_live_` (or `rk_` for restricted keys), not `pk_`. |
| `The R2 access keys were rejected.` | Usually a Cloudflare **account** API token instead of an **R2** API token's Access Key ID / Secret Access Key, an Account ID from another account, or missing *Object Read & Write*. |
| `No domains configured - you can only send from onboarding@resend.dev for now.` | A warning, not an error. Verify a domain at <https://resend.com/domains>, or set `email.resend.domain` and deploy. |
| `The API key was rejected.` (Resend) | Create a new key at <https://resend.com/api-keys> and re-run setup. |
| `This Render API key has no workspace` | Create the key while signed in to the workspace that should own the service. |
| `Your <provider> credentials were rejected or lack the required scope.` | The API returned 401/403 (Neon, Vercel, Render and others). `vibe-deploy setup --only <provider> --reconfigure`. |

## Project configuration

| Message | Cause → fix |
| --- | --- |
| `This project is not configured for vibe-deploy` | No `vibe.config.ts` here: `vibe-deploy init`, or pass `--cwd <path>`. |
| `vibe.config.ts is invalid` | Schema errors, listed by path. `env.public must not contain secret-looking keys …` and `… looks like a live credential` mean a secret was put in a committed file: use `vibe-deploy secrets set KEY` and a `secrets` entry instead. `vibe-deploy init --force` regenerates the file. |
| `vibe.config.ts is inconsistent` | Cross-field problems, listed - e.g. `services.email` is `"resend"` with no `email` block, Drizzle without a database, a backend without GitHub, `payments.stripe.app` set to `"backend"` with no backend, an unknown `{{placeholder}}`. Fix them, or run `vibe-deploy init`. |
| `Could not read vibe.config.ts` | The default export is not a plain object literal. Supported: `export default {…}`, `export default defineConfig({…})`, `const config = {…}; export default config`. Simplify it, use `vibe.config.json`/`.mjs`, or `vibe-deploy init --force`. |

## Deployment

| Message | Cause → fix |
| --- | --- |
| `Missing credentials` | An enabled provider is not configured on this machine: `vibe-deploy setup`. `deploy --dry-run` still shows the plan and what is missing. |
| `Some secrets for this project are not set on this computer` | `vibe-deploy secrets set <KEY>` for each one listed. |
| `Private information would be pushed to GitHub` | The privacy check found secrets or private files; nothing was pushed. See [SECURITY.md](SECURITY.md#the-privacy-gate). |
| `The privacy check could not read this repository` | git failed or timed out listing files or reading history, so the check stopped rather than pass. Run `git status` and `git fsck`, then `vibe-deploy privacy`. |
| `… file(s) were not checked for secrets and will be pushed as they are:` (warning) | Listed files were too large (over 2 MB), binary or unreadable. Check them yourself, or add them to `.gitignore`. |
| `Git has no commit identity configured` | `git config --global user.name "Your Name"` and `git config --global user.email "you@example.com"`. |
| `Not on the production branch` | A production deploy from a branch other than `github.defaultBranch`, declined or non-interactive. Switch to that branch (and merge), set `github.defaultBranch`, or `vibe-deploy deploy --preview`. |
| `Repository <owner>/<repo> is not reachable` | `origin` points at a repository your token cannot see. Check `git remote -v` and the token's access. |
| `Repository <owner>/<repo> does not exist` | `github.createIfMissing` is false. Create it on GitHub, or set that to true. |
| `git push failed` | Usually the remote has commits you do not: `git pull --rebase origin <branch>`, then deploy. Otherwise check write access. |
| `Build failed` | Local Vercel CLI build failed; the last 40 lines are printed. Reproduce with `npm run build`. A common cause is code reading an env var at module scope that is not set at build time. |
| `vercel pull failed` | The project or scope is out of reach. Run `vercel pull --yes` for the full output. |
| `Deployment failed` | `vercel deploy --prebuilt` failed; read the output above. |
| `Vercel deployment error` / `Vercel deployment canceled` | The build on Vercel failed; open the printed inspector URL. `vibe-deploy env` shows which variables it should have. |
| `Timed out waiting for the Vercel build` / `Timed out waiting for the Render deploy` | Not a network problem: vibe-deploy stopped waiting (20 / 30 minutes), but the build or release may still finish. Check the dashboard; deploy again if it failed. |
| `Cannot deploy without a build source` | No Vercel CLI and no GitHub repository: `npm i -g vercel`, or enable GitHub. |
| `Could not verify the deployment: …` (warning) | The deploy worked, but neither `healthCheckPath` (`init` writes `/` for a static site) nor `/` answered successfully. Open the URL and check Vercel's runtime logs. |
| `Could not verify the backend: …` (warning) | The backend did not answer its `healthCheckPath` (with none set: answered nothing below 500 at `/`). Read the Render logs. |
| `<KEY> uses {{backend.url}}, which is not known yet` | The backend does not exist yet (a backend setting cannot use its own address on the first deploy). Deploy again. |
| `The new version is built but not live yet` | Production was rolled back, so Vercel no longer moves it to new deployments, and promoting this one failed. `npx vercel promote <deployment-id>` (printed), or Vercel dashboard → Deployments → the newest → Promote. |

## Rollback

| Message | Cause → fix |
| --- | --- |
| `Nothing to roll back yet` | No deployment recorded in `.vibe-deploy/state.json` (another folder or computer, or never deployed). Roll back in the Vercel / Render dashboard instead. |
| `Nothing to roll back to` | No earlier successful production version (or the `--to` id is unknown, not production, or already live). Fix and `vibe-deploy deploy`. |
| `Rollback needs your confirmation` | Non-interactive run (`--json`, CI, no TTY) without `--yes`. Add `--yes`, or run `--dry-run` first. |
| `Rollback failed: the website could not go back` | Vercel refused. On Hobby only the deployment just before the current one is allowed (leave `--to` out); a 409 means another rollback or promotion is running, so wait a minute. The fix list says what was already done. |
| `Rollback failed: the backend could not go back` / `Render deploy … failed` | The old build is no longer kept, or it did not start. Read the Render logs at the printed link. |
| `Database restore needs explicit confirmation` | `--database` without a terminal: add `--yes --confirm-database-restore`. |
| `No database backup to restore` | No production backup recorded, or its Neon branch was deleted. Use Neon's history restore (console → branch → Backup & Restore), or leave `--database` out. |
| `This backup cannot be restored safely by vibe-deploy` | The backup does not record the migrations before it. Restore by hand with the printed `neonctl` command, then delete `migrations` from `.vibe-deploy/state.json`. |
| `Database restore failed` | Neon refused or did not finish (see the reason). Retry `vibe-deploy rollback --database`, or the printed `neonctl branches restore` command. |

## Render

| Message | Cause → fix |
| --- | --- |
| `A persistent disk needs a paid Render plan` / `A pre-deploy command needs a paid Render plan` | Set `backend.render.plan` to `"starter"` or larger, or remove the disk / move the command to the end of `buildCommand`. |
| `Render needs payment details for this plan` | Add a payment method in Render, or use the free plan (no disk). |
| `Render could not create the service` | Often Render cannot see the repository: connect GitHub at <https://dashboard.render.com/u/settings#git-providers> and allow it. |
| `The backend needs a GitHub repository to build from` | Set `services.github: true`. |
| `Render deploy build failed` / `pre deploy failed` / `update failed` | Build, pre-deploy command (often migrations; the previous version keeps running) or start/health check failed. Read the logs at the printed link. A health check path that returns 404 fails every deploy: set `backend.render.healthCheckPath` to a route the app has, or remove it (Render then checks the port) - see [PROVIDERS.md](PROVIDERS.md#how-a-project-is-detected). |
| `The backend build installs no PostgreSQL driver …` (dry run, Final Check) | The app would crash on its first query (`No module named 'psycopg2'`). Install the requirements file the warning names, or add `psycopg[binary]` to `requirements.txt`. |
| `database.neon.urlScheme is not set …` (dry run, Final Check) | SQLAlchemy reads Neon's `postgresql://` as a driver the backend may not install. Set the scheme the warning names - see [PROVIDERS.md](PROVIDERS.md#python-backends-sqlalchemy). |
| `<KEY> is not set: the backend's default … is a placeholder …` / `… does not start without it` (dry run) | Add `{ key: "<KEY>", app: "backend" }` to `secrets`, then `vibe-deploy secrets set <KEY>`. |
| `The backend reads CORS_ORIGINS, which nothing sets …` / `The website reads VITE_API_BASE_URL, which nothing sets …` (dry run) | Add the line the warning prints to `env.backend` / `env.public` - see [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#connecting-the-website-and-the-backend). |
| `SettingsError: error parsing value for field "cors_origins"` (Render logs) | pydantic-settings reads `list[...]` fields as JSON. Use `CORS_ORIGINS: '["{{web.url}}"]'`, not a bare URL. |

## Database

| Message | Cause → fix |
| --- | --- |
| `Neon branch "<name>" does not exist` | Create it in the Neon console, or set `database.neon.branch` to an existing branch. |
| `Neon project has no branches` / `Neon branch has no databases` | The project is empty or still initialising; check it in the Neon console. |
| `Neon could not create the preview branch "<name>": branch limit reached` | The Neon plan's branches-per-project limit. Delete unused branches (Neon console → project → Branches), or set `database.neon.previewBranch: false` (previews and `env pull` then use production). |
| `Neon preview branch "<name>" is not set up yet` (from `env`) | The preview branch is created by a deploy: `vibe-deploy deploy`, or `previewBranch: false`. |
| `The preview database is not available` | A preview deploy found no preview-branch URL to migrate, and stopped rather than migrate production. Deploy again, or set `previewBranch: false`. |
| `This migration contains destructive statements:` | Working as designed. Type `DELETE PRODUCTION DATA` (`DELETE PREVIEW DATA` on a preview deploy) to proceed, pass `--force` non-interactively, or change the schema (e.g. rename in two deploys: add and backfill, then drop). Declining ends with `Deployment stopped before the database was modified`. |
| `Database backup failed - nothing was migrated` | The Neon backup branch taken before migrating could not be created, so no migration ran. Retry; at the plan's branch limit, delete unused branches (Neon console → project → Branches); or set `migrations.backup: false`. |
| `Could not delete the older backup branch "<name>"` (warning) | Retention could not delete an old backup (e.g. it now has a child branch). It stays recorded and is retried after the next backup; delete it in the Neon console if unneeded. |
| `drizzle-kit generate failed` | A schema error: `npx drizzle-kit generate --config drizzle.config.ts`. |
| `Database migration failed` | The output names the failing statement. The database may be partly migrated; fix and redeploy. |
| `Migrations are disabled in vibe.config.ts.` / `No drizzle.config.ts found …` / `drizzle-kit is not a dependency …` | Migrations skipped. For the last: `npm install -D drizzle-kit`. |
| `No Prisma schema found …` / `prisma is not a dependency …` | Migrations skipped. Put the schema where Prisma looks (or set `migrations.configPath`); `npm install -D prisma`. |
| `This Prisma schema is not for PostgreSQL` | `migration_lock.toml` or the datasource names another database (mysql, sqlite…); Neon is Postgres. Set `provider = "postgresql"`, move the old migrations folder aside, run `npx prisma migrate dev --name init` on your computer, commit. |
| `A Prisma migration failed earlier, so no migration can run` | `_prisma_migrations` has a migration that started and never finished. Undo or finish its changes by hand, then on your computer, with `DATABASE_URL` set to that database's direct URL: `npx prisma migrate resolve --rolled-back "<name>"` (undone) or `--applied "<name>"` (finished). Deploy again. |
| `… changed after the newest migration` (warning) / `No Prisma migrations in …` (warning) | A model may have changed with no migration made; a deploy applies committed migrations only. `npx prisma migrate dev --name <change>` on your computer, commit, deploy. |
| `Prisma reads DIRECT_URL, which this deploy does not set` (dry-run warning) | Set `database.neon.variables` to the names in the message, or re-run `vibe-deploy init`. |
| `too many connections` (from Postgres, in your app) | The app uses the direct URL at runtime. Read `DATABASE_URL` (pooled when `database.neon.pooled` is true, the default), not `DATABASE_URL_UNPOOLED`. |

## Stripe

| Message | Cause → fix |
| --- | --- |
| `A webhook endpoint exists for this URL, but its signing secret is not on this machine.` | Stripe reveals a signing secret only at creation. Recreating gives a new secret; keeping the endpoint leaves `STRIPE_WEBHOOK_SECRET` unchanged. |
| `The webhook endpoint was recreated elsewhere …` | Another machine or the dashboard replaced the endpoint; recreate it here to get a matching secret. |
| `Deployment URL is not known yet - skipping webhook configuration this run …` | The next deploy sets the webhook up. |
| `Skipped creating … in Stripe live mode (not confirmed).` | Live-mode creation needs a yes, or `--yes`/`--force` non-interactively. |
| Webhook signature verification fails (in your app) | Verify against the **raw** request body; see `examples/demo-saas/app/api/stripe/webhook/route.ts`. |

Products are matched by their `vibe_deploy_key` metadata, prices by amount,
currency and interval. To adopt products made by hand, add that metadata key
in the Stripe dashboard.

## Storage

| Message | Cause → fix |
| --- | --- |
| `R2 bucket "<name>" exists but is not accessible` | The token cannot reach it. Widen the token, or set `storage.r2.bucket` to a bucket you own. |
| `R2 bucket "<name>" does not exist` | `storage.r2.createIfMissing` is false. Create it, or set that to true. |
| `Could not enable the managed public URL automatically.` | No Cloudflare API token stored (or it lacks access). Follow the printed dashboard step, then set `storage.r2.publicUrl`. |

## Environment variables

Rules: [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#secrets-never-get-a-public-prefix).

| Message | Cause → fix |
| --- | --- |
| `A server-only secret is about to be exposed to the browser. …` | A sensitive variable has a public prefix. Rename it without the prefix. |
| `Client-exposed variable has a secret-looking name.` | Move the value to a server-only variable. |
| `Client-exposed variable holds what looks like a <kind>. …` | The value is a credential, whatever the name says. Move it to a server-only variable, and rotate it if it was ever deployed. |
| `Required environment variable is missing.` | A name in `env.required` is supplied by nothing: enable its provider, add a secret, or add it to `env.public`. |
| `git does not ignore .env.local - refusing to write secrets.` | Add `.env.local` to `.gitignore` (and remove any `!.env.local` rule), then `env pull` again. Outside a git repository the message is `.gitignore does not cover .env.local`. |
| `.env.local is tracked by git, so .gitignore does not apply to it - refusing …` | `git rm --cached .env.local` (the file stays on disk), commit, and rotate any secret it ever held. |
| `.env.local is a symbolic link - refusing …` | Writing through it would put secrets wherever it points. Delete the link. |
| `Nothing to pull - no services have been provisioned yet.` / `No variables yet …` | Run `vibe-deploy deploy` (or `deploy --provision-only`, which skips the build). |

## Resources and state

A resource recorded in `.vibe-deploy/state.json` but deleted in a dashboard is
looked up by name again and recreated as needed; for GitHub, fix the `origin`
remote. A duplicate resource is a bug - please report it. As a workaround,
pin the existing one: `database.neon.projectId`, `storage.r2.bucket`,
`github.repository`.

## Non-interactive / CI

| Message | Cause → fix |
| --- | --- |
| `Cannot prompt for "<question>" in non-interactive mode` | Running with `--yes`/`--json`, no TTY, `CI=true` or `VIBE_DEPLOY_NON_INTERACTIVE=1`, and the value has no default. Set the named variable - see [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#answers-to-setup-prompts). |
| `Refusing to perform a destructive action in non-interactive mode.` | `--yes` does not authorise data loss. Re-run interactively, or pass `--force`. In GitHub Actions: run that deploy from your computer. |

## GitHub Actions (`vibe-deploy ci`)

| Message | Cause → fix |
| --- | --- |
| `Uploading credentials to GitHub needs your confirmation` | `vibe-deploy ci` could not ask (no terminal, `--json`). Run it in a terminal, or pass `--yes`. |
| `Could not upload the GitHub Actions secret` | Your GitHub token cannot manage the repository's secrets: classic tokens need `repo`, fine-grained ones *Secrets: Read and write*. `vibe-deploy credentials --add github`, or `gh auth refresh -s repo`. |
| `.github/workflows/vibe-deploy.yml already exists and is different` | Not overwritten. `vibe-deploy ci --force` replaces it. |
| `Could not tell where GitHub Actions should install vibe-deploy from` | This vibe-deploy is not a git checkout with a GitHub remote. Pass `--tool-source git+https://github.com/<owner>/<repo>.git#<commit>`. |
| `vibe-deploy's commit … is not on its remote yet` | Push vibe-deploy's own repository, or the job's *Install vibe-deploy* step fails. |
| `Some credentials cannot be used from GitHub Actions` | E.g. Vercel connected through `vercel login`, which works on your computer only. Reconnect it with a token: `vibe-deploy credentials --add vercel`. |
| `refusing to allow an OAuth App to create or update workflow` (git push) | Pushing `.github/workflows/` needs the `workflow` scope: `gh auth refresh -s workflow`, or a token with it. |
| *Install vibe-deploy* fails with `Repository not found` / `Authentication failed` | The vibe-deploy repository is private: see [SETUP.md](SETUP.md#deploying-from-github-actions) (*Private vibe-deploy repository*). |
| `VIBE_DEPLOY_CREDENTIALS is not a valid credential bundle` | The secret was edited by hand or cut short. `vibe-deploy ci --refresh`. |
| `Credentials cannot be changed in CI` | The job tried to save a credential (a deploy step, `credentials --add/--remove`, `secrets set/remove`). Make the change on your computer, then `vibe-deploy ci --refresh`. |
| `Roll back from your computer, not from CI` | `vibe-deploy rollback` needs your `.vibe-deploy/state.json`. Run it on your computer, or use the Vercel / Render dashboard. |
| `The Stripe webhook endpoint does not exist yet` / `The Stripe webhook's signing secret in VIBE_DEPLOY_CREDENTIALS does not match the endpoint` | CI never creates or recreates the webhook. `vibe-deploy deploy` on your computer, then `vibe-deploy ci --refresh`, then re-run the job. |
| `The schema has changes with no committed migration` | `drizzle-kit generate` made a file on the runner. Run it on your computer, commit the files, push. |
| `Could not read which migrations the database already has` (warning) | Every migration file is then checked as new, so an old destructive one stops the job. Check the database is reachable; run the deploy from your computer meanwhile. |
| `The credentials GitHub Actions uses … are out of date` (warning) | A value CI has a copy of changed on your computer since the upload. `vibe-deploy ci --refresh`. |

---

## Still stuck

```bash
vibe-deploy doctor --json
vibe-deploy status --json
vibe-deploy deploy --dry-run --debug
```

The last deployment's log, already masked, is `.vibe-deploy/last-deploy.log`.
