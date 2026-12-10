/**
 * The tidied command surface: old names still run as hidden aliases, and
 * commands that overlap share one implementation.
 *
 *   seo-check      -> marketing-check --only seo
 *   services       -> the Services section of status
 *   logout         -> credentials --remove / --remove-all
 *   doctor, status -> the connection test of credentials --test
 *
 * Runs the real commander program (src/cli/program.ts) against temp folders,
 * the in-memory credential store and fake validation - never a real API.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Command } from 'commander';

// The connection test is replaced per test where it matters; by default it is the real one.
vi.mock('../src/credentials/connections.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/credentials/connections.js')>();
  return { ...original, checkConnections: vi.fn(original.checkConnections) };
});
// doctor's toolchain probes would spawn npm/git/vercel; they are not what is tested here.
vi.mock('../src/utils/exec.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utils/exec.js')>();
  return { ...original, commandVersion: vi.fn(async () => '1.0.0'), hasCommand: vi.fn(async () => true) };
});

const { createProgram } = await import('../src/cli/program.js');
const { checkConnections } = await import('../src/credentials/connections.js');
const { marketingCheckCommand } = await import('../src/guided/marketing-check.js');
const { statusCommand } = await import('../src/cli/commands/status.js');
const { doctorCommand } = await import('../src/cli/commands/doctor.js');
const { listConfiguredProviders, saveCredentials } = await import('../src/credentials/manager.js');
const { allProviders } = await import('../src/providers/registry.js');
const { writeConfigFile } = await import('../src/config/generate.js');
const { logger } = await import('../src/core/logger.js');
const ui = await import('../src/core/ui.js');
const { resetMode } = await import('../src/core/mode.js');
const { makeConfig, makeTempDir, removeDir, restoreStore, useIsolatedStore, writeProjectFile } = await import('./helpers.js');

const dirs: string[] = [];
const home = process.env.VIBE_DEPLOY_HOME;
let exitCode: typeof process.exitCode;
let lines: string[] = [];

beforeEach(async () => {
  exitCode = process.exitCode;
  // A fresh home per test: the credential index lives there.
  process.env.VIBE_DEPLOY_HOME = await tempDir();
  useIsolatedStore();
  lines = [];
  logger.setSink((line) => lines.push(line));
});

afterEach(async () => {
  process.exitCode = exitCode;
  process.env.VIBE_DEPLOY_HOME = home;
  logger.setSink(null);
  logger.setJsonMode(false);
  logger.setLevel('info');
  ui.setInteractive(true);
  resetMode();
  restoreStore();
  vi.mocked(checkConnections).mockReset();
  await Promise.all(dirs.splice(0).map(removeDir));
});

const output = () => lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');

async function tempDir(files: Record<string, string> = {}): Promise<string> {
  const dir = await makeTempDir('vibe-tidy-');
  dirs.push(dir);
  for (const [path, contents] of Object.entries(files)) await writeProjectFile(dir, path, contents);
  return dir;
}

const staticSite = () =>
  tempDir({ 'index.html': '<html><head><title>Acme</title><meta name="description" content="x"></head></html>', 'README.md': '# Acme\n\nAcme does things.\n' });

/** Runs the CLI as `vibe-deploy ...args`; returns the program (help output is captured into `help`). */
async function run(args: string[], help: string[] = []): Promise<Command> {
  const program = createProgram();
  for (const command of [program, ...program.commands]) {
    command.exitOverride();
    command.configureOutput({ writeOut: (text) => help.push(text), writeErr: (text) => help.push(text) });
  }
  await program.parseAsync(['node', 'vibe-deploy', ...args]);
  return program;
}

/** Command names listed by `vibe-deploy --help`. */
function listedCommands(program: Command): string[] {
  const text = program.helpInformation();
  const section = text.slice(text.indexOf('Commands:'));
  return [...section.matchAll(/^ {2}([a-z-]+)/gm)].map((match) => match[1]);
}

// ---------------------------------------------------------------------------
// marketing-check --only / seo-check
// ---------------------------------------------------------------------------

describe('marketing-check --only', () => {
  it('--only seo prints the same report as the old seo-check', async () => {
    const dir = await staticSite();

    // What seo-check used to run.
    await marketingCheckCommand({ cwd: dir, areas: ['discovery'], title: 'SEO READINESS' });
    const before = output();
    lines = [];
    await run(['marketing-check', '--only', 'seo', '--cwd', dir]);
    const now = output();
    lines = [];
    await run(['seo-check', '--cwd', dir]);
    const alias = output();

    expect(now).toBe(before);
    expect(alias).toBe(before);
    expect(now).toContain('VIBE DEPLOY — SEO READINESS');
    expect(now).toContain('DISCOVERY');
    expect(now).not.toContain('ANALYTICS');
    expect(now).toContain('vibe-deploy marketing-check --only seo --fix');
  });

  it('reports the same areas as JSON, and accepts area ids too', async () => {
    const dir = await staticSite();
    await marketingCheckCommand({ cwd: dir, json: true, only: 'seo' });
    const seo = JSON.parse(output());
    lines = [];
    await marketingCheckCommand({ cwd: dir, json: true, areas: ['discovery'] });
    expect(seo).toEqual(JSON.parse(output()));
    expect(seo.areas.map((area: { area: string }) => area.area)).toEqual(['discovery']);

    lines = [];
    await marketingCheckCommand({ cwd: dir, json: true, only: 'discovery, email' });
    expect(JSON.parse(output()).areas.map((area: { area: string }) => area.area)).toEqual(['discovery', 'engagement']);
  });

  it('rejects an unknown area and lists the valid ones', async () => {
    const dir = await staticSite();
    expect(await marketingCheckCommand({ cwd: dir, only: 'seo,sales' })).toBe(1);
    expect(output()).toContain('Unknown --only value: sales');
    expect(output()).toContain('Valid: seo (discovery), analytics, email (engagement), payments (monetization), launch (distribution)');
    expect(output()).not.toContain('READINESS');

    lines = [];
    await run(['marketing-check', '--only', 'nope', '--cwd', dir]);
    expect(process.exitCode).toBe(1);
  });

  it('keeps seo-check out of --help, and help seo-check points to the new form', async () => {
    const program = createProgram();
    expect(listedCommands(program)).toContain('marketing-check');
    expect(listedCommands(program)).not.toContain('seo-check');

    const help: string[] = [];
    await run(['help', 'seo-check'], help);
    expect(output()).toContain('marketing-check --only seo');
    expect(help.join('')).toContain('Usage: vibe-deploy marketing-check');
    expect(help.join('')).toContain('--only <areas>');
  });
});

// ---------------------------------------------------------------------------
// credentials / logout / setup
// ---------------------------------------------------------------------------

describe('credentials is the one place for connections', () => {
  it('credentials --remove and logout run the same removal', async () => {
    await saveCredentials('stripe', { secretKey: 'sk_test_x' } as never);
    await saveCredentials('vercel', { token: 'x' } as never);

    await run(['credentials', '--remove', 'stripe', '--force']);
    const viaCredentials = output();
    expect(await listConfiguredProviders()).toEqual(['vercel']);

    await saveCredentials('stripe', { secretKey: 'sk_test_x' } as never);
    lines = [];
    await run(['logout', 'stripe', '--force']);
    const viaLogout = output();

    expect(viaLogout).toBe(viaCredentials);
    expect(viaLogout).toContain('Stripe connection removed');
    expect(await listConfiguredProviders()).toEqual(['vercel']);
  });

  it('--remove-all and logout --all remove everything; without --force nothing is removed non-interactively', async () => {
    await saveCredentials('stripe', { secretKey: 'sk_test_x' } as never);
    await run(['credentials', '--remove-all']);
    expect(output()).toContain('Refusing to perform a destructive action');
    expect(await listConfiguredProviders()).toEqual(['stripe']);

    await run(['credentials', '--remove-all', '--force']);
    expect(await listConfiguredProviders()).toEqual([]);

    await saveCredentials('vercel', { token: 'x' } as never);
    await run(['logout', '--all', '--force']);
    expect(await listConfiguredProviders()).toEqual([]);
  });

  it('rejects unknown providers and mixed actions', async () => {
    await run(['credentials', '--remove', 'heroku', '--force']);
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('Unknown provider(s): heroku');

    process.exitCode = 0;
    await run(['credentials', '--add', 'stripe', '--remove', 'stripe']);
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('Use one of --add, --remove, --remove-all or --test');
  });

  it('--test uses the shared connection test', async () => {
    await saveCredentials('stripe', { secretKey: 'sk_test_x' } as never);
    vi.mocked(checkConnections).mockResolvedValueOnce([
      { id: 'stripe', title: 'Stripe', configured: true, ok: false, error: 'Invalid API key', warnings: [] },
    ]);
    await run(['credentials', '--test']);
    expect(checkConnections).toHaveBeenCalledTimes(1);
    expect(output()).toContain('Stripe: Invalid API key');
    expect(process.exitCode).toBe(1);
  });

  it('keeps setup --classic working but out of the help', async () => {
    const help: string[] = [];
    await run(['help', 'setup'], help);
    expect(help.join('')).toContain('--only <providers>');
    expect(help.join('')).not.toContain('--classic');

    // Still accepted; --only goes through the same provider check as credentials --add.
    await run(['setup', '--classic', '--only', 'heroku']);
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('Unknown provider(s): heroku');
  });
});

// ---------------------------------------------------------------------------
// status / services / doctor
// ---------------------------------------------------------------------------

describe('status shows services; services is an alias', () => {
  async function project(): Promise<string> {
    const dir = await tempDir();
    await writeConfigFile(dir, makeConfig());
    return dir;
  }

  it('status --json includes every service with its connection state', async () => {
    await saveCredentials('vercel', { token: 'x' } as never);
    const dir = await project();
    await statusCommand({ cwd: dir, json: true, offline: true });
    const report = JSON.parse(output());

    expect(report.services).toHaveLength(allProviders().length);
    const vercel = report.services.find((service: { id: string }) => service.id === 'vercel');
    const stripe = report.services.find((service: { id: string }) => service.id === 'stripe');
    expect(vercel).toMatchObject({ configured: true, enabledInProject: true });
    expect(stripe).toMatchObject({ configured: false, enabledInProject: true });
    expect(checkConnections).not.toHaveBeenCalled();
  });

  it('status prints a Services section from the shared connection test', async () => {
    await saveCredentials('vercel', { token: 'x' } as never);
    const dir = await project();
    vi.mocked(checkConnections).mockImplementationOnce(async (ids) =>
      (ids ?? []).map((id) => ({ id, title: id, configured: id === 'vercel', ok: id === 'vercel', account: 'acme', warnings: [] })),
    );
    await statusCommand({ cwd: dir });
    expect(checkConnections).toHaveBeenCalledTimes(1);
    expect(output()).toContain('Services');
    expect(output()).toMatch(/✓ vercel - acme/);
    expect(output()).toContain('stripe - not connected - run vibe-deploy credentials --add stripe');
  });

  it('services still runs, prints the same data, and is hidden from --help', async () => {
    await saveCredentials('vercel', { token: 'x' } as never);
    const dir = await project();
    await run(['services', '--json', '--cwd', dir]);
    const json = JSON.parse(output());
    expect(json.project).toBe('test-app');
    expect(json.providers).toHaveLength(allProviders().length);

    logger.setJsonMode(false);
    logger.setLevel('info');
    lines = [];
    await run(['services', '--cwd', dir]);
    expect(output()).toMatch(/✓ Vercel .*connected, used by this project/);

    expect(listedCommands(createProgram())).not.toContain('services');
    expect(listedCommands(createProgram())).toContain('status');

    lines = [];
    await run(['help', 'services'], []);
    expect(output()).toContain('Services section of vibe-deploy status');
  });

  it('doctor uses the shared connection test', async () => {
    vi.mocked(checkConnections).mockResolvedValueOnce([
      { id: 'vercel', title: 'Vercel', configured: true, ok: true, account: 'acme', warnings: [] },
      { id: 'neon', title: 'Neon', configured: true, ok: false, error: 'API key rejected', warnings: [], fix: ['Create a new key'] },
      { id: 'stripe', title: 'Stripe', configured: false, ok: false, warnings: [] },
    ]);
    expect(await doctorCommand()).toBe(1);
    expect(checkConnections).toHaveBeenCalledTimes(1);
    const text = output();
    expect(text).toContain('Vercel authenticated (acme)');
    expect(text).toContain('Neon authentication failed');
    expect(text).toContain('Create a new key');
    expect(text).toContain('Stripe not configured');
    expect(text).toContain('vibe-deploy credentials --add stripe');
  });
});
