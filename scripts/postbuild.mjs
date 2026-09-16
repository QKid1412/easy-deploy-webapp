#!/usr/bin/env node
/**
 * Post-build: make the compiled CLI entrypoint executable and ensure the
 * shebang survived compilation. Cross-platform (chmod is a no-op on Windows).
 */
import { chmodSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const entry = resolve(process.cwd(), 'dist/cli/index.js');

if (!existsSync(entry)) {
  console.error('[postbuild] dist/cli/index.js not found — did tsc fail?');
  process.exit(1);
}

const source = readFileSync(entry, 'utf8');
if (!source.startsWith('#!')) {
  writeFileSync(entry, `#!/usr/bin/env node\n${source}`, 'utf8');
}

try {
  chmodSync(entry, 0o755);
} catch {
  // Windows: permissions are not POSIX; npm link generates its own shim.
}

console.log('[postbuild] CLI entrypoint ready: dist/cli/index.js');
