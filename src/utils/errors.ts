/**
 * Actionable error types.
 *
 * Every failure surfaced to the user should explain WHAT failed, WHY, and HOW
 * to fix it - see docs/TROUBLESHOOTING.md. A bare `throw new Error('failed')`
 * is considered a bug in this codebase.
 */

export interface VibeErrorOptions {
  /** Short explanation of the root cause. */
  reason?: string;
  /** Concrete remediation steps the user can follow. */
  fix?: string | string[];
  /** Documentation link relevant to this failure. */
  docs?: string;
  /** Provider that produced the failure, if any. */
  provider?: string;
  /** Whether any remote state was mutated before the failure. */
  changesMade?: boolean;
  /** Underlying error, kept for --debug output only. */
  cause?: unknown;
  /** HTTP status code when the failure came from a provider API. */
  status?: number;
}

export class VibeError extends Error {
  readonly reason?: string;
  readonly fix: string[];
  readonly docs?: string;
  readonly provider?: string;
  readonly changesMade: boolean;
  readonly status?: number;

  constructor(message: string, options: VibeErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'VibeError';
    this.reason = options.reason;
    this.fix =
      options.fix === undefined ? [] : Array.isArray(options.fix) ? options.fix : [options.fix];
    this.docs = options.docs;
    this.provider = options.provider;
    this.changesMade = options.changesMade ?? false;
    this.status = options.status;
  }
}

/** Raised when credentials are missing or rejected by the provider. */
export class AuthError extends VibeError {
  constructor(provider: string, reason: string, options: VibeErrorOptions = {}) {
    super(provider + ' authentication failed', {
      ...options,
      provider,
      reason,
      fix: options.fix ?? ['Run: vibe-deploy setup', 'Then reconfigure ' + provider + '.'],
    });
    this.name = 'AuthError';
  }
}

/** Raised when the user cancels an interactive prompt. */
export class CancelledError extends VibeError {
  constructor(message = 'Cancelled by user') {
    super(message);
    this.name = 'CancelledError';
  }
}

/** Raised when a command needs input but is running with --yes / in CI. */
export class NonInteractiveError extends VibeError {
  constructor(what: string, envVar?: string) {
    super('Cannot prompt for "' + what + '" in non-interactive mode', {
      reason: 'The CLI is running with --yes or in a non-TTY environment.',
      fix: envVar
        ? ['Set the ' + envVar + ' environment variable', 'or re-run without --yes.']
        : ['Re-run without --yes to answer interactively.'],
    });
    this.name = 'NonInteractiveError';
  }
}

export function isVibeError(error: unknown): error is VibeError {
  return error instanceof VibeError;
}

/** Normalises anything thrown into a message string (never leaks a stack). */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
