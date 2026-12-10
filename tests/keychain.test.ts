/**
 * macOS Keychain backend: a secret must never appear on a command line.
 * The process runner is mocked, so this runs on every platform.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ command: string; args: string[]; input?: string }> = [];
let stored: string | null = null;

vi.mock('../src/utils/exec.js', () => ({
  hasCommand: async () => true,
  run: async (command: string, args: string[], options: { input?: string } = {}) => {
    calls.push({ command, args, input: options.input });
    if (args[0] === '-i') {
      const hex = /-X ([0-9a-f]+)/.exec(options.input ?? '')?.[1] ?? '';
      stored = Buffer.from(hex, 'hex').toString('utf8');
      return { ok: true, code: 0, stdout: '', stderr: '', command };
    }
    if (args[0] === 'find-generic-password') {
      return stored === null
        ? { ok: false, code: 44, stdout: '', stderr: 'not found', command }
        : { ok: true, code: 0, stdout: `${stored}\n`, stderr: '', command };
    }
    return { ok: true, code: 0, stdout: '', stderr: '', command };
  },
}));

const { MacOSKeychainBackend, addPasswordCommand } = await import('../src/credentials/backends/macos-keychain.js');

afterEach(() => {
  calls.length = 0;
  stored = null;
});

const SECRET = '{"token":"ghp_supersecretvalue1234567890","note":"quote \\" and space"}';

describe('macOS Keychain backend', () => {
  it('sends the secret on stdin, hex-encoded, never as an argument', async () => {
    await new MacOSKeychainBackend().set('provider:github', SECRET);

    const write = calls.find((call) => call.args[0] === '-i');
    expect(write?.args).toEqual(['-i']);
    for (const call of calls) expect(call.args.join(' ')).not.toContain('ghp_supersecretvalue');
    expect(write?.input).not.toContain('ghp_supersecretvalue');
    expect(write?.input).toContain(Buffer.from(SECRET, 'utf8').toString('hex'));
  });

  it('round-trips values with quotes and spaces', async () => {
    const backend = new MacOSKeychainBackend();
    await backend.set('provider:github', SECRET);
    expect(await backend.get('provider:github')).toBe(SECRET);
  });

  it('fails when the value cannot be read back', async () => {
    const backend = new MacOSKeychainBackend();
    vi.spyOn(backend, 'get').mockResolvedValue(null);
    await expect(backend.set('provider:github', SECRET)).rejects.toThrow(/Keychain write failed/);
  });

  it('refuses keys that could break out of the command', () => {
    expect(() => addPasswordCommand('provider:github -w oops', 'x')).toThrow(/Unsupported keychain key/);
    expect(addPasswordCommand('project:my-app', 'x')).toMatch(/^add-generic-password -U -s vibe-deploy -a project:my-app .* -X 78\n$/);
  });
});
