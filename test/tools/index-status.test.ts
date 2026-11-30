/**
 * Unit tests for the `index_status` MCP tool.
 *
 * All tests use an in-memory SQLite DB seeded via store helpers. No real
 * embedder is loaded — the mock embedder from test/helpers/mock-embedders.ts
 * is used throughout.
 *
 * Coverage targets (per-file 57/37):
 *   - Fresh DB with no notes → zero counts, no crash
 *   - DB with notes + chunks → accurate counts
 *   - ctx.initError set → surfaced in response
 *   - ctx.embedderReady() false → reflects in response
 *   - failed_chunks table absent → empty array, no throw
 *   - embedder_capability table absent → null tokens, no throw
 *   - ctx.reindexInProgress true/false → reflected in response
 *   - non-'no such table' SQL error in failed_chunks → propagates
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode } from '../../src/store/nodes.js';
import { setMetadata } from '../../src/store/metadata.js';
import { registerIndexStatusTool } from '../../src/tools/index-status.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';
import { makeMockServer, unwrap } from '../helpers/mock-server.js';
import type { ServerContext } from '../../src/context.js';

// ---------------------------------------------------------------------------
// Context builder — minimal ctx that satisfies the tool's requirements
// ---------------------------------------------------------------------------

function buildCtx(
  db: DatabaseHandle,
  overrides: Partial<{
    embedderReady: boolean;
    initError: unknown;
    bootstrapReasons: string[];
    reindexInProgress: boolean;
  }> = {},
): ServerContext {
  const embedder = new InstantMockEmbedder();
  const embedderReadyFlag = overrides.embedderReady ?? true;

  return {
    db,
    embedder,
    embedderReady: () => embedderReadyFlag,
    initError: overrides.initError,
    getBootstrap: () =>
      overrides.bootstrapReasons !== undefined
        ? { needsReindex: false, reasons: overrides.bootstrapReasons }
        : null,
    pendingReindex: Promise.resolve(),
    reindexInProgress: overrides.reindexInProgress ?? false,
    // Unused by the tool but required by the ServerContext interface
    search: undefined as unknown as ServerContext['search'],
    writer: undefined as unknown as ServerContext['writer'],
    pipeline: undefined as unknown as ServerContext['pipeline'],
    config: { vaultPath: '/fake/vault' } as unknown as ServerContext['config'],
    obsidian: undefined as unknown as ServerContext['obsidian'],
    ensureEmbedderReady: async () => {},
    enqueueBackgroundReindex: () => {},
  } as unknown as ServerContext;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('tools/index_status', () => {
  let db: DatabaseHandle;

  beforeEach(() => {
    db = openDb(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('returns zero counts on a fresh empty DB without crashing', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db);
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.notesTotal).toBe(0);
    expect(result.chunksTotal).toBe(0);
    expect(result.notesWithEmbeddings).toBe(0);
    expect(result.notesMissingEmbeddings).toBe(0);
    expect(result.chunksSkippedInLastRun).toBe(0);
    expect(result.failedChunks).toEqual([]);
    expect(result.failedChunksTotal).toBe(0);
    expect(result.initError).toBeNull();
  });

  it('returns accurate note + chunk counts when the DB has data', async () => {
    // Seed 3 non-stub notes
    upsertNode(db, { id: 'A.md', title: 'A', content: 'Alpha', frontmatter: {} });
    upsertNode(db, { id: 'B.md', title: 'B', content: 'Beta', frontmatter: {} });
    upsertNode(db, { id: 'C.md', title: 'C', content: 'Gamma', frontmatter: {} });
    // Seed 1 stub note — should be excluded from notesTotal
    upsertNode(db, { id: '_stub/X.md', title: 'X', content: '', frontmatter: { _stub: true } });

    // Manually insert 2 chunks (no real embedder needed — we just test SQL counts)
    db.exec(`
      INSERT INTO chunks (id, node_id, chunk_index, content, content_hash)
      VALUES ('c1', 'A.md', 0, 'alpha chunk', 'h1'),
             ('c2', 'B.md', 0, 'beta chunk',  'h2')
    `);

    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db);
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.notesTotal).toBe(3);            // stubs excluded
    expect(result.chunksTotal).toBe(2);
    expect(result.notesWithEmbeddings).toBe(0);   // no chunks_vec rows yet
    expect(result.notesMissingEmbeddings).toBe(3);
  });

  it('surfaces ctx.initError when it is an Error instance', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db, { initError: new TypeError('embedder blew up') });
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.initError).toBe('TypeError: embedder blew up');
  });

  it('surfaces ctx.initError when it is a non-Error value', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db, { initError: 'string error' });
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.initError).toBe('string error');
  });

  it('reports initError as null when ctx.initError is undefined', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db, { initError: undefined });
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.initError).toBeNull();
  });

  it('reflects embedderReady: false in the response', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db, { embedderReady: false });
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.embedderReady).toBe(false);
  });

  it('reflects embedderReady: true in the response', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db, { embedderReady: true });
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.embedderReady).toBe(true);
  });

  it('returns empty failedChunks + no throw when failed_chunks table is absent', async () => {
    // The DB from openDb(':memory:') does NOT have a failed_chunks table.
    // The tool must silently return an empty array rather than throwing.
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db);
    registerIndexStatusTool(server, ctx);

    // Should not throw
    const result = unwrap(await registered[0].cb({}));

    expect(result.failedChunks).toEqual([]);
    expect(result.failedChunksTotal).toBe(0);
    expect(result.chunksSkippedInLastRun).toBe(0);
  });

  it('failedChunksTotal counts every failed chunk, not just the 50 it looks at (and lists 10)', async () => {
    const ins = db.prepare('INSERT INTO failed_chunks (chunk_id, note_id, reason, error_message, failed_at) VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < 73; i++) ins.run(`n${i}.md::0`, `n${i}.md`, 'embed-error', 'x', i);
    const { server, registered } = makeMockServer();
    registerIndexStatusTool(server, buildCtx(db));
    const result = unwrap(await registered[0].cb({}));
    expect(result.failedChunksTotal).toBe(73);
    expect(result.failedChunks).toHaveLength(10);
  });

  it('propagates non-"no such table" SQL errors from failed_chunks query', async () => {
    // Replace the table with a wrong-schema one so the SELECT raises a
    // genuine, non-"no such table" error (via prepare override below).
    db.exec(`DROP TABLE IF EXISTS failed_chunks; CREATE TABLE failed_chunks (wrong_col TEXT)`);
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db);
    registerIndexStatusTool(server, ctx);

    // The prepare/query will succeed but return rows without required columns.
    // To test a genuine non-"no such table" error, replace db.prepare to throw.
    const origPrepare = db.prepare.bind(db);
    let callCount = 0;
    (db as any).prepare = (sql: string) => {
      if (sql.includes('failed_chunks')) {
        callCount++;
        if (callCount === 1) {
          throw new Error('SQLITE_ERROR: table failed_chunks has no column named note_id');
        }
      }
      return origPrepare(sql);
    };

    // The tool's error handler wraps thrown errors as isError:true responses
    const result = await registered[0].cb({});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/SQLITE_ERROR/);

    // Restore
    (db as any).prepare = origPrepare;
  });

  it('returns null token counts + no throw when embedder_capability table is absent', async () => {
    // Same: no embedder_capability table in the base schema.
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db);
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.advertisedMaxTokens).toBeNull();
    expect(result.discoveredMaxTokens).toBeNull();
  });

  it('includes bootstrap reasons in lastReindexReasons when available', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db, { bootstrapReasons: ['model changed', 'schema v4 upgrade'] });
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.lastReindexReasons).toEqual(['model changed', 'schema v4 upgrade']);
  });

  it('returns empty lastReindexReasons when getBootstrap() returns null', async () => {
    const { server, registered } = makeMockServer();
    // Default buildCtx with no bootstrapReasons → getBootstrap() returns null
    const ctx = buildCtx(db);
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.lastReindexReasons).toEqual([]);
  });

  it('reflects reindexInProgress: false when ctx.reindexInProgress is false', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db, { reindexInProgress: false });
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.reindexInProgress).toBe(false);
  });

  it('reflects reindexInProgress: true when ctx.reindexInProgress is true', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db, { reindexInProgress: true });
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    expect(result.reindexInProgress).toBe(true);
  });

  it('returns embeddingModel and provider from the mock embedder', async () => {
    const { server, registered } = makeMockServer();
    const ctx = buildCtx(db);
    registerIndexStatusTool(server, ctx);

    const result = unwrap(await registered[0].cb({}));

    // InstantMockEmbedder returns 'mock/instant' and 'mock'
    expect(result.embeddingModel).toBe('mock/instant');
    expect(result.provider).toBe('mock');
    expect(result.embeddingDim).toBe(384);
  });

  describe('language_mismatch warning', () => {
    const CROATIAN =
      'Danas sam cijeli dan radio na projektu i nisam stigao završiti sve što sam planirao. ' +
      'Sutra ću se probati fokusirati na najvažnije zadatke, a ostatak ću prebaciti na sljedeći tjedan.';
    const ENGLISH =
      'I spent most of the afternoon reading about how the brain consolidates memories during sleep, ' +
      'and it is clear that the hippocampus replays recent experiences while we rest.';

    function seed(content: string, n = 3): void {
      for (let i = 0; i < n; i++) upsertNode(db, { id: `n${i}.md`, title: `n${i}`, content, frontmatter: {} });
    }

    async function status(): Promise<Record<string, unknown>> {
      const { server, registered } = makeMockServer();
      registerIndexStatusTool(server, buildCtx(db));
      return unwrap(await registered[0].cb({}));
    }

    it('non-English notes + English-only stored model → warnings[0] is language_mismatch', async () => {
      seed(CROATIAN);
      setMetadata(db, 'embedding_model', 'Xenova/bge-small-en-v1.5');
      const result = await status();
      expect(result.warnings).toEqual([
        {
          code: 'language_mismatch',
          message: expect.stringMatching(
            /^Most of your notes don't look English .*English-only model \(Xenova\/bge-small-en-v1\.5\).*EMBEDDING_PRESET=multilingual/,
          ),
        },
      ]);
    });

    it('English notes + English-only model → no warnings field', async () => {
      seed(ENGLISH);
      setMetadata(db, 'embedding_model', 'Xenova/bge-small-en-v1.5');
      expect(await status()).not.toHaveProperty('warnings');
    });

    it('non-English notes + multilingual model → no warnings field', async () => {
      seed(CROATIAN);
      setMetadata(db, 'embedding_model', 'Xenova/multilingual-e5-small');
      expect(await status()).not.toHaveProperty('warnings');
    });

    it('non-English notes + unrecognised model (mock) → no warnings field', async () => {
      seed(CROATIAN);
      expect(await status()).not.toHaveProperty('warnings');
    });
  });
});
