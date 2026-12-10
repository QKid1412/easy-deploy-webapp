/**
 * Writes `vibe.config.ts`.
 *
 * The generated file is deliberately plain: a header comment plus one object
 * literal. That keeps it readable, diff-friendly, and trivially loadable
 * without a TypeScript runtime (see load.ts).
 */
import { join } from 'node:path';
import { appendMissingLines, writeText } from '../utils/fs.js';
import { findConfigFile } from './load.js';
import type { VibeConfig } from './schema.js';

/** Serialises a JSON-compatible value as a TypeScript object literal. */
export function toTypeScriptLiteral(value: unknown, indentLevel = 0): string {
  const pad = '  '.repeat(indentLevel);
  const padInner = '  '.repeat(indentLevel + 1);

  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);

  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((item) => `${padInner}${toTypeScriptLiteral(item, indentLevel + 1)}`);
    return `[\n${items.join(',\n')}\n${pad}]`;
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, entryValue]) => entryValue !== undefined,
    );
    if (entries.length === 0) return '{}';

    const lines = entries.map(([key, entryValue]) => {
      const safeKey = /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
      return `${padInner}${safeKey}: ${toTypeScriptLiteral(entryValue, indentLevel + 1)}`;
    });
    return `{\n${lines.join(',\n')}\n${pad}}`;
  }

  return 'null';
}

/**
 * Removes noise from the generated file: `undefined` values and empty arrays.
 *
 * Nested objects are kept even when every field inside them is undefined.
 * They carry meaning on their own - `email: { resend: {} }` is what tells the
 * loader that the project uses Resend, and dropping it would produce a config
 * that fails its own consistency check.
 */
function compact<T extends Record<string, unknown>>(input: T): T {
  const output: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      output[key] = compact(value as Record<string, unknown>);
      continue;
    }

    output[key] = value;
  }

  return output as T;
}

const HEADER = `/**
 * vibe-deploy project configuration.
 *
 * This file describes WHICH services this project uses - never HOW to
 * authenticate with them. Credentials live in your OS keychain and are managed
 * with \`vibe-deploy setup\`, so this file is safe to commit.
 *
 * Commands:
 *   vibe-deploy deploy --dry-run   preview the deployment plan
 *   vibe-deploy deploy             deploy to production
 *   vibe-deploy status             inspect local + remote state
 *   vibe-deploy doctor             diagnose configuration problems
 */
`;

/** Renders the full `vibe.config.ts` source for a config object. */
export function renderConfigFile(config: VibeConfig): string {
  const body = compact(config as unknown as Record<string, unknown>);
  return `${HEADER}\nexport default ${toTypeScriptLiteral(body, 0)};\n`;
}

/**
 * Writes the project config back to the file it was loaded from, in that
 * file's format (a new `vibe.config.ts` would silently take precedence over an
 * existing `.json`/`.js` one). Creates `vibe.config.ts` when there is none.
 */
export async function writeConfigFile(projectRoot: string, config: VibeConfig): Promise<string> {
  const filePath = (await findConfigFile(projectRoot)) ?? join(projectRoot, 'vibe.config.ts');
  const contents = filePath.endsWith('.json')
    ? `${JSON.stringify(compact(config as unknown as Record<string, unknown>), null, 2)}\n`
    : renderConfigFile(config);
  await writeText(filePath, contents);
  return filePath;
}

/** Entries every vibe-deploy project must ignore. */
export const GITIGNORE_ENTRIES = [
  '.env',
  '.env.local',
  '.env.*.local',
  '.env.production',
  '.vibe-deploy/',
  '.vercel',
  'node_modules/',
  '.next/',
  'dist/',
  '*.pem',
  '*.key',
];

/**
 * Ensures the project's `.gitignore` covers secrets and local state.
 * Idempotent: returns only the lines it actually added.
 */
export async function ensureGitignore(projectRoot: string): Promise<string[]> {
  return appendMissingLines(
    join(projectRoot, '.gitignore'),
    GITIGNORE_ENTRIES,
    '# vibe-deploy: local state and secrets (never commit these)',
  );
}
