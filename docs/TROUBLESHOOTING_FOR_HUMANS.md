# Troubleshooting for Humans

Find what you're seeing below. For a specific error message, see
[TROUBLESHOOTING.md](TROUBLESHOOTING.md).

**The fix for most problems:** run `vibe-deploy` and choose
**🚀 Deploy this app** again. It's always safe: anything that already worked
is reused, nothing is created twice, and your data is never deleted unless you
type a confirmation.

---

## "My app won't deploy"

1. Read the message under **⚠️ Deployment stopped** - it says which step
   failed and why.
2. Choose **🔄 Fix the problem and retry**. If a login expired, the button
   says **🔄 Reconnect … and retry** and walks you through it.
3. Still failing? Choose **🔍 Show me what went wrong**, copy what it shows,
   and paste it into your AI coding assistant with *"fix this so my app
   builds"*.

If the message says **"Your app didn't build."**, the problem is in your
code, not the deployment. Run `npm run build` in your app's folder to see the
same error, fix it (or ask your AI assistant to), then deploy again.

If it says **"The Vercel deploy is taking longer than expected."** (or
Render), your internet is fine: Vibe Deploy stopped waiting, but the build may
still finish. Open the dashboard it offers to check, and deploy again only if
it failed.

## "My site broke after a deploy"

Run `vibe-deploy rollback`. It shows which earlier version goes live again
(when it was deployed, and its commit message), asks first, then switches your
website (and backend) back in seconds, without rebuilding. Add `--dry-run` to
only look. If the check right after a deploy fails, the success screen also
offers **⏪ Go back to the previous version**.

- Your database is **not** changed. If the problem came with a database
  update, the plan says so: see the next section.
- Fix the problem (your AI assistant can help), then `vibe-deploy deploy` goes
  forward again. `vibe-deploy status` shows that you rolled back until then.
- On Vercel's free plan you can only go back one version at a time.

## "My Stripe payment doesn't work"

1. **Using a real card?** Stripe starts in *test mode*, which only accepts
   test cards: `4242 4242 4242 4242`, any future date, any 3 digits.
2. **Deployed before connecting Stripe?** Run `vibe-deploy` →
   **🔧 Set up my accounts**, connect Stripe, deploy again.
3. **Payment goes through but your app doesn't notice** (an order stays
   "pending")? That's the payment notification (webhook). Deploy again -
   Vibe Deploy checks it and recreates or updates it if needed.
4. **Ready for real money?** Run `vibe-deploy mode advanced`, then
   **🔐 Manage credentials → Reconnect a service → Stripe** and tick *Live*
   (it asks for your live keys). Then **⚙️ Configure this project →
   ⚙️ Advanced settings** and set the Stripe environment to *Live*. Deploy
   again.

## "My database isn't connecting"

1. `vibe-deploy` → **📊 Show deployment status**. If Neon shows *"not
   connected on this computer"*, choose **🔐 Manage credentials →
   Configure Neon**.
2. Deploy again. Vibe Deploy fetches the database address on every deploy, so
   a changed password is picked up automatically.
3. **Works online but not on your computer?** Run `vibe-deploy env pull`. It
   writes the settings to `.env.local`, which is never uploaded.
4. **Preview site or your computer shows old or different data?** That's on
   purpose: they use a separate copy of the database (a Neon branch called
   *preview*), copied from your live data when a deploy first created it. Changes
   there never touch your live site. To get a fresh copy, delete the
   *preview* branch in the Neon console and deploy again.

## "My uploaded images aren't showing"

1. Check the files reached storage: on the success screen choose
   **📁 Open Cloudflare** and look in the bucket named after your app.
2. Files are **private by default** - your app must create a temporary
   (signed) link to show them. Ask your AI assistant: *"show R2 images using
   signed URLs from `vibe-deploy/storage`"*.
3. Want files public (e.g. a gallery)? **⚙️ Configure this project →
   ⚙️ Advanced settings**, set *Public access* to *Public*, and deploy.
   Turning on the public address automatically needs a Cloudflare API token,
   which is asked for only in Advanced Mode (`vibe-deploy mode advanced`, then
   reconnect Cloudflare R2). Without it, the deploy prints the manual step.

## "My email isn't being sent"

1. **Only arriving at your own address?** Expected at first: Resend's test
   sender (`onboarding@resend.dev`) only delivers to the address you signed up
   with. To email anyone, set `email.resend.domain` in `vibe.config.ts` and
   deploy - Vibe Deploy adds the domain to Resend and prints the DNS records
   to add. See [EMAIL_AND_ENGAGEMENT.md](EMAIL_AND_ENGAGEMENT.md).
2. **Check spam.** New senders often land there until the domain is verified.
3. **Nothing at all?** `vibe-deploy credentials` → **Test all connections**.
   If Resend fails, choose **Reconnect a service → Resend**.

## "Google can't find my site"

1. Run `vibe-deploy marketing-check --only seo`. The most common cause is a
   `robots.txt` that says `Disallow: /`.
2. No sitemap? `vibe-deploy marketing-check --only seo --fix` creates one.
3. New sites take days to weeks to appear. Adding the site to
   [Google Search Console](https://search.google.com/search-console) and
   submitting the sitemap speeds it up. See [SEO_SETUP.md](SEO_SETUP.md).

## "My analytics shows no visitors"

1. Run `vibe-deploy analytics-check --verify`. It checks your live page for
   the ids you configured.
2. **Vercel Analytics** counts visits only if your app loads
   `@vercel/analytics`. `vibe-deploy marketing-check --fix` adds it.
3. **PostHog / GA4 / Clarity:** Vibe Deploy gives your app the id; your code
   must load the provider's script (`analytics-check` links each provider's
   instructions). Ad blockers also hide some visits. See
   [ANALYTICS_SETUP.md](ANALYTICS_SETUP.md).
4. **PostHog project in the EU?** Its address must be the EU one
   (`https://eu.i.posthog.com`), or the visits go to the wrong place.

## "I changed my code but the website didn't update"

1. Changes go live only when you deploy: `vibe-deploy` →
   **🚀 Deploy this app**. It saves your latest changes and publishes them.
2. Hard-refresh the page: **Ctrl+Shift+R** (Windows) or **Cmd+Shift+R** (Mac).
3. **📊 Show deployment status** shows *Last deployed*, and says so if the
   last deployment did not finish.
4. **Working on another Git branch?** The live site is built from your main
   branch, so deploying from another one asks first. Merge your changes into
   the main branch, then deploy.

## "I don't know what API key I need"

You don't need to know in advance. When a key is needed, Vibe Deploy says
which one, opens the page where you create it, and lists what to click. To
see what your app needs first, run `vibe-deploy explain`, or ask:
`vibe-deploy help "api key"`, `vibe-deploy help stripe`.

## "I accidentally closed the setup wizard"

Nothing is lost - every account you finished connecting is saved. Run
`vibe-deploy` → **🔧 Set up my accounts**: the checklist shows what's done (✓)
and what's left (○). If you closed it mid-deploy, just deploy again.

## "I want to change my Stripe account"

1. `vibe-deploy credentials` (or **🔐 Manage credentials**) →
   **Reconnect a service → Stripe**, and connect the other account.
2. Deploy again. Vibe Deploy creates your products and payment notification
   in the new account. Customers and payments stay in the old account.

## "I want to deploy from another computer"

1. Install Vibe Deploy there ([FIRST_DEPLOYMENT.md](FIRST_DEPLOYMENT.md),
   Step 1) and get your code onto it (if you used GitHub, clone the
   repository).
2. Run `vibe-deploy`. Keys never leave the computer they were entered on, so
   connect your accounts once.
3. Deploy. Your existing website, database and storage are found by name and
   reused - nothing is duplicated and no data is touched. A new Stripe
   payment-notification secret is set up automatically. This repeats each
   time you switch computers (only the computer that made the secret has
   it), which is harmless but asks again - deploy from one computer if you can.

## "It says it can't find an app in this folder"

You're in the wrong folder. Change into the one containing your app's
`package.json` and run `vibe-deploy` again. In VS Code or Cursor,
*Terminal → New Terminal* opens a terminal in the project folder.

## "It says Git is not installed"

Choose **🌐 Open the Git download page**, install with the default options,
then **close and reopen your terminal** and run `vibe-deploy` again.

## "It wants me to type DELETE PRODUCTION DATA"

Stop and read. Your latest code change would **delete information** from
your live database - removing a column deletes everything stored in it.

- Didn't mean to? Press **Enter** without typing anything; nothing changes.
  Then ask your AI assistant: *"change my database schema so no existing
  columns or tables are removed"*.
- Meant to (e.g. removing test data)? Type the phrase exactly.

## "A database update broke my data - how do I get it back?"

Before every database update, Vibe Deploy saves a copy in Neon: a branch
named like `vibe-backup-20261210-071530` (the date and time in UTC). The deploy
printed its name, starting with *Backup saved*; it is also in
`.vibe-deploy/last-deploy.log`. By default the newest two copies are kept.

1. **Live site:** run `vibe-deploy rollback --database`. It puts back the
   newest copy and the website version from before, after you type
   `RESTORE PRODUCTION DATABASE`. Anything saved since that copy (new
   sign-ups, orders) disappears from the live site but is not deleted: Neon
   keeps it in a branch ending in `-replaced-…`.
2. **If that is not possible** (no copy recorded on this computer, or the
   preview database): run the `npx neonctl branches restore …` command the
   deploy printed after *To undo them*. It signs you in to Neon in your
   browser, then copies the backup back, keeping the replaced data as a branch
   ending in `-replaced-…`. Within your Neon plan's history window (6 hours on
   Free) you can instead use the [Neon console](https://console.neon.tech):
   the `main` branch → **Backup & Restore** → **Restore from history**, at the
   time in the backup's name (converted from UTC to your time).
3. **Before you deploy again**, ask your AI assistant to fix or remove the
   database change that broke things - otherwise the same update runs again
   (after `rollback --database`, Vibe Deploy checks it again first).

## "I want to see what's really going on"

`vibe-deploy mode advanced` shows resource ids, setting names, what detection
found, and full logs (`vibe-deploy mode beginner` switches back). The last
deploy's log is always saved at `.vibe-deploy/last-deploy.log` in your app's
folder; open it from the success screen (**📜 View detailed logs**) or, after
a failure, **🔍 Show me what went wrong**.

## Still stuck?

`vibe-deploy doctor` checks the tools on your computer and every connection,
and says what to fix.
