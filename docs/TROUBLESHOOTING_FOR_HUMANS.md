# Troubleshooting for Humans

Find what you're seeing below. Each answer is a short recovery flow - no
technical knowledge needed. (Looking for a specific error message instead?
See [TROUBLESHOOTING.md](TROUBLESHOOTING.md).)

**First, the one thing that fixes most problems:** run `vibe-deploy` again and
choose **🚀 Deploy this app**. It's always safe - anything that already worked
is reused, never created twice, and your data is never deleted without you
typing a confirmation.

---

## "My app won't deploy"

1. Read the message under **⚠️ Deployment stopped**. It says which step failed
   and why, in plain English.
2. Choose **🔄 Fix the problem and retry**. If a login expired, Vibe Deploy
   walks you through reconnecting first.
3. Still failing? Choose **🔍 Show me what went wrong**, copy everything it
   shows, and paste it into your AI coding assistant with *"fix this so my app
   builds"*.

If the message says **"Your app didn't build"**, the problem is in the code,
not the deployment. Run this in your app's folder to see the same error on
your computer:

```bash
npm run build
```

Fix it (or ask your AI assistant to), then deploy again.

---

## "My Stripe payment doesn't work"

1. **Are you using a real card?** Vibe Deploy sets Stripe up in *test mode*,
   which only accepts test cards. Use `4242 4242 4242 4242`, any future date,
   any 3 digits.
2. **Deployed before connecting Stripe?** Run `vibe-deploy`, choose
   **🔧 Set up my accounts**, connect Stripe, then deploy again.
3. **Payment goes through but your app doesn't notice** (e.g. the order stays
   "pending")? That's the payment notification (webhook). Deploy again -
   Vibe Deploy checks it and repairs it if needed.
4. **Ready for real money?** Run `vibe-deploy mode advanced`, then
   `vibe-deploy` → **🔐 Manage credentials → Reconnect a service → Stripe**
   and tick *Live* (it asks for your live keys). Then choose
   **⚙️ Configure this project → ⚙️ Advanced settings** and set Stripe to
   *Live*. Deploy again.

---

## "My database isn't connecting"

1. Run `vibe-deploy` → **📊 Show deployment status**. If Neon shows
   *"not connected on this computer"*, choose **🔐 Manage credentials** and
   reconnect it.
2. Deploy again. Vibe Deploy fetches a fresh database address every time, so
   a changed password or moved database is picked up automatically.
3. **Works online but not on your computer?** Your local copy needs the
   settings too:

   ```bash
   vibe-deploy env pull
   ```

   This writes them to `.env.local`, which is never uploaded.

---

## "My uploaded images aren't showing"

1. Check that uploads actually reached storage: open the success screen's
   **📁 Open Cloudflare** link and look in the bucket named after your app.
2. Files are **private by default** - your app has to create a temporary link
   to show them. If your AI assistant wrote code that uses a plain public URL,
   ask it: *"show R2 images using signed URLs from `vibe-deploy/storage`"*.
3. If you want files to be public (e.g. a public gallery), choose
   **⚙️ Configure this project → ⚙️ Advanced settings** and set
   *Public access* to *Public*, then deploy again.

---

## "My email isn't being sent"

1. **Only arriving at your own address?** That's expected at first. Resend's
   free test sender (`onboarding@resend.dev`) only delivers to the email you
   signed up with. To email anyone, add your own domain at
   [resend.com/domains](https://resend.com/domains) and deploy again.
   Set `email.resend.domain` in `vibe.config.ts` and Vibe Deploy adds it to
   Resend for you and prints the DNS records to add.
2. **Check spam.** New senders often land there until the domain is verified.
3. **Nothing at all?** Run `vibe-deploy credentials` → **Test all
   connections**. If Resend fails, reconnect it.

---

## "Google can't find my site"

1. Run `vibe-deploy seo-check`. The most common cause is a `robots.txt` that
   says `Disallow: /` - the check flags it.
2. No sitemap? `vibe-deploy seo-check --fix` creates one.
3. New sites take days to weeks to appear. Adding the site in
   [Google Search Console](https://search.google.com/search-console) and
   submitting the sitemap speeds it up.

---

## "My analytics shows no visitors"

1. Run `vibe-deploy analytics-check --verify`. It looks at your live page for
   the ids you configured.
2. **Vercel Analytics:** it must be on for the project *and* the app must load
   `@vercel/analytics`. `vibe-deploy marketing-check --fix` adds it.
3. **PostHog / GA4 / Clarity:** Vibe Deploy gives your app the id, but your
   code must load the provider's script. Ad blockers also hide some visits.

---

## "I changed my code but the website didn't update"

1. Changes only go live when you deploy. Run `vibe-deploy` and choose
   **🚀 Deploy this app** - it saves your latest changes and publishes them.
2. Hard-refresh the page: **Ctrl+Shift+R** (Windows) or **Cmd+Shift+R** (Mac).
   Browsers like to show an old copy.
3. Check **📊 Show deployment status** - *Last deployed* should say
   "just now". If the last deployment did not finish, it says so there.

---

## "I don't know what API key I need"

You never need to know in advance. When a key is needed, Vibe Deploy tells
you exactly which one, opens the page where you create it, and lists what to
click. To see what your app needs before you start:

```bash
vibe-deploy explain
```

Or ask directly:

```bash
vibe-deploy help "api key"
vibe-deploy help stripe
```

---

## "I accidentally closed the setup wizard"

Nothing is lost. Every account you finished connecting is saved. Run:

```bash
vibe-deploy
```

and choose **🔧 Set up my accounts**. The checklist shows what's done
(✓) and what's left (○), and picks up where you stopped.

If you closed it in the middle of a deploy, just deploy again - everything
already created is reused.

---

## "I want to change my Stripe account"

1. Run `vibe-deploy credentials` (or choose **🔐 Manage credentials**).
2. Choose **Reconnect a service → Stripe** and connect the other account.
3. Deploy again. Vibe Deploy creates your products and payment notification
   in the new account.

Customers and payments in the old account stay there - Stripe accounts are
separate.

---

## "I want to deploy from another computer"

1. Install Vibe Deploy on the new computer (see
   [FIRST_DEPLOYMENT.md](FIRST_DEPLOYMENT.md), Step 1).
2. Get your code onto it - if you used GitHub, clone your repository.
3. Run `vibe-deploy`. Your keys never leave the computer they were entered
   on, so the new one asks you to connect your accounts once.
4. Deploy. Vibe Deploy finds your existing website, database and storage by
   name and reuses them - nothing is duplicated and no data is touched.

(Stripe issues a new payment-notification secret for the new computer. That's
handled automatically.)

---

## "It says it can't find an app in this folder"

You're in the wrong folder. Your app's folder is the one containing
`package.json`. Change into it and run `vibe-deploy` again. In VS Code or
Cursor, *Terminal → New Terminal* opens a terminal in the right place.

---

## "It says Git is not installed"

Choose **🌐 Open the Git download page**, install it with the default
options, then **close and reopen your terminal** and run `vibe-deploy` again.

---

## "It wants me to type DELETE PRODUCTION DATA"

Stop and read. Your latest code change would **delete information** from your
live database - for example, removing a column deletes everything stored in
it. Vibe Deploy won't do that without your explicit say-so.

- Didn't mean to? Press **Enter** without typing anything. Nothing changes.
  Then ask your AI assistant: *"change my database schema so no existing
  columns or tables are removed"*.
- Meant to (e.g. removing test data)? Type the phrase exactly.

---

## "I want to see what's really going on"

```bash
vibe-deploy mode advanced
```

Advanced Mode shows resource IDs, setting names, what detection found, and
the full logs. The last deploy's full log is always saved at
`.vibe-deploy/last-deploy.log` in your app's folder, and you can view it from
the success or recovery screen (**📜 View detailed logs**).
`vibe-deploy mode beginner` switches back.

---

## Still stuck?

```bash
vibe-deploy doctor
```

checks everything on your computer and every connection, and says what to fix.
