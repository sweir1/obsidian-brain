/**
 * IndexPipeline write atomicity and batched embedding.
 *
 *   - Each note's writes land in one transaction: a dead-embedder abort (or
 *     any failure before commit) leaves no partial rows for that note.
 *   - Embedders exposing `embedBatch()` are used for a note's chunks, with
 *     identical stats and per-chunk failure isolation.
 *   - `groupEdgesBySource` keeps each source's edge order.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { bootstrap } from '../../src/pipeline/bootstrap.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';
import { groupEdgesBySource } from '../../src/pipeline/indexer/index.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';

const FILLER = 'This section has enough content to pass the minimum chunk character threshold.';

function multiSection(n: number, tag = ''): string {
  return Array.from({ length: n }, (_, i) => `# Section ${i + 1}${tag}\n\n${FILLER}\n`).join('\n');
}

function count(db: DatabaseHandle, sql: string, ...args: unknown[]): number {
  return (db.prepare(sql).get(...args) as { n: number }).n;
}

/** Fails the note-level embed (the last call for a note) with a dead error. */
class DeadOnNoteLevelEmbedder extends InstantMockEmbedder {
  override async embed(text: string): Promise<Float32Array> {
    // Note-level text is built by buildEmbeddingText and starts with the title;
    // chunk texts start with the heading breadcrumb. Fail only the note-level one.
    if (text.startsWith('Doomed')) throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    return new Float32Array(384);
  }
}

/** Batch-capable mock: records batch sizes, rejects a batch containing `poison`. */
class BatchMockEmbedder extends InstantMockEmbedder {
  batchSizes: number[] = [];
  singleCalls = 0;
  constructor(private readonly poison?: string) {
    super();
  }
  override async embed(text: string): Promise<Float32Array> {
    this.singleCalls++;
    if (this.poison && text.includes(this.poison)) throw new Error('input length exceeds the context length');
    return new Float32Array(384);
  }
  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.batchSizes.push(texts.length);
    if (this.poison && texts.some((t) => t.includes(this.poison!))) {
      throw new Error('HTTP 400: input length exceeds the context length');
    }
    return texts.map(() => new Float32Array(384));
  }
}

describe('IndexPipeline — per-note transaction', () => {
  let db: DatabaseHandle;
  let vault: string;

  beforeEach(() => {
    db = openDb(':memory:');
    bootstrap(db, new InstantMockEmbedder());
    vault = mkdtempSync(join(tmpdir(), 'obs-brain-atomic-'));
  });

  afterEach(() => {
    db.close();
    rmSync(vault, { recursive: true, force: true });
  });

  it('a dead embedder mid-note writes nothing for that note', async () => {
    writeFileSync(join(vault, 'Doomed.md'), `${multiSection(3)}\n[[Other]]\n`);
    const pipeline = new IndexPipeline(db, new DeadOnNoteLevelEmbedder());
    await expect(pipeline.index(vault)).rejects.toThrow('ECONNREFUSED');

    // Chunk embeds succeeded before the abort, but none of the note's rows
    // were committed.
    expect(count(db, 'SELECT COUNT(*) AS n FROM nodes WHERE id = ?', 'Doomed.md')).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS n FROM chunks WHERE node_id = ?', 'Doomed.md')).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS n FROM edges WHERE source_id = ?', 'Doomed.md')).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS n FROM sync WHERE path = ?', 'Doomed.md')).toBe(0);
  });

  it('a dead embedder on re-index leaves the previous version intact', async () => {
    const path = join(vault, 'Doomed.md');
    writeFileSync(path, multiSection(2));
    await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    const before = db.prepare('SELECT id, content_hash FROM chunks ORDER BY id').all();
    const mtimeBefore = count(db, 'SELECT mtime AS n FROM sync WHERE path = ?', 'Doomed.md');

    writeFileSync(path, multiSection(4, ' edited'));
    const future = new Date(Date.now() + 60_000);
    utimesSync(path, future, future);
    await expect(new IndexPipeline(db, new DeadOnNoteLevelEmbedder()).index(vault)).rejects.toThrow(
      'ECONNREFUSED',
    );

    expect(db.prepare('SELECT id, content_hash FROM chunks ORDER BY id').all()).toEqual(before);
    expect(count(db, 'SELECT mtime AS n FROM sync WHERE path = ?', 'Doomed.md')).toBe(mtimeBefore);
  });
});

describe('IndexPipeline — batched embedding', () => {
  let db: DatabaseHandle;
  let vault: string;

  beforeEach(() => {
    db = openDb(':memory:');
    bootstrap(db, new InstantMockEmbedder());
    vault = mkdtempSync(join(tmpdir(), 'obs-brain-batch-'));
  });

  afterEach(() => {
    db.close();
    rmSync(vault, { recursive: true, force: true });
  });

  it('uses embedBatch for chunks and reports the same stats as per-item embedding', async () => {
    writeFileSync(join(vault, 'a.md'), `${multiSection(3)}\n[[b]]\n`);
    writeFileSync(join(vault, 'b.md'), multiSection(2));

    const batch = new BatchMockEmbedder();
    const batchStats = await new IndexPipeline(db, batch).index(vault);

    const db2 = openDb(':memory:');
    bootstrap(db2, new InstantMockEmbedder());
    const itemStats = await new IndexPipeline(db2, new InstantMockEmbedder()).index(vault);
    db2.close();

    expect(batchStats).toEqual(itemStats);
    // One batch per note (chunks), plus one single embed per note (note-level).
    expect(batch.batchSizes).toHaveLength(2);
    expect(batch.batchSizes.reduce((a, b) => a + b, 0)).toBe(batchStats.chunksOk);
    expect(batch.singleCalls).toBe(2);
    expect(count(db, 'SELECT COUNT(*) AS n FROM chunks_vec')).toBe(batchStats.chunksOk);
  });

  it('a bad chunk in a batch only skips itself', async () => {
    const body = [
      `# One\n\n${FILLER}\n`,
      `# Two POISON\n\n${FILLER}\n`,
      `# Three\n\n${FILLER}\n`,
    ].join('\n');
    writeFileSync(join(vault, 'n.md'), body);

    const embedder = new BatchMockEmbedder('POISON');
    const stats = await new IndexPipeline(db, embedder).index(vault);

    expect(stats.chunksSkipped).toBe(1);
    expect(stats.chunksOk).toBe(2);
    expect(stats.nodesIndexed).toBe(1);
    const failed = db
      .prepare("SELECT chunk_id, reason FROM failed_chunks WHERE note_id = 'n.md' AND reason = 'too-long'")
      .all() as Array<{ chunk_id: string; reason: string }>;
    expect(failed).toHaveLength(1);
    // The failed chunk's row exists (so it isn't retried until it changes) but
    // has no vector; the other two have vectors.
    expect(count(db, "SELECT COUNT(*) AS n FROM chunks WHERE node_id = 'n.md'")).toBe(3);
    expect(count(db, 'SELECT COUNT(*) AS n FROM chunks_vec')).toBe(2);
  });

  it('unchanged chunks are not re-embedded on a second pass', async () => {
    const path = join(vault, 'n.md');
    writeFileSync(path, multiSection(3));
    await new IndexPipeline(db, new BatchMockEmbedder()).index(vault);

    // Touch the file without changing content → mtime moves, hashes match.
    const future = new Date(Date.now() + 60_000);
    utimesSync(path, future, future);
    const embedder = new BatchMockEmbedder();
    const stats = await new IndexPipeline(db, embedder).index(vault);

    expect(stats.nodesIndexed).toBe(1);
    expect(stats.chunksOk).toBe(3);
    expect(embedder.batchSizes).toEqual([]);
    expect(embedder.singleCalls).toBe(1); // note-level only
  });
});

describe('groupEdgesBySource', () => {
  it('groups by source and preserves order within each source', () => {
    const e = (s: string, t: string) => ({ sourceId: s, targetId: t, context: `${s}->${t}` });
    const grouped = groupEdgesBySource([e('a', 'x'), e('b', 'y'), e('a', 'z'), e('a', 'x')]);
    expect([...grouped.keys()]).toEqual(['a', 'b']);
    expect(grouped.get('a')!.map((x) => x.targetId)).toEqual(['x', 'z', 'x']);
    expect(grouped.get('b')!.map((x) => x.targetId)).toEqual(['y']);
    expect(grouped.get('c')).toBeUndefined();
  });
});
