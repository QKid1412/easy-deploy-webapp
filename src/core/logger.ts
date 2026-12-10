/**
 * The single output channel for the CLI.
 *
 * Nothing in this codebase calls `console.log` directly: every line goes
 * through here so it is masked exactly once, and so `--json` / quiet mode can
 * suppress human output without each call site caring.
 */
import pc from 'picocolors';
import { mask, maskDeep } from '../utils/mask.js';

export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug';

const LEVEL_ORDER: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

export const symbols = {
  success: pc.green('✓'),
  failure: pc.red('✗'),
  warning: pc.yellow('⚠'),
  info: pc.cyan('→'),
  bullet: pc.dim('•'),
  pending: pc.dim('○'),
  arrow: pc.dim('→'),
} as const;

/** Receives every line instead of the process streams (tests). */
export type OutputSink = (line: string, stream: 'stdout' | 'stderr') => void;

class Logger {
  private level: LogLevel = 'info';
  private jsonMode = false;
  private buffer: string[] = [];
  private capturing = false;
  private sink: OutputSink | null = null;
  private consoleSuppressed = false;
  private writes = 0;

  /** Redirects all output to `sink`; pass null to restore the real streams. */
  setSink(sink: OutputSink | null): void {
    this.sink = sink;
  }

  /**
   * While suppressed, info and debug lines are still captured for the deploy
   * log but are not printed. Warnings and errors always print. Beginner-mode
   * deploys use this so a progress view replaces the raw provider output.
   */
  setConsoleSuppressed(value: boolean): void {
    this.consoleSuppressed = value;
  }

  isConsoleSuppressed(): boolean {
    return this.consoleSuppressed;
  }

  /**
   * Increments on every line that reaches the terminal. The progress view
   * compares it between renders to know whether it can redraw in place.
   */
  outputCount(): number {
    return this.writes;
  }

  /** Records output written by something other than the logger (prompts). */
  noteExternalOutput(): void {
    this.writes += 1;
  }

  private write(text: string, stream: 'stdout' | 'stderr'): void {
    this.writes += 1;
    if (this.sink) {
      this.sink(text, stream);
      return;
    }
    (stream === 'stderr' ? process.stderr : process.stdout).write(`${text}\n`);
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  getLevel(): LogLevel {
    return this.level;
  }

  setJsonMode(enabled: boolean): void {
    this.jsonMode = enabled;
    if (enabled) this.level = 'silent';
  }

  isJsonMode(): boolean {
    return this.jsonMode;
  }

  /** Starts collecting every emitted line (used to write a deploy log file). */
  startCapture(): void {
    this.capturing = true;
    this.buffer = [];
  }

  stopCapture(): string {
    this.capturing = false;
    const text = this.buffer.join('\n');
    this.buffer = [];
    return text;
  }

  private shouldLog(level: Exclude<LogLevel, 'silent'>): boolean {
    return LEVEL_ORDER[this.level] >= LEVEL_ORDER[level];
  }

  private emit(line: string, level: Exclude<LogLevel, 'silent'> = 'info'): void {
    const safe = mask(line);
    if (this.capturing) this.buffer.push(stripAnsi(safe));
    if (!this.shouldLog(level)) return;
    if (this.consoleSuppressed && (level === 'info' || level === 'debug')) return;
    this.write(safe, level === 'error' || level === 'warn' ? 'stderr' : 'stdout');
  }

  /** Raw line, no prefix. */
  print(line = ''): void {
    this.emit(line);
  }

  /**
   * Writes a UI line that bypasses console suppression and is not captured in
   * the deploy log - used by the progress view. Still masked.
   */
  render(line = ''): void {
    if (this.jsonMode || this.level === 'silent') return;
    this.write(mask(line), 'stdout');
  }

  /** Writes raw text with no newline (cursor movement for in-place redraws). */
  renderRaw(text: string): void {
    if (this.jsonMode || this.level === 'silent' || this.sink) return;
    process.stdout.write(text);
  }

  /**
   * Raw line on stderr. Error reports use this for every line so the whole
   * report lands on one stream and cannot be interleaved out of order when
   * stdout and stderr are merged by a pipe.
   */
  printError(line = ''): void {
    this.emit(line, 'error');
  }

  info(message: string): void {
    this.emit(`${symbols.info} ${message}`);
  }

  success(message: string): void {
    this.emit(`${symbols.success} ${message}`);
  }

  failure(message: string): void {
    this.emit(`${symbols.failure} ${pc.red(message)}`, 'error');
  }

  warn(message: string): void {
    this.emit(`${symbols.warning} ${pc.yellow(message)}`, 'warn');
  }

  step(message: string): void {
    this.emit(`${symbols.bullet} ${pc.dim(message)}`);
  }

  skipped(message: string): void {
    this.emit(`${symbols.pending} ${pc.dim(message)}`);
  }

  debug(message: string): void {
    this.emit(pc.dim(`[debug] ${message}`), 'debug');
  }

  /** Bold section title after a blank line, e.g. the per-provider deploy blocks. */
  section(title: string): void {
    this.emit('');
    this.emit(pc.bold(title));
  }

  /** Heading with a rule underneath, used at the top of command output. */
  heading(title: string): void {
    this.emit('');
    this.emit(pc.bold(title));
    this.emit(pc.dim('─'.repeat(Math.max(24, title.length + 4))));
  }

  rule(width = 44): void {
    this.emit(pc.dim('─'.repeat(width)));
  }

  /** Key/value line used by `status` and `credentials`. */
  keyValue(key: string, value: string, padding = 18): void {
    this.emit(`  ${pc.dim(key.padEnd(padding))} ${value}`);
  }

  /** Emits raw JSON for --json mode, bypassing level filtering. */
  json(value: unknown): void {
    // Provider error text can echo a credential; JSON output is masked like every other line.
    const text = JSON.stringify(maskDeep(value), null, 2);
    if (this.sink) {
      this.sink(text, 'stdout');
      return;
    }
    process.stdout.write(`${text}\n`);
  }
}

export function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\[[0-9;]*m/g, '');
}

export const logger = new Logger();
export { pc as colors };
