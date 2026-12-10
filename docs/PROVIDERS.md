# Providers

What each integration does, which environment variables it produces, and how
it stays idempotent. Then: how to add a new one.

---

## GitHub

**API:** `@octokit/rest` against `api.github.com`
**Auth:** `gh` CLI session, or a Personal Access Token
**Enabled by:** `services.github: true`

Creates or adopts the repository, commits, and pushes.

| Situation | What happens |
| --- | --- |
| `origin` already points at GitHub | Adopted. No repository is created. |
| No remote, repo exists under the target name | Adopted, remote added. |
| No remote, no repo | Created with the configured visibility. |
| Not a git repository | `git init` + initial commit (after asking). |

Uncommitted changes prompt before anything is committed; declining deploys the
last committed state and says so. Missing `user.name`/`user.email` fails with
the exact `git config` commands to run.

In `gh` CLI mode the token is read on demand with `gh auth token` and is never
copied into our store - `gh auth logout` revokes our access too.

**Environment variables:** none.

**Config:**

```ts
github: {
  repository: "owner/repo",   // optional; derived from projectName otherwise
  visibility: "private",
  createIfMissing: true,
  defaultBranch: "main"
}
```

---

## Vercel

**API:** `api.vercel.com` REST (v2-v13)
**Auth:** API token, or the token from a `vercel login` session
**Enabled by:** `deployment.provider: "vercel"` (the default; `"none"` for a backend-only project)

Owns three things no other provider does: the project, the production URL, and
the environment variable push.

The URL is resolved **before** the build, by reading the project's assigned
domains right after creating or adopting it. That is what lets the Stripe
webhook be registered and its signing secret included in the same deploy.

Domain preference: a verified custom domain, else the shortest `*.vercel.app`,
else `<project>.vercel.app`.

**Build strategy.** With the Vercel CLI installed: `vercel pull` →
`vercel build` → `vercel deploy --prebuilt`, so build errors land in your
terminal. Without it: a Git deployment through the REST API, polled until
READY or ERROR.

**Environment push** uses `upsert=true`, so a repeat deploy updates values
instead of failing with "already exists". Sensitive values are stored
`encrypted`; public ones stay `plain` so you can inspect them in the dashboard.

**Environment variables:** `NEXT_PUBLIC_APP_URL`.

**Web Analytics** (`deployment.analytics`, on by default). Provisioning turns
it on once per project with `POST /web/insights/toggle?projectId=…`
(`{ "value": true }`) and records `analyticsEnabled` in state. That toggle is
listed in Vercel's REST reference but not described there, so a failure is
only a warning pointing at the dashboard's *Analytics → Enable* button - it
never fails a deploy. Analytics also needs the app to load
`@vercel/analytics`; the dry run warns when it does not, and the guided final
check can add it (installs the package with the project's package manager,
then adds `<Analytics />` to `app/layout`, wraps `pages/_app`, or calls
`inject()` in a Vite entry). Setting it to `false` stops vibe-deploy from
turning it on; it does not switch off analytics already enabled in the
dashboard.

**Config:**

```ts
deployment: {
  provider: "vercel",
  framework: "nextjs",        // detected
  rootDirectory: "apps/web",  // optional, for monorepos
  buildCommand: null,
  installCommand: null,
  outputDirectory: null,
  domains: [],                // custom domains are optional
  analytics: true             // Vercel Web Analytics (default)
}
```

**Custom domains.** Each deploy adds the domains in `deployment.domains`
that the project does not have yet (it never removes one) and warns about any
that are not verified - they serve once their DNS points at Vercel. A
verified custom domain becomes the production URL.

**Local builds with the Vercel CLI** receive the token in `VERCEL_TOKEN` (never
`--token`), and `VERCEL_ORG_ID` / `VERCEL_PROJECT_ID` together: the org is the
project's owner - the team, or your user id for a personal account.

---

## Render (backend services)

**API:** `api.render.com/v1`
**Auth:** API key (workspace chosen at setup)
**Enabled by:** a `backend` block in `vibe.config.ts`

Hosts the part of an app that must keep running on a server: an API next to a
Vercel website, a WebSocket server, or a whole app packaged with Docker. Render
builds from the GitHub repository, so GitHub must be enabled, and Render's
GitHub app must be allowed to read the repository (connect it once in Render ->
Account Settings -> Git Providers).

Lifecycle, shaped by one Render behaviour - creating a service starts its first
deploy immediately:

| Step | What happens |
| --- | --- |
| `provision()` | Adopts the service by recorded id, then by name. Never creates. Resolves its URL. |
| `pushEnvironment()` | Service missing: creates it **with** its full environment, so the first deploy is the real one. Otherwise updates each variable individually; variables set by hand in the dashboard are left alone. |
| `deploy()` | Waits for that first deploy, or starts one, until `live`. `build_failed` / `pre_deploy_failed` (e.g. migrations) / `update_failed` stop the run with a link to the logs. |

The backend is deployed **before** the website, so the site never goes live
pointing at an API that is not there yet. Both are health-checked.

**Config:**

```ts
backend: {
  render: {
    serviceName: "my-app-api",      // default "<projectName>-api" ("<projectName>" with no website)
    rootDirectory: "api",           // "" = repository root
    runtime: "python",              // "python" | "node" | "docker"
    buildCommand: "pip install -r requirements.txt",   // native runtimes
    startCommand: "uvicorn app.main:app --host 0.0.0.0 --port $PORT",
    // dockerfilePath, dockerContext, dockerCommand   // docker runtime
    preDeployCommand: "alembic upgrade head",          // runs before each release
    healthCheckPath: "/api/v1/health",
    plan: "starter",                // free plans sleep, and have no disk or pre-deploy command
    region: "oregon",               // oregon | ohio | virginia | frankfurt | singapore
    numInstances: 1,
    disk: { name: "data", mountPath: "/app/data", sizeGB: 1 },   // optional, paid plans
    autoDeploy: false               // vibe-deploy deploys explicitly
  }
}
```

A disk on the `free` plan is refused before anything is created.

**Environment variables:** none of its own. It receives everything routed to
the backend (see "Project secrets and per-app settings").

---

## Project secrets and per-app settings

Some values come from no integrated provider: an auth provider's secret key,
an AI key, an admin password. `vibe.config.ts` lists their **names** and where
they go; the values are entered once per machine and kept in the OS keychain.

```ts
secrets: [
  { key: "CLERK_SECRET_KEY", app: "both", url: "https://dashboard.clerk.com" },
  { key: "OPENAI_API_KEY", app: "backend", optional: true }
],
env: {
  // Plain settings. {{web.url}} and {{backend.url}} are filled in during the deploy.
  public:  { NEXT_PUBLIC_API_BASE_URL: "{{backend.url}}/api/v1" },
  backend: { CORS_ORIGINS: "{{web.url}}" }
}
```

```bash
vibe-deploy secrets                     # which are set on this computer
vibe-deploy secrets set CLERK_SECRET_KEY   # hidden input (or the KEY env var in CI)
vibe-deploy secrets remove OPENAI_API_KEY
```

A missing required secret stops the deploy before anything changes; the guided
deploy asks for it instead. A secret whose name has a browser-visible prefix
(`NEXT_PUBLIC_`, `VITE_` ...) is refused, as for every other secret.

---

## Neon PostgreSQL

**API:** `console.neon.tech/api/v2`
**Auth:** API key
**Enabled by:** `services.database: "neon"`

Reuse order: the project id in `.vibe-deploy/state.json` → a project with the
same name → create one. A new project is only ever created when neither of the
first two exists.

Connection strings are fetched fresh on every deploy - they contain a password,
so they are never written into your project - and registered with the masker
the moment they arrive.

Two are produced, deliberately:

- `DATABASE_URL` - pooled (PgBouncer). Correct for serverless functions,
  which would otherwise exhaust Postgres connections.
- `DATABASE_URL_UNPOOLED` - direct. Used for migrations, because PgBouncer's
  transaction pooling does not preserve the session state some DDL needs.

**Regions:** US East (Virginia/Ohio), US West (Oregon), Canada (Central),
Europe (Frankfurt/London), Asia Pacific (Singapore/Sydney), Azure East US 2,
Azure Germany West Central.

**Config:**

```ts
database: {
  neon: {
    projectId: "…",        // set to pin an existing project
    projectName: "my-app",
    region: "aws-us-east-2",
    branch: "main",
    databaseName: "neondb",
    pooled: true,
    app: "web",                    // "web" | "backend" | "both": who connects
    variables: { pooled: "DATABASE_URL", direct: "DATABASE_URL_UNPOOLED" }
  }
}
```

With a separate API, set `app: "backend"` and the names that API reads. A
branch other than `main` must exist: vibe-deploy never falls back to another
branch, which could point production at development data.

---

## Drizzle ORM

**Enabled by:** `services.orm: "drizzle"` (requires a database)

Not a credential provider - it runs during deploy, after `DATABASE_URL` exists.

Runs `drizzle-kit generate` then `drizzle-kit migrate` through the project's
own package manager (npm/pnpm/yarn/bun, detected from the lockfile), so the
project's pinned `drizzle-kit` version is used - never one bundled with this
CLI.

Between the two steps, every generated statement is analysed. Destructive
statements stop the deploy and ask. See
[ARCHITECTURE.md](ARCHITECTURE.md#migration-safety) for the rules.

Skipped, with a message, when there is no `drizzle.config.ts` or when
`drizzle-kit` is not a dependency.

**Config:**

```ts
migrations: {
  enabled: true,
  configPath: "drizzle.config.ts",  // optional
  directory: "drizzle",
  generate: true,
  allowDestructive: false           // cannot be set to true
}
```

---

## Stripe

**API:** the official `stripe` SDK
**Auth:** secret key per environment, or the key from a `stripe login` session
**Enabled by:** `services.payments: "stripe"`

Test and live credentials are stored separately and never mixed. A key whose
prefix disagrees with the selected environment is rejected before any call is
made.

**Products and prices** carry a `vibe_deploy_key` metadata tag. Lookup order:
recorded id → metadata search → matching active price on the product → create.
Three chances to find an existing record before creating a new one.

In **live** mode, creating a product or price asks first (once per deploy);
declining skips creation. Non-interactive runs need `--yes` or `--force`.
Reusing never asks.

**Webhooks** are matched by URL. If an endpoint already exists and its signing
secret is in your keychain, it is reused and only the event list is updated:

```text
✓ Stripe webhook already configured
→ Reusing existing webhook
```

If the endpoint exists but the secret is *not* on this machine - a fresh
checkout, a different machine - you are asked whether to recreate it. Stripe
reveals a signing secret only at creation and offers no way to read it back,
so without recreating, the app cannot verify webhooks.

**Environment variables:**

| Variable | Sensitive | Notes |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | yes | server only |
| `STRIPE_WEBHOOK_SECRET` | yes | only when a webhook is configured |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | no | public by design |

**Config:**

```ts
payments: {
  stripe: {
    environment: "test",
    createProducts: true,
    products: [
      {
        key: "pro",              // stable id for idempotent lookup
        name: "Pro",
        prices: [
          { amount: 1900, currency: "usd", interval: "month" }
        ]
      }
    ],
    webhook: {
      enabled: true,
      path: "/api/stripe/webhook",
      events: ["checkout.session.completed", "…"]
    }
  }
}
```

---

## Cloudflare R2

**API:** R2's S3-compatible API via `@aws-sdk/client-s3`, plus
`api.cloudflare.com` for managed public URLs
**Auth:** Account ID + R2 Access Key ID / Secret Access Key
**Enabled by:** `services.storage: "r2"`

The bucket name is derived deterministically (`my-app` → `my-app-files`), so a
repeat deploy finds the existing bucket. `HeadBucket` first; create only when
it is genuinely absent. A bucket that exists but is inaccessible fails with an
explanation rather than being silently recreated.

Public access defaults to **private**. When a project asks for public and a
Cloudflare API token is stored, R2's managed public URL is enabled
automatically; otherwise the exact manual step is printed.

**Environment variables:**

| Variable | Sensitive |
| --- | --- |
| `R2_ENDPOINT` | no |
| `R2_ACCESS_KEY_ID` | yes |
| `R2_SECRET_ACCESS_KEY` | yes |
| `R2_BUCKET_NAME` | no |
| `R2_PUBLIC_URL` | no (only when public) |

**Application helper.** `vibe-deploy/storage` exports a `StorageProvider`
interface so the application does not depend on R2 specifics:

```ts
import { createStorage, buildObjectKey } from 'vibe-deploy/storage';

const storage = createStorage();                 // reads R2_* env vars
await storage.upload({ key, body, contentType });
await storage.download(key);
await storage.delete(key);
await storage.getSignedUrl(key, { expiresIn: 900 });
```

Bytes belong in R2; the database should store only the key, size and content
type. `examples/demo-saas` shows the pattern.

**Config:**

```ts
storage: {
  r2: {
    bucket: "my-app-files",
    publicAccess: "private",
    publicUrl: "https://cdn.example.com",  // optional custom domain
    createIfMissing: true
  }
}
```

---

## Resend

**API:** the official `resend` SDK
**Auth:** API key
**Enabled by:** `services.email: "resend"`

A key to validate, two variables to publish, and optionally a sending domain.
Validation lists your domains and warns when the sender's domain is not
verified, which is the usual reason email silently fails in production.

**Sending domain.** With `domain` set, each deploy looks it up by name, adds
it if missing, asks Resend to re-check DNS, and prints the records still
pending. Its id and status are saved in state (`resend.domain`,
`domainId`, `domainStatus`, `domainVerified`). A pending domain, or an error
here, never fails the deploy. See
[EMAIL_AND_ENGAGEMENT.md](EMAIL_AND_ENGAGEMENT.md).

**Environment variables:**

| Variable | Sensitive |
| --- | --- |
| `RESEND_API_KEY` | yes |
| `RESEND_FROM_EMAIL` | no |

**Config:**

```ts
email: {
  resend: {
    fromEmail: "hello@example.com",
    domain: "example.com"     // added to Resend if missing; DNS is up to you
  }
}
```

---

## Adding a provider

Three steps.

**1. Implement the interface** in `src/providers/<name>/index.ts`:

```ts
class MyProvider implements Provider {
  readonly id = 'my-provider';
  readonly title = 'My Provider';
  readonly category = 'storage';
  readonly docsUrl = 'https://…';
  readonly summary = 'One line shown by `vibe-deploy services`.';

  async authenticate(options: SetupOptions) {
    ui.heading('My Provider Setup');
    const apiKey = await ui.password({ message: 'API Key', envVar: 'MY_API_KEY' });
    registerSecret(apiKey);

    if (!options.skipValidation) {
      await ui.withSpinner('Validating', async () => verify(apiKey));
    }

    await saveCredentials('my-provider', { apiKey }, { account: '…' });
  }

  async validate(): Promise<ValidationResult> { /* never throws */ }
  isEnabled(config: VibeConfig) { return config.services.storage === 'my-provider'; }
  async plan(context): Promise<PlannedAction[]> { /* no side effects */ }
  async provision(context) { /* idempotent */ }
  async configureEnvironment(context): Promise<EnvVarSpec[]> { /* … */ }
}
```

**2. Register it.** Add the id to `ProviderId` and `CredentialMap` in
`src/credentials/types.ts`, and append the instance to `ORDERED` in
`src/providers/registry.ts` — position it after anything it depends on.

**3. Extend the schema** in `src/config/schema.ts` if the provider needs
per-project settings.

That is all. `setup`, `init`, `doctor`, `status`, `services`, `--dry-run`,
`credentials`, `logout` and `deploy` all iterate the registry and pick it up
automatically.

### Rules to honour

- `plan()` performs **no** side effects - `--dry-run` depends on it.
- `provision()` is idempotent: look the resource up before creating it, and
  record its id with `context.saveState()` immediately.
- `validate()` returns a result, it does not throw.
- Register every secret with `registerSecret()` as soon as you have it.
- Mark server-only variables `sensitive: true` and never give them a public
  prefix.
- Throw `VibeError` with a `reason`, a `fix`, and an honest `changesMade`.
