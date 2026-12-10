/**
 * Where GitHub Actions installs vibe-deploy from.
 *
 * vibe-deploy is not on npm: it is installed from its git repository
 * (README: clone, `npm install && npm run build && npm link`). The workflow
 * installs the very commit this computer runs, from the same repository:
 * `npm install --global git+https://github.com/<owner>/<repo>.git#<sha>`
 * (the `prepare` script builds dist/ during that install).
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson } from '../utils/fs.js';
import { runCapture } from '../utils/exec.js';
import { parseGitHubRemote } from '../utils/git.js';

export interface ToolSource {
  /** npm package spec for the workflow. */
  spec: string;
  /** Problems the user should know about (unpushed commit, local changes). */
  warnings: string[];
}

/** vibe-deploy's own folder: two levels above dist/ci/ (or src/ci/ in tests). */
export function toolRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function samePath(a: string, b: string): boolean {
  const normalise = (path: string) => resolve(path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return normalise(a) === normalise(b);
}

/**
 * The repository and commit vibe-deploy runs from, or null when it is not a
 * git checkout of its own (e.g. installed from a tarball or inside another
 * project's node_modules) - then `--tool-source` is required.
 */
export async function detectToolSource(root = toolRoot()): Promise<ToolSource | null> {
  const pkg = await readJson<{ name?: string }>(resolve(root, 'package.json'));
  if (pkg?.name !== 'vibe-deploy') return null;

  const top = await runCapture('git', ['rev-parse', '--show-toplevel'], { cwd: root });
  if (!top || !samePath(top, root)) return null;

  const remote = await runCapture('git', ['remote', 'get-url', 'origin'], { cwd: root });
  const sha = await runCapture('git', ['rev-parse', 'HEAD'], { cwd: root });
  if (!remote || !sha || !/^[0-9a-f]{40}$/.test(sha)) return null;

  const github = parseGitHubRemote(remote);
  let url: string;
  if (github) url = `git+https://github.com/${github.owner}/${github.repo}.git`;
  else if (/^https:\/\/[^@\s]+$/.test(remote)) url = `git+${remote}`;
  else return null;

  const warnings: string[] = [];
  const onRemote = await runCapture('git', ['branch', '--remotes', '--contains', sha], { cwd: root });
  if (!onRemote) {
    warnings.push(
      `vibe-deploy's commit ${sha.slice(0, 7)} is not on its remote yet (as far as ${root} knows), so GitHub Actions cannot install it. ` +
        'Push it, or pass --tool-source.',
    );
  }
  const dirty = await runCapture('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root });
  if (dirty) {
    warnings.push(`vibe-deploy's folder has uncommitted changes; GitHub Actions installs commit ${sha.slice(0, 7)} without them.`);
  }
  return { spec: `${url}#${sha}`, warnings };
}
