# vibe-deploy

A local-first deployment toolkit. Configure your service accounts **once** on
your machine, then ship any project with one command.

```text
ONE-TIME SETUP                EVERY FUTURE PROJECT
──────────────                ────────────────────
vibe-deploy setup             vibe-deploy init
      ↓                             ↓
Connect GitHub                Select services
Connect Vercel                      ↓
Connect Neon                  Vibe code normally
Connect Stripe                      ↓
Connect Cloudflare R2         vibe-deploy deploy
Connect Resend                      ↓
                              🚀 Production URL
```

It is a CLI that runs on your computer and talks to official provider APIs.
There is no hosted control plane, no account to create, and no telemetry.

---

## The stack

```text
GitHub
   │
   ▼
Vercel
   │
   ├── Neon PostgreSQL
   │      └── Drizzle ORM
   │
   ├── Stripe
   │
   ├── Cloudflare R2
   │
   └── Resend
```

Every provider is optional, per project. A static site with no database is a
valid `vibe-deploy` project; so is the full stack.

---

## Install

```bash
npm install
npm run build
npm link
```

`npm link` puts `vibe-deploy` on your PATH. To install from a published
registry instead: `npm install -g vibe-deploy`.

Requires Node.js 20.9 or newer, and `git`. The `vercel`, `gh` and `stripe`
CLIs are optional - `vibe-deploy doctor` tells you what each one adds.

---

## First time

```bash
vibe-deploy setup
```

An interactive flow walks you through each provider: choose an authentication
method, paste or fetch a credential, and the CLI validates it against the live
API before storing it in your OS keychain.

```text
╭────────────────────────────────────────────╮
│             Vibe Deploy Setup              │
│                                            │
│    Configure your deployment providers     │
╰────────────────────────────────────────────╯

  Credential storage: macOS Keychain
  Location:           login keychain (service: vibe-deploy)

◉ GitHub
◉ Vercel
◉ Neon
◉ Stripe
◉ Cloudflare R2
◉ Resend
```

You only do this once per machine. See [docs/SETUP.md](docs/SETUP.md) for
what each provider asks for and where to get it.

---

## Every new project

```bash
cd my-project
vibe-deploy init
vibe-deploy deploy
```

`init` inspects the project and proposes a configuration:

```text
Detected Project
────────────────────────
✓ Next.js
✓ TypeScript
✓ Drizzle ORM
✓ PostgreSQL
✓ Stripe SDK
✓ File upload
✗ Resend

Suggested configuration:

  Vercel
  Neon
  Drizzle
  Stripe
  Cloudflare R2

Apply this configuration?
> Yes
  Edit
  Cancel
```

It writes `vibe.config.ts` - a description of which services the project uses,
with no secrets in it, safe to commit.

`deploy` then runs the whole pipeline:

```text
╭────────────────────────────────────────────╮
│             Deploying my-project           │
╰────────────────────────────────────────────╯

✓ Project configuration validated
✓ Credentials validated

GitHub
✓ Repository connected

Vercel
✓ Project connected

Neon
✓ Database ready
✓ DATABASE_URL configured

Stripe
✓ Stripe configured
✓ Stripe webhook already configured
→ Reusing existing webhook

Cloudflare R2
✓ Bucket ready
✓ Storage credentials configured

Resend
✓ Email configured

Environment
✓ 12 environment variable(s) validated
✓ Environment variables configured (0 new, 12 updated)

Drizzle
✓ Migration completed

Build
✓ Build successful

Vercel
✓ Production deployment successful
✓ Deployment verified (200 in 412ms)

────────────────────────────────────────────

🚀 Production:
https://my-project.vercel.app
```

---

## Commands

| Command | What it does |
| --- | --- |
| `vibe-deploy setup` | Configure provider credentials on this machine (run once) |
| `vibe-deploy init` | Configure the current project; writes `vibe.config.ts` |
| `vibe-deploy deploy` | Provision, push env vars, migrate, build, deploy |
| `vibe-deploy deploy --dry-run` | Print the full plan; change nothing |
| `vibe-deploy deploy --production` | Deploy to production (the default) |
| `vibe-deploy deploy --preview` | Deploy a preview instead |
| `vibe-deploy status` | Local state, remote state, production health |
| `vibe-deploy doctor` | Diagnose the toolchain and every credential |
| `vibe-deploy services` | What is supported, configured, and in use |
| `vibe-deploy env` | List environment variables (values masked) |
| `vibe-deploy credentials` | Which providers are configured, and where secrets live |
| `vibe-deploy credentials test` | Validate every stored credential against its API |
| `vibe-deploy logout` | Remove stored credentials |

Global flags: `--yes` (non-interactive), `--json`, `--quiet`, `--debug`,
`--cwd <path>`.

Extra subcommands:

```bash
vibe-deploy env pull        # write .env.local for local development
vibe-deploy env example     # write a committable .env.example
vibe-deploy env push        # push env vars to Vercel without deploying
vibe-deploy deploy --provision-only   # set everything up, skip the build
```

---

## Check your configuration

```bash
vibe-deploy doctor
vibe-deploy status
```

## Preview a deployment

```bash
vibe-deploy deploy --dry-run
```

A dry run works even before `setup`: it prints the full plan and tells you
which credentials are still missing.

---

## What gets written where

| Location | Contains | Committed? |
| --- | --- | --- |
| OS keychain | All credentials | Never leaves your machine |
| `~/.vibe-deploy/config.json` | Non-secret preferences | No |
| `~/.vibe-deploy/credentials.index.json` | Which providers are configured | No |
| `./vibe.config.ts` | Which services this project uses | **Yes** - no secrets |
| `./.vibe-deploy/state.json` | Resource ids, for idempotent re-runs | No (gitignored) |
| Vercel | The real environment variables | n/a |

`vibe.config.ts` is validated against a schema that actively rejects
secret-shaped values, so a bad paste is caught before it can be committed.

---

## Safety properties

**Idempotent.** Deploy as often as you like. Resources are found by
deterministic name and by recorded id, so a second run reuses the Vercel
project, the Neon database, the R2 bucket, the Stripe products and the Stripe
webhook rather than creating duplicates.

**No destructive migrations without consent.** Generated SQL is analysed
before it runs. Anything that drops a table or column, truncates, or deletes
without a `WHERE` stops the deploy and asks. There is no config flag that
disables this.

**Secrets never reach the browser.** The environment manifest is validated
before it is pushed: a variable marked sensitive with a `NEXT_PUBLIC_` (or
`VITE_`, `PUBLIC_`, `REACT_APP_`) prefix is a hard error, not a warning.

**Nothing is printed.** All output passes through a masker that redacts known
secret values and credential-shaped strings - including inside error messages
from providers.

---

## Documentation

- [docs/SETUP.md](docs/SETUP.md) - what each provider needs and where to get it
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) - how the toolkit is put together
- [docs/PROVIDERS.md](docs/PROVIDERS.md) - per-provider behaviour, and how to add one
- [docs/SECURITY.md](docs/SECURITY.md) - credential storage and the threat model
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) - specific errors and their fixes

## Example

[`examples/demo-saas`](examples/demo-saas) is a working Next.js application
using every supported service.

```bash
cd examples/demo-saas
npm install
vibe-deploy deploy --dry-run
vibe-deploy deploy
```

## Development

```bash
npm run build        # compile to dist/
npm test             # run the test suite
npm run typecheck    # type-check without emitting
```

Tests never touch a real keychain or a real API: the credential store is
swapped for an in-memory backend and providers are exercised with mocks.

## License

MIT
