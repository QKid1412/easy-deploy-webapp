/**
 * Choosing what the app needs, in plain questions.
 *
 * Instead of "Database: Neon / None", a beginner is asked "Does your app need
 * to save data?", and every question has "❓ I don't know — choose for me",
 * which answers from what detection found in the code.
 *
 * Nothing is provisioned here. The result is written to vibe.config.ts and
 * the deploy flow does the rest.
 */
import { basename } from 'node:path';
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { isAdvanced } from '../core/mode.js';
import { ensureGitignore, writeConfigFile } from '../config/generate.js';
import { findConfigFile, loadConfig } from '../config/load.js';
import type { StripeProduct, VibeConfig } from '../config/schema.js';
import { buildConfig } from '../cli/commands/init.js';
import { analyzeProject, type NeedId, type ProjectAnalysis } from '../detection/requirements.js';
import { slugify } from '../utils/slug.js';
import { DEFAULT_SERVICES, renderDefaultStack } from '../guide/stack.js';
import { renderAnalysis } from './explain.js';
import { blank, caution, done, say } from './shared.js';

type Answer = 'yes' | 'no' | 'idk';

interface Question {
  need: Exclude<NeedId, 'hosting' | 'auth' | 'ai'> | 'code';
  title: string;
  question: string;
  examples?: string[];
  /** Printed when the answer is yes. */
  onYes: string[];
  /** Label for the "don't know" option. */
  unsure?: string;
}

const QUESTIONS: Question[] = [
  {
    need: 'database',
    title: '🗄️ Database',
    question: 'Does your app need to save data?',
    examples: ['user accounts', 'orders', 'posts', 'settings'],
    onYes: [
      "✓ I'll create a Neon PostgreSQL database and connect it automatically.",
      '',
      '  ✓ No connection string required',
      '  ✓ No password required',
      '  ✓ No manual database setup',
    ],
  },
  {
    need: 'payments',
    title: '💳 Payments',
    question: 'Does your app accept payments?',
    onYes: [
      "✓ I'll connect Stripe.",
      '',
      "  You don't need to manually create webhook endpoints.",
      "  I'll handle that during deployment.",
    ],
  },
  {
    need: 'storage',
    title: '📁 File storage',
    question: 'Does your app let users upload files?',
    examples: ['images', 'videos', 'PDFs', 'other files'],
    unsure: 'Not sure',
    onYes: [
      "✓ I'll set up Cloudflare R2 automatically.",
      '',
      '  Your app will be able to store large files',
      '  without putting them in your database.',
    ],
  },
  {
    need: 'email',
    title: '📧 Email',
    question: 'Does your app need to send emails?',
    examples: ['signup emails', 'password reset', 'receipts', 'notifications'],
    onYes: ["✓ I'll connect Resend so your app can send email."],
  },
  {
    need: 'code',
    title: '💾 Code backup',
    question: 'Keep a safe copy of your code on GitHub?',
    onYes: ["✓ I'll create a private GitHub repository and upload your code."],
  },
];

function detectedFor(analysis: ProjectAnalysis, need: Question['need']): boolean {
  return need === 'code' ? true : analysis.needs[need].detected;
}

function currentFor(services: VibeConfig['services'], need: Question['need']): boolean {
  switch (need) {
    case 'database':
      return services.database !== 'none';
    case 'payments':
      return services.payments !== 'none';
    case 'storage':
      return services.storage !== 'none';
    case 'email':
      return services.email !== 'none';
    case 'code':
      return services.github;
  }
}

async function ask(question: Question, analysis: ProjectAnalysis, preset: boolean): Promise<boolean> {
  const detected = detectedFor(analysis, question.need);

  blank();
  say(colors.dim('━'.repeat(40)));
  say(colors.bold(question.title));
  blank();
  say(question.question);
  if (question.examples) {
    blank();
    say(colors.dim('Examples:'));
    for (const example of question.examples) say(colors.dim(`  • ${example}`));
  }
  say(colors.dim('━'.repeat(40)));

  const answer = await ui.select<Answer>({
    message: question.question,
    options: [
      { value: 'yes', label: 'Yes', hint: detected && question.need !== 'code' ? 'found in your code' : question.need === 'code' ? 'Recommended' : undefined },
      { value: 'no', label: 'No' },
      { value: 'idk', label: `❓ ${question.unsure ?? "I don't know"} — choose for me` },
    ],
    initialValue: preset ? 'yes' : 'no',
    fallback: preset ? 'yes' : 'no',
  });

  let chosen = answer === 'yes';
  if (answer === 'idk') {
    chosen = detected;
    blank();
    if (question.need === 'code') {
      say("✓ I'll keep a copy on GitHub - it's free and makes updates automatic.");
    } else if (detected) {
      say(`✓ I found ${question.title.split(' ').slice(1).join(' ').toLowerCase()} code in your app, so I'll set it up.`);
    } else {
      say(`✓ I didn't find any ${question.title.split(' ').slice(1).join(' ').toLowerCase()} code, so I'll leave it off.`);
      say(colors.dim('  You can turn it on later from "⚙️ Configure this project".'));
    }
  }

  if (chosen) {
    blank();
    for (const line of question.onYes) say(line);
  }
  return chosen;
}

/** The simple question flow. Returns the service selection. */
export async function askServices(
  analysis: ProjectAnalysis,
  current: VibeConfig['services'] = analysis.services,
): Promise<VibeConfig['services']> {
  blank();
  say(`🌐 ${colors.bold('Hosting')}`);
  say("  Your website will be hosted on Vercel - that part is always set up.");

  const answers: Record<Question['need'], boolean> = {
    database: false,
    payments: false,
    storage: false,
    email: false,
    code: true,
  };
  for (const question of QUESTIONS) {
    answers[question.need] = await ask(question, analysis, currentFor(current, question.need));
  }

  const usesDrizzle = analysis.detection.signals.some((signal) => signal.id === 'drizzle' && signal.present);
  return {
    github: answers.code,
    database: answers.database ? 'neon' : 'none',
    orm: answers.database && (usesDrizzle || current.orm === 'drizzle') ? 'drizzle' : 'none',
    payments: answers.payments ? 'stripe' : 'none',
    storage: answers.storage ? 'r2' : 'none',
    email: answers.email ? 'resend' : 'none',
  };
}

/** "📈 Visitor stats" - Vercel Web Analytics, recommended (on by default). */
export async function askAnalytics(preset = true): Promise<boolean> {
  blank();
  say(colors.dim('━'.repeat(40)));
  say(colors.bold('📈 Visitor stats'));
  blank();
  say('Would you like to see how many people visit your site,');
  say('and which pages they look at?');
  blank();
  say(colors.dim('Uses Vercel Web Analytics; the stats appear in your Vercel dashboard.'));
  say(colors.dim('━'.repeat(40)));

  const answer = await ui.select<'yes' | 'no'>({
    message: 'Turn on visitor stats?',
    options: [
      { value: 'yes', label: 'Yes', hint: 'Recommended' },
      { value: 'no', label: 'No' },
    ],
    initialValue: preset ? 'yes' : 'no',
    fallback: preset ? 'yes' : 'no',
  });
  if (answer === 'yes') {
    blank();
    say("✓ I'll turn on Vercel Web Analytics and add it to your app.");
  }
  return answer === 'yes';
}

/**
 * "Your app appears to sell products" - creates the Stripe product
 * definition from three plain questions. Products are matched by a stable
 * key, so repeated deploys never create duplicates.
 */
export async function askStripeProducts(projectName: string): Promise<StripeProduct[] | null> {
  blank();
  say('Your app appears to sell products.');
  blank();
  const handle = await ui.select<'yes' | 'no'>({
    message: 'Would you like Vibe Deploy to create Stripe products automatically?',
    options: [
      { value: 'yes', label: 'Yes, handle it for me' },
      { value: 'no', label: "No, I'll manage Stripe myself" },
    ],
    initialValue: 'yes',
    fallback: 'no',
  });
  if (handle === 'no') return null;

  const name = await ui.text({
    message: 'What are you selling? (the name customers will see)',
    initialValue: `${projectName} Pro`,
    fallback: `${projectName} Pro`,
    validate: (value) => (value.trim() ? undefined : 'Please enter a name.'),
  });
  const price = await ui.text({
    message: 'How much does it cost, in US dollars? (for example 19 or 9.99)',
    initialValue: '19',
    fallback: '19',
    validate: (value) => (/^\d+(\.\d{1,2})?$/.test(value.trim()) && Number(value) > 0 ? undefined : 'Enter a price like 19 or 9.99'),
  });
  const interval = await ui.select<'month' | 'year' | 'once'>({
    message: 'How often are customers charged?',
    options: [
      { value: 'month', label: 'Every month', hint: 'subscription' },
      { value: 'year', label: 'Every year', hint: 'subscription' },
      { value: 'once', label: 'One time' },
    ],
    initialValue: 'month',
    fallback: 'month',
  });

  blank();
  done(`I'll create "${name}" for $${Number(price).toFixed(2)}${interval === 'once' ? '' : ` per ${interval}`} in Stripe test mode.`);
  say(colors.dim('  Deploying again never creates a duplicate.'));

  return [
    {
      key: slugify(name) || 'product',
      name,
      prices: [
        {
          amount: Math.round(Number(price) * 100),
          currency: 'usd',
          ...(interval === 'once' ? {} : { interval }),
        },
      ],
    },
  ];
}

export interface WriteOptions {
  /** Run the full technical wizard (region, bucket name, Stripe mode...). */
  advancedSettings?: boolean;
  current?: VibeConfig;
  products?: StripeProduct[] | null;
  /** Vercel Web Analytics; unset keeps the current setting (default on). */
  analytics?: boolean;
}

/** Builds and writes vibe.config.ts for a service selection. */
export async function saveProjectConfig(
  projectRoot: string,
  analysis: ProjectAnalysis,
  services: VibeConfig['services'],
  options: WriteOptions = {},
): Promise<VibeConfig> {
  const config = await buildConfig(projectRoot, analysis.detection, services, {
    interactive: options.advancedSettings ?? false,
    current: options.current,
    analytics: options.analytics,
  });

  if (options.products && options.products.length > 0 && config.payments) {
    config.payments.stripe.products = options.products;
    config.payments.stripe.createProducts = true;
  }

  const filePath = await writeConfigFile(projectRoot, config);
  await ensureGitignore(projectRoot);

  blank();
  done(isAdvanced() ? `Wrote ${basename(filePath)}` : 'Saved your project settings');
  if (!isAdvanced()) say(colors.dim(`  (in ${basename(filePath)} - safe to share, it contains no secrets)`));
  return config;
}

/** Customize: pick how to choose, then write the config. */
export async function customize(
  projectRoot: string,
  analysis: ProjectAnalysis,
  current?: VibeConfig,
): Promise<VibeConfig | null> {
  const how = await ui.select<'questions' | 'defaults' | 'advanced' | 'back'>({
    message: 'How would you like to choose?',
    options: [
      { value: 'questions', label: '🎯 Answer a few simple questions', hint: 'about 30 seconds' },
      { value: 'defaults', label: '✨ Use Vibe Deploy defaults', hint: 'everything a normal SaaS needs' },
      { value: 'advanced', label: '⚙️  Advanced settings', hint: 'regions, names, test/live mode...' },
      { value: 'back', label: '← Back' },
    ],
    initialValue: 'questions',
    fallback: 'questions',
  });

  if (how === 'back') return null;

  let services: VibeConfig['services'];
  if (how === 'defaults') {
    renderDefaultStack();
    // Drizzle is only managed when the project already uses it.
    services = { ...DEFAULT_SERVICES, orm: analysis.services.orm };
  } else {
    services = await askServices(analysis, current?.services ?? analysis.services);
  }

  // The technical wizard asks about analytics itself.
  const analytics =
    how === 'questions' && (current?.deployment.provider ?? analysis.detection.hosting) === 'vercel'
      ? await askAnalytics(current?.deployment.analytics ?? true)
      : undefined;

  let products: StripeProduct[] | null = null;
  const hasProducts = (current?.payments?.stripe.products.length ?? 0) > 0;
  if (services.payments === 'stripe' && analysis.sellsProducts && !hasProducts) {
    products = await askStripeProducts(analysis.detection.suggestedName);
  }

  return saveProjectConfig(projectRoot, analysis, services, {
    advancedSettings: how === 'advanced',
    current,
    products,
    analytics,
  });
}

/** "⚙️ Configure this project" from the main menu. */
export async function runConfigureFlow(projectRoot: string): Promise<number> {
  blank();
  say('🔎 Looking at your project...');
  const analysis = await analyzeProject(projectRoot);

  if (!analysis.hasApp) {
    blank();
    caution("I couldn't find an app in this folder.");
    say(colors.dim('  Open the folder that contains your package.json, then run vibe-deploy again.'));
    return 1;
  }

  const existing = (await findConfigFile(projectRoot)) ? await loadConfig(projectRoot).catch(() => null) : null;
  renderAnalysis(analysis);

  const config = await customize(projectRoot, analysis, existing?.config);
  if (!config) return 0;

  blank();
  say(`When you're ready, choose ${colors.bold('🚀 Deploy this app')}.`);
  return 0;
}
