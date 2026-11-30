/**
 * Failed embeddings must not be forgotten, and an unreachable server must
 * stop the pass:
 *
 *  - a chunk whose embed failed for a passing reason (server error, rate
 *    limit) is retried on the next pass, even though its text is unchanged;
 *  - a chunk that's too long for the model is NOT retried every pass;
 *  - once a chunk embeds, its old failure record is cleared;
 *  - Node's fetch reports a refused connection as "fetch failed" with the
 *    code on `err.cause` — that must still abort the pass;
 *  - a vector the index rejects (wrong dimension) skips that chunk only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { bootstrap } from '../../src/pipeline/bootstrap.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';
import { isDeadEmbedderFailure } from '../../src/pipeline/indexer/embedder-errors.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';

const FILLER = 'This section has enough content to pass the minimum chunk character threshold.';
const NOTE = [1, 2, 3].map((i) => `# Section ${i}\n\n${FILLER}\n`).join('\n');

class FailingEmbedder extends InstantMockEmbedder {
  calls = 0;
  constructor(private readonly fail: () => Error) {
    super();
  }
  override async embed(): Promise<Float32Array> {
    this.calls++;
    throw this.fail();
  }
}

class CountingEmbedder extends InstantMockEmbedder {
  calls = 0;
  override async embed(text: string, taskType?: 'document' | 'query'): Promise<Float32Array> {
    this.calls++;
    return super.embed(text, taskType);
  }
}

/** Like Node's fetch on a refused connection. */
function fetchFailed(): Error {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' });
  return new TypeError('fetch failed', { cause });
}

describe('embedding failures', () => {
  let db: DatabaseHandle;
  let vault: string;

  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const vectors = () => count('SELECT COUNT(*) AS n FROM chunks_vec');
  const chunkFailures = () => count("SELECT COUNT(*) AS n FROM failed_chunks WHERE chunk_id NOT LIKE '%#note'");
  // A new mtime makes the indexer re-read the note; its chunks' text is unchanged.
  const touch = () => {
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(vault, 'note.md'), later, later);
  };

  beforeEach(() => {
    db = openDb(':memory:');
    bootstrap(db, new InstantMockEmbedder());
    vault = mkdtempSync(join(tmpdir(), 'ob-embed-recovery-'));
    writeFileSync(join(vault, 'note.md'), NOTE);
  });

  afterEach(() => {
    db.close();
    rmSync(vault, { recursive: true, force: true });
  });

  it('retries chunks that failed with a passing error, and clears their failure records', async () => {
    const first = await new IndexPipeline(db, new FailingEmbedder(() => new Error('HTTP 500 Internal Server Error'))).index(vault);
    expect(first.chunksSkipped).toBeGreaterThan(0);
    expect(vectors()).toBe(0);
    expect(chunkFailures()).toBe(first.chunksSkipped);

    touch();
    const second = await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    expect(second.chunksSkipped).toBe(0);
    expect(vectors()).toBe(first.chunksSkipped);
    expect(count('SELECT COUNT(*) AS n FROM failed_chunks')).toBe(0);
  });

  it('does not retry chunks that never fit, even after splitting, on every pass', async () => {
    await new IndexPipeline(db, new FailingEmbedder(() => new Error('input length exceeds the context length'))).index(vault);
    const recorded = chunkFailures();
    expect(recorded).toBeGreaterThan(0);
    const reasons = db.prepare('SELECT DISTINCT reason FROM failed_chunks').all() as Array<{ reason: string }>;
    expect(reasons).toEqual([{ reason: 'too-long-unsplittable' }]);

    touch();
    const counting = new CountingEmbedder();
    await new IndexPipeline(db, counting).index(vault);
    // The note is unchanged and every piece is already known not to fit:
    // no embedder calls at all.
    expect(counting.calls).toBe(0);
    expect(chunkFailures()).toBe(recorded);
  });

  it('stops the pass when the server refuses connections ("fetch failed" with the code on cause)', async () => {
    const embedder = new FailingEmbedder(fetchFailed);
    await expect(new IndexPipeline(db, embedder).index(vault)).rejects.toThrow(/fetch failed/);
    expect(chunkFailures()).toBe(0);
  });

  it('skips a chunk whose vector the index rejects, without stopping the pass', async () => {
    class WrongDimEmbedder extends InstantMockEmbedder {
      override async embed(): Promise<Float32Array> {
        return new Float32Array(10); // index is 384-dimensional
      }
    }
    writeFileSync(join(vault, 'second.md'), NOTE);
    const stats = await new IndexPipeline(db, new WrongDimEmbedder()).index(vault);
    expect(stats.nodesIndexed).toBe(2);
    expect(stats.chunksSkipped).toBeGreaterThan(0);
    expect(vectors()).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM failed_chunks WHERE reason = 'embed-error'")).toBeGreaterThan(0);
  });
});

describe('isDeadEmbedderFailure', () => {
  it('recognises a real refused connection from Node fetch', async () => {
    // Grab a free port, then close it so nothing is listening there.
    const port = await new Promise<number>((resolve) => {
      const srv = createServer().listen(0, '127.0.0.1', () => {
        const p = (srv.address() as { port: number }).port;
        srv.close(() => resolve(p));
      });
    });
    const err = await fetch(`http://127.0.0.1:${port}/api/embeddings`).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect(isDeadEmbedderFailure(err)).toBe(true);
  });

  it('recognises codes on a nested cause and the wrapped "Cannot reach" message', () => {
    expect(isDeadEmbedderFailure(fetchFailed())).toBe(true);
    expect(isDeadEmbedderFailure(new Error('Cannot reach http://localhost:8080/v1/embeddings: fetch failed.'))).toBe(true);
    expect(isDeadEmbedderFailure({ message: 'x', cause: { code: 'ENOTFOUND' } })).toBe(true);
  });

  it('does not treat chunk-level errors as a dead server', () => {
    expect(isDeadEmbedderFailure(new Error('HTTP 500 Internal Server Error'))).toBe(false);
    expect(isDeadEmbedderFailure(new Error('input length exceeds the context length'))).toBe(false);
    expect(isDeadEmbedderFailure(new Error('neural network input tensor shape mismatch'))).toBe(false);
    expect(isDeadEmbedderFailure(null)).toBe(false);
  });
});
