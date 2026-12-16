# Vibe Deploy

Deploy your vibe-coded app without learning DevOps.

`vibe-deploy` is a CLI you run in your app's folder. It reads your code, works
out what the app needs, creates those services through each provider's
official API, wires up the environment variables, runs database migrations
safely and puts the app online. It runs on your computer: no hosted service,
no account to create, no telemetry.

| Service | What it does for your app | Used when |
| --- | --- | --- |
| Vercel | Hosts your website | Your app has a website |
| Render | Runs a server: an API, or a whole app in Docker | Your app has a backend |
| GitHub | Keeps a private copy of your code | Recommended; required for Render |
| Neon | PostgreSQL database (with Drizzle or Prisma migrations) | Your app saves data |
| Stripe | Payments | Your app sells something |
| Cloudflare R2 | File storage | Your app accepts uploads |
| Resend | Email | Your app sends email |

Every service is optional per project; each has a free plan (Stripe charges
only per real payment). Detection understands JavaScript websites (Next.js,
Vite, React, Astro, SvelteKit, Nuxt, Remix and similar), Python backends
(FastAPI, Flask, Django) and Docker apps, including a website and backend in
separate folders. See [docs/PROVIDERS.md](docs/PROVIDERS.md) for what each
provider does.

## Install

Requires [Node.js](https://nodejs.org) 20.9 or newer. In this repository's
folder (not your app's):

```bash
npm install
npm run build
npm link        # makes `vibe-deploy` available everywhere
```

## Quickstart

```bash
cd path/to/your-app
vibe-deploy
```

The first run connects your accounts (once per computer). Then choose
**🚀 Deploy this app** and accept the recommended setup.

- New to this? [docs/FIRST_DEPLOYMENT.md](docs/FIRST_DEPLOYMENT.md) walks through every screen.
- Something went wrong? [docs/TROUBLESHOOTING_FOR_HUMANS.md](docs/TROUBLESHOOTING_FOR_HUMANS.md) is organised by what you see.

## Is it safe?

- **Keys stay on your computer**, in the OS secure store (macOS Keychain,
  Windows DPAPI encryption bound to your user, Linux Secret Service), never in
  your project and never printed. Output is masked, including provider error
  messages. Only `vibe-deploy ci` sends any elsewhere: one project's keys, as
  an encrypted GitHub Actions secret, after you confirm.
- **Nothing private is pushed.** Before anything goes to GitHub, your files
  and the whole git history are scanned for `.env` files, keys and the exact
  values you entered; the deploy stops if one is found. To keep vibe-deploy
  from committing or pushing at all, set `github: { repository: "owner/repo",
  push: false }`.
- **No data loss by accident.** A migration that drops, truncates or
  unconditionally deletes stops the deploy until you type
  `DELETE PRODUCTION DATA` (or pass `deploy --force`).
- **Re-running is harmless.** Existing resources are found and reused; a
  failed deploy retries from where it stopped.
- **Server secrets never reach the browser.** A secret with a public prefix
  (`NEXT_PUBLIC_`, `VITE_` ...), or a public variable whose value looks like a
  key, is a hard error.

| Location | Contains | Committed? |
| --- | --- | --- |
| OS secure store | All credentials and project secrets | Never leaves your machine |
| `~/.vibe-deploy/` | Preferences (incl. Beginner/Advanced Mode), which providers are configured; on Windows, the DPAPI-encrypted secrets | Never leaves your machine |
| `./vibe.config.ts` | Which services the project uses; secret *names* only (secret-shaped values are rejected) | **Yes** |
| `./.vibe-deploy/` | Resource ids, last deploy attempt, masked `last-deploy.log` | No (added to `.gitignore`) |

Details: [docs/SECURITY.md](docs/SECURITY.md).

## Commands

You don't need these: `vibe-deploy` on its own opens a menu that does
everything.

| Command | What it does |
| --- | --- |
| `vibe-deploy` | **Start here.** Guided menu |
| `vibe-deploy setup` | Connect your accounts (once per computer) |
| `vibe-deploy explain` | What does my app need? Changes nothing |
| `vibe-deploy deploy` | Put this app online |
| `vibe-deploy status` | Is my app live? When did it last deploy? Does every push deploy (auto-deploy)? Which services does it use, and are they connected? |
| `vibe-deploy rollback` | Site broke after a deploy? Put the previous version back (asks first; the database stays as it is) |
| `vibe-deploy credentials` | See, test, add, reconnect or remove connections |
| `vibe-deploy secrets [list\|set\|remove] [KEY]` | Values your app needs that no provider supplies (e.g. an AI key), kept in the OS secure store |
| `vibe-deploy privacy` | Check what a push would publish (files and history); pushes nothing |
| `vibe-deploy ci [--refresh\|--remove\|--no-secret]` | Deploy from GitHub Actions on every push to the production branch (and, if you agree, make it the only production deployer) - see [docs/SETUP.md](docs/SETUP.md#deploying-from-github-actions) |
| `vibe-deploy marketing-check [--only seo,analytics,email,payments,launch] [--fix] [--verify]` | Can people find it, can you measure it, can it email and take payments? `--fix` offers safe fixes one by one |
| `vibe-deploy help [topic]` | Plain-English answers: `help stripe`, `help "api key"` |
| `vibe-deploy mode [beginner\|advanced]` | Plain English (default), or show ids, variable names and raw logs |

Advanced and scripting:

| Command | What it does |
| --- | --- |
| `vibe-deploy init [--force]` | Choose what this project uses; writes `vibe.config.ts` |
| `vibe-deploy explain --json` | What `explain` found, as JSON (no values) |
| `vibe-deploy deploy --dry-run` | Print the full plan; change nothing |
| `vibe-deploy deploy --preview` | Deploy a preview instead of production |
| `vibe-deploy deploy --provision-only` | Set up services and env vars; skip build and deploy |
| `vibe-deploy deploy --force` | Apply destructive migrations without the typed confirmation |
| `vibe-deploy setup --only stripe,resend \| --reconfigure \| --offline` | Compact setup (also what `--advanced` or no TTY runs): only these providers / redo configured ones / skip live validation |
| `vibe-deploy rollback [--to <id\|url>] [--dry-run] [--yes]` | Website and backend back to the version before the current one; `--to` names one Vercel deployment (id or URL) or Render deploy (`dep-…`), and only that host goes back. Non-interactive needs `--yes` |
| `vibe-deploy rollback --database` | Also restore the production database from the newest pre-migration backup (type `RESTORE PRODUCTION DATABASE`; non-interactive: `--yes --confirm-database-restore`) |
| `vibe-deploy status --offline` | Local state only, no API calls |
| `vibe-deploy doctor` | Check the toolchain, then test every connection |
| `vibe-deploy env [list\|pull\|example\|push] [--app web\|backend] [--target development\|preview\|production]` | Inspect or write one app's environment variables (values masked; `pull` writes `.env.local`) |
| `vibe-deploy credentials show\|test [--provider <id>]` | Which providers are configured / validate each against its API (`--test` works too) |
| `vibe-deploy credentials --add <ids> \| --remove <ids> \| --remove-all [--force]` | Connect or reconnect / remove stored credentials (asks you to type `REMOVE`; project secrets are kept). `logout [ids...] [--all]` does the same removal |
| `vibe-deploy analytics-check [--verify]` | Analytics checks; connect PostHog, GA4 or Clarity |

`vibe-deploy help <command>` lists a command's flags. Old names still run
but are not listed: `seo-check` is `marketing-check --only seo`, `services`
is the Services section of `status`, `setup --classic` is `--advanced setup`.

Global flags: `--yes`, `--advanced`, `--beginner`, `--json`, `--quiet`,
`--debug`, `--cwd <path>`. `--yes`, `--json`, a non-TTY stdin, `CI=true` or
`VIBE_DEPLOY_NON_INTERACTIVE=1` makes a run non-interactive: no menus,
prompts take their defaults, and errors use the *what / why / fix* format.
`setup`, `deploy`, `init` and `status` are guided only in Beginner Mode at a terminal;
otherwise they run the classic pipeline, which is what CI should use. See
[docs/ENVIRONMENT_VARIABLES.md](docs/ENVIRONMENT_VARIABLES.md) for every
variable Vibe Deploy reads.

## Documentation

| Doc | Covers |
| --- | --- |
| [FIRST_DEPLOYMENT](docs/FIRST_DEPLOYMENT.md) | Your first deployment, step by step |
| [TROUBLESHOOTING_FOR_HUMANS](docs/TROUBLESHOOTING_FOR_HUMANS.md) | "My app won't deploy" and friends |
| [TROUBLESHOOTING](docs/TROUBLESHOOTING.md) | Specific error messages and their fixes |
| [SETUP](docs/SETUP.md) | What each provider needs and where to get it |
| [PROVIDERS](docs/PROVIDERS.md) | Per-provider behaviour and config, incl. website + API and Docker-only projects |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | How the toolkit is put together |
| [SECURITY](docs/SECURITY.md) | Credential storage and the threat model |
| [ENVIRONMENT_VARIABLES](docs/ENVIRONMENT_VARIABLES.md) | Every variable Vibe Deploy sets or reads |
| [MARKETING_READINESS](docs/MARKETING_READINESS.md) | The marketing check, its score and fixes |
| [SEO_SETUP](docs/SEO_SETUP.md), [ANALYTICS_SETUP](docs/ANALYTICS_SETUP.md), [EMAIL_AND_ENGAGEMENT](docs/EMAIL_AND_ENGAGEMENT.md), [STRIPE_MONETIZATION](docs/STRIPE_MONETIZATION.md) | Each growth area |
| [GROWTH_ENGINE](docs/GROWTH_ENGINE.md) | How the growth features are built, and their limits |

[`examples/demo-saas`](examples/demo-saas) is a working Next.js app that uses
every service.

## Development

```bash
npm run build        # compile to dist/
npm test             # run the test suite (no real keychain or API)
npm run typecheck    # type-check without emitting
```

## License

MIT
