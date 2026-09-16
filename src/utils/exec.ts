/**
 * Cross-platform process execution helpers.
 *
 * Provider CLIs (gh, vercel, stripe, neonctl, git, npm) are optional: every
 * caller must handle the "not installed" case, so `which()` never throws and
 * `run()` returns a result object instead of rejecting on a non-zero exit.
 */
import { spawn, type SpawnOptions } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { access, constants } from 'node:fs/promises';
import { mask } from './mask.js';

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Stream child output to the parent terminal. */
  stdio?: 'pipe' | 'inherit';
  /** Milliseconds before the child is killed. Default: 10 minutes. */
  timeout?: number;
  /** Extra values registered for masking before any output is captured. */
  input?: string;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  ok: boolean;
  /** Command line with secrets masked - safe to print. */
  command: string;
}

const DEFAULT_TIMEOUT = 10 * 60 * 1000;

/**
 * Runs a command without a shell (arguments are passed as an array, so no
 * quoting or injection concerns) and captures its output.
 */
export async function run(
  command: string,
  args: string[] = [],
  options: RunOptions = {},
): Promise<RunResult> {
  const printable = mask([command, ...args].join(' '));

  // Resolve the executable ourselves (honouring PATHEXT on Windows) so it can
  // be spawned directly. `shell: true` is avoided everywhere: it concatenates
  // arguments into one command line, so anything shell-special inside an
  // argument would be interpreted rather than passed through.
  const resolved = isPathLike(command) ? command : ((await which(command)) ?? command);
  const invocation = buildInvocation(resolved, args);

  return new Promise<RunResult>((resolve) => {
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd ?? process.cwd(),
      env: { ...process.env, ...options.env },
      stdio:
        options.stdio === 'inherit'
          ? ['inherit', 'inherit', 'inherit']
          : [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: invocation.verbatim,
    };

    const child = spawn(invocation.command, invocation.args, spawnOptions);

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        child.kill('SIGTERM');
        stderr += `\nCommand timed out after ${options.timeout ?? DEFAULT_TIMEOUT}ms`;
      }
    }, options.timeout ?? DEFAULT_TIMEOUT);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    if (options.input && child.stdin) {
      child.stdin.write(options.input);
      child.stdin.end();
    }

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        ok: code === 0,
        command: printable,
      });
    };

    child.on('error', (error) => {
      stderr += (stderr ? '\n' : '') + error.message;
      finish(127);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
}

/** Runs a command and returns trimmed stdout, or null when it fails. */
export async function runCapture(
  command: string,
  args: string[] = [],
  options: RunOptions = {},
): Promise<string | null> {
  const result = await run(command, args, options);
  return result.ok ? result.stdout : null;
}

/** True when the caller already gave us a path rather than a bare name. */
function isPathLike(command: string): boolean {
  return command.includes('/') || command.includes('\\');
}

interface Invocation {
  command: string;
  args: string[];
  verbatim: boolean;
}

/**
 * Windows batch shims (`npm.cmd`, `vercel.cmd`, `gh.cmd`) cannot be spawned
 * directly - since the fix for CVE-2024-27980, Node rejects them with EINVAL.
 * They must go through cmd.exe, which means we are responsible for quoting.
 *
 * Each argument is escaped twice: once so CommandLineToArgvW reassembles it
 * exactly as given, and once so cmd.exe's own metacharacters (& | > < ^ ! % ())
 * are not interpreted on the way through. This is the approach `cross-spawn`
 * uses, reimplemented here to avoid the dependency.
 */
function buildInvocation(command: string, args: string[]): Invocation {
  const needsCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  if (!needsCmd) {
    return { command, args, verbatim: false };
  }

  const line = [escapeForCmd(command, true), ...args.map((arg) => escapeForCmd(arg, true))].join(' ');

  return {
    command: process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe',
    // /d skips AutoRun scripts, /s keeps the outer quotes intact, /c runs then exits.
    args: ['/d', '/s', '/c', `"${line}"`],
    verbatim: true,
  };
}

const CMD_META = /[><|&^!()%]/g;

function escapeForCmd(value: string, doubleEscape: boolean): string {
  // 1. Quote for CommandLineToArgvW: double any backslashes preceding a quote
  //    (and at the end), then escape the quote itself.
  let escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  escaped = `"${escaped}"`;

  // 2. Escape cmd.exe metacharacters. Batch files re-parse their arguments,
  //    so they need a second round.
  escaped = escaped.replace(CMD_META, '^$&');
  if (doubleEscape) escaped = escaped.replace(CMD_META, '^$&');

  return escaped;
}

const whichCache = new Map<string, string | null>();

/**
 * Locates an executable on PATH. Returns null when not found.
 * Honours PATHEXT on Windows so `gh`, `vercel.cmd`, `npm.cmd` all resolve.
 */
export async function which(command: string): Promise<string | null> {
  if (whichCache.has(command)) return whichCache.get(command) ?? null;

  const pathValue = process.env.PATH ?? '';
  const directories = pathValue.split(delimiter).filter(Boolean);
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : [''];

  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = join(directory, command + extension.toLowerCase());
      try {
        await access(candidate, constants.X_OK);
        whichCache.set(command, candidate);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }

  whichCache.set(command, null);
  return null;
}

/** True when the executable exists on PATH. */
export async function hasCommand(command: string): Promise<boolean> {
  return (await which(command)) !== null;
}

/** Clears the `which` cache (tests). */
export function clearWhichCache(): void {
  whichCache.clear();
}

/** Reads `<command> --version` and returns the first version-looking token. */
export async function commandVersion(
  command: string,
  args: string[] = ['--version'],
): Promise<string | null> {
  if (!(await hasCommand(command))) return null;
  const result = await run(command, args, { timeout: 15_000 });
  if (!result.ok) return null;
  const match = (result.stdout || result.stderr).match(/\d+\.\d+\.\d+(?:[-.\w]*)?/);
  return match ? match[0] : (result.stdout.split('\n')[0] ?? null);
}
