/**
 * Post-deployment verification.
 *
 * A deploy that returns a URL is not the same as a deploy that works. We probe
 * the health check path (falling back to the root) and report what we find -
 * a failed probe is a warning, never a rollback: the deployment is already
 * live and the user is better served by an accurate message than by a
 * surprise mutation.
 */
import { VibeError } from '../utils/errors.js';

export interface VerificationResult {
  url: string;
  reachable: boolean;
  status?: number;
  durationMs: number;
  message: string;
  /** Parsed JSON body when the health endpoint returned one. */
  body?: unknown;
}

const PROBE_TIMEOUT = 15_000;
const MAX_ATTEMPTS = 3;

async function probe(url: string, timeout = PROBE_TIMEOUT): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    return await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': 'vibe-deploy/1.0 (+deployment verification)' },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes the deployment. Retries briefly: a fresh deployment can take a few
 * seconds to start answering at the edge.
 */
export async function verifyDeployment(
  baseUrl: string,
  healthCheckPath = '/api/health',
): Promise<VerificationResult> {
  const started = Date.now();
  const base = baseUrl.replace(/\/$/, '');
  const targets = [`${base}${healthCheckPath}`, base];

  let lastMessage = 'No response';
  let lastStatus: number | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    for (const target of targets) {
      try {
        const response = await probe(target);
        lastStatus = response.status;

        if (response.ok) {
          let body: unknown;
          const contentType = response.headers.get('content-type') ?? '';
          if (contentType.includes('application/json')) {
            body = await response.json().catch(() => undefined);
          }

          return {
            url: target,
            reachable: true,
            status: response.status,
            durationMs: Date.now() - started,
            message: `${response.status} ${response.statusText}`,
            body,
          };
        }

        // A 404 on the health path just means the app does not implement one.
        if (response.status === 404 && target !== base) continue;

        lastMessage = `${response.status} ${response.statusText}`;
      } catch (error) {
        lastMessage = error instanceof Error ? error.message : String(error);
      }
    }

    if (attempt < MAX_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }

  return {
    url: base,
    reachable: false,
    status: lastStatus,
    durationMs: Date.now() - started,
    message: lastMessage,
  };
}

/** Throws when the deployment cannot be reached - used by `status --strict`. */
export function assertHealthy(result: VerificationResult): void {
  if (result.reachable) return;

  throw new VibeError('Deployment is not responding', {
    reason: `${result.url} returned: ${result.message}`,
    fix: [
      'Open the URL in a browser to see the error page.',
      'Check the runtime logs in the Vercel dashboard.',
      'Confirm the environment variables are set: vibe-deploy env',
    ],
  });
}
