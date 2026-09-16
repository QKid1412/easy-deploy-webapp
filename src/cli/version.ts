/**
 * Resolves the CLI version from package.json at runtime, so the value can
 * never drift from what npm actually installed.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);

export function readVersion(): string {
  // dist/cli/version.js -> ../../package.json ; src/cli/version.ts behaves the
  // same when running from source during development.
  const here = dirname(fileURLToPath(import.meta.url));

  for (const candidate of [
    join(here, '..', '..', 'package.json'),
    join(here, '..', '..', '..', 'package.json'),
  ]) {
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string; version?: string };
        if (parsed.name === 'vibe-deploy' && parsed.version) return parsed.version;
      } catch {
        // fall through
      }
    }
  }

  try {
    return (require('../../package.json') as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readVersion();
