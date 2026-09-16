/**
 * Interactive UI kit.
 *
 * Wraps @clack/prompts so that:
 *  - cancelling (Ctrl+C / Esc) raises `CancelledError` instead of returning a
 *    sentinel every call site would have to remember to check;
 *  - `--yes` / non-TTY environments fall back to explicit defaults, and fail
 *    loudly with an actionable message when no default exists;
 *  - every rendered string is masked.
 */
import * as clack from '@clack/prompts';
import pc from 'picocolors';
import { CancelledError, NonInteractiveError } from '../utils/errors.js';
import { mask } from '../utils/mask.js';
import { logger, stripAnsi } from './logger.js';

let interactive = true;

/** Enables/disables prompting. Disabled by `--yes` or a non-TTY stdin. */
export function setInteractive(value: boolean): void {
  interactive = value;
}

export function isInteractive(): boolean {
  return interactive && process.stdin.isTTY === true;
}

function ensureValue<T>(value: T | undefined, what: string, envVar?: string): T {
  if (value === undefined) throw new NonInteractiveError(what, envVar);
  return value;
}

function unwrap<T>(value: T | symbol): T {
  if (clack.isCancel(value)) {
    throw new CancelledError();
  }
  return value as T;
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

const BOX_WIDTH = 46;

/** Renders the rounded box used at the top of each major command. */
export function banner(title: string, subtitle?: string): void {
  const lines = subtitle ? [title, '', subtitle] : [title];
  const inner = BOX_WIDTH - 2;

  logger.print('');
  logger.print(pc.cyan(`╭${'─'.repeat(inner)}╮`));
  for (const line of lines) {
    const visible = stripAnsi(line).length;
    const totalPad = Math.max(0, inner - visible);
    const left = Math.floor(totalPad / 2);
    const right = totalPad - left;
    const content = line ? pc.bold(line) : '';
    logger.print(`${pc.cyan('│')}${' '.repeat(left)}${content}${' '.repeat(right)}${pc.cyan('│')}`);
  }
  logger.print(pc.cyan(`╰${'─'.repeat(inner)}╯`));
  logger.print('');
}

export function heading(title: string): void {
  logger.heading(title);
}

export function note(message: string, title?: string): void {
  if (logger.isJsonMode()) return;
  clack.note(mask(message), title);
}

export function intro(message: string): void {
  if (logger.isJsonMode()) return;
  clack.intro(pc.bgCyan(pc.black(` ${message} `)));
}

export function outro(message: string): void {
  if (logger.isJsonMode()) return;
  clack.outro(mask(message));
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

export interface TextOptions {
  message: string;
  placeholder?: string;
  initialValue?: string;
  defaultValue?: string;
  /** Return an error string to reject, or undefined to accept. */
  validate?: (value: string) => string | undefined;
  /** Used in non-interactive mode; also shown as the default. */
  fallback?: string;
  /** Environment variable that can supply this value in CI. */
  envVar?: string;
}

export async function text(options: TextOptions): Promise<string> {
  const fromEnv = options.envVar ? process.env[options.envVar] : undefined;
  if (fromEnv) return fromEnv;

  if (!isInteractive()) {
    const value = ensureValue(
      options.fallback ?? options.initialValue ?? options.defaultValue,
      options.message,
      options.envVar,
    );
    const error = options.validate?.(value);
    if (error) {
      throw new NonInteractiveError(`${options.message} (${error})`, options.envVar);
    }
    return value;
  }

  const result = await clack.text({
    message: options.message,
    placeholder: options.placeholder,
    initialValue: options.initialValue,
    defaultValue: options.defaultValue,
    validate: (value) => options.validate?.(String(value ?? '')),
  });

  return unwrap(result).trim();
}

export interface PasswordOptions {
  message: string;
  validate?: (value: string) => string | undefined;
  envVar?: string;
  /** Allow an empty answer (meaning "keep existing / skip"). */
  optional?: boolean;
}

/**
 * Prompts for a secret. The value is never echoed and never logged - callers
 * should register it with `registerSecret()` immediately.
 */
export async function password(options: PasswordOptions): Promise<string> {
  const fromEnv = options.envVar ? process.env[options.envVar] : undefined;
  if (fromEnv) return fromEnv.trim();

  if (!isInteractive()) {
    if (options.optional) return '';
    throw new NonInteractiveError(options.message, options.envVar);
  }

  const result = await clack.password({
    message: options.message,
    mask: '•',
    validate: (value) => {
      const text = String(value ?? '');
      if (!text.trim()) {
        return options.optional ? undefined : 'Required.';
      }
      return options.validate?.(text.trim());
    },
  });

  return unwrap(result).trim();
}

export interface SelectOption<T> {
  value: T;
  label: string;
  hint?: string;
}

export async function select<T>(options: {
  message: string;
  options: SelectOption<T>[];
  initialValue?: T;
  fallback?: T;
}): Promise<T> {
  if (!isInteractive()) {
    return ensureValue(options.fallback ?? options.initialValue, options.message);
  }

  const result = await clack.select({
    message: options.message,
    // clack infers its option union from the array; our generic `T` is already
    // the source of truth, so the cast keeps the public API honest.
    options: options.options.map((option) => ({
      value: option.value,
      label: option.label,
      hint: option.hint,
    })) as never,
    initialValue: options.initialValue as never,
  });

  return unwrap(result) as T;
}

export async function multiselect<T>(options: {
  message: string;
  options: SelectOption<T>[];
  initialValues?: T[];
  required?: boolean;
  fallback?: T[];
}): Promise<T[]> {
  if (!isInteractive()) {
    return ensureValue(options.fallback ?? options.initialValues, options.message);
  }

  const result = await clack.multiselect({
    message: options.message,
    options: options.options.map((option) => ({
      value: option.value,
      label: option.label,
      hint: option.hint,
    })) as never,
    initialValues: (options.initialValues ?? []) as never[],
    required: options.required ?? false,
  });

  return unwrap(result) as T[];
}

export async function confirm(options: {
  message: string;
  initialValue?: boolean;
  /** Value assumed under --yes. Defaults to `initialValue`. */
  fallback?: boolean;
}): Promise<boolean> {
  if (!isInteractive()) {
    return options.fallback ?? options.initialValue ?? true;
  }

  const result = await clack.confirm({
    message: options.message,
    initialValue: options.initialValue ?? true,
  });

  return unwrap(result);
}

/**
 * Destructive confirmation: always asks, even under `--yes`, unless the caller
 * passes `force`. Used before deleting credentials or running a migration that
 * would destroy data.
 */
export async function confirmDangerous(options: {
  message: string;
  detail?: string;
  force?: boolean;
}): Promise<boolean> {
  if (options.detail) {
    logger.print('');
    logger.warn(options.detail);
  }
  if (options.force) {
    logger.warn('Proceeding because --force was passed.');
    return true;
  }
  if (!isInteractive()) {
    logger.failure('Refusing to perform a destructive action in non-interactive mode.');
    logger.print('  Re-run interactively, or pass --force if you are certain.');
    return false;
  }

  const result = await clack.confirm({
    message: pc.yellow(options.message),
    initialValue: false,
  });

  return unwrap(result);
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

export interface Spinner {
  start(message?: string): void;
  message(message: string): void;
  stop(message?: string, code?: number): void;
}

/** Spinner that degrades to plain lines when output is not a TTY. */
export function spinner(): Spinner {
  if (!process.stdout.isTTY || logger.isJsonMode() || logger.getLevel() === 'silent') {
    let current = '';
    return {
      start(message = '') {
        current = message;
        if (message) logger.step(message);
      },
      message(message: string) {
        current = message;
      },
      stop(message?: string) {
        if (message && message !== current) logger.step(message);
      },
    };
  }

  const instance = clack.spinner();
  return {
    start(message = '') {
      instance.start(mask(message));
    },
    message(message: string) {
      instance.message(mask(message));
    },
    stop(message?: string, code?: number) {
      instance.stop(message ? mask(message) : undefined, code);
    },
  };
}

/** Runs `task` under a spinner, converting success/failure into a tick/cross. */
export async function withSpinner<T>(
  label: string,
  task: (update: (message: string) => void) => Promise<T>,
): Promise<T> {
  const spin = spinner();
  spin.start(label);
  try {
    const result = await task((message) => spin.message(message));
    spin.stop(`${pc.green('✓')} ${label}`);
    return result;
  } catch (error) {
    spin.stop(`${pc.red('✗')} ${label}`, 1);
    throw error;
  }
}

export { clack };
