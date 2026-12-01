/**
 * The privacy gate the deploy runs before anything is pushed to GitHub.
 */
import type { VibeConfig } from '../config/schema.js';
import { getProjectSecrets } from '../credentials/project-secrets.js';
import { logger } from '../core/logger.js';
import { VibeError } from '../utils/errors.js';
import { readGitState } from '../utils/git.js';
import { personalCommitEmails, scanRepository, type PrivacyReport } from './scan.js';

export function describeFinding(finding: PrivacyReport['findings'][number]): string {
  const place = `${finding.file}${finding.line ? `:${finding.line}` : ''}`;
  return finding.where === 'history'
    ? `${place} - ${finding.kind} (earlier commit ${finding.commit ?? ''})`.trim()
    : `${place} - ${finding.kind}`;
}

/** Scans the repository and throws when anything private would be pushed. */
export async function privacyGate(projectRoot: string, config: VibeConfig): Promise<PrivacyReport | null> {
  const git = await readGitState(projectRoot);
  if (!git.isRepository || !git.root) return null;

  const secrets = Object.values(await getProjectSecrets(config.projectName));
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
