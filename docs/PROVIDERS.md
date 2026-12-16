# Providers

What a deploy does with each integration, and how to add one. Credentials and
setup: [SETUP.md](SETUP.md). Variables each provider produces:
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md).

Every provider records the ids it creates or adopts in
`.vibe-deploy/state.json` (gitignored) right away, so a re-run reuses them.
`deploy --dry-run` shows the plan without changing anything.

| Provider | Enabled by | API |
| --- | --- | --- |
| [GitHub](#github) | `services.github: true` (default) | `api.github.com` via `@octokit/rest` |
| [Vercel](#vercel) | `deployment.provider: "vercel"` (default) | `api.vercel.com` REST (v2-v13) |
| [Render](#render-backend-services) | a `backend` block | `api.render.com/v1` |
| [Neon](#neon-postgresql) | `services.database: "neon"` | `console.neon.tech/api/v2` |
| [Drizzle](#drizzle-orm) | `services.orm: "drizzle"` | the project's own `drizzle-kit` |
| [Prisma](#prisma-orm) | `services.orm: "prisma"` | the project's own `prisma` CLI |
| [Stripe](#stripe) | `services.payments: "stripe"` | official `stripe` SDK |
| [Cloudflare R2](#cloudflare-r2) | `services.storage: "r2"` | S3 API via `@aws-sdk/client-s3`; `api.cloudflare.com` |
| [Resend](#resend) | `services.email: "resend"` | official `resend` SDK |

---

## GitHub

Creates or adopts the repository, commits, and pushes the current branch.

| Situation | What happens |
| --- | --- |
| `origin` points at GitHub | Adopted; fails if your token cannot see it. |
| No GitHub remote, repo exists under the target name | Adopted, `origin` set to it. |
| No GitHub remote, no repo (GitHub answers 404) | Created with the configured visibility - in the org when `repository` names an owner other than you (compared case-insensitively). With `createIfMissing: false`, stops with `Repository <owner>/<repo> does not exist`. Any other API error stops without creating. |
| Not a git repository | `git init` on `defaultBranch`, then an initial commit. |

The target is `github.repository` (`owner/repo`, or just a name), else
`projectName` under your account. Uncommitted changes are committed before the
push; Advanced Mode asks first. Declining pushes the last commit only (or
stops, if there is none); a Vercel CLI build still uses the folder as it is.
Missing `user.name`/`user.email` stops with the `git config` commands to run.

The current branch is pushed, also before its first commit. Render and
Vercel's Git deployments build production from the production branch
(`deployment.productionBranch`, default `defaultBranch`), so a production
deploy from another branch asks first (default no; a non-interactive run stops
with `Not on the production branch`).

Before the push, the privacy check runs - see
[SECURITY.md](SECURITY.md#the-privacy-gate).

When `origin` is a GitHub SSH address and the push fails (e.g. no SSH key on
GitHub), it is retried once over HTTPS with the stored GitHub token. The token
reaches git through a credential helper reading an environment variable: it is
in no URL, argument or file, the user's own credential helpers are off for
that command (so none stores it), and `origin` keeps its SSH address.

**Link without pushing.** With `push: false`, nothing is initialised,
committed, pushed or created, `origin` is not touched and the privacy check
does not run: `repository` (required, `owner/repo`) is looked up through the
GitHub API with the stored token and recorded, so Vercel can link it and Render
build from it. A repository the token cannot see stops the deploy
(`Repository <owner>/<repo> was not found`). This works with
`services.github` on or off.

```ts
github: {
  repository: "owner/repo",   // optional ("owner/repo" required with push: false)
  visibility: "private",      // default; with no github block, the setup default
  defaultBranch: "main",      // branch for git init; production branch unless deployment.productionBranch is set
  createIfMissing: true,      // false: never create the repository
  push: true                  // false: never commit or push, only look the repository up
}
```

---

## Vercel

Owns the website project, its production URL and its environment variables.

**Project.** Reused by recorded id, then by name; otherwise created with the
detected framework, `rootDirectory`, build/install/output commands and (with
auto-deploy on) the GitHub repository.

**Auto-deploy** (`deployment.autoDeploy`). On, Vercel's GitHub app deploys
every push: the production branch to production, other branches as previews.
Left out of the file it is on whenever a GitHub repository is known, which is
what earlier versions always did; `init` writes it for new projects (Advanced
Mode asks). Each deploy makes the project's git link match:

| Situation | What happens |
| --- | --- |
| On, not linked | Linked (`POST /v9/projects/{id}/link`). |
| On, linked to this repository | Nothing to do. |
| On, linked to another repository | Left as it is; a warning names both. |
| On, the link fails | Warning: Vercel can't see the repository - give the Vercel GitHub app access in *GitHub → Settings → Applications → Vercel → Repository access*. The deploy continues. |
| Off, linked | Asks (default no; a run that cannot ask follows the config), then unlinks (`DELETE /v9/projects/{id}/link`). |
| Off, no Vercel CLI | Stops before changing Vercel: without the CLI the website is deployed through the link. |

The outcome is recorded in `state.vercel.git`; `status` shows it
(`Auto-deploy: on, main → production`, `off`, or `not working - …`), and
`deploy --dry-run` lists the link or unlink step. Neither link endpoint is in
Vercel's current REST reference (they are what the dashboard uses).

The production branch is `deployment.productionBranch` (default
`github.defaultBranch`, else `main`). Vercel's REST API cannot set it, so when
the linked repository's production branch differs, the deploy and `status`
warn: change it in *project → Settings → Git*, or set `productionBranch` to
match.

Vercel's own deploys do not run migrations, so with migrations enabled a
pushed commit with a new migration goes live before the database has it: the
dry run and `status` warn. Use `vibe-deploy ci`, which can turn Vercel's own
production deploys off ([SETUP.md](SETUP.md#deploying-from-github-actions)), or
deploy (and so migrate) before merging. After a rollback, pushes still build
but stay off production until a deploy promotes one (see *Rollback*).

**URL first.** The production URL is resolved from the project's domains
*before* the build, so the Stripe webhook and its signing secret go into the
same deploy. Domains that only redirect or serve a git branch are skipped
(Stripe does not follow redirects); of the rest, the shortest verified custom
domain, else the shortest `*.vercel.app`, else `<project>.vercel.app`. A
production deploy records this address, not the one-off deployment URL.

**Custom domains.** Each deploy adds the domains in `deployment.domains` the
project lacks (never removes one) and warns about unverified ones; they serve
once their DNS points at Vercel.

**Environment push** uses `upsert=true`, so a repeat deploy updates values.
Sensitive values are stored `encrypted` (encrypted at rest, but anyone with
access to the project can reveal them in the dashboard or with
`vercel env pull`), others `plain`.

**Build.** With the Vercel CLI installed: `vercel pull` → `vercel build` →
`vercel deploy --prebuilt` (`--prod` for production), so build errors show in
your terminal. The CLI gets the token in `VERCEL_TOKEN` (never `--token`) and,
together, `VERCEL_ORG_ID` (the team, or your user id) and `VERCEL_PROJECT_ID`.
`vercel pull` writes the project's decrypted settings to
`.vercel/.env.*.local`: `.vercel` is git-ignored first, secret-looking values
are masked in the output, and the files are deleted afterwards, even when the
build fails.
On Windows, a Next.js project is not built locally: `vercel deploy` (no
`--prebuilt`) uploads the code and Vercel builds it, because a local Windows
build writes symlinks with absolute `D:\` paths that break on Vercel's Linux
servers. Any other project falls back to that when `vercel build` fails with
`EPERM … symlink`.
Without the CLI: a Git deployment through the REST API (needs GitHub), polled
until `READY`, `ERROR` or `CANCELED` (20-minute limit). `--preview` deploys a
preview instead of production.

**Rollback** (`vibe-deploy rollback`): Instant Rollback
(`POST /v1/projects/{id}/rollback/{deploymentId}`, then polling the project's
`lastAliasRequest` until the job succeeds) to the newest READY production
deployment older than the one serving production (`targets.production`),
skipping staged ones; or `--to` a production deployment id or URL. No
rebuild. On Hobby, Vercel only allows the deployment just before the current
one, and its refusal is shown as is. After a rollback Vercel stops giving new
production deployments the production domains until one is promoted, so the
next production deploy checks `lastAliasRequest` (falling back to
`state.lastRollback`) and, if production is still rolled back, promotes the
deployment it just made (`POST /v10/projects/{id}/promote/{deploymentId}`),
which turns automatic assignment back on. A failed promotion stops the deploy
with `The new version is built but not live yet`.

**Web Analytics** (`deployment.analytics`, default `true`) is turned on once
with `POST /web/insights/toggle` and recorded as `analyticsEnabled`. Failure is
only a warning pointing at the dashboard's *Analytics → Enable*. `false` stops
vibe-deploy turning it on; it does not turn it off. The app must also load
`@vercel/analytics` - see [ANALYTICS_SETUP.md](ANALYTICS_SETUP.md).

```ts
deployment: {
  provider: "vercel",         // "none" = no website (backend only)
  framework: "nextjs",        // detected
  rootDirectory: "apps/web",  // optional
  buildCommand: null,
  installCommand: null,
  outputDirectory: null,
  domains: [],
  analytics: true,
  autoDeploy: true,           // left out: on when a GitHub repository is known
  productionBranch: "main"    // left out: github.defaultBranch, else "main"
},
healthCheckPath: "/"  // probed after deploy (falls back to "/")
```

`init` writes `"/"` for a static site (Vite, Create React App, Astro, plain
HTML), which has no server route, and for Next.js unless the app has an
`/api/health` route; left out of the file, it is `/api/health`.

---

## Render (backend services)

Hosts what must keep running on a server: an API next to the website, a
WebSocket server, or a whole app in Docker. Render builds from the GitHub
repository, so `services.github` must be on and Render's GitHub app must be
allowed to read the repository.

Creating a Render service starts its first deploy immediately, so:

| Step | What happens |
| --- | --- |
| provision | Adopts the service by recorded id, then by name. Never creates. |
| environment | Missing service: created **with** its environment, so the first deploy is the real one. Existing: each managed variable is upserted; variables set by hand are left alone. |
| deploy | Waits for that first deploy, or starts one, until `live`. Any other final state (`build_failed`, `pre_deploy_failed`, `update_failed`, ...) stops with a link to the logs (30-minute limit). |

The backend deploys **before** the website, and both are health-checked. A
disk or a `preDeployCommand` on the `free` plan is refused before anything is
created.

**Plan:** `init` asks (Free or Starter); `--yes` and Beginner Mode use `free`.
A config without `plan` uses `free`, or `starter` when it has a disk or a
`preDeployCommand` (paid-only). Free charges nothing but sleeps after 15 minutes
without visits (the next visit waits up to a minute for it to wake) and has no
disk or pre-deploy command. The plan applies when the service is created;
change an existing service's plan in the Render dashboard.

**Rollback** (`vibe-deploy rollback`): `POST /v1/services/{id}/rollback` with
the newest earlier deploy that went live (`live` or `deactivated`) of a
different commit, or `--to dep-…`; the new deploy is waited for like a
release. When the live deploy is itself a rollback, "earlier" counts from the
deploy it copied, so a second rollback goes further back. The build must
still be kept by Render (retention depends on the plan). Through the API a
rollback does not turn auto-deploy off: with `autoDeploy: true` the next push
replaces it. Environment variables are not rolled back.

```ts
backend: {
  render: {
    serviceName: "my-app-api",   // default "<projectName>-api" ("<projectName>" with no website)
    rootDirectory: "api",        // default "" = repository root
    runtime: "python",           // "python" | "node" | "docker"
    buildCommand: "pip install -r requirements.txt",   // required unless docker
    startCommand: "uvicorn app.main:app --host 0.0.0.0 --port $PORT",
    preDeployCommand: "alembic upgrade head",          // paid plans only
    healthCheckPath: "/api/v1/health",                 // left out: Render checks the port
    plan: "starter",             // paid; needed for preDeployCommand. Default "free"
    region: "oregon",            // oregon | ohio | virginia | frankfurt | singapore
    numInstances: 1,
    autoDeploy: false            // default; vibe-deploy deploys explicitly
  }
}
```

A Docker-only app (no website):

```ts
export default {
  projectName: "my-app",
  deployment: { provider: "none" },
  services: { github: true },
  backend: {
    render: {
      runtime: "docker",
      dockerfilePath: "./Dockerfile",   // relative to rootDirectory
      dockerContext: ".",
      dockerCommand: "uvicorn app.main:app --host 0.0.0.0 --port $PORT",  // overrides CMD
      healthCheckPath: "/health",
      plan: "starter",
      disk: { name: "data", mountPath: "/app/data", sizeGB: 1 }   // paid plans
    }
  }
};
```

### How a project is detected

`init` looks for:

- **A website** at the root, or in `frontend/`, `web/` or `client/`.
- **A backend** (Python or a Dockerfile) in `api/`, `backend/` or `server/`,
  or at the root when the root has no JavaScript website. A root backend with
  no website gives `deployment.provider: "none"`. A root Dockerfile next to a
  JavaScript website is taken as self-hosting that site, not a backend.
- **A Dockerfile** wins over a Python manifest in the same folder.
- **Python start commands:** Django → `gunicorn <project>.wsgi:application`,
  FastAPI/Starlette → `uvicorn <module>:app`, Flask → `gunicorn <module>:app`,
  otherwise `python main.py` (or `app.py`, `server.py`, `bot.py`). If none is
  found, `init` asks once (or reads `VIBE_DEPLOY_START_COMMAND`).
- **The health check:** a GET route named `health`, `healthz`,
  `healthcheck`, `livez`, `readyz`, `status` or `ping`, optionally under
  `/api` and/or `/v<n>` - on the app itself, on a FastAPI `APIRouter` /
  Flask `Blueprint` whose prefixes and `include_router` chain can be
  followed, a Starlette `Route`, or the Django project's `urls.py`. Else `/`
  when the app has that route. Else none: Render then only checks that the
  port accepts connections, and the post-deploy check counts any answer below
  500 from `/` as up. Render fails a deploy whose health path answers 4xx/5xx,
  so a route is never guessed.
- **The requirements file:** when the code uses a database library
  (SQLAlchemy, SQLModel, Alembic, dj-database-url, databases, Tortoise,
  Peewee) and `requirements.txt` installs no PostgreSQL driver (`psycopg`,
  `psycopg2`, `asyncpg`, `pg8000`), `init` installs the first other
  `requirements-*.txt` or `requirements/*.txt` that does (names with
  postgres/pg, then prod, first; dev/test/docs files never):
  `pip install -r requirements-postgres.txt`, plus `-r requirements.txt` when
  that file does not include it. In `pyproject.toml` an optional extra with
  the driver is installed (`pip install '.[postgres]'`). With no driver
  anywhere, `init`, `deploy --dry-run` and the Final Check name the one to
  add.
- **Which app uses Stripe, R2 and Resend:** when the Python backend depends
  on `stripe`, `boto3` or `resend`, `init` sets that block's `app` to
  `"backend"` (`"both"` if the website uses it too).

---

## Project secrets and per-app settings

Values no provider supplies - an auth provider's secret key, an AI key, an
admin password. `vibe.config.ts` holds their **names**; values are entered
once per machine and kept in the OS keychain.

```ts
secrets: [
  { key: "CLERK_SECRET_KEY", app: "both", url: "https://dashboard.clerk.com" },
  { key: "OPENAI_API_KEY", app: "backend", optional: true }
],
env: {
  public:  { NEXT_PUBLIC_API_BASE_URL: "{{backend.url}}/api/v1" },
  backend: { CORS_ORIGINS: "{{web.url}}" },
  required: ["CLERK_SECRET_KEY"]   // deploy stops if nothing supplies it
}
```

For a new project with a Python backend, `init` declares as `secrets` the
settings the backend cannot run safely without: a pydantic-settings field or
`os.environ["X"]` with no default, and a secret-looking setting (`SECRET`,
`TOKEN`, `PASSWORD`, `..._KEY`...) whose default is written in the code. A
config without them gets a `deploy --dry-run` warning with the exact
`vibe-deploy secrets set` command. `init` also fills in `env.public` /
`env.backend` with the website and backend addresses - see
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#connecting-the-website-and-the-backend).

```bash
vibe-deploy secrets                        # which are set on this computer
vibe-deploy secrets set CLERK_SECRET_KEY   # hidden input (or the KEY env var)
vibe-deploy secrets remove OPENAI_API_KEY
```

A missing required secret stops the deploy; the guided deploy asks for it
instead. Secrets are always sensitive, so a public prefix is refused - see
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#secrets-never-get-a-public-prefix).

---

## Neon PostgreSQL

**Reuse order:** `projectId` in config (it wins over state, with a warning
when they differ) → the project id in state → a project with the same name in
the setup organisation → create one in `region`.

**Branch:** `branch` (default `main`). If `main` is missing, the project's
default branch is used; any other missing name stops the deploy rather than
risk pointing production at development data. **Database:** `databaseName`,
else the branch's first database.

**Preview branch:** `previewBranch` (default `"preview"`) is a second branch
for the website's preview and development settings, so `deploy --preview`,
Vercel preview builds and `env pull` never touch production data, and a
preview deploy migrates this branch, not production. It is created once as a
child of the production branch: **a copy of production's data at that
moment**, which then drifts apart (delete it in the Neon console to start a
fresh copy on the next deploy). Reuse order: the id in state while its name
matches → a branch with that name → create one, with a read-write compute.
`false` turns it off: every target gets production, as before. A Render
backend has one environment and always gets production. Neon plans limit
branches per project; at the limit the deploy stops with
`branch limit reached` rather than fall back to production. Backup branches
made before migrations also count: see [Drizzle ORM](#drizzle-orm).

Connection strings contain a password, so they are fetched on every deploy,
registered with the masker, and never written into the project.
`DATABASE_URL` is pooled (PgBouncer) for serverless functions;
`DATABASE_URL_UNPOOLED` is direct, for migrations.

```ts
database: {
  neon: {
    projectId: "…",        // optional: pin an existing project
    projectName: "my-app",
    region: "aws-us-east-2",
    branch: "main",
    previewBranch: "preview", // false: production for every target
    databaseName: "neondb",
    pooled: true,
    app: "web",            // "web" | "backend" | "both": who connects
    urlScheme: "postgresql+psycopg", // optional: the backend's copy only
    variables: { pooled: "DATABASE_URL", direct: "DATABASE_URL_UNPOOLED" }
  }
}
```

**Region.** When `init` creates the block for a project whose Render backend
uses the database, it picks the Neon region next to the Render one: oregon →
`aws-us-west-2`, ohio → `aws-us-east-2`, virginia → `aws-us-east-1`,
frankfurt → `aws-eu-central-1`, singapore → `aws-ap-southeast-1`. Otherwise
the setup default. An existing region is never changed (a project cannot
move region). Region ids: `aws-us-east-1`, `aws-us-east-2`, `aws-us-west-2`,
`aws-ca-central-1`, `aws-eu-central-1`, `aws-eu-west-2`,
`aws-ap-southeast-1`, `aws-ap-southeast-2`, `azure-eastus2`, `azure-gwc`.

### Python backends (SQLAlchemy)

SQLAlchemy picks its driver from the URL scheme, and `postgresql://` means
psycopg2 in SQLAlchemy 2.0 but psycopg 3 in 2.1. So for a Python backend
that uses SQLAlchemy (or SQLModel, Flask-SQLAlchemy, Alembic), `init` sets
`urlScheme` from the driver the build installs:

| Driver installed | `urlScheme` |
| --- | --- |
| psycopg2 / psycopg2-binary | `postgresql+psycopg2` |
| psycopg (3) | `postgresql+psycopg` |
| asyncpg, with `create_async_engine` in the code | `postgresql+asyncpg`; also `sslmode=require` becomes `ssl=require` and `channel_binding` is dropped, because SQLAlchemy passes them to `asyncpg.connect()`, which accepts neither |
| pg8000, or asyncpg with a sync engine | none: a warning says what to change |

The scheme applies to every value the backend gets (production, and the
preview branch's where it has one); the website, and migrations run by
vibe-deploy, keep `postgresql://`. With `app: "both"` each app gets its own
copy. Setting `urlScheme` with `app: "web"` is a config error. `deploy
--dry-run` warns when a SQLAlchemy backend has no `urlScheme`.

---

## Drizzle ORM

Runs during deploy once the database URL exists (the direct one, if set), on
the database of the target being deployed: production, or for
`deploy --preview` the Neon preview branch (unless `database.neon.app` is
`"backend"`). Each database's applied files are recorded separately.
`drizzle-kit generate`, then `drizzle-kit migrate`, through the project's own
runner (`pnpm exec`, `yarn`, `bunx` or `npx --no-install`, chosen by
lockfile), so the project's pinned `drizzle-kit` is used. It runs in the
repository root, or in the website folder (`deployment.rootDirectory`) when
the drizzle config is there and not at the root.

Generated SQL is analysed between the two steps; destructive statements stop
the deploy until confirmed - see
[ARCHITECTURE.md](ARCHITECTURE.md#migration-safety).

Skipped, with a message, when `migrations.enabled` is false, there is no
`drizzle.config.ts`, or `drizzle-kit` is not a dependency.

**Backup first (Neon):** when at least one file is pending (not recorded as
applied to that database) and the destructive check has passed, the branch
about to be migrated (production's, or the preview branch on a preview
deploy) is copied to a new branch `vibe-backup-<UTC yyyymmdd-hhmmss>`, right
before `drizzle-kit migrate`. The copy has no compute: no compute cost, but it
counts toward the plan's branches per project (10 on Free and Launch; extra
branches are billed on paid plans) and keeps the data it holds in storage. It
is recorded in `state.neon.backups` (branch, parent branch, time, LSN, the
pending files, the previous migration record), and the deploy prints how to
restore from it: `vibe-deploy rollback --database` for production (below);
otherwise `neonctl branches restore` (the backup is a restore source for the
CLI or API, not for the console's Backup & Restore page, root branches only),
or production's own history in the console within the plan's history window.
Nothing pending, or a dry run, makes no backup. If the backup cannot be created, nothing is migrated and the
deploy stops (`Database backup failed - nothing was migrated`). After a
backup, only the newest `keepBackups` of that database (production and preview
are counted separately) are kept; older ones **recorded in state** are
deleted, never another branch, and a failed delete is only a warning.

**Restore** (`vibe-deploy rollback --database`, after a typed
`RESTORE PRODUCTION DATABASE`, before the code goes back): restores the
production branch to the
head of the newest production backup with
`POST /projects/{id}/branches/{branch}/restore`
(`source_branch_id` = the backup, `preserve_under_name` =
`<branch>-replaced-<UTC yyyymmdd-hhmmss>`, required because production has
children), waiting for the returned operations. The branch keeps its id, name
and connection strings; its data just before the restore, and its children
(the preview branch, older backups), move to the preserved branch, and
production becomes a child of the backup (so, per Neon, it can no longer have
Neon snapshots or backup schedules; use the console's history restore instead
if you rely on those). That backup leaves
`state.neon.backups` (Neon cannot delete a branch with children), and the
production migration record is reset to the backup's `appliedBefore`, so the
next deploy checks the undone files for data loss and backs up before
applying them again. A backup without `appliedBefore` is refused.

```ts
migrations: {
  enabled: true,
  configPath: "drizzle.config.ts",  // optional; for Prisma: the schema file or folder
  directory: "drizzle",             // optional; detected when left out
  generate: true,                   // Drizzle only
  allowDestructive: false,          // cannot be set to true
  backup: true,                     // Neon only: back up before applying
  keepBackups: 2                    // 1-10, per database
}
```

---

## Prisma ORM

Everything above applies (which database is migrated, the per-database record,
the destructive check, the Neon backup, `rollback --database`), with
`prisma migrate deploy` in place of `drizzle-kit generate` + `migrate`: only
**committed** migrations are applied. vibe-deploy never runs `prisma migrate
dev`, `db push` or `migrate reset`; create migrations on your computer
(`npx prisma migrate dev --name <change>`) and commit them. `prisma generate`
is not run either: your build does that (usually a `postinstall` or
`build` script, e.g. `"build": "prisma generate && next build"`).

**Where things are.** The schema: `migrations.configPath`, else
`prisma.config.ts` (`schema`), else package.json `prisma.schema`, else
`prisma/schema.prisma`, `schema.prisma` or a `prisma/schema/` folder (in the
repository root, or in `deployment.rootDirectory` when it is there). The
migrations: `migrations.directory`, else `prisma.config.ts`
(`migrations.path`), else `migrations/` next to the file with the
`datasource` block, each in `<timestamp>_<name>/migration.sql`.
`migration_lock.toml` (or the datasource) must say `postgresql`, or the
deploy stops before migrating. `prisma` must be a dependency.

**Connection.** `migrate deploy` gets the direct URL of the database being
migrated in `DATABASE_URL`, `DIRECT_URL`, `DATABASE_URL_UNPOOLED` and every
name the schema (`url`, `directUrl`) or `prisma.config.ts`
(`datasource.url`) reads. `init` sets `database.neon.variables` from the
schema: `pooled` = the `url` variable (default `DATABASE_URL`), `direct` = the
`directUrl` variable (often `DIRECT_URL`), else the `prisma.config.ts` one,
else `DATABASE_URL_UNPOOLED`. A name Prisma reads that the deploy does not set
is a dry-run warning.

**What is applied.** As for Drizzle: this computer's record, else (in CI, or
when CI also deploys) Prisma's `_prisma_migrations` table, in the URL's
`schema` (default `public`): a row with `finished_at` set and no
`rolled_back_at` is applied. A row with neither (a migration that failed
part-way) stops the deploy before anything runs, with Prisma's fix:
`npx prisma migrate resolve --rolled-back "<name>"` (after undoing it) or
`--applied "<name>"` (after finishing it by hand).

**Warnings, not stops:** no migrations yet, or a schema file saved after the
newest `migration.sql` (by file time - a model may have changed with no
migration made; run `npx prisma migrate dev` and commit).

---

## Stripe

Uses the project's `environment` (default `test`); test and live keys are
stored separately.

**Products and prices** (only with `createProducts: true`) carry a
`vibe_deploy_key` metadata tag. Product lookup: recorded id → metadata search
→ create. Price lookup: recorded id → an active price with the same amount,
currency and interval → create. In **live** mode, creating anything asks once
per deploy (non-interactive runs need `--yes` or `--force`); declining skips
creation. Reusing never asks. Each new id is recorded as soon as it is
created, so a retry after a failure does not create it twice.

**Webhook** (`webhook.enabled`, default `true`). The URL is the website URL
(the backend URL with no website) plus `webhook.path`; if it is not known yet,
this run skips the webhook and the next deploy sets it up. The signing secret
is stored in your keychain together with the id of the endpoint it belongs
to, and is reused only for that endpoint.

| Situation | What happens |
| --- | --- |
| That endpoint (or one at this URL) exists and its secret is on this machine | Reused. A changed URL or event list is updated in place - the secret stays the same. |
| An endpoint exists but its secret is not on this machine, or no longer matches (recreated on another computer or in the dashboard) | Asks to recreate it (Beginner Mode and `--yes`: yes). Stripe shows a signing secret only at creation, so without recreating the app cannot verify webhooks. |
| None | Created; the new secret is stored and pushed as `STRIPE_WEBHOOK_SECRET`. |

```ts
payments: {
  stripe: {
    environment: "test",
    app: "web",                // "web" | "backend" | "both": who gets the keys
    createProducts: false,     // default
    products: [
      {
        key: "pro",            // stable id for lookup
        name: "Pro",
        prices: [{ amount: 1900, currency: "usd", interval: "month" }]  // omit interval: one-time
      }
    ],
    webhook: {
      enabled: true,
      path: "/api/stripe/webhook",
      events: ["checkout.session.completed", "…"]  // default: checkout + subscription + invoice events
    }
  }
}
```

See [STRIPE_MONETIZATION.md](STRIPE_MONETIZATION.md) for wiring it into the app.

---

## Cloudflare R2

The bucket is `storage.r2.bucket`, else derived from the project name
(`my-app` → `my-app-files`). It is checked first and created only when absent
(and `createIfMissing` is true). A bucket that exists but is not accessible
fails rather than being recreated.

Public access defaults to **private** (serve through signed URLs). With
`publicAccess: "public"` and no `publicUrl`, R2's managed `r2.dev` URL is
enabled when a Cloudflare API token is stored; otherwise the manual dashboard
step is printed.

**App helper.** `vibe-deploy/storage` reads the `R2_*` variables:

```ts
import { createStorage, buildObjectKey } from 'vibe-deploy/storage';

const storage = createStorage();
await storage.upload({ key, body, contentType });
await storage.download(key);
await storage.delete(key);
await storage.getSignedUrl(key, { expiresIn: 900 });  // seconds, default 900
```

Store bytes in R2 and only the key, size and content type in the database;
`examples/demo-saas` shows the pattern.

```ts
storage: {
  r2: {
    bucket: "my-app-files",
    publicAccess: "private",
    publicUrl: "https://cdn.example.com",  // optional custom domain
    createIfMissing: true,
    app: "web"                             // "web" | "backend" | "both"
  }
}
```

---

## Resend

Publishes the key and sender address. With `domain` set, each deploy looks it
up, adds it if missing, asks Resend to re-check DNS, prints the records still
pending, and records `domain`, `domainId`, `domainStatus` and
`domainVerified` in state. A pending domain or an error here never fails the
deploy. See [EMAIL_AND_ENGAGEMENT.md](EMAIL_AND_ENGAGEMENT.md).

```ts
email: {
  resend: {
    fromEmail: "hello@example.com",  // optional; else the setup default
    domain: "example.com",           // optional; DNS is up to you
    app: "web"                       // "web" | "backend" | "both"
  }
}
```

---

## Adding a provider

**1. Implement `Provider`** (`src/providers/types.ts`) in
`src/providers/<name>/index.ts`:

```ts
class MyProvider implements Provider {
  readonly id = 'my-provider';
  readonly title = 'My Provider';
  readonly category = 'storage';
  readonly docsUrl = 'https://…';
  readonly summary = 'One line shown by `vibe-deploy services` (status).';

  async authenticate(options: SetupOptions) {
    const apiKey = await ui.password({ message: 'API Key', envVar: 'MY_API_KEY' });
    registerSecret(apiKey);
    if (!options.skipValidation) await verify(apiKey);
    await saveCredentials('my-provider', { apiKey }, { account: '…' });
  }

  async validate(): Promise<ValidationResult> { /* never throws */ }
  isEnabled(config: VibeConfig) { /* read config.services */ }
  async plan(context): Promise<PlannedAction[]> { /* no side effects */ }
  async provision(context) { /* idempotent */ }
  async configureEnvironment(context): Promise<EnvVarSpec[]> { /* … */ }
}
```

**2. Register it.** In `src/credentials/types.ts` add the id to `ProviderId`
and `PROVIDER_IDS` and its record to `CredentialMap`; append the instance to
`ORDERED` in `src/providers/registry.ts` (after anything it depends on); add
it to `SETUP_ORDER` in `src/guided/accounts.ts` (or the setup wizard skips
it) and to `PROVIDER_GUIDES` in `src/guide/catalog.ts`.

**3. Extend the schema** in `src/config/schema.ts` for its `services` value
and any per-project settings.

Commands that iterate the registry (`credentials`, `setup`, `deploy`,
`doctor`, `status`) then pick it up.

Rules:

- `plan()` has **no** side effects - `--dry-run` depends on it.
- `provision()` looks a resource up before creating it and records its id
  with `context.saveState()` immediately.
- `validate()` returns a result; it does not throw.
- Call `registerSecret()` on every secret as soon as you have it.
- Mark server-only variables `sensitive: true`; never give them a public
  prefix.
- Throw `VibeError` with a `reason`, a `fix`, and an honest `changesMade`.
