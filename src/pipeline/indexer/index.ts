import { stat } from 'fs/promises';
import { existsSync } from 'fs';
import { createHash } from 'node:crypto';
import { join } from 'path';
import { parseVault, parseSingleFile } from '../../vault/parser.js';
import type { DatabaseHandle } from '../../store/db.js';
import { debugLog } from '../../util/debug-log.js';
import { logger } from '../../util/logger.js';
import { upsertNode, getNode, deleteNode, pruneAllOrphanStubs } from '../../store/nodes.js';
import { insertEdge, deleteEdgesBySource } from '../../store/edges.js';
import { pruneSeparatorDuplicates } from './separator-cleanup.js';
import { upsertEmbedding } from '../../store/embeddings.js';
import {
  getAllSyncPaths,
  getSyncMtime,
  setSyncMtime,
} from '../../store/sync.js';
import {
  upsertChunkRow,
  upsertChunkVector,
  getChunk,
  getChunkIdsForNode,
  hasChunkVector,
  deleteChunks,
} from '../../store/chunks.js';
import { TransformersEmbedder } from '../../embeddings/embedder.js';
import type { Embedder } from '../../embeddings/types.js';
import {
  chunkMarkdown,
  chunkId,
  buildChunkEmbeddingText,
  DEFAULT_CHUNKER_CONFIG,
  type Chunk,
  type ChunkerConfig,
} from '../../embeddings/chunker.js';
import { KnowledgeGraph } from '../../graph/builder.js';
import { detectCommunities } from '../../graph/communities.js';
import { clearCommunities, upsertCommunity } from '../../store/communities.js';
import type { ParsedNode, ParsedEdge } from '../../types.js';
import { errorMessage } from '../../util/errors.js';
import {
  getCapacity,
  recordFailedChunk,
  getFailedChunkReason,
  clearFailedChunk,
  reduceDiscoveredMaxTokens,
  resetDiscoveredCapacity,
  type EmbedderCapacity,
} from '../../embeddings/capacity.js';
import type { IndexStats, SingleNoteResult } from './types.js';
import { isTooLongError, isDeadEmbedderFailure } from './embedder-errors.js';
import { MIN_FALLBACK_CHARS, buildTitleFallbackText } from './fallback-text.js';
import {
  resolveForwardStubs as resolveForwardStubsImpl,
  materialiseStubs as materialiseStubsImpl,
  migrateStubsForNote,
} from './stubs.js';
import { repairMissingEmbeddings } from './self-heal.js';
import { embedTexts } from './embed-texts.js';
import { getVaultIgnore, isBuiltinExcluded } from '../../vault/ignore.js';
import { isAliasPath } from '../../vault/walk.js';

debugLog('module-load: src/pipeline/indexer/index.ts');

export class IndexPipeline {
  private chunkerConfig: ChunkerConfig;
  /** Cached capacity for this pipeline instance. Fetched on first use. */
  private capacity: EmbedderCapacity | null = null;

  constructor(
    private db: DatabaseHandle,
    private embedder: Embedder,
    chunkerConfig: ChunkerConfig = DEFAULT_CHUNKER_CONFIG,
  ) {
    this.chunkerConfig = chunkerConfig;
  }

  /**
   * Fetch (or re-fetch) the embedder's token capacity and update the chunker
   * config's `chunkSize` from `capacity.chunkBudgetChars`. All other chunker
   * options (headingSplitDepth, minChunkChars, etc.) are preserved, so any
   * values passed at construction time remain in effect.
   *
   * Called implicitly on the first `index()` / `indexSingleNote()` call so
   * callers don't need to await it manually. Expose publicly so a caller can
   * force a refresh (e.g. after an Ollama model swap).
   */
  async refreshCapacity(): Promise<void> {
    this.capacity = await getCapacity(this.db, this.embedder);
    // Spread the current config so caller-provided options (headingSplitDepth,
    // minChunkChars, preserveCodeBlocks, etc.) are not reset.
    this.chunkerConfig = { ...this.chunkerConfig, chunkSize: this.capacity.chunkBudgetChars };
  }

  /** Ensure capacity has been loaded at least once. */
  private async ensureCapacity(): Promise<void> {
    if (this.capacity === null) {
      await this.refreshCapacity();
    }
  }

  async index(vaultPath: string, resolution?: number): Promise<IndexStats> {
    await this.ensureCapacity();

    // v1.7.3 — wipe any drift in `discovered_max_tokens` from previous runs
    // and reload our in-memory chunker config from advertised. Prevents the
    // runaway-ratchet failure mode (one freak chunk shrinks the budget for
    // every note in this vault) that bit users on v1.7.0–v1.7.2.
    resetDiscoveredCapacity(this.db, this.embedder);
    await this.refreshCapacity();

    const stats: IndexStats = {
      nodesIndexed: 0,
      nodesSkipped: 0,
      edgesIndexed: 0,
      communitiesDetected: 0,
      stubNodesCreated: 0,
      chunksOk: 0,
      chunksSkipped: 0,
      notesMissingEmbeddings: 0,
      notesNoEmbeddableContent: 0,
    };

    try {
      const { nodes, edges, stubIds } = await parseVault(vaultPath);
      const currentPaths = new Set(nodes.map((n) => n.id));

      // Drop `\`-separated duplicate rows left by older Windows watcher
      // sessions, moving their inbound links to the `/` twin first. Runs
      // before the sync-based deletion below, which would otherwise delete
      // them and discard those links.
      let deletionCount = pruneSeparatorDuplicates(this.db, currentPaths);

      // Detect deleted files. Count them so we can trigger a community refresh
      // for delete-only reindex runs (where nothing else changed).
      //
      // Candidates are every path in `sync` PLUS every real (non-stub) node
      // row. Sync alone is not enough: a full reindex (model / prefix change,
      // schema bump, `--drop`) clears `sync` first, and a note deleted — or
      // newly excluded, e.g. under `node_modules/` — while the server was
      // down would then never be pruned and would linger in search and the
      // graph forever. Stub nodes (forward-ref placeholders) are not files;
      // pruneAllOrphanStubs owns their lifecycle.
      const previousPaths = new Set([
        ...getAllSyncPaths(this.db),
        ...this.db
          .prepare(
            "SELECT id FROM nodes WHERE json_extract(frontmatter, '$._stub') IS NOT 1",
          )
          .all()
          .map((r) => (r as { id: string }).id),
      ]);
      //
      // A candidate missing from this pass's file list is only removed if
      // its file is really gone (or now excluded). The list was taken at the
      // start of the pass, so a note created or renamed since — e.g. by
      // `move_note` while a background pass runs — would otherwise be
      // dropped from the index until the next pass.
      const ig = getVaultIgnore(vaultPath);
      const excludedNow = (relPath: string): boolean => {
        if (isBuiltinExcluded(relPath, false)) return true;
        const segs = relPath.split('/');
        for (let i = 1; i < segs.length; i++) {
          if (ig.isUserExcluded(segs.slice(0, i).join('/'), true)) return true;
        }
        return ig.isUserExcluded(relPath, false);
      };
      for (const oldPath of previousPaths) {
        if (currentPaths.has(oldPath)) continue;
        if (existsSync(join(vaultPath, oldPath)) && !excludedNow(oldPath) && !isAliasPath(vaultPath, oldPath)) continue;
        deleteNode(this.db, oldPath);
        deletionCount++;
      }

      // Index nodes (incremental). Group edges by source once so each note's
      // outgoing links are a map lookup rather than a scan of every edge.
      const edgesBySource = groupEdgesBySource(edges);
      for (const node of nodes) {
        // A note moved or deleted after it was read is skipped, not fatal:
        // the watcher or the next pass picks up where it went.
        const fileStat = await stat(join(vaultPath, node.id)).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return null;
          throw err;
        });
        if (!fileStat) continue;
        await this.applyNode(node, edgesBySource.get(node.id) ?? [], fileStat.mtimeMs, stats);
      }

      stats.stubNodesCreated += this.materialiseStubs(stubIds);

      // Refresh community detection when anything meaningful changed, OR when
      // the caller explicitly asked for a particular resolution (explicit intent
      // = they want fresh communities even if mtimes didn't move), OR when
      // files were deleted (orphan cleanup in the communities table).
      const explicitResolution = resolution !== undefined;
      if (
        stats.nodesIndexed > 0 ||
        stats.stubNodesCreated > 0 ||
        explicitResolution ||
        deletionCount > 0
      ) {
        stats.communitiesDetected = this.refreshCommunities(resolution ?? 1.0);
      }

      // Resolve forward-reference stubs: if a stub's bare stem now matches a
      // real note, repoint its inbound edges to the real note and delete the
      // stub. Then prune any remaining stubs with zero inbound edges (covers
      // orphans from pre-v1.5.8 move/delete operations).
      this.resolveForwardStubs();
      this.db.transaction(() => pruneAllOrphanStubs(this.db))();

      // Emit a summary only when chunks were skipped so the happy path stays quiet.
      if (stats.chunksSkipped > 0) {
        logger.info(
          `indexed ${stats.nodesIndexed} notes (${stats.chunksOk} chunks ok, ${stats.chunksSkipped} chunks skipped).`,
          {
            nodesIndexed: stats.nodesIndexed,
            chunksOk: stats.chunksOk,
            chunksSkipped: stats.chunksSkipped,
          },
        );
      }

      const { unexpectedMissing, noContentTotal } = repairMissingEmbeddings(this.db);
      stats.notesMissingEmbeddings = unexpectedMissing;
      stats.notesNoEmbeddableContent = noContentTotal;

      return stats;
    } catch (err) {
      const msg = errorMessage(err);
      if (/too (few|many) parameter values|stmt\.run|prepared statement|no such (table|column)/i.test(msg)) {
        logger.error(
          `SQL error during reindex — likely schema drift or stale npx cache. Run: rm -rf ~/.npm/_npx && relaunch. Error: ${msg.slice(0, 300)}`,
          { errorSnippet: msg.slice(0, 300) },
        );
        // Re-throw with a clearer wrapper so MCP clients see actionable text instead of the cryptic SQLite wording.
        throw new Error(`reindex failed: SQL error (likely schema drift or stale install) — ${msg}`);
      }
      throw err; // unrelated errors bubble up unchanged
    }
  }

  /**
   * Reindex exactly one file. Called by the watcher on every debounced change
   * event. Community detection is NOT refreshed here — the caller (watcher)
   * batches that at a separate, longer cadence so we don't re-run Louvain on
   * every keystroke.
   */
  async indexSingleNote(
    vaultPath: string,
    relPath: string,
    event: 'add' | 'change' | 'unlink',
  ): Promise<SingleNoteResult> {
    await this.ensureCapacity();

    // A note the user excluded is treated as gone: never indexed, and
    // removed if an earlier run (before the rule existed) indexed it. So is a
    // second name for a note reached through a symlink back into the vault —
    // the note is indexed at its real path.
    if (
      event === 'unlink' ||
      getVaultIgnore(vaultPath).isUserExcluded(relPath, false) ||
      isAliasPath(vaultPath, relPath)
    ) {
      const existed = getNode(this.db, relPath) !== undefined;
      deleteNode(this.db, relPath);
      return {
        indexed: false,
        skipped: false,
        deleted: existed,
        edgesIndexed: 0,
        stubsCreated: 0,
      };
    }

    const fileStat = await stat(join(vaultPath, relPath));

    // Treat the sync table as the best-effort list of "files the indexer
    // currently knows about" — good enough to build a stem lookup for wiki
    // link resolution. New files created during a watcher session get added
    // to this list as they arrive.
    const allPaths = getAllSyncPaths(this.db);
    if (!allPaths.includes(relPath)) allPaths.push(relPath);

    const { node, edges, stubIds } = await parseSingleFile(
      vaultPath,
      relPath,
      allPaths,
    );

    const stats: IndexStats = {
      nodesIndexed: 0,
      nodesSkipped: 0,
      edgesIndexed: 0,
      communitiesDetected: 0,
      stubNodesCreated: 0,
      chunksOk: 0,
      chunksSkipped: 0,
      notesMissingEmbeddings: 0,
      notesNoEmbeddableContent: 0,
    };
    await this.applyNode(node, edges, fileStat.mtimeMs, stats);
    stats.stubNodesCreated += this.materialiseStubs(stubIds);

    // Resolve any forward-reference stub this note satisfies. Mirrors what
    // `create_note` does: when another note wrote `[[X]]` (or `[[x]]`, or
    // `[[folder/X]]`) before `X.md` existed, a stub was materialised. Now
    // that the real note is indexed, repoint all inbound edges and delete
    // the stub. The full `index()` path handles this via
    // `resolveForwardStubs`, but the single-file path is what the watcher
    // calls — and without this, edges sit on stub targets forever, which is
    // exactly how `move_note` ends up missing them when it later queries
    // `getEdgesByTarget(oldPath)`.
    migrateStubsForNote(this.db, relPath);

    return {
      indexed: stats.nodesIndexed > 0,
      skipped: stats.nodesSkipped > 0,
      deleted: false,
      edgesIndexed: stats.edgesIndexed,
      stubsCreated: stats.stubNodesCreated,
    };
  }

  /**
   * Re-run Louvain community detection over the current graph and rewrite
   * the communities table. Exposed so watchers can schedule it independently
   * from per-file reindex.
   */
  refreshCommunities(resolution = 1.0): number {
    const kg = KnowledgeGraph.fromStore(this.db);
    const communities = detectCommunities(kg.toUndirected(), resolution);
    clearCommunities(this.db);
    for (const c of communities) {
      upsertCommunity(this.db, c);
    }
    return communities.length;
  }

  /**
   * Index one note in two phases:
   *
   *   1. `prepareNote` (async, read-only): chunk the note, check each chunk's
   *      stored `content_hash`, and run every embedding call.
   *   2. `writeNote` (sync): apply every write for the note — node row,
   *      chunk rows + vectors, failure records, note-level vector, outgoing
   *      edges, sync mtime — inside ONE transaction.
   *
   * A crash, or a dead-embedder abort, therefore never leaves a note half
   * written: either every row for it lands, or none do and its sync mtime
   * stays stale so the next pass retries it.
   */
  private async applyNode(
    node: ParsedNode,
    nodeEdges: ParsedEdge[],
    mtime: number,
    stats: IndexStats,
  ): Promise<void> {
    const prevMtime = getSyncMtime(this.db, node.id);
    if (prevMtime !== undefined && prevMtime >= mtime) {
      stats.nodesSkipped++;
      return;
    }

    const plan = await this.prepareNote(node);
    this.db.transaction(() => this.writeNote(node, nodeEdges, mtime, plan))();

    stats.chunksOk += plan.chunks.filter((c) => c.unchanged || c.vector !== undefined).length;
    stats.chunksSkipped += plan.chunks.filter((c) => c.failure !== undefined).length;
    if (plan.noEmbeddableContent) stats.notesNoEmbeddableContent++;
    stats.edgesIndexed += nodeEdges.length;
    stats.nodesIndexed++;
  }

  /**
   * Produce everything `writeNote` needs for one note, without writing.
   *
   * Per-chunk embeddings: each chunk is hashed + content-addressed, so a
   * chunk whose stored `content_hash` matches is reused without an embedder
   * call. The rest are embedded (batched when the embedder supports it):
   *
   *   - "too long" errors (HTTP 400, ONNX shape mismatch, token-limit errors
   *     from any provider) and unrecognised errors skip that chunk only.
   *   - dead-embedder errors (ECONNREFUSED, network errors) re-throw so the
   *     whole pass aborts — before any of this note's writes happen.
   *
   * Empty / frontmatter-only / embeds-only notes (`chunkMarkdown` returns [])
   * get a title-based fallback chunk synthesised from title + tags +
   * frontmatter scalars + first 5 wikilink targets, which keeps daily notes,
   * MOC stubs and template-only files searchable. A note with nothing at
   * all to embed is flagged `noEmbeddableContent` instead.
   *
   * Finally the note-level mean-pooled vector for the legacy `nodes_vec`
   * table is embedded; its failure is recorded but never fatal.
   */
  private async prepareNote(node: ParsedNode): Promise<NotePlan> {
    const nodeId = node.id;
    const plan: NotePlan = {
      noEmbeddableContent: false,
      usedTitleFallback: false,
      chunks: [],
      noteVector: null,
      noteFailure: null,
    };

    const chunks = chunkMarkdown(node.content, this.chunkerConfig);
    if (chunks.length === 0) {
      const fallbackText = buildTitleFallbackText(node);
      if (fallbackText.trim().length < MIN_FALLBACK_CHARS) {
        plan.noEmbeddableContent = true;
      } else {
        chunks.push({
          chunkIndex: 0,
          heading: node.title || null,
          headingLevel: null,
          content: fallbackText,
          contentHash: createHash('sha256').update(fallbackText).digest('hex'),
          startLine: 0,
          endLine: 0,
        });
        plan.usedTitleFallback = true;
      }
    }

    for (const chunk of chunks) {
      const id = chunkId(nodeId, chunk.chunkIndex);
      const existing = getChunk(this.db, id);
      // Same text as last pass AND either its vector is stored or it's known
      // to be too long for the model — nothing to do. Biggest win on a
      // repeated index of an unchanged note. A chunk whose embed failed for
      // any other reason (server down, rate limit) has no vector, so it's
      // retried rather than skipped forever.
      const unchanged =
        existing !== undefined &&
        existing.contentHash === chunk.contentHash &&
        (hasChunkVector(this.db, existing.rowid) || getFailedChunkReason(this.db, id) === 'too-long');
      plan.chunks.push({ id, chunk, unchanged });
    }

    const toEmbed = plan.chunks.filter((c) => !c.unchanged);
    const outcomes = await embedTexts(
      this.embedder,
      toEmbed.map((c) => buildChunkEmbeddingText(c.chunk)),
      'document',
    );
    toEmbed.forEach((c, i) => {
      const outcome = outcomes[i]!;
      if (outcome.ok) {
        c.vector = outcome.vector;
        return;
      }
      const msg = outcome.error;
      const reason = isTooLongError(msg) ? 'too-long' : 'embed-error';
      if (reason === 'too-long') {
        logger.warn(
          `chunk too large for embedder — skipping (node: ${nodeId}, chunk: ${c.chunk.chunkIndex}, chars: ${c.chunk.content.length})`,
          { nodeId, chunkIndex: c.chunk.chunkIndex, chars: c.chunk.content.length, reason: 'too-long' },
        );
      } else {
        // Unknown error — treat as too-long (better to skip than halt).
        logger.warn(
          `chunk embed failed with unrecognised error — skipping (node: ${nodeId}, chunk: ${c.chunk.chunkIndex}, chars: ${c.chunk.content.length}): ${msg}`,
          { nodeId, chunkIndex: c.chunk.chunkIndex, chars: c.chunk.content.length, reason: 'embed-error', error: msg },
        );
      }
      c.failure = { reason, message: msg.slice(0, 500) };
    });

    // Note-level mean-pooled fallback — kept so the legacy nodes_vec table
    // still has a row per note, which older tools (and backward-compat
    // callers) rely on. Chunk-level vectors drive semantic search.
    const tags = Array.isArray(node.frontmatter.tags) ? node.frontmatter.tags : [];
    const noteText = TransformersEmbedder.buildEmbeddingText(node.title, tags as string[], node.content);
    try {
      const noteEmbedding = await this.embedder.embed(noteText, 'document');
      if (!noteEmbedding || (noteEmbedding as Float32Array).length === 0) {
        throw new Error('embedder returned empty/invalid vector for note');
      }
      plan.noteVector = noteEmbedding;
    } catch (err) {
      const msg = errorMessage(err);
      if (isDeadEmbedderFailure(err)) throw err; // server unreachable → abort full pass
      logger.warn(
        `note-level embedding failed — skipping (node: ${node.id}, chars: ${noteText.length}, reason: ${msg.slice(0, 200)})`,
        { nodeId: node.id, chars: noteText.length, reason: msg.slice(0, 200) },
      );
      plan.noteFailure = {
        reason: isTooLongError(msg) ? 'note-too-long' : 'note-embed-error',
        message: msg.slice(0, 500),
      };
    }

    return plan;
  }

  /**
   * Apply every write for one note. Synchronous by design: the caller runs
   * it inside a single `db.transaction`, which better-sqlite3 requires to be
   * synchronous. Helpers that open their own transaction nest as savepoints.
   */
  private writeNote(node: ParsedNode, nodeEdges: ParsedEdge[], mtime: number, plan: NotePlan): void {
    const nodeId = node.id;
    upsertNode(this.db, node);

    if (plan.noEmbeddableContent) {
      // Truly empty (no title, no frontmatter, no body) — record so
      // index_status can surface it as a distinct bucket and so we don't
      // retry it on every reindex.
      recordFailedChunk(this.db, `${nodeId}#no-content`, nodeId, 'no-embeddable-content', null);
    } else if (plan.usedTitleFallback) {
      // The note had previously been recorded as 'no-embeddable-content' but
      // now has a usable fallback (e.g. the user added a title) — clear the
      // stale failure record so it doesn't pollute index_status counts.
      this.db.prepare('DELETE FROM failed_chunks WHERE chunk_id = ?').run(`${nodeId}#no-content`);
    }

    for (const c of plan.chunks) {
      if (c.unchanged) continue;
      const rowid = upsertChunkRow(this.db, nodeId, c.chunk);
      if (c.vector) {
        try {
          upsertChunkVector(this.db, rowid, c.vector);
          clearFailedChunk(this.db, c.id);
        } catch (err) {
          // A vector the store rejects (e.g. a dimension that doesn't match
          // the index) skips this chunk, as an embed failure would — it
          // mustn't abort the whole pass. A failed statement is undone on its
          // own, so the rest of the note's transaction is unaffected.
          const msg = errorMessage(err);
          logger.warn(`chunk vector rejected by the index — skipping (node: ${nodeId}, chunk: ${c.chunk.chunkIndex}): ${msg}`, {
            nodeId,
            chunkIndex: c.chunk.chunkIndex,
            reason: 'embed-error',
            error: msg,
          });
          c.vector = undefined;
          c.failure = { reason: 'embed-error', message: msg.slice(0, 500) };
        }
      }
      if (!c.vector && c.failure) {
        // Persist the failure so subsequent passes can skip known-bad chunks
        // and the adaptive capacity system can see the failure distribution.
        recordFailedChunk(this.db, c.id, nodeId, c.failure.reason, c.failure.message);
        // Shrink the cached discovered token ceiling so the next reindex
        // uses a smaller chunkSize. Token count is approximated from char
        // length using the same CHARS_PER_TOKEN factor as capacity.ts.
        reduceDiscoveredMaxTokens(this.db, this.embedder, Math.ceil(c.chunk.content.length / 2.5));
      }
    }

    // Drop stale chunks (the note got shorter, a heading changed, or the
    // body was emptied to whitespace).
    const freshIds = new Set(plan.chunks.map((c) => c.id));
    const stale = getChunkIdsForNode(this.db, nodeId).filter((id) => !freshIds.has(id));
    if (stale.length > 0) deleteChunks(this.db, stale);

    if (plan.noteVector) {
      try {
        upsertEmbedding(this.db, nodeId, plan.noteVector);
        clearFailedChunk(this.db, `${nodeId}#note`);
      } catch (err) {
        const msg = errorMessage(err);
        plan.noteVector = null;
        plan.noteFailure = { reason: 'note-embed-error', message: msg.slice(0, 500) };
      }
    }
    if (!plan.noteVector && plan.noteFailure) {
      // Missing the legacy note-level vector is not catastrophic — chunk
      // vectors still drive semantic search.
      recordFailedChunk(this.db, `${nodeId}#note`, nodeId, plan.noteFailure.reason, plan.noteFailure.message);
    }

    deleteEdgesBySource(this.db, nodeId);
    for (const edge of nodeEdges) insertEdge(this.db, edge);

    setSyncMtime(this.db, nodeId, mtime);
  }

  private resolveForwardStubs(): void { resolveForwardStubsImpl(this.db); }

  private materialiseStubs(stubIds: Set<string>): number { return materialiseStubsImpl(this.db, stubIds); }
}

/** Per-chunk entry in a {@link NotePlan}. */
interface PlannedChunk {
  id: string;
  chunk: Chunk;
  /** Stored row already has this content hash — no write, no embed. */
  unchanged: boolean;
  vector?: Float32Array;
  failure?: { reason: 'too-long' | 'embed-error'; message: string };
}

/** Everything computed for one note before its write transaction. */
interface NotePlan {
  noEmbeddableContent: boolean;
  usedTitleFallback: boolean;
  chunks: PlannedChunk[];
  noteVector: Float32Array | null;
  noteFailure: { reason: 'note-too-long' | 'note-embed-error'; message: string } | null;
}

/** Index edges by `sourceId`, preserving their relative order. */
export function groupEdgesBySource(edges: readonly ParsedEdge[]): Map<string, ParsedEdge[]> {
  const bySource = new Map<string, ParsedEdge[]>();
  for (const edge of edges) {
    const list = bySource.get(edge.sourceId);
    if (list) list.push(edge);
    else bySource.set(edge.sourceId, [edge]);
  }
  return bySource;
}
