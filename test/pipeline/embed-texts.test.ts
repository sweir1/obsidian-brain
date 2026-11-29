import { describe, it, expect, vi } from 'vitest';
import { embedTexts, EMBED_BATCH_SIZE } from '../../src/pipeline/indexer/embed-texts.js';
import type { Embedder } from '../../src/embeddings/types.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';

function vecFor(text: string): Float32Array {
  return new Float32Array([text.length]);
}

/** Per-item embedder that fails for texts in `bad` with `message`. */
class ItemEmbedder extends InstantMockEmbedder {
  calls: string[] = [];
  constructor(
    private readonly bad: Set<string> = new Set(),
    private readonly message = 'input length exceeds the context length',
  ) {
    super();
  }
  override async embed(text: string): Promise<Float32Array> {
    this.calls.push(text);
    if (this.bad.has(text)) throw new Error(this.message);
    return vecFor(text);
  }
}

/** Adds a batch method that rejects when any item is bad. */
class BatchEmbedder extends ItemEmbedder {
  batches: string[][] = [];
  batchImpl?: (texts: string[]) => Promise<Float32Array[]>;
  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.batches.push([...texts]);
    if (this.batchImpl) return this.batchImpl(texts);
    return Promise.all(texts.map((t) => super.embed(t)));
  }
}

describe('embedTexts', () => {
  it('returns [] for no texts without calling the embedder', async () => {
    const e = new BatchEmbedder();
    expect(await embedTexts(e, [], 'document')).toEqual([]);
    expect(e.batches).toHaveLength(0);
    expect(e.calls).toHaveLength(0);
  });

  it('without embedBatch: embeds each text in order, isolating failures', async () => {
    const e = new ItemEmbedder(new Set(['bb']));
    const out = await embedTexts(e, ['a', 'bb', 'ccc'], 'document');
    expect(e.calls).toEqual(['a', 'bb', 'ccc']);
    expect(out[0]).toEqual({ ok: true, vector: vecFor('a') });
    expect(out[1]).toEqual({ ok: false, error: 'input length exceeds the context length' });
    expect(out[2]).toEqual({ ok: true, vector: vecFor('ccc') });
  });

  it('with embedBatch: splits into batches of batchSize', async () => {
    const e = new BatchEmbedder();
    const texts = ['a', 'b', 'c', 'd', 'e'];
    const out = await embedTexts(e, texts, 'document', 2);
    expect(e.batches).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
    expect(out.every((o) => o.ok)).toBe(true);
  });

  it('defaults to EMBED_BATCH_SIZE per batch', async () => {
    const e = new BatchEmbedder();
    const texts = Array.from({ length: EMBED_BATCH_SIZE + 1 }, (_, i) => `t${i}`);
    await embedTexts(e, texts, 'document');
    expect(e.batches.map((b) => b.length)).toEqual([EMBED_BATCH_SIZE, 1]);
  });

  it('a failed batch is retried item by item so only the bad text fails', async () => {
    const e = new BatchEmbedder(new Set(['bad']));
    const out = await embedTexts(e, ['ok1', 'bad', 'ok2', 'ok3'], 'document', 2);
    // Batch 1 ['ok1','bad'] fails → per-item; batch 2 succeeds as a batch.
    expect(e.batches).toEqual([['ok1', 'bad'], ['ok2', 'ok3']]);
    expect(out.map((o) => o.ok)).toEqual([true, false, true, true]);
    expect(out[0]).toEqual({ ok: true, vector: vecFor('ok1') });
  });

  it('a batch returning the wrong number of vectors falls back to per-item', async () => {
    const e = new BatchEmbedder();
    e.batchImpl = async () => [new Float32Array([9])];
    const out = await embedTexts(e, ['a', 'bb'], 'document');
    expect(out).toEqual([
      { ok: true, vector: vecFor('a') },
      { ok: true, vector: vecFor('bb') },
    ]);
  });

  it('re-throws a dead-embedder error from a batch without per-item retries', async () => {
    const e = new BatchEmbedder();
    e.batchImpl = async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    };
    await expect(embedTexts(e, ['a', 'b'], 'document')).rejects.toThrow(/ECONNREFUSED/);
    expect(e.calls).toEqual([]);
  });

  it('re-throws a dead-embedder error from a per-item call', async () => {
    const e = new ItemEmbedder(new Set(['b']), 'getaddrinfo ENOTFOUND ollama');
    await expect(embedTexts(e, ['a', 'b', 'c'], 'document')).rejects.toThrow(/ENOTFOUND/);
    expect(e.calls).toEqual(['a', 'b']);
  });

  it('passes the task type through', async () => {
    const embedBatch = vi.fn(async (texts: string[]) => texts.map(vecFor));
    const e: Embedder = Object.assign(new InstantMockEmbedder(), { embedBatch });
    await embedTexts(e, ['q'], 'query');
    expect(embedBatch).toHaveBeenCalledWith(['q'], 'query');
  });
});
