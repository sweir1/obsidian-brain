import { logger } from '../util/logger.js';

/**
 * Shared HTTP plumbing for the remote embedders (`ollama.ts`,
 * `openai-compatible.ts`): one retry policy for transient server pushback,
 * and a bounded-concurrency mapper for providers whose wire protocol has no
 * batch form.
 *
 * Retry policy:
 *   - Only HTTP 429 (rate limited) and 503 (overloaded / model loading) are
 *     retried. Every other status — including other 4xx such as 400 "input
 *     too long" and 401/404 — is returned to the caller on the first attempt
 *     so its existing error handling (too-long skip, actionable hints) runs
 *     unchanged.
 *   - Network-level failures (fetch rejects: ECONNREFUSED, DNS) are NOT
 *     retried here. They propagate immediately so the indexer's dead-embedder
 *     check can abort the pass instead of stalling on a server that is down.
 *   - The delay honours `Retry-After` (seconds or an HTTP date), capped at
 *     `maxRetryAfterMs`; without the header it backs off exponentially from
 *     `baseDelayMs`, capped at `maxDelayMs`.
 *   - After `maxAttempts` the last response is returned as-is, so the caller
 *     reports the real HTTP 429/503 to the user.
 */

/** Statuses that signal "try again shortly" rather than "this request is wrong". */
export const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 503]);

export interface RetryOptions {
  /** Total attempts including the first. Default 4. */
  maxAttempts?: number;
  /** First backoff delay when the server sends no `Retry-After`. Default 500 ms. */
  baseDelayMs?: number;
  /** Ceiling for the exponential backoff. Default 4000 ms. */
  maxDelayMs?: number;
  /** Ceiling for a server-supplied `Retry-After`. Default 30 000 ms. */
  maxRetryAfterMs?: number;
  /** Injectable sleep, for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULTS = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 4000,
  maxRetryAfterMs: 30_000,
} as const;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parse a `Retry-After` header into milliseconds. Accepts delta-seconds
 * (`"2"`, `"0.5"`) and HTTP dates. Returns null when absent or unparseable;
 * a date in the past yields 0.
 */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === '') return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

/** Exponential backoff for retry number `retry` (1-based), capped. */
export function backoffDelayMs(retry: number, baseDelayMs: number, maxDelayMs: number): number {
  return Math.min(maxDelayMs, baseDelayMs * 2 ** (retry - 1));
}

/**
 * `fetch` with the retry policy described at the top of this module. Returns
 * the final `Response` (successful or not); callers keep their own `!res.ok`
 * handling. Rejects only when `fetch` itself rejects.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: RetryOptions = {},
): Promise<Response> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULTS.maxAttempts);
  const baseDelayMs = options.baseDelayMs ?? DEFAULTS.baseDelayMs;
  const maxDelayMs = options.maxDelayMs ?? DEFAULTS.maxDelayMs;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULTS.maxRetryAfterMs;
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, init);
    if (res.ok || !RETRYABLE_STATUSES.has(res.status) || attempt >= maxAttempts) {
      return res;
    }
    const retryAfter = parseRetryAfter(res.headers?.get('retry-after') ?? null);
    const delay =
      retryAfter !== null
        ? Math.min(retryAfter, maxRetryAfterMs)
        : backoffDelayMs(attempt, baseDelayMs, maxDelayMs);
    // Release the connection before sleeping — an unread body pins the socket.
    await res.body?.cancel().catch(() => undefined);
    logger.warn(
      `embedding server returned HTTP ${res.status} — retrying in ${delay} ms (attempt ${attempt + 1}/${maxAttempts})`,
      { status: res.status, delayMs: delay, attempt: attempt + 1, maxAttempts },
    );
    await sleep(delay);
  }
}

/**
 * Map `items` through `fn` with at most `limit` calls in flight, preserving
 * input order in the result. Rejects with the first error, like
 * `Promise.all`; calls already in flight are allowed to settle but no new
 * ones start.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]!, i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker);
  await Promise.all(workers);
  return results;
}
