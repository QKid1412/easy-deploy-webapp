/**
 * Opens web pages in the user's default browser.
 *
 * The URL is always printed as well, so the step still works over SSH, in a
 * container, or when no browser is available. Only http(s) URLs are opened,
 * and the opener is spawned without a shell so nothing in a URL can be
 * interpreted as a command.
 */
import { spawn } from 'node:child_process';
import { logger, colors } from './logger.js';

export type BrowserOpener = (url: string) => Promise<boolean>;

let opener: BrowserOpener | null = null;

/** Replaces the system opener (tests record URLs instead of opening them). */
export function setBrowserOpener(value: BrowserOpener | null): void {
  opener = value;
}

export function isSafeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !/[\s"'`]/.test(url);
  } catch {
    return false;
  }
}

function systemCommand(url: string): { command: string; args: string[] } | null {
  switch (process.platform) {
    case 'win32':
      // rundll32 hands the URL to the registered protocol handler without
      // going through cmd.exe, so `&` in a query string is never special.
      return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] };
    case 'darwin':
      return { command: 'open', args: [url] };
    default:
      return { command: 'xdg-open', args: [url] };
  }
}

async function systemOpen(url: string): Promise<boolean> {
  if (process.env.VIBE_DEPLOY_NO_BROWSER === '1' || process.env.CI === 'true') return false;
  const invocation = systemCommand(url);
  if (!invocation) return false;

  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(invocation.command, invocation.args, {
        stdio: 'ignore',
        detached: true,
        shell: false,
        windowsHide: true,
      });
      child.on('error', () => resolve(false));
      child.unref();
      // The opener returns immediately; give it a moment to fail fast.
      setTimeout(() => resolve(true), 150);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Opens `url` and prints it. Returns true when a browser was launched.
 * `label` is the human name of the page, e.g. "Neon".
 */
export async function openUrl(url: string, label?: string): Promise<boolean> {
  if (!isSafeUrl(url)) {
    logger.print(`  ${colors.cyan(url)}`);
    return false;
  }

  const opened = await (opener ?? systemOpen)(url);

  if (opened) {
    logger.print(`  ${colors.green('↗')} Opened ${label ?? 'the page'} in your browser.`);
    logger.print(`    ${colors.dim("If it didn't open, go to:")} ${colors.cyan(url)}`);
  } else {
    logger.print(`  ${colors.dim('Open this link in your browser:')}`);
    logger.print(`    ${colors.cyan(url)}`);
  }
  return opened;
}
