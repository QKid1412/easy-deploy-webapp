/**
 * Thin JSON HTTP client used by the providers that talk to documented REST
 * APIs directly (Vercel, Neon, Cloudflare, Render).
 *
 * Responsibilities:
 *  - attach auth headers
 *  - parse JSON safely
 *  - turn non-2xx responses into `VibeError`s with the provider's own message
 *  - mask secrets in anything it throws
 */
import { VibeError } from './errors.js';
import { mask } from './mask.js';

export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  /** Serialised as JSON unless `rawBody` is set. */
  body?: unknown;
  rawBody?: string;
  query?: Record<string, string | number | boolean | undefined>;
  timeout?: number;
  /** Provider label used in error messages. */
  provider?: string;
  /** Status codes to treat as a successful "not found" (returns null). */
  nullOn?: number[];
}

export interface HttpClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  provider?: string;
  timeout?: number;
}

const DEFAULT_TIMEOUT = 60_000;

function buildUrl(
  baseUrl: string,
  path: string,
  query?: HttpRequestOptions['query'],
): string {
  const url = new URL(path.replace(/^\//, ''), baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

/**
 * Extracts the most useful message from a provider error body.
 * Providers disagree on shape, so we probe the common ones.
 */
function extractMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'string' && payload.trim()) return payload.trim().slice(0, 500);
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;

    // Vercel: { error: { code, message } }
    const error = record.error;
    if (error && typeof error === 'object') {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === 'string') return message;
    }
    if (typeof error === 'string') return error;

    // Neon / Render: { message }
    if (typeof record.message === 'string') return record.message;

    // Cloudflare: { errors: [{ code, message }] }
    const errors = record.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const messages = errors
        .map((item) =>
          item && typeof item === 'object' ? String((item as Record<string, unknown>).message ?? '') : '',
        )
        .filter(Boolean);
      if (messages.length > 0) return messages.join('; ');
    }

    if (typeof record.error_description === 'string') return record.error_description;
  }
  return fallback;
}

export class HttpClient {
  private readonly baseUrl: string;
  private readonly baseHeaders: Record<string, string>;
  private readonly provider: string;
  private readonly timeout: number;

  constructor(options: HttpClientOptions) {
    this.baseUrl = options.baseUrl;
    this.baseHeaders = options.headers ?? {};
    this.provider = options.provider ?? 'API';
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT;
  }

  async request<T = unknown>(path: string, options: HttpRequestOptions = {}): Promise<T> {
    const url = buildUrl(this.baseUrl, path, options.query);
    const method = options.method ?? 'GET';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeout ?? this.timeout);

    const headers: Record<string, string> = {
      accept: 'application/json',
      ...this.baseHeaders,
      ...options.headers,
    };

    let body: string | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody;
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers['content-type'] = headers['content-type'] ?? 'application/json';
    }

    let response: Response;
    let text: string;
    try {
      response = await fetch(url, { method, headers, body, signal: controller.signal });
      // The timeout covers the body too: a stalled response must not hang.
      text = await response.text();
    } catch (cause) {
      const aborted = cause instanceof Error && cause.name === 'AbortError';
      throw new VibeError(`${this.provider} request failed`, {
        provider: this.provider,
        reason: aborted
          ? `Request to ${mask(url)} timed out.`
          : `Could not reach ${mask(url)}: ${mask(cause instanceof Error ? cause.message : String(cause))}`,
        fix: [
          'Check your internet connection or proxy settings.',
          'Run: vibe-deploy doctor',
        ],
        cause,
      });
    } finally {
      clearTimeout(timer);
    }

    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }

    if (options.nullOn?.includes(response.status)) {
      return null as T;
    }

    if (!response.ok) {
      const message = extractMessage(payload, `${response.status} ${response.statusText}`);
      throw new VibeError(`${this.provider} API error (${response.status})`, {
        provider: this.provider,
        reason: mask(message),
        fix: httpFixHint(response.status, this.provider),
        status: response.status,
      });
    }

    return payload as T;
  }

  get<T>(path: string, options: HttpRequestOptions = {}): Promise<T> {
    return this.request<T>(path, { ...options, method: 'GET' });
  }

  post<T>(path: string, body?: unknown, options: HttpRequestOptions = {}): Promise<T> {
    return this.request<T>(path, { ...options, method: 'POST', body });
  }

  patch<T>(path: string, body?: unknown, options: HttpRequestOptions = {}): Promise<T> {
    return this.request<T>(path, { ...options, method: 'PATCH', body });
  }

  put<T>(path: string, body?: unknown, options: HttpRequestOptions = {}): Promise<T> {
    return this.request<T>(path, { ...options, method: 'PUT', body });
  }

  delete<T>(path: string, options: HttpRequestOptions = {}): Promise<T> {
    return this.request<T>(path, { ...options, method: 'DELETE' });
  }
}

function httpFixHint(status: number, provider: string): string[] {
  if (status === 401 || status === 403) {
    return [
      `Your ${provider} credentials were rejected or lack the required scope.`,
      'Run: vibe-deploy setup',
      `Then reconfigure ${provider}.`,
    ];
  }
  if (status === 404) {
    return ['The requested resource does not exist, or your token cannot see it.'];
  }
  if (status === 409) {
    return ['A resource with that name already exists. Re-run to reuse it.'];
  }
  if (status === 429) {
    return ['Rate limited by the provider. Wait a minute and try again.'];
  }
  if (status >= 500) {
    return [`${provider} is having an outage or a transient failure. Retry shortly.`];
  }
  return [];
}

/** Retries a request for transient failures (429 / 5xx / network). */
export async function withRetry<T>(
  operation: () => Promise<T>,
  { attempts = 3, baseDelayMs = 500 }: { attempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isTransient(error) || attempt === attempts) break;
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }

  throw lastError;
}

/**
 * Worth retrying: rate limits, server errors, and network failures. HttpClient
 * puts the status on `status` and the network cause in `reason`, so both are
 * checked - the message alone is just "<provider> request failed".
 */
export function isTransient(error: unknown): boolean {
  if (error instanceof VibeError && error.status !== undefined) {
    return error.status === 429 || error.status >= 500;
  }
  const text = [
    error instanceof Error ? error.message : String(error),
    error instanceof VibeError ? (error.reason ?? '') : '',
  ].join('\n');
  // A build that ran past its limit is not a network blip: retrying it would
  // wait the whole limit again.
  if (/timed out waiting for the (?:vercel build|render deploy)/i.test(text)) return false;
  return /\((?:429|500|502|503|504)\)|timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|could not reach/i.test(text);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
