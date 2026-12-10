# Architecture

```text
LOCAL CLI
    ↓
Cloud Provider APIs
    ↓
Vercel deployment
```

That is the whole system. There is no server, no database of our own, no
container, no orchestrator. The CLI runs on your machine, talks to official
provider APIs, and exits.

---

## Directory layout

```text
src/
  cli/              commander wiring, one file per command
    commands/       setup, init, deploy, status, doctor, services, env,
                    credentials, logout
  core/             logger, interactive UI kit, filesystem paths
  config/           vibe.config.ts schema, loader, generator, global prefs
  credentials/      secret store: backends + typed manager
    backends/       macOS Keychain, Windows DPAPI, libsecret, encrypted file
  detection/        inspects a project to propose a configuration
  environment/      environment variable manifest + validation
  deployment/       plan, engine, per-project state, post-deploy verification
  providers/        one directory per integration
    github/  vercel/  neon/  stripe/  cloudflare-r2/  resend/
  migrations/       Drizzle runner + destructive-statement analysis
  marketing/        readiness checks per area, safe fixes, env integration
  guided/           menu, wizards, marketing-check report and fix flow
  runtime/storage/  StorageProvider abstraction for application code
  runtime/analytics vibe-deploy/analytics: typed trackEvent, attribution
  runtime/seo/      vibe-deploy/seo: Schema.org JSON-LD builders
  utils/            errors, masking, exec, fs, http, git, naming
tests/              vitest suites, no network, no real credentials
examples/demo-saas/ reference application
```

---

## The provider contract

Every integration implements the same interface (`src/providers/types.ts`):

```ts
interface Provider {
  id: ProviderId;
  title: string;
  category: 'scm' | 'hosting' | 'database' | 'payments' | 'storage' | 'email';

  authenticate(options): Promise<void>;        // interactive, one-time
  validate(): Promise<ValidationResult>;       // cheap health check
  isEnabled(config): boolean;                  // per project
  plan(context): Promise<PlannedAction[]>;     // no side effects
  provision(context): Promise<void>;           // idempotent
  configureEnvironment(context): Promise<EnvVarSpec[]>;
  postDeploy?(context): Promise<void>;         // optional
}
```

The engine never special-cases a provider. `setup`, `doctor`, `status`,
`services`, `--dry-run` and `deploy` all iterate the registry, which is why
adding a provider is a matter of writing one directory and appending one line
to `src/providers/registry.ts`.

The one exception is Vercel, which also exposes `pushEnvironment()` and
`deploy()`. That is not a leak in the abstraction - it is the *hosting*
provider's job, and a second hosting provider would implement the same two
methods.

### Phase separation

`plan()` must be free of side effects. That is what makes `--dry-run`
trustworthy, and it is why a dry run can produce a complete plan even before
`vibe-deploy setup` has been run.

`provision()` may create things, but must be safe to run repeatedly.

`configureEnvironment()` runs after all provisioning, so it can depend on ids
and URLs that provisioning produced.

---

## Deployment pipeline

```text
 1. Validate vibe.config.ts (schema + cross-field consistency)
 2. Validate that every enabled provider has credentials
 3. Read git state
 3b. Privacy gate: nothing private may be pushed (files + history)
 4. GitHub    create or adopt the repository, commit, push
 5. Vercel    create or adopt the project, RESOLVE THE PRODUCTION URL
 5b. Render   adopt the backend service if it exists, resolve its URL
 6. Neon      create or adopt the project, resolve branch + database
 7. Stripe    products, prices, webhook endpoint
 8. R2        create or adopt the bucket
 9. Resend    record the sender
10. Build one manifest per app (website, backend): provider values, project
    secrets from the keychain, plain settings with {{web.url}}/{{backend.url}}
11. Validate both before pushing anything
12. Push the backend's (creating the Render service with it), then the website's
13. Run migrations (analysed first; destructive statements stop and ask)
14. Deploy the backend and wait until it is live
15. Build + deploy the website
16. Verify both (health check paths)
17. Print the URL
```

### Why the URL is resolved at step 5

A Stripe webhook endpoint needs a URL, and `STRIPE_WEBHOOK_SECRET` has to be
in the environment *before* the build - otherwise the first deployment cannot
verify webhooks and you need a second deploy to fix it.

So the Vercel provider reads the project's assigned domains immediately after
creating or adopting the project, before anything is built. By step 7 the URL
is known, the webhook is registered, and its signing secret joins the manifest
in step 10 - all within a single run.

### Build strategy

If the Vercel CLI is installed: `vercel pull` → `vercel build` →
`vercel deploy --prebuilt`. The build happens locally, so a TypeScript error
appears in your terminal in seconds.

If it is not: a Git deployment is triggered through the REST API and
`vibe-deploy` polls until it is READY or ERROR, surfacing the inspector URL on
failure.

---

## Idempotency

Two mechanisms, deliberately redundant:

**Deterministic names.** `slugify()` maps a project name to the same Vercel
project name, Neon project name and R2 bucket name every time. Each provider
looks up by that name before creating anything.

**Recorded ids.** `.vibe-deploy/state.json` stores the ids of everything
created or adopted. It is written after *each* step, not at the end, so a
failure at step 8 does not lose the ids from steps 4-7 - the retry reuses them.

The file contains no secrets, only identifiers. Deleting it is safe: name-based
lookup takes over.

Stripe is the interesting case. Products and prices carry a
`vibe_deploy_key` metadata tag so they can be found again. Webhook endpoints
are matched by URL. But Stripe reveals a webhook's signing secret exactly once,
at creation, and offers no API to read it back - so that secret is stored in
the OS keychain, keyed by `<project>:<environment>`. Without it, a repeat
deploy would have to delete and recreate the endpoint.

---

## Environment variables

Providers contribute `EnvVarSpec`s:

```ts
{ key, value, targets: ('development'|'preview'|'production')[],
  sensitive: boolean, source: providerId, description? }
```

`EnvManifest` merges them and validates the result. Configured analytics ids
join the same manifest as `source: 'marketing'`, non-sensitive, web app only
(see [GROWTH_ENGINE.md](GROWTH_ENGINE.md)). Every variable is listed in
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md). The rule that matters:

> A spec with `sensitive: true` and a client-exposed prefix
> (`NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`, `REACT_APP_`, `GATSBY_`,
> `EXPO_PUBLIC_`) is an **error**, and the deploy stops.

Next.js inlines those variables into the JavaScript bundle. A secret there is
served to every visitor, permanently, and rotating the key is the only fix.
The check is cheap and the failure mode is not, so it is not configurable.

A second rule catches the inverse mistake: a *non*-sensitive variable with a
public prefix whose **name** looks secret (`NEXT_PUBLIC_API_KEY`) is also an
error, unless the name contains `PUBLISHABLE` - Stripe's publishable key being
the one credential designed to be public.

---

## Configuration loading

`vibe.config.ts` is TypeScript, and Node cannot `import()` TypeScript. Pulling
a bundler into a CLI that should install in seconds is not worth it, so:

- `.json` → `JSON.parse`
- `.js` / `.mjs` → dynamic `import()`
- `.ts` / `.mts` → strip type-only syntax, extract the default-exported object
  literal, evaluate it

The generated file is a plain object literal, which makes this reliable. The
loader handles `export default {…}`, `export default defineConfig({…})` and
`const config = {…}; export default config`. If the expression evaluates to
anything other than an object, it fails with an actionable message pointing at
`vibe.config.json` instead of guessing.

---

## Credential storage

`SecretStoreBackend` is a four-method interface. Backends are tried in order
and the first available one wins:

| Platform | Backend | Mechanism |
| --- | --- | --- |
| macOS | Keychain | `security -i` (value hex-encoded on stdin) |
| Windows | DPAPI | PowerShell `ConvertFrom-SecureString`, per-user key |
| Linux | Secret Service | `secret-tool` (libsecret) |
| any | Encrypted file | AES-256-GCM, scrypt key derivation |

All four shell out to tools that already exist on the platform. No native
addon means no compile step, no prebuilt binaries to host, and no breakage
when Node bumps its ABI.

One record per provider, stored as a single JSON blob. A non-secret index at
`~/.vibe-deploy/credentials.index.json` answers "which providers are
configured?" without unlocking the keychain - which would otherwise pop an OS
dialog every time you ran `vibe-deploy services`.

---

## Output and masking

Nothing calls `console.log`. Every line goes through `src/core/logger.ts`,
which masks it exactly once. Masking has two layers:

1. A registry of literal secret values, populated whenever a credential is
   read out of the store. This catches opaque credentials - a Neon API key
   matches no recognisable pattern.
2. Pattern matching for known credential shapes (`sk_live_…`, `whsec_…`,
   `ghp_…`, `re_…`, connection strings, `Bearer …`, `*_SECRET=…`). This catches
   secrets we have never seen - a value echoed back inside a provider's own
   error message, for instance.

Error reports write every line to stderr so the report stays in order even
when a caller merges the two streams.

---

## Migration safety

`src/migrations/safety.ts` classifies each statement before it runs.

It first removes comments and string/identifier literals, so a column named
`drop_reason` or a comment mentioning `DROP TABLE` cannot trigger a false
positive. Then it matches statement heads:

- **destructive**: `DROP TABLE`, `DROP SCHEMA`, `DROP DATABASE`,
  `DROP COLUMN`, `DROP TYPE`, `TRUNCATE`, `DELETE` without `WHERE`
- **risky**: column type changes, `SET NOT NULL`, renames, dropped
  constraints, new unique constraints

Destructive statements stop the deploy and require an explicit confirmation.
Risky ones are printed as warnings and the deploy continues.

---

## Testing

```bash
npm test
```

176 tests, no network calls, no real credentials. The credential store is
replaced with an in-memory backend; `VIBE_DEPLOY_HOME` points at a temp
directory; providers are exercised through a mock that implements the same
interface.

Because `plan()` has no side effects and needs no network, the dry-run path is
tested end to end against real providers rather than stubs.

---

## The guided layer (Lazy Mode)

`vibe-deploy` with no command, and the classic commands when run
interactively in Beginner Mode, go through a guided layer that sits on top of
everything above without changing it:

```text
src/guide/        plain-English knowledge
  catalog.ts        what/why/where/permissions for every provider + concept
  friendly-errors.ts  any error -> headline, explanation, recovery actions
  stack.ts          the Vibe Deploy Default Stack
src/detection/
  requirements.ts   "what does this app NEED?" from imports, env names,
                    routes, schemas; maps needs -> providers
src/guided/       the flows
  home.ts           Lazy Mode menu + first-run welcome
  accounts.ts       installation-wizard account setup + checklist
  credentials-menu.ts  see / add / test / reconnect / remove connections
  configure.ts      plain questions ("Does your app accept payments?")
  git-setup.ts      "I noticed this project isn't using Git yet"
  preflight.ts      the Final Check, with fix-it actions
  progress.ts       installer-style progress view
  deploy-flow.ts    Just Deploy It: detect -> plan -> connect -> check -> deploy
  recovery.ts       "Deployment stopped" wizard; retries reuse resources
  success.ts        "You're Live!" screen
src/core/mode.ts  Beginner / Advanced Mode
src/core/browser.ts  opens pages in the system browser (no shell)
```

Rules the layer follows:

- **Providers do the work; the layer only guides.** Account setup still calls
  each provider's `authenticate()`; deploys still call the same engine.
- **Beginner Mode hides, never removes.** Prompts marked `advanced: true`
  (region, team, auth method, visibility, routine commit confirmations) resolve
  to their recommended default in Beginner Mode and are asked in Advanced
  Mode. During a beginner deploy the logger's console output is suppressed and
  replaced by the progress view, but every line still goes to
  `.vibe-deploy/last-deploy.log`.
- **The engine reports, the view draws.** `deploy()` emits coarse
  `ProgressEvent`s and records `state.lastAttempt` (step ids and a masked
  error - never values). The recovery wizard reads it to explain what
  succeeded; retries reuse resources through the existing state ids.
- **Safe is automatic, dangerous is explicit.** Irreversible operations use
  `ui.confirmDangerous({ phrase })`, which requires typing the phrase exactly.
- **Scripts and CI are untouched.** `--yes`, `--json`, a non-TTY stdin or
  Advanced Mode take the classic code paths and error format.

Journey tests (`tests/journeys.test.ts`) drive the real flows and engine
through `ui.setPromptDriver()` with fake providers installed via
`useProviders()`; unscripted prompts are answered with their default, which
is what proves "a user who just presses Enter reaches a live URL".

---

## Deliberate non-goals

No Kubernetes, no Docker, no Terraform, no microservices, no hosted control
plane, no database for the CLI itself. This is a solo-developer tool. The
value is in the provider integrations and the safety rails, not in
infrastructure.
