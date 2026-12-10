# Vibe Deploy

Deploy your Vibe Coded app without learning DevOps.

You code.

Vibe Deploy handles:

```text
✓ Hosting
✓ Database
✓ Payments
✓ File storage
✓ Email
✓ Environment variables
✓ Database migrations
✓ Deployment
```

---

## The 30-second version

**What is this?**
A program you run in your project folder. It looks at your code, works out
what your app needs (a database? payments? file uploads?), sets all of it up
for you, and puts your app online.

**Do I need to understand DevOps?**
No. You never type an API key into a file, never copy a database password,
never set up a webhook, and never edit hosting settings. Vibe Deploy explains
each step in plain English as it goes.

**What accounts do I need?**
Only the ones your app uses - and Vibe Deploy opens each signup page for you.
All of them have a free plan.

| Service | What it does for your app | Needed when |
| --- | --- | --- |
| Vercel | Puts your website online | Your app has a website |
| Render | Runs a server: an API, or a whole app in Docker | Your app has a backend |
| GitHub | Keeps a safe copy of your code | Recommended (needed for Render) |
| Neon | Stores your data (a database) | Your app saves data |
| Stripe | Takes payments | Your app sells something |
| Cloudflare R2 | Stores uploaded files | Your app accepts uploads |
| Resend | Sends email | Your app sends email |

**How do I install it?**
You need [Node.js](https://nodejs.org) 20.9 or newer. Then open a terminal in
the Vibe Deploy folder (the one containing this README - not your app) and run:

```bash
npm install
npm run build
npm link
```

**How do I deploy my first app?**
Go to your app's folder and run:

```bash
vibe-deploy
```

That's it. Pick **🚀 Deploy this app** and follow along.

> New to all of this? [docs/FIRST_DEPLOYMENT.md](docs/FIRST_DEPLOYMENT.md)
> walks through your first deployment step by step, with pictures of every
> screen. If something goes wrong,
> [docs/TROUBLESHOOTING_FOR_HUMANS.md](docs/TROUBLESHOOTING_FOR_HUMANS.md) is
> organised by what you're seeing, not by error code.

---

## What it looks like

```text
╭──────────────────────────────────────────────╮
│                                              │
│              🚀 Vibe Deploy                  │
│                                              │
│      Deploy your app without the DevOps      │
│                                              │
╰──────────────────────────────────────────────╯

What do you want to do?

❯ 🚀 Deploy this app
  🔧 Set up my accounts
  🔍 Check my project
  ⚙️  Configure this project
  📊 Show deployment status
  🔐 Manage credentials
  ✨ I'm just here to code
  ❓ Help
```

Choose **Deploy this app** and Vibe Deploy reads your code:

```text
🔎 Looking at your project...

Detected

✓ Next.js detected
✓ TypeScript detected
✓ Drizzle detected
✓ Stripe detected
✓ File upload detected

Recommended

✓ Vercel - best home for Next.js apps
✓ GitHub - keeps your code safe and triggers deployments
✓ Neon PostgreSQL - your app stores data
✓ Stripe - your app takes payments
✓ Cloudflare R2 - your app handles file uploads

Email was not detected.

I'll set this up for you.

❯ 🚀 Continue
  ⚙️  Customize
  ❓ Why these services?
```

If an account isn't connected yet, it doesn't stop - it helps:

```text
Your app uses Stripe, but Stripe isn't connected yet.

No problem.

❯ 🔧 Connect Stripe
  Skip Stripe and turn off payments
  ← Back
```

Then a final check, and an installer-style progress screen:

```text
🚀 Deploying my-app

[████████████████░░░░] 78%

✓ Connected GitHub
✓ Created Vercel project
✓ Created Neon database
✓ Connected Stripe
✓ Created R2 bucket
✓ Environment configured
✓ Database updated safely
→ Building application...
○ Checking your website
```

And finally:

```text
╭──────────────────────────────────────────────╮
│              🎉 You're Live!                 │
╰──────────────────────────────────────────────╯

Your application:

https://my-app.vercel.app

❯ 🌐 Open my website
  📊 Open Vercel
  💳 Open Stripe
  Done
```

If a deploy stops halfway, Vibe Deploy tells you what worked, what didn't,
and offers to fix it and retry. Retrying never creates anything twice.

---

## Is it safe?

- **Your keys stay on your computer**, in its secure password store
  (Keychain on Mac, Credential Manager on Windows). They are never written
  into your project, so they can't be uploaded by accident, and they are
  never shown on screen.
- **Nothing private is pushed.** Before anything goes to GitHub, Vibe Deploy
  checks every file and your whole history for `.env` files, keys and
  passwords - including the exact keys you gave it - and stops if it finds one.
- **Your data is protected.** If a database update would delete anything,
  Vibe Deploy stops and asks you to type `DELETE PRODUCTION DATA` - a stray
  Enter can never delete data.
- **Deploying twice is harmless.** Everything that already exists is reused.

---

## Commands (you don't need these - the menu does it all)

| Command | What it does |
| --- | --- |
| `vibe-deploy` | **Start here.** A menu that does everything below |
| `vibe-deploy setup` | Connect your accounts (once per computer) |
| `vibe-deploy explain` | What does my app need? Changes nothing |
| `vibe-deploy deploy` | Put this app online |
| `vibe-deploy status` | Is my app live? When did it last deploy? |
| `vibe-deploy credentials` | See, test, add, reconnect or remove connections |
| `vibe-deploy secrets` | Keys your app needs that no service provides (an AI key, an auth key) |
| `vibe-deploy privacy` | Check that nothing private would be pushed |
| `vibe-deploy marketing-check` | Can people find it, can you measure it, can it email and take payments? |
| `vibe-deploy help <topic>` | Plain-English answers: `help stripe`, `help "api key"` |
| `vibe-deploy mode advanced` | Show technical details (keys' names, IDs, raw logs) |
| `vibe-deploy mode beginner` | Back to plain English (the default) |

---

## For experienced developers

Everything above is a guided layer over a complete, scriptable toolkit.
Switch to **Advanced Mode** (`vibe-deploy mode advanced`, or `--advanced` on
any command) to see resource IDs, environment variable names, detection
evidence and raw provider logs. The classic commands behave exactly as
before and are what CI should use.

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

### The stack

```text
GitHub
   │
   ├──────────────┐
   ▼              ▼
Vercel  ◄─────  Render (API / Docker app)
   │       URLs wired both ways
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
valid `vibe-deploy` project; so is the full stack, a website plus a separate
API, or a single Docker app on Render with no website host at all.

**What detection understands.** JavaScript websites (Next.js, Vite, React,
Astro, SvelteKit, Nuxt, Remix), Python backends (FastAPI, Flask, Django, or
any `requirements.txt` / `pyproject.toml` / `Pipfile` app) and Docker apps
(`Dockerfile`, with or without compose). A backend found at the root with no
website becomes a Render-only project (`deployment.provider: "none"`); one
found in `api/`, `backend/` or `server/` sits next to the website; a website in
`frontend/`, `web/` or `client/` is deployed from that folder. Build and start
commands are inferred (`uvicorn main:app`, `gunicorn app:app`,
`gunicorn mysite.wsgi:application`); when they cannot be, you're asked once.
A Dockerfile next to a Next.js site is treated as self-hosting that site, not
as a separate backend.

**Vercel Web Analytics** is on by default (`deployment.analytics: true`). The
deploy switches it on for the Vercel project, and because visits are only
counted when the page loads `@vercel/analytics`, the final check offers
**✓ Add Vercel Analytics for me** (Next.js App/Pages Router and Vite entries)
and the dry run warns when it is missing. Set `deployment.analytics: false`,
or answer *No* to "Turn on visitor stats?", to leave it off.

### All commands

| Command | What it does |
| --- | --- |
| `vibe-deploy setup` | Guided account wizard (interactive) |
| `vibe-deploy setup --only stripe,resend` | Configure a subset, provider by provider |
| `vibe-deploy setup --classic` | The compact, non-wizard setup flow |
| `vibe-deploy init` | Configure the current project; writes `vibe.config.ts` |
| `vibe-deploy deploy` | Guided in Beginner Mode; the raw pipeline in Advanced Mode, `--yes` or CI |
| `vibe-deploy deploy --dry-run` | Print the full plan; change nothing |
| `vibe-deploy deploy --preview` | Deploy a preview instead of production |
| `vibe-deploy deploy --provision-only` | Set everything up, skip the build |
| `vibe-deploy explain` | Requirement analysis from code, env names and routes |
| `vibe-deploy status` | Local state, remote state, production health |
| `vibe-deploy doctor` | Diagnose the toolchain and every credential |
| `vibe-deploy services` | What is supported, configured, and in use |
| `vibe-deploy env [list\|pull\|example\|push] [--app web\|backend]` | Inspect or materialise one app's environment variables (values masked) |
| `vibe-deploy secrets [list\|set\|remove] [KEY]` | Project keys no provider supplies, kept in the OS keychain |
| `vibe-deploy privacy` | Scan files and git history for anything private (also runs before every push) |
| `vibe-deploy marketing-check [--fix] [--verify]` | Marketing readiness report; `--fix` offers create-only fixes with a diff |
| `vibe-deploy seo-check [--fix]` | Search and AI discovery checks only |
| `vibe-deploy analytics-check [--verify]` | Analytics checks; connect PostHog, GA4 or Clarity |
| `vibe-deploy credentials show` | Which providers are configured, and where secrets live |
| `vibe-deploy credentials test` | Validate every stored credential against its API |
| `vibe-deploy logout` | Remove stored credentials (asks you to type `REMOVE`) |
| `vibe-deploy mode [beginner\|advanced]` | Choose how much detail to show |

Global flags: `--yes` (non-interactive), `--advanced`, `--beginner`, `--json`,
`--quiet`, `--debug`, `--cwd <path>`. `VIBE_DEPLOY_MODE=advanced` sets the
mode from the environment.

A non-interactive run (`--yes`, piped stdin, or `CI=true`) never shows menus
and keeps the precise *what / why / fix* error format.

### What gets written where

| Location | Contains | Committed? |
| --- | --- | --- |
| OS keychain | All credentials | Never leaves your machine |
| `~/.vibe-deploy/config.json` | Non-secret preferences (incl. Beginner/Advanced) | No |
| `~/.vibe-deploy/credentials.index.json` | Which providers are configured | No |
| `./vibe.config.ts` | Which services this project uses, secret *names* | **Yes** - no secrets |
| `./.vibe-deploy/state.json` | Resource ids and the last deploy attempt, for idempotent re-runs | No (gitignored) |
| `./.vibe-deploy/last-deploy.log` | The masked log of the last deploy | No (gitignored) |
| Vercel / Render | The real environment variables | n/a |

`vibe.config.ts` is validated against a schema that actively rejects
secret-shaped values, so a bad paste is caught before it can be committed.

### Safety properties

**Idempotent.** Deploy as often as you like. Resources are found by
deterministic name and by recorded id, so a second run reuses the Vercel
project, the Neon database, the R2 bucket, the Stripe products and the Stripe
webhook rather than creating duplicates. A failed deploy records which step
failed; the retry reuses everything that finished.

**No destructive migrations without consent.** Generated SQL is analysed
before it runs. Anything that drops a table or column, truncates, or deletes
without a `WHERE` stops the deploy and requires typing a confirmation phrase.
There is no config flag that disables this.

**Secrets never reach the browser.** The environment manifest is validated
before it is pushed: a variable marked sensitive with a `NEXT_PUBLIC_` (or
`VITE_`, `PUBLIC_`, `REACT_APP_`) prefix is a hard error, not a warning.

**Nothing is printed.** All output passes through a masker that redacts known
secret values and credential-shaped strings - including inside error messages
from providers, in both Beginner and Advanced Mode.

### A website plus an API

```ts
export default {
  projectName: "my-app",
  services: { github: true, database: "neon" },
  github: { repository: "me/my-app", visibility: "private" },
  deployment: { provider: "vercel", rootDirectory: "web", framework: "nextjs" },
  backend: {
    provider: "render",
    render: {
      rootDirectory: "api",
      runtime: "python",
      buildCommand: "pip install -r requirements.txt",
      startCommand: "uvicorn app.main:app --host 0.0.0.0 --port $PORT",
      preDeployCommand: "alembic upgrade head",
      healthCheckPath: "/api/v1/health"
    }
  },
  database: { neon: { app: "backend", variables: { pooled: "DATABASE_URL", direct: "DATABASE_URL_DIRECT" } } },
  secrets: [{ key: "OPENAI_API_KEY", app: "backend" }],
  env: {
    public: { NEXT_PUBLIC_API_BASE_URL: "{{backend.url}}/api/v1" },
    backend: { CORS_ORIGINS: "{{web.url}}" }
  }
};
```

### A single Docker app

```ts
export default {
  projectName: "my-site",
  services: { github: true },
  deployment: { provider: "none" },
  backend: {
    provider: "render",
    render: {
      runtime: "docker",
      dockerCommand: "uvicorn app.main:app --host 0.0.0.0 --port $PORT",
      healthCheckPath: "/api/v1/health",
      disk: { mountPath: "/app/data", sizeGB: 1 }
    }
  },
  secrets: [{ key: "ADMIN_API_KEY", app: "backend" }]
};
```

### Documentation

- [docs/FIRST_DEPLOYMENT.md](docs/FIRST_DEPLOYMENT.md) - your first deployment, step by step
- [docs/TROUBLESHOOTING_FOR_HUMANS.md](docs/TROUBLESHOOTING_FOR_HUMANS.md) - "my app won't deploy" and friends
- [docs/SETUP.md](docs/SETUP.md) - what each provider needs and where to get it
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) - how the toolkit is put together
- [docs/PROVIDERS.md](docs/PROVIDERS.md) - per-provider behaviour, and how to add one
- [docs/SECURITY.md](docs/SECURITY.md) - credential storage and the threat model
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) - specific error messages and their fixes
- [docs/MARKETING_READINESS.md](docs/MARKETING_READINESS.md) - the marketing check, its score and fixes
- [docs/SEO_SETUP.md](docs/SEO_SETUP.md), [docs/ANALYTICS_SETUP.md](docs/ANALYTICS_SETUP.md), [docs/EMAIL_AND_ENGAGEMENT.md](docs/EMAIL_AND_ENGAGEMENT.md), [docs/STRIPE_MONETIZATION.md](docs/STRIPE_MONETIZATION.md) - each growth area
- [docs/GROWTH_ENGINE.md](docs/GROWTH_ENGINE.md) - how the growth features are built, and their limits
- [docs/ENVIRONMENT_VARIABLES.md](docs/ENVIRONMENT_VARIABLES.md) - every variable Vibe Deploy sets or reads

### Example

[`examples/demo-saas`](examples/demo-saas) is a working Next.js application
using every supported service.

```bash
cd examples/demo-saas
npm install
vibe-deploy            # guided
vibe-deploy deploy --dry-run   # or: see the plan without changing anything
```

### Development

```bash
npm run build        # compile to dist/
npm test             # run the test suite
npm run typecheck    # type-check without emitting
```

Tests never touch a real keychain or a real API: the credential store is
swapped for an in-memory backend and providers are exercised with mocks.
`tests/journeys.test.ts` drives the real wizards and deployment engine end to
end - first-time user, existing user, missing provider, a deploy that fails
halfway and is retried - with scripted answers and fake providers.

## License

MIT
