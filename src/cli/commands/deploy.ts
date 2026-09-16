/**
 * `vibe-deploy deploy` - the one command that does everything.
 */
import { logger } from '../../core/logger.js';
import { deploy, type DeployOptions } from '../../deployment/engine.js';

export interface DeployCommandOptions {
  cwd: string;
  dryRun?: boolean;
  production?: boolean;
  preview?: boolean;
  yes?: boolean;
  force?: boolean;
  provisionOnly?: boolean;
  json?: boolean;
}

export async function deployCommand(options: DeployCommandOptions): Promise<number> {
  const target: DeployOptions['target'] = options.preview ? 'preview' : 'production';

  const result = await deploy({
    projectRoot: options.cwd,
    target,
    dryRun: options.dryRun ?? false,
    assumeYes: options.yes ?? false,
    force: options.force ?? false,
    provisionOnly: options.provisionOnly ?? false,
  });

  if (options.json) {
    logger.json(result);
  }

  // A deployment that cannot be verified still succeeded; the warning has
  // already been printed. Only a thrown error is a failure.
  return 0;
}
