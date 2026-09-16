/**
 * `vibe-deploy services` - what the toolkit supports, what this machine has
 * configured, and what the current project uses.
 */
import { logger, colors } from '../../core/logger.js';
import { loadConfig } from '../../config/load.js';
import { listConfiguredProviders } from '../../credentials/manager.js';
import { allProviders, enabledProviders } from '../../providers/registry.js';

export interface ServicesOptions {
  cwd: string;
  json?: boolean;
}

const CATEGORY_LABELS: Record<string, string> = {
  scm: 'Source control',
  hosting: 'Hosting',
  database: 'Database',
  payments: 'Payments',
  storage: 'Storage',
  email: 'Email',
};

export async function servicesCommand(options: ServicesOptions): Promise<number> {
  const configured = new Set(await listConfiguredProviders());
  const loaded = await loadConfig(options.cwd).catch(() => null);
  const enabled = new Set(loaded ? enabledProviders(loaded.config).map((provider) => provider.id) : []);

  const providers = allProviders().map((provider) => ({
    id: provider.id,
    title: provider.title,
    category: provider.category,
    summary: provider.summary,
    docsUrl: provider.docsUrl,
    configured: configured.has(provider.id),
    enabledInProject: enabled.has(provider.id),
  }));

  if (options.json) {
    logger.json({ project: loaded?.config.projectName ?? null, providers });
    return 0;
  }

  logger.heading('Supported Services');

  for (const provider of providers) {
    const marks = [
      provider.configured ? colors.green('✓ credentials') : colors.dim('○ credentials'),
      loaded
        ? provider.enabledInProject
          ? colors.green('✓ in project')
          : colors.dim('○ in project')
        : null,
    ]
      .filter(Boolean)
      .join(colors.dim('  '));

    logger.print('');
    logger.print(`  ${colors.bold(provider.title)} ${colors.dim(`(${CATEGORY_LABELS[provider.category] ?? provider.category})`)}`);
    logger.print(`    ${colors.dim(provider.summary)}`);
    logger.print(`    ${marks}`);
    logger.print(`    ${colors.dim(provider.docsUrl)}`);
  }

  logger.print('');
  if (!loaded) {
    logger.print(colors.dim('No vibe.config.ts in this directory - run `vibe-deploy init` to configure a project.'));
  } else {
    logger.print(colors.dim(`Project: ${loaded.config.projectName}`));
  }
  logger.print(colors.dim('Drizzle ORM is configured through services.orm and runs during deploy.'));
  logger.print('');

  return 0;
}
