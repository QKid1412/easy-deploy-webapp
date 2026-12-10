/**
 * Privacy gate: what would be pushed to GitHub, checked before it is pushed.
 *
 * A push publishes two things: the files in the next commit and every earlier
 * commit. So this looks at
 *   - the working tree as `git add -A` would see it (tracked files plus
 *     untracked files that are not ignored), and
 *   - the whole history (a secret committed once and deleted later is still
 *     in it),
 * for credential-shaped strings, private files (.env, keys) and - the strongest
 * check - the exact values of this project's stored secrets.
 *
 * Findings name the file and line and the KIND of secret. The value itself is
 * never printed.
 *
 * The check fails closed: when git cannot list the files or read the history
 * (not installed, corrupt repository, timed out), it throws instead of
 * reporting a clean result.
 */
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { VibeError } from '../utils/errors.js';
import { mask, registeredSecrets } from '../utils/mask.js';
import { SECRET_PATTERNS } from './patterns.js';

export { SECRET_PATTERNS };

export interface PrivacyFinding {
  /** Path relative to the repository root. */
  file: string;
  line?: number;
  /** Short description of what was found, e.g. "Stripe secret key". */
  kind: string;
  /** Where it was found: the files about to be pushed, or an earlier commit. */
  where: 'working-tree' | 'history';
  /** Commit id for history findings. */
  commit?: string;
}

/** A file that would be pushed but could not be checked, so it is not known to be clean. */
export interface SkippedFile {
  file: string;
  reason: string;
}

export interface PrivacyReport {
  findings: PrivacyFinding[];
  filesScanned: number;
  commitsScanned: number;
  /** Files about to be pushed that were not read (too large, binary, unreadable). */
  skipped: SkippedFile[];
}

/** Files that should never be in a repository, whatever they contain. */
const PRIVATE_FILE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$|defaults$)[\w.-]+)?|[^/]+\.pem|[^/]+\.p12|[^/]+\.pfx|id_rsa|id_ed25519|\.netrc|\.vibe-deploy\/[^/]+)$/;

/** Files too big or not worth reading as text. */
const SKIP_FILE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|pdf|zip|gz|tgz|br|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|bin|wasm|sqlite3?|db|lock)$/i;
const MAX_BYTES = 2 * 1024 * 1024;

/** Time allowed for quick git queries, and for reading the full history. */
const GIT_TIMEOUT = 120_000;
const HISTORY_TIMEOUT = 15 * 60_000;

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/?/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** Passwords that are obviously placeholders in example files (USER:PASSWORD@..., ${DB_PASSWORD}). */
const PLACEHOLDER_PASSWORD = /^(?:password|passw(?:or)?d|pass|pwd|secret|changeme|change[-_]?me|example|your[-_]?password|x{3,}|\*{3,}|<[^>]*>|\$\{?[A-Za-z_]+\}?)$/i;

function isPlaceholderUrl(line: string): boolean {
  const match = line.match(/:\/\/[^\s:@/'"]+:([^\s@/'"]+)@/);
  return Boolean(match && PLACEHOLDER_PASSWORD.test(match[1]));
}

/** Matches text against the shapes above and the exact stored secret values. */
export function findSecrets(text: string, knownValues: string[]): Array<{ line: number; kind: string }> {
  const results: Array<{ line: number; kind: string }> = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const { kind, pattern } of SECRET_PATTERNS) {
      if (!pattern.test(line)) continue;
      if (kind === 'database URL with a password' && isPlaceholderUrl(line)) continue;
      results.push({ line: index + 1, kind });
    }
    for (const value of knownValues) {
      if (value.length >= 8 && line.includes(value)) results.push({ line: index + 1, kind: 'a stored project secret' });
    }
  }
  return results;
}

/**
 * Undoes git's C-style quoting of a path ("b/caf\303\251 \"x\".txt"). With
 * core.quotePath=false only control characters, quotes and backslashes are
 * quoted, but the parser must still handle them.
 */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char !== '\\') {
      bytes.push(...Buffer.from(char, 'utf8'));
      continue;
    }
    const next = body[index + 1] ?? '';
    const octal = body.slice(index + 1, index + 4);
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(parseInt(octal, 8));
      index += 3;
    } else if (next in escapes) {
      bytes.push(escapes[next]);
      index += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function gitFailure(args: string[], detail: string): VibeError {
  return new VibeError('The privacy check could not read this repository', {
    reason: `git ${args[0]} failed: ${mask(detail)}`,
    fix: [
      'Make sure git is installed and the repository is healthy: git status, then git fsck',
      'Then run the check again: vibe-deploy privacy',
      'The check fails closed: a history it could not read is never treated as clean. Nothing was pushed.',
    ],
    changesMade: false,
  });
}

/**
 * Runs git and streams its stdout (decoded as UTF-8 across chunk boundaries)
 * to `onText`. Rejects - never resolves with partial output - when git is
 * missing, exits non-zero or runs out of time.
 *
 * Settings that would change the output format (quoted non-ASCII paths,
 * colour, external diff or text conversion drivers, custom diff prefixes) are
 * overridden here and by the callers.
 */
function gitStream(cwd: string, args: string[], onText: (text: string) => void, timeout = GIT_TIMEOUT): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotePath=false', '-c', 'color.ui=false', ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    let settled = false;
    const settle = (error?: VibeError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(gitFailure(args, `timed out after ${Math.round(timeout / 1000)}s`));
    }, timeout);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      if (!settled) onText(text);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => {
      if (stderr.length < 4000) stderr += text;
    });
    child.on('error', (error) => settle(gitFailure(args, error.message)));
    child.on('close', (code, signal) => {
      if (code === 0) settle();
      else {
        const detail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
        settle(gitFailure(args, detail || (signal ? `killed by ${signal}` : `exit code ${code}`)));
      }
    });
  });
}

async function git(cwd: string, args: string[]): Promise<string> {
  let output = '';
  await gitStream(cwd, args, (text) => {
    output += text;
  });
  return output;
}

/** Splits streamed text into complete lines. */
function lineSplitter(onLine: (line: string) => void): { push: (text: string) => void; end: () => void } {
  let rest = '';
  return {
    push(text) {
      const parts = (rest + text).split('\n');
      rest = parts.pop() ?? '';
      for (const part of parts) onLine(part);
    },
    end() {
      if (rest) onLine(rest);
      rest = '';
    },
  };
}

export interface ScanOptions {
  /** Exact secret values that must not appear anywhere (project secrets). */
  knownValues?: string[];
  /** Repo-relative globs to skip (false positives such as fake test fixtures). */
  allow?: string[];
  /** Also scan earlier commits (default true). */
  history?: boolean;
}

/**
 * Scans what a push would publish. Every value registered with the masker in
 * this process (provider credentials read so far) is checked too.
 */
export async function scanRepository(repoRoot: string, options: ScanOptions = {}): Promise<PrivacyReport> {
  const known = [...new Set([...(options.knownValues ?? []), ...registeredSecrets()])].filter((value) => value.length >= 8);
  const allow = (options.allow ?? []).map(globToRegExp);
  const allowed = (file: string) => allow.some((pattern) => pattern.test(file));
  const findings: PrivacyFinding[] = [];
  const skipped: SkippedFile[] = [];

  // --- Files about to be committed -----------------------------------------
  const listed = (await git(repoRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']))
    .split('\0')
    .filter(Boolean);
  const files = [...new Set(listed)];
  let filesScanned = 0;

  for (const file of files) {
    if (allowed(file)) continue;
    if (PRIVATE_FILE.test(file)) {
      findings.push({ file, kind: 'a private file that should not be committed', where: 'working-tree' });
      continue;
    }
    if (SKIP_FILE.test(file)) continue;
    const full = join(repoRoot, file);
    // A tracked file deleted from disk (or a directory entry such as a
    // submodule) has no content to publish from the working tree.
    const info = await stat(full).catch(() => null);
    if (!info || !info.isFile()) continue;
    if (info.size > MAX_BYTES) {
      skipped.push({ file, reason: `larger than ${MAX_BYTES / 1024 / 1024} MB` });
      continue;
    }
    const text = await readFile(full, 'utf8').catch(() => null);
    if (text === null) {
      skipped.push({ file, reason: 'could not be read' });
      continue;
    }
    if (text.includes('\u0000')) {
      skipped.push({ file, reason: 'binary' });
      continue;
    }
    filesScanned += 1;
    for (const hit of findSecrets(text, known)) findings.push({ file, line: hit.line, kind: hit.kind, where: 'working-tree' });
  }

  // --- History -----------------------------------------------------------------
  let commitsScanned = 0;
  if (options.history !== false) {
    const commits = (await git(repoRoot, ['rev-list', '--all'])).split('\n').map((line) => line.trim()).filter(Boolean);
    commitsScanned = commits.length;
    const seen = new Set(findings.map((finding) => `${finding.file}|${finding.kind}`));

    // Private files that were ever committed - including under a rename
    // (--no-renames reports a rename as a delete plus an add).
    const everCommitted = (await git(repoRoot, ['log', '--all', '--no-renames', '--format=', '--name-only', '--diff-filter=A', '-z']))
      .split('\0')
      .map((line) => line.replace(/^\n+|\n+$/g, ''))
      .filter(Boolean);
    for (const file of new Set(everCommitted)) {
      if (allowed(file) || !PRIVATE_FILE.test(file)) continue;
      const key = `${file}|private`;
      if (seen.has(key) || files.includes(file)) continue;
      seen.add(key);
      findings.push({ file, kind: 'a private file in an earlier commit', where: 'history' });
    }

    // Every line ever added, in any commit on any branch, checked with the
    // same patterns as the working tree. Streamed: a large history is never
    // held in memory at once.
    let commit = '';
    let file = '';
    let lineNo = 0;
    // True between "diff --git" and the first hunk, where "+++ " is a header
    // rather than an added line that happens to start with "++".
    let inHeader = false;
    const lines = lineSplitter((row) => {
      if (row.startsWith('commit:')) {
        commit = row.slice(7, 14);
        file = '';
        inHeader = false;
      } else if (row.startsWith('diff --git ')) {
        file = '';
        inHeader = true;
      } else if (inHeader && row.startsWith('+++ ')) {
        // A trailing tab follows names that contain a space.
        const name = unquoteGitPath(row.slice(4).replace(/\t$/, ''));
        file = name.startsWith('b/') ? name.slice(2) : '';
      } else if (row.startsWith('@@')) {
        inHeader = false;
        const hunk = row.match(/\+(\d+)/);
        lineNo = hunk ? Number(hunk[1]) : 0;
      } else if (!inHeader && row.startsWith('+') && file) {
        if (!allowed(file)) {
          for (const hit of findSecrets(row.slice(1), known)) {
            const key = `${file}|${hit.kind}`;
            if (!seen.has(key)) {
              seen.add(key);
              findings.push({ file, line: lineNo, kind: hit.kind, where: 'history', commit });
            }
          }
        }
        lineNo += 1;
      }
    });
    await gitStream(
      repoRoot,
      [
        'log', '--all', '-p', '--no-color', '--no-ext-diff', '--no-textconv',
        '--src-prefix=a/', '--dst-prefix=b/', '-U0', '--format=commit:%H',
      ],
      (text) => lines.push(text),
      HISTORY_TIMEOUT,
    );
    lines.end();
  }

  return { findings, filesScanned, commitsScanned, skipped };
}

/**
 * Commit author emails that are not GitHub's private noreply address.
 * Advisory only, so a git failure here yields no emails instead of an error.
 */
export async function personalCommitEmails(repoRoot: string): Promise<string[]> {
  const emails = (await git(repoRoot, ['log', '--all', '--format=%ae%n%ce']).catch(() => ''))
    .split('\n')
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(emails)].filter((email) => !email.endsWith('@users.noreply.github.com') && email !== 'noreply@github.com');
}
