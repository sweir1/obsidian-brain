/**
 * Regression: `index_status` must answer before the embedder has finished
 * `init()` — and after `init()` failed — because that is exactly when
 * `initError` matters. Remote embedders (Ollama, OpenAI-compatible) throw
 * from `dimensions()` until init succeeds; the tool used to call it
 * unguarded and returned `isError` instead of the status.
 *
 * Also covers `prefixSource` / `overrideApplied`, which docs/tools.md lists
 * as response fields.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { registerIndexStatusTool } from '../../src/tools/index-status.js';
import { makeMockServer, unwrap } from '../helpers/mock-server.js';
import type { ServerContext } from '../../src/context.js';
import type { Embedder, EmbedderMetadata } from '../../src/embeddings/types.js';

class NotReadyEmbedder implements Embedder {
  metadata: EmbedderMetadata | null = null;
  constructor(private readonly failWith: Error) {}
  async init(): Promise<void> { throw this.failWith; }
  async embed(): Promise<Float32Array> { throw this.failWith; }
  dimensions(): number { throw this.failWith; }
  modelIdentifier(): string { return 'ollama:qwen3-embedding:0.6b'; }
  providerName(): string { return 'ollama'; }
  getMetadata(): EmbedderMetadata | null { return this.metadata; }
  async dispose(): Promise<void> {}
}

function buildCtx(db: DatabaseHandle, embedder: Embedder, initError?: unknown): ServerContext {
  return {
    db,
    embedder,
    embedderReady: () => false,
    initError,
    getBootstrap: () => null,
    pendingReindex: Promise.resolve(),
    reindexInProgress: false,
    config: { vaultPath: '/fake/vault' },
    ensureEmbedderReady: async () => {},
    enqueueBackgroundReindex: () => {},
  } as unknown as ServerContext;
}

async function callStatus(ctx: ServerContext): Promise<Record<string, unknown>> {
  const { server, registered } = makeMockServer();
  registerIndexStatusTool(server, ctx);
  const tool = registered.find((t) => t.name === 'index_status')!;
  return unwrap(await tool.cb({})) as Record<string, unknown>;
}

describe('tools/index_status — embedder not initialised', () => {
  let db: DatabaseHandle;
  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => db.close());

  it('returns a status (not isError) on a fresh DB while dimensions() throws', async () => {
    const err = new Error('OllamaEmbedder dimensions not known yet — call init() or embed() once first.');
    const status = await callStatus(buildCtx(db, new NotReadyEmbedder(err)));
    expect(status.embeddingDim).toBeNull();
    expect(status.embeddingModel).toBe('ollama:qwen3-embedding:0.6b');
    expect(status.provider).toBe('ollama');
    expect(status.embedderReady).toBe(false);
    expect(status.prefixSource).toBeNull();
    expect(status.overrideApplied).toBeNull();
  });

  it('surfaces initError after a failed init instead of the dimensions() error', async () => {
    const err = new Error('Ollama HTTP 404 — try `ollama pull qwen3-embedding:0.6b`');
    const status = await callStatus(buildCtx(db, new NotReadyEmbedder(err), err));
    expect(status.initError).toBe('Error: Ollama HTTP 404 — try `ollama pull qwen3-embedding:0.6b`');
    expect(status.embeddingDim).toBeNull();
  });

  it('reports prefixSource / overrideApplied from the resolved metadata', async () => {
    const emb = new NotReadyEmbedder(new Error('x'));
    emb.metadata = {
      modelId: 'ollama:qwen3-embedding:0.6b',
      dim: 1024,
      maxTokens: 32768,
      queryPrefix: 'Instruct: x\nQuery:',
      documentPrefix: '',
      prefixSource: 'seed',
      baseModel: null,
      sizeBytes: null,
    };
    let status = await callStatus(buildCtx(db, emb));
    expect(status.prefixSource).toBe('seed');
    expect(status.overrideApplied).toBe(false);

    // The resolver's runtime object also carries `overrideApplied`.
    emb.metadata = { ...emb.metadata, prefixSource: 'override', overrideApplied: true } as EmbedderMetadata;
    status = await callStatus(buildCtx(db, emb));
    expect(status.prefixSource).toBe('override');
    expect(status.overrideApplied).toBe(true);
  });
});
