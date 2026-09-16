/**
 * Configuration parsing, validation, generation and round-tripping.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { parseConfig, validateConsistency } from '../src/config/schema.js';
import {
  renderConfigFile,
  writeConfigFile,
  ensureGitignore,
  toTypeScriptLiteral,
  GITIGNORE_ENTRIES,
} from '../src/config/generate.js';
import {
  extractDefaultExport,
  stripTypeSyntax,
  readRawConfig,
  loadConfig,
  findConfigFile,
} from '../src/config/load.js';
import { readText } from '../src/utils/fs.js';
import { makeConfig, makeTempDir, removeDir, writeProjectFile } from './helpers.js';

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map(removeDir));
});

async function tempProject(): Promise<string> {
  const dir = await makeTempDir();
  created.push(dir);
  return dir;
}

describe('parseConfig', () => {
  it('accepts a minimal config and fills in defaults', () => {
    const result = parseConfig({ projectName: 'my-app' });

    expect(result.success).toBe(true);
    expect(result.config?.deployment.provider).toBe('vercel');
    expect(result.config?.services.database).toBe('none');
    expect(result.config?.healthCheckPath).toBe('/api/health');
    expect(result.config?.version).toBe(1);
  });

  it('rejects a config without a project name', () => {
    const result = parseConfig({ services: { github: true } });

    expect(result.success).toBe(false);
    expect(result.issues.some((issue) => issue.path.includes('projectName'))).toBe(true);
  });

  it('rejects an unknown database provider', () => {
    const result = parseConfig({ projectName: 'app', services: { database: 'mysql' } });
    expect(result.success).toBe(false);
  });

  it('rejects secret-looking keys in env.public', () => {
    const result = parseConfig({
      projectName: 'app',
      env: { public: { STRIPE_SECRET_KEY: 'whatever' } },
    });

    expect(result.success).toBe(false);
    expect(result.issues.some((issue) => /secret-looking keys/.test(issue.message))).toBe(true);
  });

  it('rejects credential-shaped values in env.public', () => {
    const result = parseConfig({
      projectName: 'app',
      env: { public: { SOME_FLAG: 'sk_live_51abcdefghijklmnop' } },
    });

    expect(result.success).toBe(false);
    expect(result.issues.some((issue) => /live credential/.test(issue.message))).toBe(true);
  });

  it('rejects a connection string in env.public', () => {
    const result = parseConfig({
      projectName: 'app',
      env: { public: { SOME_URL: 'postgres://user:pass@host/db' } },
    });
    expect(result.success).toBe(false);
  });

  it('allows genuinely public values in env.public', () => {
    const result = parseConfig({
      projectName: 'app',
      env: { public: { NEXT_PUBLIC_SITE_NAME: 'Acme', FEATURE_BETA: 'true' } },
    });
    expect(result.success).toBe(true);
  });

  it('refuses to let allowDestructive be enabled', () => {
    const result = parseConfig({
      projectName: 'app',
      migrations: { enabled: true, allowDestructive: true },
    });
    expect(result.success).toBe(false);
  });
});

describe('validateConsistency', () => {
  it('flags Drizzle without a database', () => {
    const config = makeConfig({
      services: {
        github: true,
        database: 'none',
        orm: 'drizzle',
        payments: 'none',
        storage: 'none',
        email: 'none',
      },
      database: undefined,
      payments: undefined,
      storage: undefined,
      email: undefined,
    });

    const issues = validateConsistency(config);
    expect(issues.some((issue) => issue.path === 'services.orm')).toBe(true);
  });

  it('flags a missing provider block', () => {
    const config = makeConfig({ storage: undefined });
    const issues = validateConsistency(config);
    expect(issues.some((issue) => issue.path === 'storage')).toBe(true);
  });

  it('flags a webhook path that is not absolute', () => {
    const config = makeConfig({
      payments: { stripe: { environment: 'test', webhook: { enabled: true, path: 'api/hook' } } },
    });
    const issues = validateConsistency(config);
    expect(issues.some((issue) => issue.path.includes('webhook.path'))).toBe(true);
  });

  it('accepts a fully consistent config', () => {
    expect(validateConsistency(makeConfig())).toEqual([]);
  });
});

describe('toTypeScriptLiteral', () => {
  it('emits unquoted keys where valid', () => {
    expect(toTypeScriptLiteral({ projectName: 'app' })).toContain('projectName: "app"');
  });

  it('quotes keys that are not identifiers', () => {
    expect(toTypeScriptLiteral({ 'cloudflare-r2': true })).toContain('"cloudflare-r2": true');
  });

  it('renders empty collections compactly', () => {
    expect(toTypeScriptLiteral({ a: [], b: {} })).toContain('a: []');
  });
});

describe('config file round-trip', () => {
  it('generates a file that loads back to the same configuration', async () => {
    const dir = await tempProject();
    const config = makeConfig();

    await writeConfigFile(dir, config);
    const loaded = await loadConfig(dir);

    expect(loaded).not.toBeNull();
    expect(loaded?.config.projectName).toBe(config.projectName);
    expect(loaded?.config.services).toEqual(config.services);
    expect(loaded?.config.payments?.stripe.environment).toBe('test');
    expect(loaded?.config.storage?.r2.bucket).toBe('test-app-files');
  });

  it('never writes a secret into the generated file', async () => {
    const dir = await tempProject();
    await writeConfigFile(dir, makeConfig());

    const source = (await readText(join(dir, 'vibe.config.ts'))) ?? '';
    expect(source).not.toMatch(/sk_(live|test)_/);
    expect(source).not.toMatch(/whsec_/);
    expect(source).not.toMatch(/postgres:\/\/[^\s]*:[^\s]*@/);
    expect(source).not.toMatch(/(SECRET|TOKEN|PASSWORD|ACCESS_KEY)\s*[:=]/i);
  });

  it('includes a header explaining the file is safe to commit', () => {
    expect(renderConfigFile(makeConfig())).toContain('safe to commit');
  });

  it('keeps a service block whose fields are all optional and unset', async () => {
    // Regression: `email: { resend: { fromEmail: undefined } }` used to be
    // compacted away entirely, producing a config that failed its own
    // consistency check on the next load.
    const dir = await tempProject();
    const config = makeConfig({ email: { resend: { fromEmail: undefined } } });

    await writeConfigFile(dir, config);
    const loaded = await loadConfig(dir);

    expect(loaded?.config.services.email).toBe('resend');
    expect(loaded?.config.email).toBeDefined();
    expect(validateConsistency(loaded!.config)).toEqual([]);
  });

  it('finds the config file by name', async () => {
    const dir = await tempProject();
    await writeConfigFile(dir, makeConfig());
    expect(await findConfigFile(dir)).toContain('vibe.config.ts');
  });

  it('returns null when the project has no config', async () => {
    const dir = await tempProject();
    expect(await loadConfig(dir)).toBeNull();
  });
});

describe('TypeScript config loading', () => {
  it('strips import statements and type annotations', () => {
    const source = [
      "import { defineConfig } from 'vibe-deploy';",
      "import type { VibeConfig } from 'vibe-deploy';",
      'export default { projectName: "x" } as const;',
    ].join('\n');

    const stripped = stripTypeSyntax(source);
    expect(stripped).not.toContain('import');
    expect(stripped).not.toContain('as const');
  });

  it('extracts a plain default export', () => {
    const expression = extractDefaultExport('export default { projectName: "app" };');
    expect(expression).toBe('{ projectName: "app" }');
  });

  it('unwraps defineConfig()', () => {
    const expression = extractDefaultExport(
      'import { defineConfig } from "vibe-deploy";\nexport default defineConfig({ projectName: "app" });',
    );
    expect(expression).toContain('projectName: "app"');
    expect(expression?.startsWith('{')).toBe(true);
  });

  it('follows a named const declaration', () => {
    const expression = extractDefaultExport(
      'const config = { projectName: "app" };\nexport default config;',
    );
    expect(expression).toContain('projectName: "app"');
  });

  it('loads a JSON config', async () => {
    const dir = await tempProject();
    await writeProjectFile(dir, 'vibe.config.json', JSON.stringify({ projectName: 'json-app' }));

    const raw = await readRawConfig(join(dir, 'vibe.config.json'));
    expect((raw as { projectName: string }).projectName).toBe('json-app');
  });

  it('reports an actionable error for an unparseable config', async () => {
    const dir = await tempProject();
    await writeProjectFile(dir, 'vibe.config.ts', 'export default someFunctionCall(1, 2);');

    await expect(readRawConfig(join(dir, 'vibe.config.ts'))).rejects.toThrow(/vibe.config.ts/);
  });

  it('surfaces schema problems with the offending path', async () => {
    const dir = await tempProject();
    await writeProjectFile(dir, 'vibe.config.ts', 'export default { projectName: 123 };');

    await expect(loadConfig(dir)).rejects.toThrow(/invalid/i);
  });
});

describe('ensureGitignore', () => {
  it('adds every protective entry to a new file', async () => {
    const dir = await tempProject();
    const added = await ensureGitignore(dir);

    expect(added).toEqual(GITIGNORE_ENTRIES);
    const contents = (await readText(join(dir, '.gitignore'))) ?? '';
    expect(contents).toContain('.env.local');
    expect(contents).toContain('.vibe-deploy/');
  });

  it('is idempotent', async () => {
    const dir = await tempProject();
    await ensureGitignore(dir);
    const second = await ensureGitignore(dir);
    expect(second).toEqual([]);
  });

  it('preserves existing entries', async () => {
    const dir = await tempProject();
    await writeProjectFile(dir, '.gitignore', 'node_modules/\ncustom-thing/\n');
    await ensureGitignore(dir);

    const contents = (await readText(join(dir, '.gitignore'))) ?? '';
    expect(contents).toContain('custom-thing/');
    expect(contents.match(/node_modules\//g)?.length).toBe(1);
  });
});
