/**
 * The privacy gate the deploy runs before anything is pushed to GitHub.
 */
import type { VibeConfig } from '../config/schema.js';
import { getCredentials, listConfiguredProviders } from '../credentials/manager.js';
import { getProjectSecrets } from '../credentials/project-secrets.js';
import { logger } from '../core/logger.js';
import { VibeError } from '../utils/errors.js';
import { readGitState } from '../utils/git.js';
import { registeredSecrets } from '../utils/mask.js';
import { personalCommitEmails, scanRepository, type PrivacyReport } from './scan.js';

export function describeFinding(finding: PrivacyReport['findings'][number]): string {
  const place = `${finding.file}${finding.line ? `:${finding.line}` : ''}`;
  return finding.where === 'history'
    ? `${place} - ${finding.kind} (earlier commit ${finding.commit ?? ''})`.trim()
    : `${place} - ${finding.kind}`;
}

/**
 * Every exact secret value the scan should look for: this project's secrets
 * and every stored provider credential (reading them registers them with the
 * masker), so a key with no recognisable shape - an R2 secret, a Neon key, a
 * Vercel token - pasted into code is still caught.
 */
export async function knownSecretValues(projectName?: string): Promise<string[]> {
  const project = projectName ? Object.values(await getProjectSecrets(projectName)) : [];
  for (const provider of await listConfiguredProviders()) await getCredentials(provider);
  return [...new Set([...project, ...registeredSecrets()])];
}

/** Scans the repository and throws when anything private would be pushed. */
export async function privacyGate(projectRoot: string, config: VibeConfig): Promise<PrivacyReport | null> {
  const git = await readGitState(projectRoot);
  if (!git.isRepository || !git.root) return null;

  const secrets = await knownSecretValues(config.projectName);
  const report = await scanRepository(git.root, { knownValues: secrets, allow: config.privacy?.allow ?? [] });

  if (report.findings.length > 0) {
    const inHistory = report.findings.some((finding) => finding.where === 'history');
    throw new VibeError('Private information would be pushed to GitHub', {
      reason: report.findings.slice(0, 25).map(describeFinding).join('\n') + (report.findings.length > 25 ? `\n...and ${report.findings.length - 25} more` : ''),
      fix: [
        'Remove the secret from the file and load it from an environment variable instead.',
        'Make sure private files (.env, keys) are listed in .gitignore, then: git rm --cached <file>',
        ...(inHistory
          ? ['A secret in an earlier commit is still published by a push: rotate it (issue a new key) and remove it from history before pushing.']
          : []),
        'If a finding is a harmless example (e.g. a fake key in a test), add its path to privacy.allow in vibe.config.ts.',
        'Nothing was pushed.',
      ],
      changesMade: false,
    });
  }

  logger.success(`Privacy check passed (${report.filesScanned} files, ${report.commitsScanned} commits)`);
  if (report.skipped.length > 0) logger.warn(describeSkipped(report));

  if ((config.github?.visibility ?? 'private') === 'public') {
    const emails = await personalCommitEmails(git.root);
    if (emails.length > 0) {
      logger.warn(
        `The repository will be public and its commits carry ${emails.length} personal email address(es). ` +
          'Turn on "Keep my email addresses private" in GitHub settings and commit with your noreply address.',
      );
    }
  }
  return report;
}

/** One warning naming the files that will be pushed without having been checked. */
export function describeSkipped(report: PrivacyReport): string {
  const listed = report.skipped.slice(0, 10).map((entry) => `  ${entry.file} (${entry.reason})`);
  const more = report.skipped.length > 10 ? [`  ...and ${report.skipped.length - 10} more`] : [];
  return [
    `${report.skipped.length} file(s) were not checked for secrets and will be pushed as they are:`,
    ...listed,
    ...more,
    'Check them yourself, or add them to .gitignore if they should not be published.',
  ].join('\n');
}
