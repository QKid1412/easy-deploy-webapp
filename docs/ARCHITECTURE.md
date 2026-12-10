# Architecture

```text
LOCAL CLI
    ↓
Provider APIs (GitHub, Vercel, Render, Neon, Stripe, R2, Resend)
    ↓
Website on Vercel, backend on Render
```

The CLI runs on your machine, calls official provider APIs, and exits. It has
no server, database or control plane of its own.

Per-provider behaviour: [PROVIDERS.md](PROVIDERS.md). Variables:
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md). Threat model:
[SECURITY.md](SECURITY.md).

## Directory layout

```text
src/
  cli/              entry point (index.ts), commander wiring (program.ts)
    commands/       setup, init, deploy, rollback, status, doctor, env,
                    secrets, privacy, credentials (add/remove; setup and
                    logout call it), ci
  ci/               GitHub Actions: workflow, credential bundle, secret upload
  core/             logger, interactive UI kit, paths, mode, browser opener
  config/           vibe.config.ts schema, loader, generator, global prefs
  credentials/      secret store: backends + typed manager, project secrets,
                    the connection test (connections.ts)
    backends/       macOS Keychain, Windows DPAPI, libsecret, encrypted file
  detection/        inspects a project to propose a configuration
  environment/      environment variable manifest + validation
  deployment/       plan, engine, per-project state, post-deploy verification,
                    rollback (the one per-provider flow: see PROVIDERS.md)
  providers/        one directory per integration
    github/  vercel/  render/  neon/  stripe/  cloudflare-r2/  resend/
  privacy/          pre-push scan of files and git history; credential
                    patterns shared with the masker and env validation
  migrations/       Drizzle and Prisma runners + destructive-statement analysis
  analytics/        @vercel/analytics detection and wiring
  marketing/        readiness checks, safe fixes, env integration (see GROWTH_ENGINE.md)
  guide/            plain-English catalogue, friendly errors, default stack
  guided/           menu, wizards, marketing-check report and fix flow
  runtime/          code for the user's app: vibe-deploy/storage, /analytics, /seo
  utils/            errors, masking, exec, fs, http, git, slug
tests/              vitest suites, no network, no real credentials
examples/demo-saas/ reference application
```

## The provider contract

Every integration implements `Provider` (`src/providers/types.ts`):

```ts
interface Provider {
  id: ProviderId;
  title: string;
  category: 'scm' | 'hosting' | 'database' | 'payments' | 'storage' | 'email';
  docsUrl: string;
  summary: string;                              // shown by `services` (status)

  authenticate(options): Promise<void>;        // interactive, one-time
  validate(): Promise<ValidationResult>;       // cheap health check, never mutates
  isEnabled(config): boolean;                  // per project
  plan(context): Promise<PlannedAction[]>;     // no side effects
  provision(context): Promise<void>;           // idempotent
  configureEnvironment(context): Promise<EnvVarSpec[]>;
  postDeploy?(context): Promise<void>;         // optional
}
```

The engine never special-cases a provider: `credentials` (and `setup`),
`doctor`, `status`, `--dry-run` and `deploy` iterate the registry. Adding a provider
is one directory plus one line in `src/providers/registry.ts`, whose order is
the deployment order.

Hosting providers (Vercel for the website, Render for the backend) also
implement `HostingProvider`: `pushEnvironment()` and `deploy()`.

**Phase separation.** `plan()` has no side effects, which makes `--dry-run`
trustworthy and lets it produce a full plan before `vibe-deploy setup`.
`provision()` may create things but must be safe to repeat.
`configureEnvironment()` runs after all provisioning, so it can use ids and
URLs provisioning produced.

## Deployment pipeline

```text
 1. Check        vibe.config.ts (schema + cross-field), the privacy gate
                 (nothing private pushed: files + history), credentials of
                 every enabled provider. --dry-run stops here with the plan.
 2. GitHub       create or adopt the repository, commit, push
 3. Vercel       create or adopt the project, RESOLVE THE PRODUCTION URL
 4. Render       adopt the backend service if it exists, resolve its URL
 5. Neon         create or adopt the project, resolve branch + database
 6. Stripe       products, prices, webhook endpoint
 7. R2           create or adopt the bucket
 8. Resend       record the sender; add/check the sending domain
 9. Environment  one manifest per app (provider values, analytics ids,
                 project secrets from the keychain, env.public / env.backend
                 with {{web.url}} / {{backend.url}} filled in); the website's
                 is validated first, then the backend's is pushed (creating
                 the Render service), then the website's
10. Migrations   analysed first; destructive statements stop and ask; a Neon
                 backup branch right before applying pending files
11. Deploy       backend first, waiting until it is live; then the website
12. Verify       health check paths, then print the URL
```

### Why the URL is resolved early

A Stripe webhook endpoint needs a URL, and `STRIPE_WEBHOOK_SECRET` must be in
the environment *before* the build, or the first deployment cannot verify
webhooks. So Vercel's `provision()` reads the project's domains right after
creating or adopting it; Stripe registers the webhook with that URL, and its
signing secret joins the manifest in the same run.

### Build strategy

With the Vercel CLI installed: `vercel pull` → `vercel build` →
`vercel deploy --prebuilt`, so build errors appear locally in seconds.
Without it: a Git deployment is triggered through the REST API and polled
until READY or ERROR, showing the inspector URL on failure.

## Idempotency

Two deliberately redundant mechanisms:

- **Deterministic names.** `slugify()` maps a project name to the same Vercel
  project, Neon project and R2 bucket name every time; each provider looks up
  by that name before creating.
- **Recorded ids.** `.vibe-deploy/state.json` stores the id of everything
  created or adopted, written after *each* step, so a failed run's retry
  reuses what earlier steps made. It holds identifiers only; deleting it is
  safe because name lookup takes over.

Stripe products and prices carry a `vibe_deploy_key` metadata tag, and each
id is recorded the moment it is created. Stripe
reveals a webhook's signing secret only at creation, so the secret and its
endpoint id are stored in the OS keychain under `<project>:<environment>`;
the endpoint is found by that id, else by URL. Without the matching secret a
repeat deploy would have to recreate the endpoint.

## Environment variables

Providers (and the marketing integration) contribute `EnvVarSpec`s:

```ts
{ key, value, targets: ('development'|'preview'|'production')[],
  sensitive: boolean, source: string, description?,
  connectionString?: boolean, app?: 'web' | 'backend' | 'both' }
```

`EnvManifest` merges them (a later source wins; a conflicting value is
reported as a warning) and validates the result before anything is pushed.
A secret in a browser-exposed variable is an error that stops the deploy and
cannot be disabled: see
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#secrets-never-get-a-public-prefix).

## Configuration loading

Node cannot `import()` TypeScript, and a bundler is too heavy for a CLI that
should install in seconds, so:

- `.json` → `JSON.parse`
- `.js` / `.mjs` → dynamic `import()`
- `.ts` / `.mts` → strip type-only syntax, extract the default-exported
  object literal, evaluate it

The loader handles `export default {…}`, `export default defineConfig({…})`
and `const config = {…}; export default config`. Anything else fails with a
message pointing at `vibe.config.json` / `.mjs` instead of guessing. Type
syntax is stripped from code only, never from inside strings or comments, so
values come through unchanged.

`init`, the configure menu and `analytics-check` write the config back to the
file it was loaded from, in its format (`vibe.config.json` stays JSON); a
project without one gets `vibe.config.ts`.

## Credential storage

`SecretStoreBackend` is a small interface (`isAvailable`, `get`, `set`,
`delete`). The first available backend wins
(`VIBE_DEPLOY_CREDENTIAL_BACKEND` overrides):

| Platform | Backend | Mechanism |
| --- | --- | --- |
| macOS | Keychain | `security -i`, value hex-encoded on stdin |
| Windows | DPAPI | PowerShell `ConvertFrom-SecureString`, per-user key |
| Linux | Secret Service | `secret-tool` (libsecret) |
| any | Encrypted file | AES-256-GCM, scrypt key derivation |
| CI | Environment | `VIBE_DEPLOY_CREDENTIALS` (a bundle `vibe-deploy ci` uploads), read-only; chosen whenever it is set |

All of them use tools the platform already has: no native addon, no compile
step, no breakage when Node changes its ABI.

One JSON record per provider. A non-secret index at
`~/.vibe-deploy/credentials.index.json` answers "which providers are
configured?" without unlocking the keychain, which would otherwise pop an OS
dialog on every `vibe-deploy status`.

## Output

Nothing calls `console.log`: every line goes through `src/core/logger.ts`,
which masks it once (known secret values plus known credential shapes; see
[SECURITY.md](SECURITY.md#masking)). Error reports go entirely to stderr so
they stay in order when a caller merges the streams.

## Migration safety

`src/migrations/safety.ts` classifies each statement before it runs. It first
removes comments and string/identifier literals, so a column named
`drop_reason` or a comment mentioning `DROP TABLE` is not a false positive.
Patterns match anywhere in a statement, so one inside a `DO $$ … $$` block
or after a `WITH` clause is caught, and a `DELETE` whose `WHERE` is on a
later line is not flagged.

- **Destructive** (stops and requires explicit confirmation): `DROP TABLE`,
  `DROP SCHEMA`, `DROP DATABASE`, `DROP COLUMN`, `DROP TYPE`, `TRUNCATE`,
  `DELETE` without `WHERE`.
- **Risky** (printed as a warning, the deploy continues): column type
  changes, `SET NOT NULL`, renames, dropped constraints, new unique
  constraints.

## Testing

`npm test` runs without network calls or real credentials. The credential
store is an in-memory backend, `VIBE_DEPLOY_HOME` points at a temp directory,
and providers are exercised through fakes that implement the same interface.
Because `plan()` needs no network, the dry-run path is tested against the
real providers.

## The guided layer (Lazy Mode)

`vibe-deploy` with no command, and the classic commands run interactively in
Beginner Mode, go through a guided layer on top of everything above:

```text
src/guide/          catalog.ts (what/why/where for every provider and concept),
                    friendly-errors.ts (error -> headline, explanation, recovery),
                    stack.ts (the default stack)
src/detection/requirements.ts   "what does this app need?" from imports,
                    env names, routes and schemas
src/guided/         home (menu, first run), accounts, credentials-menu,
                    configure, git-setup, preflight (Final Check), progress,
                    deploy-flow (Just Deploy It), recovery, success,
                    marketing-check, explain, status-view
src/core/mode.ts    Beginner / Advanced Mode
src/core/browser.ts opens http(s) pages without a shell, and prints the URL
```

Rules the layer follows:

- **Providers do the work; the layer only guides.** Account setup calls each
  provider's `authenticate()`; deploys call the same engine.
- **Beginner Mode hides, never removes.** Prompts marked `advanced: true`
  resolve to their recommended default in Beginner Mode and are asked in
  Advanced Mode. During a beginner deploy the console output is replaced by
  the progress view; every line still goes to `.vibe-deploy/last-deploy.log`.
- **The engine reports, the view draws.** `deploy()` emits `ProgressEvent`s
  and records `state.lastAttempt` (step ids and a masked error, never
  values) from before the first check, so a run that fails its checks never
  edits the previous attempt's record; the recovery wizard reads it, and
  retries reuse resources through the recorded ids.
- **Dangerous is explicit.** Irreversible operations use
  `ui.confirmDangerous({ phrase })`, which requires typing the phrase.
- **Scripts and CI are untouched.** `--yes`, `--json`, a non-TTY stdin or
  Advanced Mode take the classic code paths and error format.

Journey tests (`tests/journeys.test.ts`) drive the real flows and engine
through `ui.setPromptDriver()` with fake providers from `useProviders()`;
unscripted prompts take their default, which proves that a user who just
presses Enter reaches a live URL.

## Deliberate non-goals

No Kubernetes, no Terraform, no container tooling of its own (Render builds
the app's Dockerfile when there is one), no microservices, no hosted control
plane, no database for the CLI itself. The value is in the provider
integrations and the safety rails, not in infrastructure.
