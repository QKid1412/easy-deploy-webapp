/**
 * The single output channel for the CLI.
 *
 * Nothing in this codebase calls `console.log` directly: every line goes
 * through here so it is masked exactly once, and so `--json` / quiet mode can
 * suppress human output without each call site caring.
 */
import pc from 'picocolors';
import { mask } from '../utils/mask.js';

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

class Logger {
  private level: LogLevel = 'info';
  private jsonMode = false;
  private buffer: string[] = [];
  private capturing = false;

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
    const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    stream.write(`${safe}\n`);
  }

  /** Raw line, no prefix. */
  print(line = ''): void {
    this.emit(line);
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

  /** Section heading with an underline, e.g. the per-provider deploy blocks. */
  section(title: string): void {
    this.emit('');
    this.emit(pc.bold(title));
  }

  /** Heading with a rule underneath, used by setup screens. */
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
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  }
}

export function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\[[0-9;]*m/g, '');
}

export const logger = new Logger();
export { pc as colors };
