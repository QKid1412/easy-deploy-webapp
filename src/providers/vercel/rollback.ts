/**
 * Vercel Instant Rollback and its undo.
 *
 * A rollback points the production domains at an earlier production
 * deployment without rebuilding. Vercel then turns off automatic assignment
 * of the production domains: new production deployments are built but stay
 * "staged" until a deployment is promoted, which turns assignment back on
 * (https://vercel.com/docs/instant-rollback). So the next production deploy
 * promotes the deployment it made when the project is still rolled back.
 */
import { logger } from '../../core/logger.js';
import { VibeError } from '../../utils/errors.js';
import { sleep } from '../../utils/http.js';
import type { VercelAliasRequest, VercelClient, VercelProject } from './client.js';

type AliasClient = Pick<VercelClient, 'getProjectRollbackInfo' | 'promote'>;

/**
 * Waits for the promote / rollback job that moves production to
 * `deploymentId`. Vercel's own CLI polls `lastAliasRequest` the same way,
 * for up to 3 minutes.
 */
export async function waitForAliasJob(
  client: Pick<VercelClient, 'getProjectRollbackInfo'>,
  projectId: string,
  deploymentId: string,
  type: VercelAliasRequest['type'],
  timeoutMs = 3 * 60 * 1000,
): Promise<void> {
  const started = Date.now();
  for (;;) {
    const project = await client.getProjectRollbackInfo(projectId);
    const job = project?.lastAliasRequest;
    if (job && job.toDeploymentId === deploymentId && job.type === type) {
      if (job.jobStatus === 'succeeded' || job.jobStatus === 'skipped') return;
      if (job.jobStatus === 'failed') {
        throw new VibeError(`Vercel could not ${type === 'rollback' ? 'roll back' : 'promote'} the deployment`, {
          provider: 'vercel',
          reason: `The ${type} job for ${deploymentId} failed on Vercel's side.`,
          fix: ['Open the project in the Vercel dashboard (Deployments) to see which domain failed, then try again.'],
          changesMade: true,
        });
      }
    } else if (!job && project?.targets?.production?.id === deploymentId) {
      return;
    }
    if (Date.now() - started > timeoutMs) {
      throw new VibeError(`Timed out waiting for the Vercel ${type}`, {
        provider: 'vercel',
        fix: ['It may still finish: check the project in the Vercel dashboard (Deployments).'],
        changesMade: true,
      });
    }
    await sleep(2000);
  }
}

/**
 * True while production is held on a rolled-back deployment. Vercel's own
 * record (the last alias job) wins; `recorded` (vibe-deploy's state) is the
 * fallback when Vercel does not report one.
 */
export function isRolledBack(project: VercelProject | null, recorded: boolean): boolean {
  const job = project?.lastAliasRequest;
  if (job) return job.type === 'rollback' && job.jobStatus === 'succeeded';
  return recorded;
}

/**
 * After a production deploy: when the project is rolled back, the new
 * deployment did not get the production domains, so it is promoted (which
 * also turns automatic assignment back on). Returns true when it promoted.
 */
export async function promoteIfRolledBack(
  client: AliasClient,
  projectId: string,
  deploymentId: string,
  recorded: boolean,
): Promise<boolean> {
  // Unreadable: decide from vibe-deploy's own record rather than fail a finished deploy.
  const project = await client.getProjectRollbackInfo(projectId).catch(() => null);
  if (!isRolledBack(project, recorded)) return false;
  if (project?.targets?.production?.id === deploymentId) return false;

  logger.step('The project was rolled back, so Vercel did not switch production to this deployment: promoting it');
  try {
    await client.promote(projectId, deploymentId);
    await waitForAliasJob(client, projectId, deploymentId, 'promote');
  } catch (error) {
    throw new VibeError('The new version is built but not live yet', {
      provider: 'vercel',
      reason:
        'After a rollback, Vercel stops moving production to new deployments until one is promoted, ' +
        `and promoting ${deploymentId} failed: ${error instanceof VibeError ? (error.reason ?? error.message) : String(error)}`,
      fix: [
        `Promote it yourself: npx vercel promote ${deploymentId}`,
        'Or in the Vercel dashboard: Deployments -> the newest one -> Promote.',
      ],
      changesMade: true,
      status: error instanceof VibeError ? error.status : undefined,
      cause: error,
    });
  }
  logger.success('Production now serves the new deployment; automatic domain assignment is back on');
  return true;
}
