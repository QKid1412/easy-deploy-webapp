/**
 * Plain-English knowledge base.
 *
 * Every technical concept the CLI can mention has an entry here, written for
 * someone who has never deployed anything. The wizards, `vibe-deploy help`
 * and the friendly error messages all read from this one place, so the
 * explanations stay consistent.
 *
 * Rules for the copy:
 *  - say what it DOES for the user's app before saying what it IS;
 *  - one or two sentences, no acronyms without an explanation;
 *  - never tell a beginner to edit a file or set an environment variable.
 */
import type { ProviderId } from '../credentials/types.js';

/** What a service does for the app, independent of which company provides it. */
export type Capability = 'hosting' | 'backend' | 'code' | 'database' | 'payments' | 'storage' | 'email';

export interface CapabilityGuide {
  id: Capability;
  emoji: string;
  /** Friendly name, e.g. "File storage". */
  name: string;
  /** One line: why an app needs it. */
  why: string;
  /** Examples a beginner will recognise. */
  examples?: string[];
  /** The provider Vibe Deploy uses for it. */
  provider: ProviderId;
}

export const CAPABILITIES: Record<Capability, CapabilityGuide> = {
  hosting: {
    id: 'hosting',
    emoji: '🌐',
    name: 'Hosting',
    why: 'Puts your website on the internet so anyone can open it.',
    provider: 'vercel',
  },
  backend: {
    id: 'backend',
    emoji: '🧩',
    name: 'Backend service',
    why: 'Runs the part of your app that works behind the scenes: an API, background jobs, or a whole app in one container.',
    examples: ['a Python or Node API', 'a chat server', 'an app packaged with Docker'],
    provider: 'render',
  },
  code: {
    id: 'code',
    emoji: '💾',
    name: 'Code backup',
    why: 'Keeps a safe copy of your code online, and lets your website update when your code changes.',
    provider: 'github',
  },
  database: {
    id: 'database',
    emoji: '🗄️',
    name: 'Database',
    why: 'Stores your users, orders, settings and other data.',
    examples: ['user accounts', 'orders', 'posts', 'settings'],
    provider: 'neon',
  },
  payments: {
    id: 'payments',
    emoji: '💳',
    name: 'Payments',
    why: 'Lets your app take card payments and subscriptions securely.',
    examples: ['one-time purchases', 'monthly subscriptions', 'checkout pages'],
    provider: 'stripe',
  },
  storage: {
    id: 'storage',
    emoji: '📁',
    name: 'File storage',
    why: 'Stores uploaded images, videos and documents without filling up your database.',
    examples: ['images', 'videos', 'PDFs', 'other files'],
    provider: 'cloudflare-r2',
  },
  email: {
    id: 'email',
    emoji: '📧',
    name: 'Email',
    why: 'Sends emails from your app.',
    examples: ['signup emails', 'password reset', 'receipts', 'notifications'],
    provider: 'resend',
  },
};

export interface ProviderGuide {
  id: ProviderId;
  capability: Capability;
  emoji: string;
  /** Company / product name. */
  name: string;
  /** Beginner-facing role, e.g. "where your website will be hosted". */
  role: string;
  /** "What's Neon?" - one or two sentences. */
  whatIsIt: string;
  /** Why Vibe Deploy needs to connect to it. */
  whyConnect: string;
  signupUrl: string;
  /** Page where the credential is created. */
  keyUrl: string;
  /** Page the success screen opens. */
  dashboardUrl: string;
  /** What the credential is called by the provider. */
  credentialName: string;
  /** Click-by-click instructions for creating the credential. */
  keySteps: string[];
  /** Permissions / scopes the credential needs. */
  permissions: string;
  /** Whether a free plan is enough to get started. */
  freeTier: string;
  /** What Vibe Deploy does with it, shown as "I'll automatically: ...". */
  automates: string[];
}

export const PROVIDER_GUIDES: Record<ProviderId, ProviderGuide> = {
  github: {
    id: 'github',
    capability: 'code',
    emoji: '🐙',
    name: 'GitHub',
    role: 'where a safe copy of your code is kept',
    whatIsIt:
      'GitHub stores your code online. Vercel watches it, so your website updates whenever your code changes.',
    whyConnect: 'Vibe Deploy creates a private repository for your app and uploads your code to it.',
    signupUrl: 'https://github.com/signup',
    keyUrl: 'https://github.com/settings/tokens/new?scopes=repo,workflow&description=vibe-deploy',
    dashboardUrl: 'https://github.com',
    credentialName: 'personal access token',
    keySteps: [
      'Sign in to GitHub (the page opens on the right screen).',
      'The "repo" and "workflow" boxes are already ticked for you.',
      'Scroll down and click "Generate token".',
      'Copy the token that starts with "ghp_".',
    ],
    permissions: 'repo (create and update your repositories) and workflow',
    freeTier: 'Free for public and private repositories.',
    automates: ['create a private repository', 'upload your code', 'connect it to Vercel'],
  },
  vercel: {
    id: 'vercel',
    capability: 'hosting',
    emoji: '☁️',
    name: 'Vercel',
    role: 'where your website will be hosted',
    whatIsIt:
      'Vercel runs your website on fast servers around the world and gives it a web address like my-app.vercel.app.',
    whyConnect: 'Vibe Deploy creates the Vercel project, adds your app settings and starts each deployment.',
    signupUrl: 'https://vercel.com/signup',
    keyUrl: 'https://vercel.com/account/tokens',
    dashboardUrl: 'https://vercel.com/dashboard',
    credentialName: 'access token',
    keySteps: [
      'Sign in to Vercel.',
      'Click "Create Token".',
      'Name it "vibe-deploy", choose your account as the scope, and pick "No expiration".',
      'Click "Create" and copy the token.',
    ],
    permissions: 'Full access to your personal account (or the team you pick)',
    freeTier: 'The free Hobby plan is enough for personal projects.',
    automates: ['create the website project', 'add your app settings', 'build and publish your app'],
  },
  render: {
    id: 'render',
    capability: 'backend',
    emoji: '🧩',
    name: 'Render',
    role: 'where your backend service will run',
    whatIsIt:
      'Render keeps a server running for the part of your app that is not just web pages - an API, a chat server, or a whole app packaged with Docker - and gives it a web address like my-app-api.onrender.com.',
    whyConnect: 'Vibe Deploy creates the service from your GitHub code, adds its settings, starts each release and checks that it answers.',
    signupUrl: 'https://dashboard.render.com/register',
    keyUrl: 'https://dashboard.render.com/u/settings#api-keys',
    dashboardUrl: 'https://dashboard.render.com',
    credentialName: 'API key',
    keySteps: [
      'Sign in to Render.',
      'In Account Settings, open "API Keys" and click "Create API Key".',
      'Name it "vibe-deploy" and copy the key that starts with "rnd_".',
      'Also connect GitHub once: Account Settings -> Git Providers -> GitHub, and give Render access to your repository.',
    ],
    permissions: 'Full access to the workspace you pick',
    freeTier: 'A free plan exists, but it sleeps when idle and has no persistent disk; the Starter plan suits a real service.',
    automates: ['create the backend service', 'add its settings', 'release it and check it answers'],
  },
  neon: {
    id: 'neon',
    capability: 'database',
    emoji: '🗄️',
    name: 'Neon',
    role: 'where your app stores its data',
    whatIsIt:
      'Neon is a PostgreSQL database that lives in the cloud. You never have to install or manage a database server.',
    whyConnect:
      'Vibe Deploy creates the database for you and connects it to your website - no connection string or password needed.',
    signupUrl: 'https://console.neon.tech/signup',
    keyUrl: 'https://console.neon.tech/app/settings/api-keys',
    dashboardUrl: 'https://console.neon.tech',
    credentialName: 'API key',
    keySteps: [
      'Sign in to Neon.',
      'Click "Create new API key" (Account settings → API keys).',
      'Name it "vibe-deploy" and click "Create".',
      'Copy the key - Neon only shows it once.',
    ],
    permissions: 'A personal API key (it can create and manage your databases)',
    freeTier: 'The free plan includes a database that is plenty for getting started.',
    automates: [
      'create the database',
      'connect it to Vercel',
      'generate the database address your app uses',
      'work with your Drizzle or Prisma setup',
      'run safe database updates',
    ],
  },
  stripe: {
    id: 'stripe',
    capability: 'payments',
    emoji: '💳',
    name: 'Stripe',
    role: 'how your app accepts payments',
    whatIsIt:
      'Stripe securely handles card payments and subscriptions, so card numbers never touch your app.',
    whyConnect:
      'Vibe Deploy connects your account, creates your products and prices, and sets up payment notifications (webhooks) for you.',
    signupUrl: 'https://dashboard.stripe.com/register',
    keyUrl: 'https://dashboard.stripe.com/test/apikeys',
    dashboardUrl: 'https://dashboard.stripe.com',
    credentialName: 'secret key',
    keySteps: [
      'Sign in to Stripe. Make sure "Test mode" is switched on (top right).',
      'Under "Standard keys", click "Reveal test key" next to Secret key.',
      'Copy the key that starts with "sk_test_".',
      'Also copy the Publishable key (starts with "pk_test_") when asked.',
    ],
    permissions: 'A standard secret key. Test mode keys never charge real money.',
    freeTier: 'No monthly fee - Stripe only charges a small fee per real payment.',
    automates: [
      'connect your Stripe account',
      'create products and prices (never duplicates)',
      'create the payment notification webhook',
      'add the keys to your website settings',
    ],
  },
  'cloudflare-r2': {
    id: 'cloudflare-r2',
    capability: 'storage',
    emoji: '📁',
    name: 'Cloudflare R2',
    role: 'where uploaded files are stored',
    whatIsIt:
      'Cloudflare R2 stores files like images and videos cheaply, and never charges you when people download them.',
    whyConnect: 'Vibe Deploy creates a private storage bucket for your app and connects it automatically.',
    signupUrl: 'https://dash.cloudflare.com/sign-up',
    keyUrl: 'https://dash.cloudflare.com/?to=/:account/r2/api-tokens',
    dashboardUrl: 'https://dash.cloudflare.com/?to=/:account/r2',
    credentialName: 'API token',
    keySteps: [
      'Sign in to Cloudflare. If asked, enable R2 (it has a free allowance).',
      'Copy your Account ID - it is shown on the right of the R2 page.',
      'Click "Create API token" and choose "Admin Read & Write".',
      'Click "Create", then copy the Access Key ID and the Secret Access Key.',
    ],
    permissions: 'Admin Read & Write (so Vibe Deploy can create the storage bucket)',
    freeTier: 'Includes 10 GB of free storage every month.',
    automates: ['create a private storage bucket', 'connect it to your website', 'keep the keys secret'],
  },
  resend: {
    id: 'resend',
    capability: 'email',
    emoji: '📧',
    name: 'Resend',
    role: 'how your app sends email',
    whatIsIt: 'Resend delivers the emails your app sends, and makes sure they land in the inbox, not spam.',
    whyConnect: 'Vibe Deploy connects your account and gives your website permission to send email.',
    signupUrl: 'https://resend.com/signup',
    keyUrl: 'https://resend.com/api-keys',
    dashboardUrl: 'https://resend.com/emails',
    credentialName: 'API key',
    keySteps: [
      'Sign in to Resend.',
      'Click "Create API Key", name it "vibe-deploy" and choose "Full access".',
      'Click "Add" and copy the key that starts with "re_".',
    ],
    permissions: 'Full access (so it can check your sending domain)',
    freeTier: 'The free plan sends up to 3,000 emails a month.',
    automates: ['connect your email account', 'add the email settings to your website'],
  },
};

/** Short explanations for everything else a user might ask about. */
export interface ConceptGuide {
  id: string;
  title: string;
  /** Plain-English answer. */
  answer: string;
  /** Other names people search for. */
  aliases?: string[];
}

export const CONCEPTS: ConceptGuide[] = [
  {
    id: 'deploy',
    title: 'What does "deploy" mean?',
    answer:
      'Deploying means putting your app on the internet. Vibe Deploy copies your code to a server, sets it up, and gives you a web address anyone can open.',
    aliases: ['deployment', 'publish', 'go live'],
  },
  {
    id: 'api-key',
    title: 'What is an API key?',
    answer:
      'An API key is like a password that lets Vibe Deploy set things up in your account for you. It is stored securely on this computer and never put in your project.',
    aliases: ['token', 'secret key', 'access token', 'credentials'],
  },
  {
    id: 'environment-variables',
    title: 'What are environment variables?',
    answer:
      'They are the private settings your app needs to run - like the address of its database. Vibe Deploy creates them and gives them to your website automatically, so you never have to handle them.',
    aliases: ['env', '.env', 'env vars', 'app settings'],
  },
  {
    id: 'migrations',
    title: 'What is a database migration?',
    answer:
      'When you change the shape of your data (for example, adding a "phone number" field), the live database has to be updated to match. Vibe Deploy does this for you, and stops to ask first if an update would delete any data.',
    aliases: ['migration', 'schema', 'drizzle', 'prisma'],
  },
  {
    id: 'rollback',
    title: 'My site broke after a deploy - how do I go back?',
    answer:
      'Run `vibe-deploy rollback`. It shows which earlier version of your website (and backend) goes live again, asks first, and switches back in seconds without rebuilding. Your database stays as it is; if a database update caused the problem, `vibe-deploy rollback --database` also puts back the copy saved right before that update, after you type a confirmation (newer data is kept aside in Neon, not deleted). When the problem is fixed, `vibe-deploy deploy` goes forward again.',
    aliases: ['roll back', 'undo', 'go back', 'previous version', 'revert', 'restore'],
  },
  {
    id: 'webhooks',
    title: 'What is a webhook?',
    answer:
      'A webhook is how Stripe tells your app "a payment just happened". Vibe Deploy creates it and connects it to your website, so you never set one up by hand.',
    aliases: ['webhook', 'stripe webhook'],
  },
  {
    id: 'production-preview',
    title: 'Production vs preview?',
    answer:
      'Production is the real website your users see. A preview is a private test copy you can check before going live. Vibe Deploy deploys to production unless you ask for a preview.',
    aliases: ['production', 'preview', 'staging'],
  },
  {
    id: 'test-mode',
    title: 'What is Stripe test mode?',
    answer:
      'Test mode lets you try payments with fake cards (like 4242 4242 4242 4242) without charging anyone. Vibe Deploy starts in test mode; switch to live mode in Advanced settings when you are ready for real money.',
    aliases: ['test mode', 'live mode', 'stripe live'],
  },
  {
    id: 'ci',
    title: 'Can GitHub deploy for me on every push?',
    answer:
      'Yes: run `vibe-deploy ci` once. It adds a small workflow file to your project and stores your keys as an encrypted GitHub secret, so every push to your main branch is deployed by GitHub Actions instead of your computer. After you change a key on your computer, run `vibe-deploy ci --refresh`.',
    aliases: ['github actions', 'continuous deployment', 'auto deploy', 'auto-deploy', 'workflow', 'ci/cd'],
  },
  {
    id: 'git',
    title: 'What is Git?',
    answer:
      'Git keeps a history of your code, like save points in a game. Vibe Deploy can set it up and create the save points for you.',
    aliases: ['git', 'commit', 'repository', 'repo'],
  },
  {
    id: 'security',
    title: 'Where are my keys stored?',
    answer:
      "Your keys are kept in your computer's secure password store (Keychain on Mac, Credential Manager on Windows). They are never written into your project, so they can't be uploaded by accident.",
    aliases: ['keychain', 'safe', 'secure', 'privacy'],
  },
  {
    id: 'cost',
    title: 'Does this cost money?',
    answer:
      'Vibe Deploy itself is free. Every service it uses has a free plan that is enough to launch a new app; you only pay if your app grows beyond it.',
    aliases: ['price', 'free', 'pricing', 'money'],
  },
  {
    id: 'modes',
    title: 'Beginner Mode vs Advanced Mode?',
    answer:
      'Beginner Mode (the default) hides technical details like keys, IDs and raw logs. Advanced Mode shows everything. Switch any time with `vibe-deploy mode advanced` or from the main menu.',
    aliases: ['advanced', 'beginner', 'mode'],
  },
];

export function capabilityFor(id: ProviderId): CapabilityGuide {
  return CAPABILITIES[PROVIDER_GUIDES[id].capability];
}

/** Finds a guide for a free-text topic: a provider, capability or concept. */
export function findTopic(
  query: string,
):
  | { kind: 'provider'; guide: ProviderGuide }
  | { kind: 'capability'; guide: CapabilityGuide }
  | { kind: 'concept'; guide: ConceptGuide }
  | null {
  const needle = query.trim().toLowerCase().replace(/^what('s| is)\s+/, '').replace(/\?$/, '');
  if (!needle) return null;

  for (const guide of Object.values(PROVIDER_GUIDES)) {
    if (guide.id === needle || guide.name.toLowerCase() === needle || needle === guide.id.replace('cloudflare-', '')) {
      return { kind: 'provider', guide };
    }
  }
  for (const guide of Object.values(CAPABILITIES)) {
    if (guide.id === needle || guide.name.toLowerCase() === needle) return { kind: 'capability', guide };
  }
  for (const guide of CONCEPTS) {
    // "api key" should find the "api-key" concept.
    if (guide.id === needle.replace(/\s+/g, '-') || guide.aliases?.some((alias) => alias.toLowerCase() === needle)) {
      return { kind: 'concept', guide };
    }
  }
  // Loose match as a last resort ("cloudflare", "postgres", "stripe keys").
  for (const guide of Object.values(PROVIDER_GUIDES)) {
    if (needle.includes(guide.name.toLowerCase().split(' ')[0])) return { kind: 'provider', guide };
  }
  if (/postgres|sql/.test(needle)) return { kind: 'provider', guide: PROVIDER_GUIDES.neon };
  if (/upload|file|image|s3|bucket/.test(needle)) return { kind: 'capability', guide: CAPABILITIES.storage };
  for (const guide of CONCEPTS) {
    if (guide.aliases?.some((alias) => needle.includes(alias.toLowerCase()))) return { kind: 'concept', guide };
  }
  return null;
}
