/**
 * `resetDiscoveredCapacity()` wipes any drift in the cached
 * `discovered_max_tokens` back to the advertised limit at the start of each
 * full reindex. Nothing lowers it any more (a chunk that's too long is split
 * and retried instead of shrinking every chunk), but indexes written by
 * older versions can still hold a lowered value.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { bootstrap } from '../../src/pipeline/bootstrap.js';
import { getCapacity, resetDiscoveredCapacity } from '../../src/embeddings/capacity.js';
import type { Embedder } from '../../src/embeddings/types.js';

class StubEmbedder implements Embedder {
  constructor(
    private readonly _model: string,
    private readonly _dim: number = 384,
  ) {}
  async init(): Promise<void> {}
  async embed(): Promise<Float32Array> { return new Float32Array(this._dim); }
  dimensions(): number { return this._dim; }
  modelIdentifier(): string { return this._model; }
  providerName(): string { return 'stub'; }
  async dispose(): Promise<void> {}
}

class TransformersStub extends StubEmbedder {
  readonly extractor: { tokenizer: { model_max_length: number } } | null;
  constructor(modelId: string, modelMaxLength: number | null) {
    super(modelId);
    this.extractor =
      modelMaxLength !== null ? { tokenizer: { model_max_length: modelMaxLength } } : null;
  }
  override providerName(): string { return 'transformers.js'; }
}

function openTestDb(): DatabaseHandle {
  const db = openDb(':memory:');
  bootstrap(db, new StubEmbedder('test/model'));
  return db;
}

function readDiscovered(db: DatabaseHandle, embedder: Embedder): number {
  return (db.prepare(
    'SELECT discovered_max_tokens AS d FROM embedder_capability WHERE embedder_id = ?',
  ).get(embedder.modelIdentifier()) as { d: number }).d;
}

describe('resetDiscoveredCapacity', () => {
  let db: DatabaseHandle;
  beforeEach(() => { db = openTestDb(); });
  afterEach(() => { db.close(); });

  it('resetDiscoveredCapacity wipes drift back to advertised', async () => {
    const emb = new TransformersStub('Xenova/bge-large-en-v1.5', 8192);
    await getCapacity(db, emb);

    // Drift left behind by an older version's ratchet.
    db.prepare('UPDATE embedder_capability SET discovered_max_tokens = 1000 WHERE embedder_id = ?').run(emb.modelIdentifier());
    expect(readDiscovered(db, emb)).toBe(1000);

    // Reset wipes the drift.
    resetDiscoveredCapacity(db, emb);
    expect(readDiscovered(db, emb)).toBe(8192);
  });

  it('resetDiscoveredCapacity is a no-op when no row exists yet (safe to call before getCapacity)', () => {
    const emb = new StubEmbedder('test/uninit');
    expect(() => resetDiscoveredCapacity(db, emb)).not.toThrow();
    const row = db.prepare(
      'SELECT discovered_max_tokens AS d FROM embedder_capability WHERE embedder_id = ?',
    ).get(emb.modelIdentifier());
    expect(row).toBeUndefined();
  });
});
