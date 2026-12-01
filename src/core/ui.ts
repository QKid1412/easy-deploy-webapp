/**
 * Interactive UI kit.
 *
 * Wraps @clack/prompts so that:
 *  - cancelling (Ctrl+C / Esc) raises `CancelledError` instead of returning a
 *    sentinel every call site would have to remember to check;
 *  - `--yes` / non-TTY environments fall back to explicit defaults, and fail
 *    loudly with an actionable message when no default exists;
 *  - prompts marked `advanced` resolve to their recommended default in
 *    Beginner Mode, so a beginner is never asked about regions or scopes;
 *  - every rendered string is masked;
 *  - tests can drive every prompt through `setPromptDriver()`.
 */
import * as clack from '@clack/prompts';
import pc from 'picocolors';
import { CancelledError, NonInteractiveError } from '../utils/errors.js';
import { mask } from '../utils/mask.js';
import { logger, stripAnsi } from './logger.js';
import { isBeginner } from './mode.js';

let interactive = true;

/** Enables/disables prompting. Disabled by `--yes` or a non-TTY stdin. */
export function setInteractive(value: boolean): void {
  interactive = value;
}

export function isInteractive(): boolean {
  return interactive && (driver !== null || process.stdin.isTTY === true);
}

function ensureValue<T>(value: T | undefined, what: string, envVar?: string): T {
  if (value === undefined) throw new NonInteractiveError(what, envVar);
  return value;
}

function unwrap<T>(value: T | symbol): T {
  logger.noteExternalOutput();
  if (clack.isCancel(value)) {
    throw new CancelledError();
  }
  return value as T;
}

// ---------------------------------------------------------------------------
// Scripted prompts (tests)
// ---------------------------------------------------------------------------

export type PromptKind = 'select' | 'multiselect' | 'text' | 'password' | 'confirm';

export interface PromptRequest {
  kind: PromptKind;
  message: string;
  options?: Array<SelectOption<unknown>>;
  initialValue?: unknown;
}

/** Answers a prompt. Return `CANCEL` to simulate Ctrl+C. */
export type PromptDriver = (request: PromptRequest) => unknown | Promise<unknown>;

export const CANCEL = Symbol('cancel');

let driver: PromptDriver | null = null;

/**
 * Routes every prompt through `value` instead of the terminal. Used by the
 * user-journey tests to script a whole wizard.
 */
export function setPromptDriver(value: PromptDriver | null): void {
  driver = value;
}

async function drive<T>(request: PromptRequest): Promise<T> {
  const answer = await (driver as PromptDriver)({ ...request, message: stripAnsi(request.message) });
  if (answer === CANCEL) throw new CancelledError();
  return answer as T;
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

const BOX_WIDTH = 46;

/** Visible width, counting emoji as two columns. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of stripAnsi(text)) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0xfe0f || code === 0x200d) continue;
    // Pictographic emoji (🚀 🎉 🗄️ ...) render two columns wide; ✓ ✗ → do not.
    width += code >= 0x1f000 ? 2 : 1;
  }
  return width;
}

/** Renders the rounded box used at the top of each major command. */
export function banner(title: string, subtitle?: string): void {
  const lines = subtitle ? ['', title, '', subtitle, ''] : [title];
  const inner = BOX_WIDTH - 2;

  logger.print('');
  logger.print(pc.cyan(`╭${'─'.repeat(inner)}╮`));
  for (const line of lines) {
    const visible = displayWidth(line);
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

/** A titled card with a heavy rule above and below, used by the wizards. */
export function card(title: string, body: string[]): void {
  logger.print('');
  logger.print(pc.dim('━'.repeat(40)));
  logger.print(pc.bold(title));
  logger.print('');
  for (const line of body) logger.print(line);
  logger.print(pc.dim('━'.repeat(40)));
}

/** Clack's boxed notes write straight to stdout; tests route them via the logger. */
function useClackFraming(): boolean {
  return driver === null && !logger.isConsoleSuppressed();
}

export function note(message: string, title?: string): void {
  if (logger.isJsonMode()) return;
  if (!useClackFraming()) {
    if (title) logger.print(pc.bold(title));
    for (const line of message.split('\n')) logger.print(`  ${line}`);
    return;
  }
  clack.note(mask(message), title);
  logger.noteExternalOutput();
}

export function intro(message: string): void {
  if (logger.isJsonMode()) return;
  if (!useClackFraming()) {
    logger.print(message);
    return;
  }
  clack.intro(pc.bgCyan(pc.black(` ${message} `)));
  logger.noteExternalOutput();
}

export function outro(message: string): void {
  if (logger.isJsonMode()) return;
  if (!useClackFraming()) {
    logger.print(message);
    return;
  }
  clack.outro(mask(message));
  logger.noteExternalOutput();
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

/**
 * `advanced: true` marks a question a beginner should never have to answer
 * (region, team, visibility, auth method...). In Beginner Mode it resolves to
 * the recommended default without asking.
 */
interface AdvancedFlag {
  advanced?: boolean;
}

function skipAsAdvanced(options: AdvancedFlag): boolean {
  return Boolean(options.advanced) && isBeginner();
}

export interface TextOptions extends AdvancedFlag {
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

  const preset = options.fallback ?? options.initialValue ?? options.defaultValue;

  if (!isInteractive() || (skipAsAdvanced(options) && preset !== undefined)) {
    const value = ensureValue(preset, options.message, options.envVar);
    const error = options.validate?.(value);
    if (error) {
      throw new NonInteractiveError(`${options.message} (${error})`, options.envVar);
    }
    return value;
  }

  if (driver) {
    const value = String(
      (await drive<string>({ kind: 'text', message: options.message, initialValue: options.initialValue })) ??
        options.defaultValue ??
        '',
    ).trim();
    const error = options.validate?.(value);
    if (error) throw new Error(`Scripted answer "${value}" for "${options.message}" was rejected: ${error}`);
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

export interface PasswordOptions extends AdvancedFlag {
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

  // Only optional secrets can be skipped - a required key always has to be asked.
  if (options.optional && skipAsAdvanced(options)) return '';

  if (driver) {
    const value = String((await drive<string>({ kind: 'password', message: options.message })) ?? '').trim();
    if (!value && !options.optional) throw new Error(`Scripted answer for "${options.message}" was empty.`);
    const error = value ? options.validate?.(value) : undefined;
    if (error) throw new Error(`Scripted answer for "${options.message}" was rejected: ${error}`);
    return value;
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

export async function select<T>(
  options: {
    message: string;
    options: SelectOption<T>[];
    initialValue?: T;
    fallback?: T;
    /**
     * Answer used when an `advanced` question is skipped in Beginner Mode,
     * when it should differ from the --yes fallback (e.g. "paste a key",
     * matching the instructions the wizard just showed).
     */
    beginnerDefault?: T;
  } & AdvancedFlag,
): Promise<T> {
  if (!isInteractive()) {
    return ensureValue(options.fallback ?? options.initialValue, options.message);
  }
  if (skipAsAdvanced(options)) {
    const preset = options.beginnerDefault ?? options.fallback ?? options.initialValue;
    if (preset !== undefined) return preset;
  }

  if (driver) {
    const answer = await drive<T>({
      kind: 'select',
      message: options.message,
      options: options.options as Array<SelectOption<unknown>>,
      initialValue: options.initialValue,
    });
    if (!options.options.some((option) => option.value === answer)) {
      throw new Error(
        `Scripted answer ${JSON.stringify(answer)} is not an option for "${stripAnsi(options.message)}". ` +
          `Options: ${options.options.map((option) => JSON.stringify(option.value)).join(', ')}`,
      );
    }
    return answer;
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

export async function multiselect<T>(
  options: {
    message: string;
    options: SelectOption<T>[];
    initialValues?: T[];
    required?: boolean;
    fallback?: T[];
  } & AdvancedFlag,
): Promise<T[]> {
  if (!isInteractive() || (skipAsAdvanced(options) && (options.initialValues ?? options.fallback))) {
    return ensureValue(options.fallback ?? options.initialValues, options.message);
  }

  if (driver) {
    return drive<T[]>({
      kind: 'multiselect',
      message: options.message,
      options: options.options as Array<SelectOption<unknown>>,
      initialValue: options.initialValues,
    });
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

export async function confirm(
  options: {
    message: string;
    initialValue?: boolean;
    /** Value assumed under --yes. Defaults to `initialValue`. */
    fallback?: boolean;
  } & AdvancedFlag,
): Promise<boolean> {
  if (!isInteractive() || skipAsAdvanced(options)) {
    return options.fallback ?? options.initialValue ?? true;
  }

  if (driver) {
    return Boolean(
      await drive<boolean>({ kind: 'confirm', message: options.message, initialValue: options.initialValue ?? true }),
    );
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
 *
 * With `phrase`, a yes/no is not enough: the user must type the phrase
 * exactly. Irreversible operations use this so a stray Enter can never
 * destroy anything.
 */
export async function confirmDangerous(options: {
  message: string;
  detail?: string;
  force?: boolean;
  /** Exact text the user must type, e.g. "DELETE PRODUCTION DATA". */
  phrase?: string;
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

  if (options.phrase) {
    logger.print('');
    logger.print(pc.yellow(`⚠️  ${stripAnsi(options.message)}`));
    logger.print('');
    logger.print(pc.bold('This cannot be undone.'));
    logger.print('');
    logger.print('Type:');
    logger.print('');
    logger.print(`  ${pc.bold(pc.red(options.phrase))}`);
    logger.print('');
    logger.print(pc.dim('to continue, or press Enter to cancel.'));

    const typed = await text({
      message: 'Confirmation',
      placeholder: options.phrase,
      defaultValue: '',
    });
    const approved = typed === options.phrase;
    if (!approved) logger.print(pc.dim('That did not match - nothing was changed.'));
    return approved;
  }

  if (driver) {
    return Boolean(await drive<boolean>({ kind: 'confirm', message: options.message, initialValue: false }));
  }

  const result = await clack.confirm({
    message: pc.yellow(options.message),
    initialValue: false,
  });

  return unwrap(result);
}

/**
 * A "button": the wizard's `[I'm ready →]` moment. Resolves to the chosen
 * value; the first option is the default under --yes.
 */
export async function buttons<T>(message: string, choices: SelectOption<T>[]): Promise<T> {
  return select<T>({
    message,
    options: choices,
    initialValue: choices[0]?.value,
    fallback: choices[0]?.value,
  });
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
  if (
    !process.stdout.isTTY ||
    logger.isJsonMode() ||
    logger.getLevel() === 'silent' ||
    logger.isConsoleSuppressed() ||
    driver !== null
  ) {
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
      logger.noteExternalOutput();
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
