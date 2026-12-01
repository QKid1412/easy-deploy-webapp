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
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from '../utils/exec.js';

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

export interface PrivacyReport {
  findings: PrivacyFinding[];
  filesScanned: number;
  commitsScanned: number;
}

/** Credential formats with a recognisable shape. Kept specific to avoid noise. */
export const SECRET_PATTERNS: Array<{ kind: string; pattern: RegExp }> = [
  { kind: 'private key', pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  { kind: 'database URL with a password', pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^\s:@/'"]+:[^\s@/'"]{6,}@[^\s/'"]+/ },
  { kind: 'Stripe secret key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/ },
  { kind: 'Stripe webhook secret', pattern: /\bwhsec_[A-Za-z0-9]{16,}/ },
  { kind: 'OpenAI API key', pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/ },
  { kind: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{32,}/ },
  { kind: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/ },
  { kind: 'AWS access key id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{20,}/ },
  { kind: 'Render API key', pattern: /\brnd_[A-Za-z0-9]{24,}/ },
  { kind: 'Resend API key', pattern: /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/ },
  { kind: 'Hugging Face token', pattern: /\bhf_[A-Za-z0-9]{30,}/ },
];

/** Files that should never be in a repository, whatever they contain. */
const PRIVATE_FILE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$|defaults$)[\w.-]+)?|[^/]+\.pem|[^/]+\.p12|[^/]+\.pfx|id_rsa|id_ed25519|\.netrc|\.vibe-deploy\/[^/]+)$/;

/** Files too big or not worth reading as text. */
const SKIP_FILE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|pdf|zip|gz|tgz|br|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|bin|wasm|sqlite3?|db|lock)$/i;
const MAX_BYTES = 2 * 1024 * 1024;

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

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await run('git', args, { cwd, timeout: 120_000 });
  return result.ok ? result.stdout : '';
}

export interface ScanOptions {
  /** Exact secret values that must not appear anywhere (project secrets). */
  knownValues?: string[];
  /** Repo-relative globs to skip (false positives such as fake test fixtures). */
  allow?: string[];
  /** Also scan earlier commits (default true). */
  history?: boolean;
}

/** Scans what a push would publish. */
export async function scanRepository(repoRoot: string, options: ScanOptions = {}): Promise<PrivacyReport> {
  const known = (options.knownValues ?? []).filter((value) => value.length >= 8);
  const allow = (options.allow ?? []).map(globToRegExp);
  const allowed = (file: string) => allow.some((pattern) => pattern.test(file));
  const findings: PrivacyFinding[] = [];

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
    const info = await stat(full).catch(() => null);
    if (!info || !info.isFile() || info.size > MAX_BYTES) continue;
    const text = await readFile(full, 'utf8').catch(() => null);
    if (text === null || text.includes('\u0000')) continue;
    filesScanned += 1;
    for (const hit of findSecrets(text, known)) findings.push({ file, line: hit.line, kind: hit.kind, where: 'working-tree' });
  }

  // --- History -----------------------------------------------------------------
  let commitsScanned = 0;
  if (options.history !== false) {
    const commits = (await git(repoRoot, ['rev-list', '--all'])).split('\n').map((line) => line.trim()).filter(Boolean);
    commitsScanned = commits.length;
    const seen = new Set(findings.map((finding) => `${finding.file}|${finding.kind}`));

    // Private files that were ever committed.
    const everCommitted = (await git(repoRoot, ['log', '--all', '--format=', '--name-only', '--diff-filter=A']))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    for (const file of new Set(everCommitted)) {
      if (allowed(file) || !PRIVATE_FILE.test(file)) continue;
      const key = `${file}|private`;
      if (seen.has(key) || files.includes(file)) continue;
      seen.add(key);
      findings.push({ file, kind: 'a private file in an earlier commit', where: 'history' });
    }

    // Every line ever added, in any commit on any branch, with the same
    // patterns as above (one regex engine, same results).
    const patch = await git(repoRoot, ['log', '--all', '-p', '--no-color', '--no-ext-diff', '-U0', '--format=commit:%H']);
    let commit = '';
    let file = '';
    let lineNo = 0;
    for (const row of patch.split('\n')) {
      if (row.startsWith('commit:')) {
        commit = row.slice(7, 14);
      } else if (row.startsWith('+++ ')) {
        file = row.startsWith('+++ b/') ? row.slice(6).trim() : '';
      } else if (row.startsWith('@@')) {
        const hunk = row.match(/\+(\d+)/);
        lineNo = hunk ? Number(hunk[1]) : 0;
      } else if (row.startsWith('+') && file) {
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
    }
  }

  return { findings, filesScanned, commitsScanned };
}


/** Commit author emails that are not GitHub's private noreply address. */
export async function personalCommitEmails(repoRoot: string): Promise<string[]> {
  const emails = (await git(repoRoot, ['log', '--all', '--format=%ae%n%ce']))
    .split('\n')
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(emails)].filter((email) => !email.endsWith('@users.noreply.github.com') && email !== 'noreply@github.com');
}
