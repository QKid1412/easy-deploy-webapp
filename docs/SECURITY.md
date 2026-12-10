# Security

## What this tool holds

Credentials for up to seven services (GitHub, Vercel, Render, Neon, Stripe,
Cloudflare R2, Resend) plus each project's own secrets, on your machine.
Between them they can create repositories, deploy code, provision databases,
move money and send email as your domain.

---

## Where secrets live

| Platform | Backend | Mechanism |
| --- | --- | --- |
| macOS | Keychain | `security -i` with the value hex-encoded on stdin; login keychain, service `vibe-deploy` |
| Windows | DPAPI | PowerShell `ConvertFrom-SecureString`, bound to your Windows user; blobs in `~/.vibe-deploy/dpapi/` |
| Linux | Secret Service | `secret-tool` (libsecret: GNOME Keyring, KWallet, KeePassXC), value on stdin, service `vibe-deploy` |
| Fallback | Encrypted file | AES-256-GCM at `~/.vibe-deploy/credentials.enc` |

The first available backend is used (`VIBE_DEPLOY_CREDENTIAL_BACKEND=encrypted-file`
forces the file). `vibe-deploy credentials show` names the active one.
`~/.vibe-deploy` moves with `VIBE_DEPLOY_HOME`.

Each provider is one keychain entry (`provider:<id>`); a project's secrets
(`vibe-deploy secrets set KEY`) are one entry per project (`project:<name>`),
and `vibe.config.ts` holds their names only. Stripe webhook signing secrets are
kept in the Stripe entry, each with the id of its endpoint.
`~/.vibe-deploy/credentials.index.json` lists which providers are configured,
with no secret values, so status checks do not unlock the keychain.

Secrets are **never** written to the project directory, `vibe.config.ts`,
`.vibe-deploy/state.json`, generated files (the workflow `vibe-deploy ci`
writes names its secret only), or anything git could commit.
The one exception is `vibe-deploy env pull`, which writes real values to
`.env.local` for local development and refuses unless git ignores that file,
git does not already track it, and it is not a symbolic link.

Files that hold secrets (`.env.local`, the encrypted-file store, its machine
key, the DPAPI blobs) are created owner-only (mode 0600) and written to a
temporary file that is then renamed into place, so a write is atomic and never
follows a symbolic link.

---

## GitHub Actions

Only if you run `vibe-deploy ci` ([SETUP.md](SETUP.md#deploying-from-github-actions)).
It uploads one repository secret, `VIBE_DEPLOY_CREDENTIALS`: a JSON bundle
with exactly what this project's deploy needs, listed (names only) before you
confirm:

- the credentials of the providers the project enables - not the others;
- GitHub without its token (the job pushes nothing and calls no GitHub API);
- Stripe: only the project's mode (test or live), and only this project's
  webhook signing secret and endpoint id;
- the project secrets `vibe.config.ts` declares - not other projects'.

The bundle is encrypted on your computer to the repository's public key (a
libsodium sealed box, as GitHub requires) and sent to `api.github.com`; it is
never printed or written to disk. `.vibe-deploy/state.json` records a 16-hex
sha256 of it, to warn when your local values change - not the values.

**Who can read it.** Nobody can read a secret's value back from GitHub, not
even repository admins. But every workflow in the repository can use it, so
anyone who can push a workflow change to a branch that runs it can extract
it: give write access only to people you would give these keys to. Workflows
run from forks get no secrets.

**In the job.** Credentials are read from the variable, read-only: a write
fails rather than leaving CI and your computer with different values. Every
value is registered with the masker as the bundle loads, and also with the
runner (`::add-mask::`), so it is hidden even in output vibe-deploy never sees
(a build tool's). Migrations make the job connect to your Neon database to
read Drizzle's `__drizzle_migrations` or Prisma's `_prisma_migrations` table, over TLS (a production deploy
from your computer does the same once `vibe-deploy ci` has uploaded the
secret).

**Rotating.** After a key changes on your computer (`credentials --add`, a
recreated webhook, `secrets set`), run `vibe-deploy ci --refresh`; a deploy on
your computer warns when you forget. `vibe-deploy ci --remove` deletes the
secret and the workflow.

---

## The encrypted-file fallback

Used only when no OS keychain is available - a headless Linux box, a
container, a locked-down CI image.

**With `VIBE_DEPLOY_PASSPHRASE` set**, the key is derived from your passphrase
with scrypt (N=2^17, r=8, p=1) and a per-store salt. Without the passphrase
the file is useless. The scrypt settings are recorded in the file; a store
written before they were (N=2^14) is still read, and re-encrypted with the
current settings on its next write.

```bash
export VIBE_DEPLOY_PASSPHRASE='a long passphrase you do not use elsewhere'
vibe-deploy setup
```

Set it for every later run too. A store written with a passphrase cannot be
written without it, and vice versa.

**Without it**, the key is derived from a random 32-byte machine key at
`~/.vibe-deploy/machine.key` (mode 0600) mixed with hostname and username.
That protects a credential file copied to another machine, synced to a cloud
drive or recovered from an old disk image - but **not** against anyone who can
already read files as your user, since the key sits next to the ciphertext.
`setup` (including the guided account setup) and `vibe-deploy doctor` warn
when this tier is in use.

---

## The privacy gate

Every deploy that pushes to GitHub first checks what the push would publish
(`vibe-deploy privacy` runs the same check on its own):

- files about to be committed (tracked, plus untracked files not ignored) and
  every line ever added in history, on all branches;
- private files: `.env` and `.env.*` (except `.example`, `.sample`,
  `.template`, `.defaults`), `*.pem`, `*.p12`, `*.pfx`, `id_rsa`,
  `id_ed25519`, `.netrc`, `.vibe-deploy/` - including ones committed under
  another name and later renamed;
- credential shapes: private keys, database URLs with a real password
  (placeholders like `USER:PASSWORD` are recognised), Stripe, OpenAI,
  Anthropic, GitHub, AWS, Google, Slack, Render, Neon, Resend, Hugging Face,
  Supabase;
- the exact values of this project's stored secrets and of every stored
  provider credential (ids, names, addresses and publishable keys excluded),
  which catches keys with no recognisable shape.

Findings block the push and name file, line and kind - never the value.
Files over 2 MB, binary or unreadable files cannot be checked; they are named
in a warning so you can check them yourself (files with a known binary
extension - images, fonts, archives, media, `*.lock` - are skipped silently). The check fails closed: if git is
missing, the repository is damaged or reading the history times out, it stops
with `The privacy check could not read this repository` instead of passing.
Harmless look-alikes (fake keys in tests) go in `privacy.allow` (globs). A
secret in an earlier commit is not fixed by deleting the file: rotate the key
and rewrite history. For a public repository it also warns when commits carry
personal email addresses.

---

## Masking

Every line of output - `--json` output and `.vibe-deploy/last-deploy.log`
included - passes through a masker with two layers:

- **Known values.** Every secret read from the credential store (8+
  characters) is redacted wherever it appears, as are secret-looking values
  `vercel pull` downloads for a CLI build. This catches opaque keys, such as
  an R2 secret.
- **Known shapes.** Every credential shape the privacy scan knows (Stripe
  `sk_`/`rk_`/`whsec_`, OpenAI, Anthropic, GitHub, AWS, Google, Slack, Render,
  Neon, Resend, Hugging Face, Supabase), the password in `postgres://`,
  `mysql://`, `mariadb://`, `mongodb://`, `redis://` and `amqp://` URLs,
  `Bearer <token>`, and any
  `KEY=value` / `"key": "value"` whose key contains `SECRET`, `TOKEN`,
  `PASSWORD`, `PASSWD`, `PRIVATE_KEY`, `ACCESS_KEY`, `API_KEY`, `APIKEY`,
  `CREDENTIAL` or `DATABASE_URL`. This catches secrets never seen before,
  such as one echoed back in a provider's error.

Where two credentials must be told apart, the display shows the known prefix
and last four characters only (`sk_test_********mnop`), and connection
strings show user and host with the password masked.

Provider errors are shown, after masking. Stack traces appear only with
`--debug` or `VIBE_DEPLOY_DEBUG=1`.

---

## Secrets never reach the browser

A sensitive variable with a browser-visible prefix (`NEXT_PUBLIC_`, `VITE_`,
...) stops the deploy, and so does a browser-visible variable whose value
looks like a credential. The rules and the prefix list are in
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#secrets-never-get-a-public-prefix);
which variables are sensitive is in the same file.

## Configuration files cannot hold secrets

`vibe.config.ts` is committed, so `env.public` and `env.backend` are
rejected when they contain:

- a key whose name looks secret - the same list as for
  [public variables](ENVIRONMENT_VARIABLES.md#secrets-never-get-a-public-prefix);
- a value shaped like a credential: any shape the privacy scan knows (Google
  `AIza` browser keys excepted), a Supabase `service_role` JWT, `re_…`, or a
  URL with a password.

The config fails to load, so `deploy` stops before anything is committed.
`init` also adds `.env`, `.env.local`, `.env.*.local`, `.env.production`,
`.vibe-deploy/`, `.vercel`, `*.pem` and `*.key` to `.gitignore`.

---

## Destructive operations

**Migrations.** Statements that drop a table, schema, database, column or
type, truncate, or delete without a `WHERE` clause stop the deploy until you
type `DELETE PRODUCTION DATA`. `migrations.allowDestructive` cannot be set to
`true`. Non-interactive runs (including `--yes`) refuse; only `--force`
proceeds.

**Database restore.** `vibe-deploy rollback --database` replaces the live
production data with a pre-migration backup only after you type
`RESTORE PRODUCTION DATABASE`; `--yes` is not enough, and non-interactive runs
also need `--confirm-database-restore`. The replaced data is kept in a Neon
branch, never deleted.

**Credential removal.** `vibe-deploy credentials --remove` (and its `logout`
shortcut, and the menu) asks you to type `REMOVE` unless
`--force` is passed (`--yes` is not enough). It deletes the local copy of
provider credentials only - revoke tokens in each provider's dashboard.

**Existing resources.** vibe-deploy adopts rather than replaces: it reuses an
existing GitHub remote, never re-points a Vercel git link, and never deletes a
repository, project, database, bucket or service. The only remote deletions
are a Stripe webhook endpoint, when you agree to recreate it to get a new
signing secret, and Neon backup branches vibe-deploy itself made before
migrating (recorded in state) beyond `migrations.keepBackups` - see
[PROVIDERS.md](PROVIDERS.md#drizzle-orm).

---

## Process execution

Provider CLIs run with `shell: false` and an argument array, so no argument is
interpreted by a shell. On Windows, `.cmd` shims must go through `cmd.exe`, so
each argument is escaped twice: for `CommandLineToArgvW` and for cmd's
metacharacters.

No secret is passed as a command-line argument, where other processes could
read it: the keychain backends receive values on stdin, and the Vercel CLI
gets its token in `VERCEL_TOKEN`.

---

## Network

Only the providers' official APIs, over HTTPS:

| Provider | Endpoint |
| --- | --- |
| GitHub | `api.github.com` via `@octokit/rest` |
| Vercel | `api.vercel.com` |
| Render | `api.render.com/v1` |
| Neon | `console.neon.tech/api/v2` |
| Stripe | `api.stripe.com` via the official SDK |
| Cloudflare R2 | `<account>.r2.cloudflarestorage.com` (S3 API), `api.cloudflare.com` |
| Resend | `api.resend.com` via the official SDK |

Beyond these, vibe-deploy contacts only your own deployed site (health checks,
`--verify` checks) and, in GitHub Actions only, your Neon database (see
[GitHub Actions](#github-actions)). No telemetry, no analytics.

---

## If a credential leaks

1. Revoke it in the provider's dashboard - the only step that stops an
   attacker.
2. `vibe-deploy setup --only <provider> --reconfigure` with a new credential.
3. `vibe-deploy deploy`, so the hosts get the new value.
4. If GitHub Actions deploys the project: `vibe-deploy ci --refresh`.

For a leaked Stripe webhook signing secret, delete the endpoint in the Stripe
dashboard and re-deploy: a new endpoint is created and its new secret pushed.

---

## Reporting

Found a way to make this tool leak, print or commit a credential? Please open
a security advisory on the repository rather than a public issue.
