/**
 * "Don't make users learn Git."
 *
 * Before a deploy, makes sure the project is a Git repository with at least
 * one commit - offering to do it rather than telling the user to. Secret files
 * are added to .gitignore BEFORE the first commit, so a .env can never be
 * committed by this flow.
 */
import { colors } from '../core/logger.js';
import * as ui from '../core/ui.js';
import { openUrl } from '../core/browser.js';
import { ensureGitignore } from '../config/generate.js';
import { run } from '../utils/exec.js';
import { gitAddAll, gitCommit, gitInit, hasGitIdentity, readGitState } from '../utils/git.js';
import { isEmail } from '../utils/slug.js';
import { blank, caution, done, say } from './shared.js';

export interface GitSetupResult {
  /** Whether GitHub should be used for this project. */
  github: boolean;
  /** The user chose to stop. */
  stop: boolean;
}

/** Asks for a name + email and stores them for THIS project only. */
export async function ensureGitIdentity(projectRoot: string): Promise<boolean> {
  if (await hasGitIdentity(projectRoot)) return true;

  blank();
  say('Git labels every saved version of your code with a name and email.');
  say(colors.dim("They're only used for that label - I'll set them up for this project."));

  const name = await ui.text({
    message: 'Your name',
    validate: (value) => (value.trim() ? undefined : 'Please enter a name.'),
  });
  const email = await ui.text({
    message: 'Your email',
    validate: (value) => (isEmail(value) ? undefined : 'Please enter a valid email address.'),
  });

  const setName = await run('git', ['config', 'user.name', name], { cwd: projectRoot });
  const setEmail = await run('git', ['config', 'user.email', email], { cwd: projectRoot });
  return setName.ok && setEmail.ok;
}

/** Creates the repository and the first commit. */
async function initialise(projectRoot: string): Promise<boolean> {
  await ensureGitignore(projectRoot);
  await gitInit(projectRoot, 'main');
  if (!(await ensureGitIdentity(projectRoot))) {
    caution("I couldn't save your name for Git. Your code is safe; try again in a moment.");
    return false;
  }
  await gitAddAll(projectRoot);
  const committed = await gitCommit(projectRoot, 'Initial commit');

  blank();
  done('Git initialized');
  if (committed) done('Initial commit created');
  return true;
}

/**
 * Makes sure Git is ready. `wantsGitHub` is the current config choice; the
 * result says whether to keep using GitHub.
 */
export async function ensureGitReady(projectRoot: string, wantsGitHub: boolean): Promise<GitSetupResult> {
  const git = await readGitState(projectRoot);

  // --- Git not installed ---------------------------------------------------
  if (!git.installed) {
    blank();
    caution('Git is not installed on this computer.');
    say('Git keeps a history of your code and is used to upload it to GitHub.');
    const choice = await ui.select<'install' | 'skip' | 'stop'>({
      message: 'What would you like to do?',
      options: [
        { value: 'install', label: '🌐 Open the Git download page', hint: 'the default options are fine' },
        ...(wantsGitHub ? [{ value: 'skip' as const, label: 'Continue without GitHub' }] : []),
        { value: 'stop', label: '🛑 Stop for now' },
      ],
      initialValue: 'install',
      fallback: 'stop',
    });
    if (choice === 'install') {
      await openUrl('https://git-scm.com/downloads', 'the Git download page');
      say(colors.dim('After installing, close this window, open a new terminal and run vibe-deploy again.'));
      return { github: wantsGitHub, stop: true };
    }
    return { github: false, stop: choice === 'stop' };
  }

  // --- Not a repository yet ------------------------------------------------
  if (!git.isRepository) {
    blank();
    say("I noticed this project isn't using Git yet.");
    blank();
    say("That's okay.");
    const setUp = await ui.select<'yes' | 'no'>({
      message: 'Would you like me to set it up?',
      options: [
        { value: 'yes', label: 'Yes, set it up for me' },
        { value: 'no', label: "No, I'll do it myself" },
      ],
      initialValue: 'yes',
      fallback: 'yes',
    });
    if (setUp === 'no') {
      say(colors.dim('OK - run vibe-deploy again once your project is a Git repository.'));
      return { github: wantsGitHub, stop: true };
    }
    if (!(await initialise(projectRoot))) return { github: wantsGitHub, stop: true };
  } else if (!git.hasCommits) {
    // A repository with no commits cannot be deployed from GitHub.
    await ensureGitignore(projectRoot);
    if (!(await ensureGitIdentity(projectRoot))) return { github: wantsGitHub, stop: true };
    await gitAddAll(projectRoot);
    if (await gitCommit(projectRoot, 'Initial commit')) done('Initial commit created');
  }

  // --- GitHub repository ---------------------------------------------------
  const fresh = await readGitState(projectRoot);
  if (wantsGitHub && !fresh.githubRepo) {
    blank();
    const create = await ui.select<'yes' | 'no'>({
      message: 'Would you like me to create the GitHub repository?',
      options: [
        { value: 'yes', label: 'Yes', hint: 'private - only you can see it' },
        { value: 'no', label: 'No' },
      ],
      initialValue: 'yes',
      fallback: 'yes',
    });
    return { github: create === 'yes', stop: false };
  }

  return { github: wantsGitHub, stop: false };
}
