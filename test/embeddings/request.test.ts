import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  parseRetryAfter,
  backoffDelayMs,
  fetchWithRetry,
  mapWithConcurrency,
  RETRYABLE_STATUSES,
} from '../../src/embeddings/request.js';

function res(status: number, headers: Record<string, string> = {}, body = ''): Response {
  return new Response(body, { status, headers });
}

describe('parseRetryAfter', () => {
  it('returns null for a missing or blank header', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('   ')).toBeNull();
  });

  it('parses delta-seconds, including fractions', () => {
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter('0')).toBe(0);
    expect(parseRetryAfter('0.5')).toBe(500);
  });

  it('parses an HTTP date relative to now, clamping past dates to 0', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:03 GMT', now)).toBe(3000);
    expect(parseRetryAfter('Wed, 31 Dec 2025 23:59:00 GMT', now)).toBe(0);
  });

  it('returns null for garbage', () => {
    expect(parseRetryAfter('soon')).toBeNull();
  });
});

describe('backoffDelayMs', () => {
  it('doubles per retry and caps', () => {
    expect(backoffDelayMs(1, 500, 4000)).toBe(500);
    expect(backoffDelayMs(2, 500, 4000)).toBe(1000);
    expect(backoffDelayMs(3, 500, 4000)).toBe(2000);
    expect(backoffDelayMs(5, 500, 4000)).toBe(4000);
  });
});

describe('fetchWithRetry', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('only treats 429 and 503 as retryable', () => {
    expect([...RETRYABLE_STATUSES].sort()).toEqual([429, 503]);
  });

  it('returns the first successful response without sleeping', async () => {
    const fetchSpy = vi.fn(async () => res(200, {}, 'ok'));
    vi.stubGlobal('fetch', fetchSpy);
    const sleep = vi.fn(async (_ms: number) => {});
    const r = await fetchWithRetry('http://x/embed', { method: 'POST' }, { sleep });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('honours Retry-After seconds on 429, then succeeds', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(res(429, { 'Retry-After': '2' }))
      .mockResolvedValueOnce(res(200));
    vi.stubGlobal('fetch', fetchSpy);
    const sleep = vi.fn(async (_ms: number) => {});
    const r = await fetchWithRetry('http://x/embed', { method: 'POST' }, { sleep });
    expect(r.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('backs off exponentially on 503 without Retry-After', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(res(200));
    vi.stubGlobal('fetch', fetchSpy);
    const sleep = vi.fn(async (_ms: number) => {});
    const r = await fetchWithRetry('http://x', {}, { sleep, baseDelayMs: 100, maxDelayMs: 1000 });
    expect(r.status).toBe(200);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([100, 200]);
  });

  it('caps a huge Retry-After', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(res(429, { 'Retry-After': '3600' }))
      .mockResolvedValueOnce(res(200));
    vi.stubGlobal('fetch', fetchSpy);
    const sleep = vi.fn(async (_ms: number) => {});
    await fetchWithRetry('http://x', {}, { sleep, maxRetryAfterMs: 5000 });
    expect(sleep).toHaveBeenCalledWith(5000);
  });

  it('gives up after maxAttempts and returns the last retryable response', async () => {
    const fetchSpy = vi.fn(async () => res(503, {}, 'still loading'));
    vi.stubGlobal('fetch', fetchSpy);
    const sleep = vi.fn(async (_ms: number) => {});
    const r = await fetchWithRetry('http://x', {}, { sleep, maxAttempts: 3 });
    expect(r.status).toBe(503);
    expect(await r.text()).toBe('still loading');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('does not retry other 4xx/5xx statuses', async () => {
    for (const status of [400, 401, 404, 500]) {
      const fetchSpy = vi.fn(async () => res(status));
      vi.stubGlobal('fetch', fetchSpy);
      const sleep = vi.fn(async (_ms: number) => {});
      const r = await fetchWithRetry('http://x', {}, { sleep });
      expect(r.status).toBe(status);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    }
  });

  it('propagates network errors immediately (no retry)', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const sleep = vi.fn(async (_ms: number) => {});
    await expect(fetchWithRetry('http://x', {}, { sleep })).rejects.toThrow(/ECONNREFUSED/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('uses a real timer when no sleep is injected', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(res(429, { 'Retry-After': '0' }))
      .mockResolvedValueOnce(res(200));
    vi.stubGlobal('fetch', fetchSpy);
    const r = await fetchWithRetry('http://x', {});
    expect(r.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('mapWithConcurrency', () => {
  it('preserves input order', async () => {
    const out = await mapWithConcurrency([30, 10, 20], 3, async (ms, i) => {
      await new Promise((r) => setTimeout(r, ms));
      return `${i}:${ms}`;
    });
    expect(out).toEqual(['0:30', '1:10', '2:20']);
  });

  it('never exceeds the concurrency limit', async () => {
    let inFlight = 0;
    let peak = 0;
    await mapWithConcurrency(Array.from({ length: 10 }, (_, i) => i), 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return n;
    });
    expect(peak).toBe(3);
  });

  it('returns [] for no items', async () => {
    const fn = vi.fn(async (n: number) => n);
    expect(await mapWithConcurrency([], 4, fn)).toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects with the first error and starts no new items', async () => {
    const started: number[] = [];
    await expect(
      mapWithConcurrency([0, 1, 2, 3, 4, 5], 1, async (n) => {
        started.push(n);
        if (n === 1) throw new Error('boom');
        return n;
      }),
    ).rejects.toThrow('boom');
    expect(started).toEqual([0, 1]);
  });
});
