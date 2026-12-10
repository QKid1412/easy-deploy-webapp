/**
 * Small filesystem helpers used across the toolkit.
 * Everything is async and never throws for "missing file" cases.
 */
import { constants } from 'node:fs';
import { access, mkdir, readFile, readdir, writeFile, rename, rm, stat, chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

export async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

export async function ensureDir(target: string): Promise<void> {
  await mkdir(target, { recursive: true });
}

/** Reads a UTF-8 text file, returning null when it does not exist. */
export async function readText(target: string): Promise<string | null> {
  try {
    return await readFile(target, 'utf8');
  } catch {
    return null;
  }
}

/** Reads and parses JSON, returning null on missing file or invalid JSON. */
export async function readJson<T = unknown>(target: string): Promise<T | null> {
  const text = await readText(target);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export async function writeText(target: string, contents: string): Promise<void> {
  await ensureDir(dirname(target));
  await writeFile(target, contents, 'utf8');
}

export async function writeJson(target: string, value: unknown): Promise<void> {
  await writeText(target, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Writes a file containing sensitive data with owner-only permissions.
 * On Windows chmod is a no-op; the file lives under the user profile which is
 * already ACL-restricted to the current user.
 */
export async function writeSecureText(target: string, contents: string): Promise<void> {
  // Created owner-only from the start (no window where another user can open
  // it), then renamed into place: atomic, and never writes through a symlink.
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    await chmod(target, 0o600);
  } catch {
    // Windows / exotic filesystems.
  }
}

export async function removePath(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
}

export async function listDir(target: string): Promise<string[]> {
  try {
    return await readdir(target);
  } catch {
    return [];
  }
}

/**
 * Appends lines to a file (creating it when missing) but skips any line that is
 * already present. Used to keep `.gitignore` up to date idempotently.
 */
export async function appendMissingLines(
  target: string,
  lines: string[],
  header?: string,
): Promise<string[]> {
  const existing = (await readText(target)) ?? '';
  const present = new Set(
    existing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );

  const missing = lines.filter((line) => !present.has(line.trim()));
  if (missing.length === 0) return [];

  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  const block = [prefix, header ? `\n${header}\n` : '\n', missing.join('\n'), '\n'].join('');
  await writeText(target, existing + block);
  return missing;
}
