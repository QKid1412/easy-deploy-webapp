/**
 * `vibe-deploy privacy` - checks what a push to GitHub would publish, without
 * pushing anything: the files about to be committed and every earlier commit.
 */
import { loadConfig } from '../../config/load.js';
import { logger, colors } from '../../core/logger.js';
import { readGitState } from '../../utils/git.js';
import { describeFinding, describeSkipped, knownSecretValues } from '../../privacy/gate.js';
import { personalCommitEmails, scanRepository } from '../../privacy/scan.js';

export interface PrivacyOptions {
  cwd: string;
  json?: boolean;
}

export async function privacyCommand(options: PrivacyOptions): Promise<number> {
  const git = await readGitState(options.cwd);
  if (!git.isRepository || !git.root) {
    logger.failure('This folder is not a git repository - there is nothing that could be pushed yet.');
    return 1;
  }
  const loaded = await loadConfig(options.cwd).catch(() => null);
  // Every stored credential and project secret, as the pre-push gate uses.
  const known = await knownSecretValues(loaded?.config.projectName);
  const report = await scanRepository(git.root, { knownValues: known, allow: loaded?.config.privacy?.allow ?? [] });
  const emails = await personalCommitEmails(git.root);

  if (options.json) {
    logger.json({ ...report, personalCommitEmails: emails.length });
    return report.findings.length > 0 ? 1 : 0;
  }

  logger.heading('Privacy check');
  logger.print(`  Scanned ${report.filesScanned} files and ${report.commitsScanned} commits.`);
  if (report.findings.length === 0) {
    logger.success('Nothing private would be pushed.');
  } else {
    logger.failure(`${report.findings.length} problem(s) - nothing has been pushed:`);
    for (const finding of report.findings) logger.print(`  ${colors.yellow('•')} ${describeFinding(finding)}`);
  }
  if (report.skipped.length > 0) logger.warn(describeSkipped(report));
  if (emails.length > 0) {
    logger.print('');
    logger.print(
      colors.dim(
        `  Commits carry ${emails.length} personal email address(es). Fine for a private repository; for a public one, use your GitHub noreply address.`,
      ),
    );
  }
  return report.findings.length > 0 ? 1 : 0;
}
