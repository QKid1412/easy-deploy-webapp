/**
 * `vibe-deploy secrets` - the values a project needs that no provider supplies.
 *
 *   vibe-deploy secrets            list declared secrets and whether each is set
 *   vibe-deploy secrets set KEY    enter a value (hidden input, or the KEY env var)
 *   vibe-deploy secrets remove KEY
 *
 * Values go to the OS keychain, one entry per project. They are never written
 * to the project and never printed.
 */
import { requireConfig } from '../../config/load.js';
import { logger, colors } from '../../core/logger.js';
import * as ui from '../../core/ui.js';
import { listProjectSecretKeys, removeProjectSecret, setProjectSecret } from '../../credentials/project-secrets.js';
import { assertWritableStore } from '../../credentials/store.js';

export type SecretsAction = 'list' | 'set' | 'remove';

export interface SecretsOptions {
  cwd: string;
  action: SecretsAction;
  key?: string;
  json?: boolean;
}

export async function secretsCommand(options: SecretsOptions): Promise<number> {
  const { config } = await requireConfig(options.cwd);
  const declared = config.secrets;
  const stored = new Set(await listProjectSecretKeys(config.projectName));

  if (options.action === 'list') {
    const rows = declared.map((secret) => ({
      key: secret.key,
      app: secret.app,
      optional: secret.optional,
      set: stored.has(secret.key),
      description: secret.description,
    }));
    if (options.json) {
      logger.json({ project: config.projectName, secrets: rows });
      return 0;
    }
    logger.heading(`Secrets for ${config.projectName}`);
    if (rows.length === 0) logger.print('  No secrets are declared in vibe.config.ts.');
    for (const row of rows) {
      const mark = row.set ? colors.green('✓ set') : row.optional ? colors.dim('○ optional') : colors.yellow('✗ missing');
      logger.print(`  ${mark}  ${colors.bold(row.key)} ${colors.dim(`→ ${row.app}`)}${row.description ? colors.dim(`  ${row.description}`) : ''}`);
    }
    const missing = rows.filter((row) => !row.set && !row.optional);
    if (missing.length > 0) {
      logger.print('');
      logger.print(`  Set them with: ${colors.cyan(`vibe-deploy secrets set ${missing[0].key}`)}`);
    }
    return missing.length > 0 ? 1 : 0;
  }

  const key = options.key?.trim();
  if (!key) {
    logger.failure(`Name the secret: vibe-deploy secrets ${options.action} KEY`);
    return 1;
  }
  const declaration = declared.find((secret) => secret.key === key);
  if (!declaration) {
    logger.failure(`${key} is not declared under "secrets" in vibe.config.ts.`);
    logger.print(`  Declared: ${declared.map((secret) => secret.key).join(', ') || '(none)'}`);
    return 1;
  }
  await assertWritableStore('a project secret');

  if (options.action === 'remove') {
    const removed = await removeProjectSecret(config.projectName, key);
    if (removed) logger.success(`${key} removed from this computer`);
    else logger.info(`${key} was not set`);
    return 0;
  }

  if (declaration.url) logger.info(`Get it here: ${declaration.url}`);
  if (declaration.description) logger.info(declaration.description);
  const value = await ui.password({
    message: `${key}${stored.has(key) ? ' (replaces the stored value)' : ''}`,
    envVar: key,
    validate: (input) => (input.trim().length === 0 ? 'The value cannot be empty.' : undefined),
  });
  await setProjectSecret(config.projectName, key, value.trim());
  logger.success(`${key} saved in this computer's secure store (never in your project)`);
  return 0;
}
