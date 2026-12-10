/**
 * Loading `vibe.config.*`.
 *
 * Node cannot `import()` a TypeScript file, and pulling a bundler into a CLI
 * that is meant to install in seconds is not worth it. The config we generate
 * is a plain object literal, so we:
 *
 *   .json  -> JSON.parse
 *   .js/.mjs -> dynamic import
 *   .ts/.mts -> strip the (purely cosmetic) type syntax, then evaluate the
 *               object literal
 *
 * The evaluated file is the user's own project file - the same trust level as
 * any other config loader. If evaluation fails we say exactly how to fix it
 * rather than failing with a parser stack trace.
 */
import { pathToFileURL } from 'node:url';
import { basename, dirname, resolve } from 'node:path';
import { CONFIG_FILE_NAMES } from '../core/paths.js';
import { VibeError } from '../utils/errors.js';
import { pathExists, readText } from '../utils/fs.js';
import {
  parseConfig,
  validateConsistency,
  type ConfigValidationIssue,
  type VibeConfig,
} from './schema.js';

export interface LoadedConfig {
  config: VibeConfig;
  /** Absolute path of the file that was loaded. */
  filePath: string;
  /** Directory containing the config - treated as the project root. */
  projectRoot: string;
}

/** Finds a config file in `directory` (no upward traversal). */
export async function findConfigFile(directory: string): Promise<string | null> {
  for (const name of CONFIG_FILE_NAMES) {
    const candidate = resolve(directory, name);
    if (await pathExists(candidate)) return candidate;
  }
  return null;
}

export async function hasConfig(directory: string): Promise<boolean> {
  return (await findConfigFile(directory)) !== null;
}

/**
 * Removes TypeScript-only syntax from a config module so the remaining
 * expression is valid JavaScript.
 */
export function stripTypeSyntax(source: string): string {
  const withoutDeclarations = source
    // import / export type statements contribute nothing to the value.
    .replace(/^\s*import\s+type\s[^\n]*$/gm, '')
    .replace(/^\s*import\s[^\n]*?from\s*['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*import\s*['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s+type\s[^\n]*$/gm, '')
    .replace(/^\s*type\s+\w+\s*=[\s\S]*?;\s*$/gm, '');
  // Annotations are stripped from code only: a value such as
  // "Billed as Yearly" or "Wow!)" must come through unchanged.
  return outsideStrings(withoutDeclarations, (code) =>
    code
      // `satisfies Foo` / `as const` / `as Foo` annotations.
      .replace(/\ssatisfies\s+[A-Za-z_$][\w$.<>[\]|\s]*(?=[,;)\]}\n]|$)/g, '')
      .replace(/\sas\s+const\b/g, '')
      .replace(/\sas\s+[A-Za-z_$][\w$.<>[\]|]*(?=[,;)\]}\n]|$)/g, '')
      // Non-null assertions.
      .replace(/!\s*(?=[,;)\]}])/g, ''),
  );
}

/** Applies `transform` to the parts of `source` outside string literals and comments. */
function outsideStrings(source: string, transform: (code: string) => string): string {
  let output = '';
  let code = '';
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    let end = -1;
    if (char === '"' || char === "'" || char === '`') {
      end = index + 1;
      while (end < source.length && source[end] !== char) end += source[end] === '\\' ? 2 : 1;
      end = Math.min(end + 1, source.length);
    } else if (char === '/' && next === '/') {
      end = source.indexOf('\n', index);
      if (end === -1) end = source.length;
    } else if (char === '/' && next === '*') {
      end = source.indexOf('*/', index + 2);
      end = end === -1 ? source.length : end + 2;
    }
    if (end === -1) {
      code += char;
      index += 1;
      continue;
    }
    output += transform(code) + source.slice(index, end);
    code = '';
    index = end;
  }
  return output + transform(code);
}

/**
 * Extracts the default-exported object literal from a config module body.
 * Handles `export default { ... }` and `export default defineConfig({ ... })`,
 * plus `const config = {...}; export default config;`.
 */
export function extractDefaultExport(source: string): string | null {
  const stripped = stripTypeSyntax(source);
  const marker = stripped.search(/\bexport\s+default\b/);
  if (marker === -1) return null;

  let expression = stripped
    .slice(marker)
    .replace(/^\s*export\s+default\s*/, '')
    .trim()
    .replace(/;\s*$/, '')
    .trim();

  // `export default identifier;` - find the declaration above it.
  const identifierMatch = expression.match(/^([A-Za-z_$][\w$]*)$/);
  if (identifierMatch) {
    const name = identifierMatch[1];
    const declaration = new RegExp(
      `(?:const|let|var)\\s+${name}\\s*(?::[^=]+)?=\\s*([\\s\\S]*?);?\\s*(?=\\n\\s*(?:export|const|let|var|function|$))`,
    ).exec(stripped);
    if (!declaration) return null;
    expression = declaration[1].trim().replace(/;$/, '');
  }

  // `defineConfig({...})` wrapper. Only unwrapped when the single argument is
  // itself an object literal - otherwise this is an arbitrary function call we
  // must not try to evaluate.
  const wrapperMatch = expression.match(/^[A-Za-z_$][\w$.]*\s*\(([\s\S]*)\)$/);
  if (wrapperMatch && wrapperMatch[1].trim().startsWith('{')) {
    expression = wrapperMatch[1].trim();
  }

  return expression;
}

/** Evaluates an object-literal expression in a bare function scope. */
function evaluateExpression(expression: string, filePath: string): unknown {
  const unsupported = () =>
    new VibeError(`Could not read ${basename(filePath)}`, {
      reason: 'The default export is not a plain object literal that vibe-deploy can evaluate.',
      fix: [
        'Keep vibe.config.ts to a single exported object literal (no imports, no computed values).',
        'Or rename it to vibe.config.json / vibe.config.mjs, which are loaded natively.',
        'Or regenerate it: vibe-deploy init --force',
      ],
    });

  let value: unknown;
  try {
    // eslint-disable-next-line no-new-func
    const factory = new Function(`"use strict"; return (${expression});`);
    value = factory();
  } catch {
    throw unsupported();
  }

  // A config that evaluates to a number, string or array is not a config -
  // it means the expression was something we should not have evaluated.
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw unsupported();
  }

  return value;
}

/** Reads and parses a config file without schema validation. */
export async function readRawConfig(filePath: string): Promise<unknown> {
  const extension = filePath.slice(filePath.lastIndexOf('.'));

  if (extension === '.json') {
    const text = await readText(filePath);
    if (text === null) {
      throw new VibeError(`Config file not found: ${filePath}`);
    }
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new VibeError(`${basename(filePath)} is not valid JSON`, {
        reason: cause instanceof Error ? cause.message : String(cause),
        fix: ['Fix the JSON syntax, or regenerate it with: vibe-deploy init --force'],
      });
    }
  }

  if (extension === '.js' || extension === '.mjs') {
    const module = (await import(pathToFileURL(filePath).href)) as { default?: unknown };
    if (!module.default) {
      throw new VibeError(`${basename(filePath)} has no default export`, {
        fix: ['Add: export default { ... }'],
      });
    }
    return module.default;
  }

  const source = await readText(filePath);
  if (source === null) {
    throw new VibeError(`Config file not found: ${filePath}`);
  }

  const expression = extractDefaultExport(source);
  if (!expression) {
    throw new VibeError(`${basename(filePath)} has no default export`, {
      reason: 'vibe-deploy expects "export default { ... }".',
      fix: ['Regenerate the file: vibe-deploy init --force'],
    });
  }

  return evaluateExpression(expression, filePath);
}

function formatIssues(issues: ConfigValidationIssue[]): string {
  return issues.map((issue) => `  - ${issue.path}: ${issue.message}`).join('\n');
}

/**
 * Loads, validates and normalises the config for a directory.
 * Returns null when the project has no config yet.
 */
export async function loadConfig(directory: string): Promise<LoadedConfig | null> {
  const filePath = await findConfigFile(directory);
  if (!filePath) return null;

  const raw = await readRawConfig(filePath);
  const parsed = parseConfig(raw);

  if (!parsed.success || !parsed.config) {
    throw new VibeError(`${basename(filePath)} is invalid`, {
      reason: `The configuration did not match the expected schema:\n${formatIssues(parsed.issues)}`,
      fix: [
        'Fix the issues listed above.',
        'Or regenerate the file from scratch: vibe-deploy init --force',
      ],
      docs: 'docs/PROVIDERS.md',
    });
  }

  const consistency = validateConsistency(parsed.config);
  if (consistency.length > 0) {
    throw new VibeError(`${basename(filePath)} is inconsistent`, {
      reason: formatIssues(consistency),
      fix: ['Run: vibe-deploy init  (to regenerate the service blocks)'],
    });
  }

  return {
    config: parsed.config,
    filePath,
    projectRoot: dirname(filePath),
  };
}

/** Loads the config, failing with guidance when the project is not set up. */
export async function requireConfig(directory: string): Promise<LoadedConfig> {
  const loaded = await loadConfig(directory);
  if (!loaded) {
    throw new VibeError('This project is not configured for vibe-deploy', {
      reason: `No vibe.config.ts found in ${directory}`,
      fix: ['Run: vibe-deploy init'],
      changesMade: false,
    });
  }
  return loaded;
}
