/**
 * On Windows, Next.js is uploaded for Vercel to build, and any project whose
 * local `vercel build` fails on a symlink falls back to that too: local
 * Windows builds write symlinks with absolute D:\ paths that break on
 * Vercel's Linux servers. The Vercel CLI is faked; nothing is spawned.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cli = vi.hoisted(() => ({
  commands: [] as string[][],
  buildOutput: { ok: true, stderr: '' },
}));

vi.mock('../src/utils/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/exec.js')>();
  return {
    ...actual,
    hasCommand: vi.fn(async (command: string) => (command === 'vercel' ? true : actual.hasCommand(command))),
    run: vi.fn(async (command: string, args: string[] = [], options?: Parameters<typeof actual.run>[2]) => {
      if (command !== 'vercel') return actual.run(command, args, options);
      cli.commands.push(args);
      const build = args[0] === 'build';
      const ok = build ? cli.buildOutput.ok : true;
      return {
        code: ok ? 0 : 1,
        stdout: args[0] === 'deploy' ? 'https://test-app-abc123.vercel.app' : '',
        stderr: build ? cli.buildOutput.stderr : '',
        ok,
        command: `vercel ${args.join(' ')}`,
      };
    }),
  };
});

import { saveCredentials } from '../src/credentials/manager.js';
import { VercelClient } from '../src/providers/vercel/client.js';
import { buildsRemotely, isWindowsSymlinkFailure, vercelProvider } from '../src/providers/vercel/index.js';
import { buildSteps } from '../src/deployment/plan.js';
import { logger } from '../src/core/logger.js';
import { makeConfig, makeContext, makeTempDir, removeDir, restoreStore, useIsolatedStore } from './helpers.js';

const realPlatform = process.platform;
const dirs: string[] = [];

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

beforeEach(async () => {
  useIsolatedStore();
  logger.setSink(() => undefined);
  cli.commands.length = 0;
  cli.buildOutput = { ok: true, stderr: '' };
  await saveCredentials('vercel', { method: 'token', token: 'vercel_token_123456789', teamId: null } as never);
  vi.spyOn(VercelClient.prototype, 'getProject').mockResolvedValue({ id: 'prj_1', name: 'test-app', accountId: 'user_1' });
});

afterEach(async () => {
  setPlatform(realPlatform);
  logger.setSink(null);
  vi.restoreAllMocks();
  restoreStore();
  await Promise.all(dirs.splice(0).map(removeDir));
});

async function deployPreview(framework: string) {
  const dir = await makeTempDir('vibe-winbuild-');
  dirs.push(dir);
  const context = makeContext(dir, makeConfig({ deployment: { provider: 'vercel', framework } }), {
    version: 1,
    vercel: { projectId: 'prj_1', projectName: 'test-app' },
  });
  context.target = 'preview';
  return vercelProvider.deploy(context);
}

describe('building on Vercel from Windows', () => {
  it('uploads a Next.js project for Vercel to build, with no local build or prebuilt upload', async () => {
    setPlatform('win32');
    const outcome = await deployPreview('nextjs');
    expect(cli.commands.map((args) => args[0])).toEqual(['deploy']);
    expect(cli.commands[0]).not.toContain('--prebuilt');
    expect(outcome.url).toBe('https://test-app-abc123.vercel.app');
  });

  it('falls back to a remote build when the local build cannot create a symlink', async () => {
    setPlatform('win32');
    cli.buildOutput = { ok: false, stderr: "Error: EPERM: operation not permitted, symlink 'D:\\app\\node_modules\\x' -> 'D:\\app\\.vercel\\output\\x'" };
    await deployPreview('vite');
    expect(cli.commands.map((args) => args[0])).toEqual(['pull', 'build', 'deploy']);
    expect(cli.commands[2]).not.toContain('--prebuilt');
  });

  it('a different build failure still stops the deploy', async () => {
    setPlatform('win32');
    cli.buildOutput = { ok: false, stderr: 'Type error: x is not assignable' };
    await expect(deployPreview('vite')).rejects.toThrow('Build failed');
  });

  it('elsewhere, builds locally and uploads the prebuilt output', async () => {
    setPlatform('linux');
    await deployPreview('nextjs');
    expect(cli.commands.map((args) => args[0])).toEqual(['pull', 'build', 'deploy']);
    expect(cli.commands[2]).toContain('--prebuilt');
  });

  it('decides by platform and framework, and the plan says where it builds', () => {
    const next = makeConfig({ deployment: { provider: 'vercel', framework: 'nextjs' } });
    expect(buildsRemotely(next, 'win32')).toBe(true);
    expect(buildsRemotely(next, 'darwin')).toBe(false);
    expect(buildsRemotely(makeConfig({ deployment: { provider: 'vercel', framework: 'vite' } }), 'win32')).toBe(false);
    expect(isWindowsSymlinkFailure('EPERM: operation not permitted, symlink', 'linux')).toBe(false);
    setPlatform('win32');
    expect(buildSteps(next, true)).toContain('Build (on Vercel)');
  });
});
