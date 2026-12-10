/**
 * `vibe-deploy rollback` - put production back to the previous working
 * version. The work happens in src/deployment/rollback.ts.
 */
import { rollback } from '../../deployment/rollback.js';

export interface RollbackCommandOptions {
  cwd: string;
  to?: string;
  database?: boolean;
  confirmDatabaseRestore?: boolean;
  dryRun?: boolean;
  /** The explicit --yes flag (not merely a non-interactive run). */
  yes?: boolean;
  json?: boolean;
}

export async function rollbackCommand(options: RollbackCommandOptions): Promise<number> {
  await rollback({
    projectRoot: options.cwd,
    to: options.to,
    database: options.database ?? false,
    confirmDatabaseRestore: options.confirmDatabaseRestore ?? false,
    dryRun: options.dryRun ?? false,
    yes: options.yes ?? false,
    json: options.json ?? false,
  });
  // Declining is not a failure; a failed step throws.
  return 0;
}
