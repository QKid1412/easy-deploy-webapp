# Your First Deployment

From "my app works on my computer" to "my app is on the internet", assuming
you know almost nothing about deployment. The first time takes a while,
mostly creating free accounts. After that, every deploy is one command.

You will not need to create a `.env` file, find a database connection string,
set up a webhook, create a storage bucket or run database commands. Your job
is to choose the highlighted answer and paste a few keys when Vibe Deploy
shows you where to find them.

> **Moving around the menus**: ↑ and ↓ to move, Enter to choose, Esc to go
> back. The highlighted choice is the recommended one.

---

## Step 1 — Install

You need **Node.js** 20.9 or newer. Check with:

```bash
node --version
```

If you see something like `v22.1.0`, you're set. Otherwise install the "LTS"
version from [nodejs.org](https://nodejs.org) and open a new terminal.

Open a terminal **in the Vibe Deploy folder** (the one containing Vibe
Deploy's `README.md`) and run, one at a time:

```bash
npm install
npm run build
npm link
```

`npm link` makes the `vibe-deploy` command available everywhere.

> **Opening a terminal in a folder**: on Windows, open the folder in File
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

The first time, you'll see a welcome screen:

```text
👋 Welcome to Vibe Deploy!

It looks like this is your first time using Vibe Deploy.
...
Let's get your computer ready.

❯ Let's Go →
  Not now - show me the menu
```

Press **Enter**.

---

## Step 3 — Connect your accounts

Vibe Deploy shows a checklist and asks what to set up:

```text
Vibe Deploy Setup
────────────────────────────────────────

○ GitHub
○ Vercel
○ Render
○ Neon
○ Stripe
○ Cloudflare R2
○ Resend

0 / 7 connected

❯ ✨ Everything (Recommended)
  Let me choose
  ← Back
```

**Everything** is best if you'll build more apps later - you do this once per
computer. To connect only some services, pick **Let me choose** (Space to
select, Enter to confirm). If the project already has Vibe Deploy settings, a
**🎯 Only what this project needs** option appears too. Anything you skip
now, Vibe Deploy asks for when a deploy needs it.

Each service then gets its own step:

```text
Step 2 of 7

☁️ Vercel

Vercel is where your website will be hosted.

Do you already have a Vercel account?
❯ Yes
  No
  ❓ What's Vercel?
  Skip for now
  ← Back
```

- **No account?** Choose **No**. Vibe Deploy opens the signup page. Sign up
  (signing in with GitHub is quickest), come back, and choose **I'm ready →**.
- **Not sure what it is?** Choose **❓ What's Vercel?**.

Next, choose **🌐 Open Vercel and connect**. Vibe Deploy opens the right page
and prints what to click:

```text
Here's how to get your Vercel access token, step by step

  1. Sign in to Vercel.
  2. Click "Create Token".
  3. Name it "vibe-deploy", choose your account as the scope, and pick "No expiration".
  4. Click "Create" and copy the token.

Permissions it needs: Full access to your personal account (or the team you pick)
```

Copy the key, go back to the terminal and paste it (**Ctrl+V** on Windows,
**Cmd+V** on Mac, or right-click). You'll see dots instead of the key - that's
on purpose. Vibe Deploy checks it straight away and prints
`✓ Vercel connected`, or explains what's wrong and lets you try again.

Repeat for each service. Your keys go into your computer's secure store,
never into your project (see [SECURITY.md](SECURITY.md)). On a computer
without one, Vibe Deploy says so and keeps them in an encrypted file in your
home folder instead.

Some services ask for more than one thing:

- **Stripe** asks for a *secret key* (starts with `sk_test_`) and, optionally,
  the *publishable key* (starts with `pk_test_`), both on the same page. Make
  sure **Test mode** is on in Stripe - test mode never charges real money.
- **Cloudflare R2** asks for your *Account ID* (shown on the R2 page), then an
  *Access Key ID* and *Secret Access Key* (shown once, right after you create
  an **Admin Read & Write** API token).
- **Render** needs its API key, plus a one-time step in Render itself:
  *Account Settings → Git Providers → GitHub*, giving Render access to your
  repository.

Per-provider details: [SETUP.md](SETUP.md).

---

## Step 4 — Let Vibe Deploy inspect your app

From the main menu choose **🚀 Deploy this app**. Vibe Deploy reads your
code - without changing anything - and reports what it found:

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
✓ Drizzle - keeps your database up to date safely
✓ Stripe - your app takes payments
✓ Cloudflare R2 - your app handles file uploads

Email was not detected.

Optional

○ Resend - if you later want signup or receipt emails
○ Sentry - to get told when your live app has an error

I'll set this up for you.

❯ 🚀 Continue
  ⚙️  Customize
  ❓ Why these services?
  ← Back
```

**Detected** is what's in your code, **Recommended** is what Vibe Deploy will
set up, **Optional** is never required.

If it says *"I couldn't find an app in this folder"*, you're in the wrong
folder: change into the folder with your app's `package.json` and run
`vibe-deploy` again.

---

## Step 5 — Accept the recommended setup

Press **Enter** on **🚀 Continue**. To decide yourself, choose
**⚙️ Customize → 🎯 Answer a few simple questions** ("Does your app accept
payments?"); each question has a **❓ I don't know — choose for me** answer
that decides from your code.

You may be asked a few more things:

- **"Your app appears to sell products."** Vibe Deploy can create the product
  and price in Stripe: it asks the name, the price in US dollars, and whether
  it's monthly, yearly or one time. Deploying again never creates a duplicate.
- **"I noticed this project isn't using Git yet."** Choose **Yes, set it up
  for me**. Git keeps the history of your code; secret files are kept out of
  it. If asked for your name and email, they only label your saved versions.
- **"Would you like me to create the GitHub repository?"** Choose **Yes**. It
  is private: only you can see it.
- **"Your app uses Stripe, but Stripe isn't connected yet."** Choose
  **🔧 Connect Stripe** and follow Step 3 for that service, or
  **Skip Stripe and turn off payments** for now.
- **Private values your app needs** (an AI or sign-in key no service
  provides): paste each one; it's kept in your computer's secure store.

---

## Step 6 — Deploy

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
...

Everything looks ready.

❯ 🚀 Deploy now
  Not yet
```

If something needs fixing, it says what and offers a fix (for example
**✓ Fix automatically** or **✓ Add Vercel Analytics for me**). Press
**Enter** to deploy:

```text
🚀 Deploying my-app

[████████████████░░░░] 80%

✓ Project checked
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

**If it stops halfway**, you'll see what worked, what didn't, and why:

```text
⚠️  Deployment stopped

The database was created successfully, along with 6 other steps,
but the Vercel deployment failed.

Don't worry — your database is safe.

❯ 🔄 Fix the problem and retry
  🔍 Show me what went wrong
  🛑 Stop
```

Retrying reuses everything that already worked. If it keeps failing, see
[TROUBLESHOOTING_FOR_HUMANS.md](TROUBLESHOOTING_FOR_HUMANS.md).

---

## Step 7 — Open your live website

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
✓ Code saved to GitHub

❯ 🌐 Open my website
  📊 Open Vercel
  ...
  📜 View detailed logs
  Done
```

That address works for anyone, anywhere. The screen also has buttons for each
service's dashboard and, when it can work one out, a marketing readiness
score with the top things to do next.

Payments start in **test mode**: try a purchase with the card
`4242 4242 4242 4242`, any future date and any 3 digits. No real money moves.

---

## Next time

Changed your code? Run `vibe-deploy` and choose **🚀 Deploy this app** again.
Your latest changes are published; everything already set up is reused and
your data is kept. A new app works the same way, in its own folder -
your accounts are already connected.

## Going further

| Want to | Do this |
| --- | --- |
| Check whether people can find and use your app | Menu → **📈 Marketing readiness**, or `vibe-deploy marketing-check` ([MARKETING_READINESS.md](MARKETING_READINESS.md)) |
| See ids, setting names and full logs | `vibe-deploy mode advanced` (`vibe-deploy mode beginner` switches back) |
| Get a plain-English answer | Menu → **❓ Help**, or `vibe-deploy help stripe`, `vibe-deploy help "api key"` |
