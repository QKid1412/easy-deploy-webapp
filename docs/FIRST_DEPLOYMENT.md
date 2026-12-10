# Your First Deployment

This guide takes you from "my app works on my computer" to "my app is on the
internet", assuming you know almost nothing about deployment. It takes about
15 minutes the first time, most of it creating free accounts. After that,
every deploy is one command.

You will not need to:

- create a `.env` file
- find a database connection string
- set up a webhook
- create a storage bucket
- copy keys between websites
- change any hosting settings
- run database commands

Vibe Deploy does all of that. Your job is to click "yes" and paste a few keys
when it tells you where to find them.

---

## Step 1 — Install

You need **Node.js** (version 20.9 or newer). If you are not sure whether you
have it, open a terminal and type:

```bash
node --version
```

If you see something like `v22.1.0`, you're set. If you see an error, install
it from [nodejs.org](https://nodejs.org) (the "LTS" button is fine) and open a
new terminal.

Now open a terminal **in the Vibe Deploy folder** (the folder that contains
Vibe Deploy's `README.md`) and run these three commands, one at a time:

```bash
npm install
npm run build
npm link
```

`npm link` makes the `vibe-deploy` command available everywhere on your
computer.

> **"Opening a terminal in a folder"**: on Windows, open the folder in File
> Explorer, click the address bar, type `cmd` and press Enter. On a Mac,
> right-click the folder in Finder and choose *New Terminal at Folder*. In
> VS Code or Cursor, use *Terminal → New Terminal*.

---

## Step 2 — Run Vibe Deploy

Open a terminal **in your app's folder** (the one with your app's
`package.json`) and type:

```bash
vibe-deploy
```

The first time, you'll see:

```text
╭──────────────────────────────────────────────╮
│              🚀 Vibe Deploy                  │
│      Deploy your app without the DevOps      │
╰──────────────────────────────────────────────╯

👋 Welcome to Vibe Deploy!

It looks like this is your first time using Vibe Deploy.

Don't worry — I'll walk you through everything.
...
Let's get your computer ready.

❯ Let's Go →
  Not now - show me the menu
```

Press **Enter**.

> **Moving around the menus**: use the ↑ and ↓ arrow keys, then press Enter.
> Esc goes back. You can always press Enter to accept the highlighted choice
> - it is always the recommended one.

---

## Step 3 — Connect your accounts

Vibe Deploy shows a checklist and asks what to set up:

```text
Vibe Deploy Setup
────────────────────────────────────────

○ GitHub
○ Vercel
○ Neon
○ Stripe
○ Cloudflare R2
○ Resend

0 / 6 connected

❯ ✨ Everything (Recommended)
  🎯 Only what this project needs
  Let me choose
```

**Everything** is the best choice if you'll build more apps later - you do
this once per computer, ever. If you only want to deploy this one app, pick
**Only what this project needs**.

Each service then gets its own step:

```text
Step 2 of 6

☁️ Vercel

Vercel is where your website will be hosted.

❯ Do you already have a Vercel account?
  Yes
  No
  ❓ What's Vercel?
  Skip for now
  ← Back
```

- **No account?** Choose **No**. Vibe Deploy opens the signup page in your
  browser. Sign up (signing in with GitHub is quickest), come back to the
  terminal, and choose **I'm ready →**.
- **Not sure what it is?** Choose **❓ What's Vercel?** for a two-sentence
  explanation.

Next it asks how to connect:

```text
❯ 🌐 Open Vercel and connect   (I'll show you exactly where to click)
  🔑 I already have a Vercel access token
```

Choose **Open Vercel and connect**. Vibe Deploy opens the right page and
prints exactly what to click:

```text
Here's how to get your Vercel access token, step by step

  1. Sign in to Vercel.
  2. Click "Create Token".
  3. Name it "vibe-deploy", choose your account as the scope, and pick "No expiration".
  4. Click "Create" and copy the token.

Permissions it needs: Full access to your personal account
```

Copy the key from the website, go back to the terminal, and paste it
(**Ctrl+V** on Windows, **Cmd+V** on Mac, or right-click). You'll see dots
instead of the key - that's normal, it's hidden on purpose.

Vibe Deploy checks the key straight away:

```text
✓ Vercel connected
```

If the key is wrong, it says so in plain English and lets you try again.

Repeat for each service. When you're done:

```text
✓ GitHub
✓ Vercel
✓ Neon
✓ Stripe
✓ Cloudflare R2
✓ Resend

6 / 6 connected

🎉 You're fully configured!
```

> **Where do my keys go?** Into your computer's secure password store
> (Keychain on Mac, Credential Manager on Windows). Never into your project,
> so they can't be uploaded by accident.

### A few services ask for more than one thing

- **Stripe** asks for a *secret key* (starts with `sk_test_`) and a
  *publishable key* (starts with `pk_test_`). Both are on the same page. Make
  sure **Test mode** is switched on in Stripe - test mode never charges real
  money.
- **Cloudflare R2** asks for your *Account ID* (shown on the R2 page), an
  *Access Key ID* and a *Secret Access Key* (both shown once, right after you
  create the token). Choose **Admin Read & Write** when creating it.

---

## Step 4 — Open your project

If you started Vibe Deploy in your app's folder, you're already there. You'll
see the main menu:

```text
What do you want to do?

❯ 🚀 Deploy this app          my-app
  🔧 Set up my accounts       6 / 6 connected
  🔍 Check my project
  ...
```

If Vibe Deploy says *"I couldn't find an app in this folder"*, you're in the
wrong folder. Exit, change into the folder that has your app's
`package.json`, and run `vibe-deploy` again.

---

## Step 5 — Let Vibe Deploy inspect it

Choose **🚀 Deploy this app**. Vibe Deploy reads your code - without
changing anything - and tells you what it found:

```text
🔎 Looking at your project...

Detected

✓ Next.js detected
✓ TypeScript detected
✓ Stripe detected
✓ File upload detected

Recommended

✓ Vercel - best home for Next.js apps
✓ GitHub - keeps your code safe and triggers deployments
✓ Neon PostgreSQL - your app stores data
✓ Stripe - your app takes payments
✓ Cloudflare R2 - your app handles file uploads

Email was not detected.
```

**Detected** is what's in your code. **Recommended** is what Vibe Deploy will
set up. **Optional** (if shown) is nice-to-have, never required.

---

## Step 6 — Accept the recommended configuration

```text
I'll set this up for you.

❯ 🚀 Continue
  ⚙️  Customize
  ❓ Why these services?
```

Press **Enter** to accept. If you'd rather answer a few simple questions
("Does your app accept payments?"), choose **Customize** - every question has
an **❓ I don't know — choose for me** answer that decides from your code.

A few things may come up along the way. The recommended answer is always
highlighted:

- **"Your app appears to sell products."** Vibe Deploy can create the product
  and price in Stripe for you. It asks the name, the price in dollars, and
  whether it's monthly, yearly or one-time. Deploying again never creates a
  duplicate.
- **"I noticed this project isn't using Git yet."** Choose **Yes, set it up
  for me**. Git keeps a history of your code; Vibe Deploy sets it up and makes
  sure secret files are never included. It may ask for your name and email -
  they're only used to label your saved versions.
- **"Would you like me to create the GitHub repository?"** Choose **Yes**. It
  is private: only you can see it.
- **"Your app uses Stripe, but Stripe isn't connected yet."** Choose
  **Connect Stripe** and follow Step 3 for that one service - or skip it and
  payments will be turned off for now.

---

## Step 7 — Deploy

Vibe Deploy runs a final check:

```text
🔎 Final Check

Project
✓ Next.js
✓ Git repository

Services
✓ Vercel
✓ Neon
✓ Stripe

Database
✓ Connection available
✓ Migration safe

Security
✓ Secrets not committed
✓ Production variables configured

Build
✓ Build script found

Everything looks ready.

❯ 🚀 Deploy now
  Not yet
```

If something needs fixing, the check tells you what and offers
**✓ Fix automatically** where it can. Press **Enter** to deploy:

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

This usually takes 1-3 minutes, most of it building your app.

**If it stops halfway**, don't worry. You'll see what worked, what didn't,
and a plain-English reason:

```text
⚠️  Deployment stopped

The database was created successfully, along with 6 other steps,
but the Vercel deployment failed.

Don't worry — your database is safe.

❯ 🔄 Fix the problem and retry
  🔍 Show me what went wrong
  🛑 Stop
```

Retrying reuses everything that already worked. See
[TROUBLESHOOTING_FOR_HUMANS.md](TROUBLESHOOTING_FOR_HUMANS.md) if it keeps
failing.

---

## Step 8 — Open your live website

```text
╭──────────────────────────────────────────────╮
│              🎉 You're Live!                 │
╰──────────────────────────────────────────────╯

Your application:

https://my-app.vercel.app

✓ Website deployed
✓ Database connected
✓ Payments connected
✓ File storage connected

❯ 🌐 Open my website
  📊 Open Vercel
  💳 Open Stripe
  Done
```

Choose **🌐 Open my website**. That address works for anyone, anywhere -
send it to a friend.

Payments start in **test mode**: try a purchase with the card number
`4242 4242 4242 4242`, any future date and any 3 digits. No real money moves.

---

## Next time

Changed your code? Just run:

```bash
vibe-deploy
```

and choose **🚀 Deploy this app** again. Everything is reused, so it's faster
the second time, and your data is kept.

Starting a new app? Same command in the new app's folder. Your accounts are
already connected, so it goes straight to "Looking at your project...".

## After launch: can people find it?

The success screen shows a marketing readiness score and the top few things
to do. For the full list, choose **📈 Marketing readiness** from the menu, or:

```bash
vibe-deploy marketing-check
```

It checks search engine setup, analytics, email, payments and sharing, and
changes nothing unless you ask it to fix something. See
[MARKETING_READINESS.md](MARKETING_READINESS.md).

## Want to see more detail?

Vibe Deploy starts in **Beginner Mode**, which hides technical details. If
you're curious what's happening under the hood:

```bash
vibe-deploy mode advanced
```

shows resource IDs, the names of the settings being created, and full logs.
`vibe-deploy mode beginner` switches back.

## Questions?

```bash
vibe-deploy help
vibe-deploy help stripe
vibe-deploy help "api key"
```

or choose **❓ Help** from the menu.
