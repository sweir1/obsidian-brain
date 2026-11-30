/**
 * `embedBatch()` on the remote providers, plus the shared 429/503 retry as
 * seen through each provider's `embed()`.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { OllamaEmbedder } from '../../src/embeddings/ollama.js';
import { OpenAICompatibleEmbedder } from '../../src/embeddings/openai-compatible.js';

afterEach(() => vi.unstubAllGlobals());

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('OllamaEmbedder.embedBatch', () => {
  it('sends one /api/embeddings request per text and returns vectors in input order', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('http://ollama:11434/api/embeddings');
      const body = JSON.parse(String(init?.body)) as { prompt: string; options: { num_ctx: number } };
      expect(body.options.num_ctx).toBe(2048);
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Later prompts resolve first, to prove ordering isn't arrival order.
      const n = Number(body.prompt.replace('search_document: t', ''));
      await new Promise((r) => setTimeout(r, 20 - n));
      inFlight--;
      return json({ embedding: [n, 1, 0] });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const e = new OllamaEmbedder('http://ollama:11434', 'nomic-embed-text', 3, 2048);
    const texts = Array.from({ length: 10 }, (_, i) => `t${i}`);
    const out = await e.embedBatch(texts, 'document');

    expect(fetchSpy).toHaveBeenCalledTimes(10);
    // Vectors come back normalised; the ratio v[0]/v[1] still encodes n.
    expect(out.map((v) => Math.round(v[0]! / v[1]!))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (const v of out) expect(Math.hypot(...v)).toBeCloseTo(1, 5);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('produces exactly the vectors embed() does', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const { prompt } = JSON.parse(String(init?.body)) as { prompt: string };
        return json({ embedding: [prompt.length, 2, 3] });
      }),
    );
    const e = new OllamaEmbedder('http://ollama:11434', 'bge-m3', 3);
    const single = await e.embed('hello world', 'query');
    const [batched] = await e.embedBatch(['hello world'], 'query');
    expect(Array.from(batched!)).toEqual(Array.from(single));
  });

  it('rejects when any item fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const { prompt } = JSON.parse(String(init?.body)) as { prompt: string };
        if (prompt === 'bad') return new Response('input length exceeds the context length', { status: 400 });
        return json({ embedding: [1, 2, 3] });
      }),
    );
    const e = new OllamaEmbedder('http://ollama:11434', 'bge-m3', 3);
    await expect(e.embedBatch(['ok', 'bad', 'ok'])).rejects.toThrow(/HTTP 400/);
  });

  it('retries a 503 (model loading) then succeeds', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(new Response('loading', { status: 503, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(json({ embedding: [1, 2, 3] }));
    vi.stubGlobal('fetch', fetchSpy);
    const e = new OllamaEmbedder('http://ollama:11434', 'bge-m3', 3);
    const v = await e.embed('x');
    // [1, 2, 3] normalised to unit length.
    const n = Math.hypot(1, 2, 3);
    Array.from(v).forEach((x, i) => expect(x).toBeCloseTo([1, 2, 3][i]! / n, 6));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('OpenAICompatibleEmbedder.embedBatch', () => {
  const BASE = 'http://llama:8080';

  it('sends ONE request with input: string[] (prefixed) and maps results by index', async () => {
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(`${BASE}/v1/embeddings`);
      const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
      expect(body.input).toEqual(['search_document: a', 'search_document: b', 'search_document: c']);
      // Out of order on the wire — must be re-sorted by `index`.
      return json({
        data: [
          { index: 2, embedding: [0, 0, 1] },
          { index: 0, embedding: [1, 0, 0] },
          { index: 1, embedding: [0, 1, 0] },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const e = new OpenAICompatibleEmbedder(BASE, 'nomic-ai/nomic-embed-text-v1.5', 3);
    const out = await e.embedBatch(['a', 'b', 'c'], 'document');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(out.map((v) => Array.from(v))).toEqual([
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]);
  });

  it('keeps response order when the server omits index, and normalises each vector', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ data: [{ embedding: [3, 4] }, { embedding: [0, 2] }] })),
    );
    const e = new OpenAICompatibleEmbedder(BASE, 'm', 2);
    const out = await e.embedBatch(['x', 'y']);
    expect(Array.from(out[0]!)).toEqual([expect.closeTo(0.6), expect.closeTo(0.8)]);
    expect(Array.from(out[1]!)).toEqual([0, 1]);
  });

  it('returns [] for an empty batch without a request', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const e = new OpenAICompatibleEmbedder(BASE, 'm', 2);
    expect(await e.embedBatch([])).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects when the vector count does not match the input count', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ data: [{ index: 0, embedding: [1, 0] }] })));
    const e = new OpenAICompatibleEmbedder(BASE, 'm', 2);
    await expect(e.embedBatch(['a', 'b'])).rejects.toThrow(/returned 1 vectors for a batch of 2/);
    // Sticky error surfaces through dimensions() only when the dim is unknown;
    // here it is declared, so dimensions() still answers.
    expect(e.dimensions()).toBe(2);
  });

  it('rejects the whole batch on an HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('too long', { status: 400 })));
    const e = new OpenAICompatibleEmbedder(BASE, 'm');
    await expect(e.embedBatch(['a'])).rejects.toThrow(/HTTP 400/);
    expect(() => e.dimensions()).toThrow(/HTTP 400/);
  });

  it('retries a 429 honouring Retry-After, then succeeds', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(json({ data: [{ index: 0, embedding: [1, 0] }] }));
    vi.stubGlobal('fetch', fetchSpy);
    const e = new OpenAICompatibleEmbedder(BASE, 'm', 2);
    const v = await e.embed('x');
    expect(Array.from(v)).toEqual([1, 0]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
