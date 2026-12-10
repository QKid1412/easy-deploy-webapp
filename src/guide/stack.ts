/**
 * The Vibe Deploy Default Stack.
 *
 * One opinionated answer for every architecture question, so a beginner can
 * pick "✨ Use Vibe Deploy defaults" and end up with a stack that suits a
 * normal SaaS.
 */
import type { VibeConfig } from '../config/schema.js';
import { logger, colors } from '../core/logger.js';

export interface StackEntry {
  role: string;
  choice: string;
}

export const DEFAULT_STACK: StackEntry[] = [
  { role: 'Frontend / API', choice: 'Vercel' },
  { role: 'Database', choice: 'Neon PostgreSQL' },
  { role: 'ORM', choice: 'Drizzle' },
  { role: 'Payments', choice: 'Stripe' },
  { role: 'Files / Images / Video', choice: 'Cloudflare R2' },
  { role: 'Email', choice: 'Resend' },
];

/** Every service on - what "use the defaults" means for a normal SaaS. */
export const DEFAULT_SERVICES: VibeConfig['services'] = {
  github: true,
  database: 'neon',
  orm: 'drizzle',
  payments: 'stripe',
  storage: 'r2',
  email: 'resend',
};

export function renderDefaultStack(): void {
  logger.print('');
  logger.print(colors.bold('Vibe Deploy Default Stack'));
  logger.print('');
  for (const entry of DEFAULT_STACK) {
    logger.print(colors.dim(entry.role));
    logger.print(`  ${colors.cyan('→')} ${entry.choice}`);
  }
  logger.print('');
}

/** Human list of the services a project uses, e.g. for a summary. */
export function serviceNames(config: VibeConfig): string[] {
  const { services } = config;
  const names: string[] = [];
  if (config.deployment.provider === 'vercel') names.push('Vercel');
  if (config.backend) names.push('Render');
  if (services.github) names.push('GitHub');
  if (services.database === 'neon') names.push('Neon PostgreSQL');
  if (services.orm === 'drizzle') names.push('Drizzle');
  if (services.orm === 'prisma') names.push('Prisma');
  if (services.payments === 'stripe') names.push('Stripe');
  if (services.storage === 'r2') names.push('Cloudflare R2');
  if (services.email === 'resend') names.push('Resend');
  return names;
}
