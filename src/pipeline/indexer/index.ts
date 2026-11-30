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
import { upsertEmbedding, deleteEmbedding } from '../../store/embeddings.js';
import {
  getAllSyncPaths,
  getSyncMtime,
  setSyncMtime,
} from '../../store/sync.js';
import {
  upsertChunkRow,
  upsertChunkVector,
  deleteChunkVector,
  updateChunkLines,
  getChunkIdsForNode,
  getChunksForNode,
  getChunkVector,
  hasChunkVector,
  deleteChunks,
} from '../../store/chunks.js';
import { weightedMeanNormalized } from '../../embeddings/vector.js';
import type { Embedder } from '../../embeddings/types.js';
import {
  chunkMarkdown,
  chunkId,
  chunkContentHash,
  buildChunkEmbeddingText,
  fitChunks,
  splitInTwo,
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
  resetDiscoveredCapacity,
  type EmbedderCapacity,
} from '../../embeddings/capacity.js';
import type { IndexStats, SingleNoteResult } from './types.js';
import { isTooLongError } from './embedder-errors.js';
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
    // One note is indexed by one caller at a time. The watcher and the
    // background pass can reach the same note together; without this, the
    // second writer could reuse a chunk row the first had just rewritten
    // (attaching another chunk's vector to it) and set the sync mtime back.
    let locks = NOTE_LOCKS.get(this.db);
    if (!locks) NOTE_LOCKS.set(this.db, (locks = new Map()));
    const previous = locks.get(node.id) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const queued = previous.then(() => mine);
    locks.set(node.id, queued);
    await previous;
    try {
      const prevMtime = getSyncMtime(this.db, node.id);
      if (prevMtime !== undefined && prevMtime >= mtime) {
        stats.nodesSkipped++;
        return;
      }

      const plan = await this.prepareNote(node);
      this.db.transaction(() => this.writeNote(node, nodeEdges, mtime, plan))();
      this.countPlan(plan, nodeEdges, stats);
    } finally {
      release();
      if (locks.get(node.id) === queued) locks.delete(node.id);
    }
  }

  private countPlan(plan: NotePlan, nodeEdges: ParsedEdge[], stats: IndexStats): void {
    stats.chunksOk += plan.chunks.filter((c) => c.unchanged || c.vector !== undefined).length;
    stats.chunksSkipped += plan.chunks.filter((c) => c.failure !== undefined).length;
    if (plan.noEmbeddableContent) stats.notesNoEmbeddableContent++;
    stats.edgesIndexed += nodeEdges.length;
    stats.nodesIndexed++;
  }

  /**
   * Produce everything `writeNote` needs for one note, without writing.
   *
   *   1. Chunk the note (or synthesise a title-based fallback chunk for an
   *      empty / frontmatter-only note; a note with nothing at all to embed
   *      is flagged `noEmbeddableContent`).
   *   2. Fit the chunks to the model. With an in-process tokenizer
   *      (transformers.js) every chunk's exact model input — prefix, heading,
   *      special tokens — is counted, and only chunks over the model's limit
   *      are split; chunks the model already read in full are left alone, so
   *      their stored vectors stay valid.
   *   3. Reuse stored vectors by content: a chunk whose text matches any of
   *      the note's stored chunks takes that vector without an embedder call,
   *      even if splitting shifted it to a new position.
   *   4. Embed the rest (batched when the embedder supports it). A chunk the
   *      server rejects as too long (Ollama, llama.cpp, vLLM, TEI, OpenAI all
   *      error rather than truncate) is split in two and each half retried,
   *      up to `MAX_SPLIT_DEPTH` levels; a piece that still won't fit is
   *      recorded as `too-long-unsplittable` and not retried on later
   *      passes. Other errors skip that chunk only; a dead embedder aborts
   *      the pass before any of this note's writes happen.
   *   5. The note's overall vector is the length-weighted mean of its chunk
   *      vectors — it covers the whole note and needs no embedding call.
   */
  private async prepareNote(node: ParsedNode): Promise<NotePlan> {
    const nodeId = node.id;
    const plan: NotePlan = {
      noEmbeddableContent: false,
      usedTitleFallback: false,
      chunks: [],
      noteVector: null,
    };

    // Chunk line numbers are counted within the body; shift them to real
    // file lines (the body starts after any frontmatter).
    const lineShift = (node.bodyStartLine ?? 1) - 1;
    let chunks = chunkMarkdown(node.content, this.chunkerConfig).map((c) =>
      capHeading(lineShift === 0 ? c : { ...c, startLine: c.startLine + lineShift, endLine: c.endLine + lineShift }),
    );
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
    chunks = this.fitToModel(chunks);

    // The note's stored chunks, for reuse by content.
    const stored = getChunksForNode(this.db, nodeId);
    const storedById = new Map(stored.map((c) => [c.id, c]));
    const reusable = new Map<string, number>(); // content hash → rowid with a vector
    // The vectors themselves, read now — together with the hashes above and
    // before any await — so a reused vector always belongs to the text its
    // hash describes, even if the row is rewritten while we wait to embed.
    const storedVectors = new Map<number, Float32Array>();
    const unsplittable = new Set<string>(); // hashes known not to fit even when split
    for (const c of stored) {
      if (!reusable.has(c.contentHash) && hasChunkVector(this.db, c.rowid)) {
        const v = getChunkVector(this.db, c.rowid);
        if (v) {
          reusable.set(c.contentHash, c.rowid);
          storedVectors.set(c.rowid, v);
        }
      }
      if (getFailedChunkReason(this.db, c.id) === 'too-long-unsplittable') unsplittable.add(c.contentHash);
    }

    const pieces = (await this.resolveChunks(nodeId, chunks, 0, reusable, unsplittable)).flat();

    const vectors: Float32Array[] = [];
    const weights: number[] = [];
    pieces.forEach((piece, index) => {
      const chunk: Chunk = { ...piece.chunk, chunkIndex: index };
      const id = chunkId(nodeId, index);
      const prior = storedById.get(id);
      const sameRow = prior !== undefined && prior.contentHash === chunk.contentHash;
      // Nothing to write when this row already holds this chunk: its own
      // vector is being reused, or it's a known unsplittable failure.
      const unchanged =
        sameRow &&
        (piece.reuseRowid === prior.rowid ||
          (piece.failure?.reason === 'too-long-unsplittable' && unsplittable.has(chunk.contentHash)));
      let vector = piece.vector;
      if (vector === undefined && piece.reuseRowid !== undefined) {
        vector = storedVectors.get(piece.reuseRowid);
      }
      plan.chunks.push({ id, chunk, unchanged, vector: unchanged ? undefined : vector, failure: piece.failure });
      if (vector) {
        vectors.push(vector);
        weights.push(chunk.content.length);
      }
    });

    plan.noteVector = weightedMeanNormalized(vectors, weights);
    return plan;
  }

  /**
   * Split chunks the model can't read in full, using the embedder's exact
   * token count when it has an in-process tokenizer. A chunk is split only
   * if it exceeds the model's limit; its pieces aim for 95% of it.
   */
  private fitToModel(chunks: Chunk[]): Chunk[] {
    const count = this.embedder.countTokens?.bind(this.embedder);
    const limit = this.embedder.tokenLimit?.() ?? null;
    if (!count || limit === null || chunks.length === 0) return chunks;
    const target = Math.floor(limit * FIT_TARGET_RATIO);
    const tokens = (c: Chunk) => count(buildChunkEmbeddingText(c), 'document');
    // The heading goes with every piece: keep it to a quarter of the window,
    // or a section under a huge heading can't be split into pieces that fit.
    const headingBudget = Math.floor(target / 4);
    const headingTokens = (heading: string) => count(buildChunkEmbeddingText({ heading, content: '' } as Chunk), 'document') ?? 0;
    chunks = chunks.map((c) => {
      if (!c.heading || headingTokens(c.heading) <= headingBudget) return c;
      let lo = 0;
      let hi = c.heading.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (headingTokens(`${c.heading.slice(0, mid)}…`) <= headingBudget) lo = mid;
        else hi = mid - 1;
      }
      if (/[\uD800-\uDBFF]/.test(c.heading[lo - 1] ?? '')) lo--;
      const heading = lo > 0 ? `${c.heading.slice(0, lo).trimEnd()}…` : null;
      return { ...c, heading, contentHash: chunkContentHash(heading, c.content) };
    });
    return fitChunks(
      chunks,
      (c) => {
        const n = tokens(c);
        return n === null || n <= target;
      },
      (c) => {
        const n = tokens(c);
        return n !== null && n > limit;
      },
    );
  }

  /**
   * Find a vector for each chunk — reused by content, or embedded — splitting
   * any chunk the embedder rejects as too long. Returns, per input chunk, the
   * pieces it became (one piece unless it was split), in order.
   */
  private async resolveChunks(
    nodeId: string,
    chunks: readonly Chunk[],
    depth: number,
    reusable: ReadonlyMap<string, number>,
    unsplittable: ReadonlySet<string>,
  ): Promise<ResolvedPiece[][]> {
    const out: ResolvedPiece[][] = chunks.map(() => []);
    const toEmbed: number[] = [];
    chunks.forEach((chunk, i) => {
      const known = resolveFromStore(chunk, depth, reusable, unsplittable);
      if (known) out[i] = known;
      else toEmbed.push(i);
    });

    const outcomes = await embedTexts(
      this.embedder,
      toEmbed.map((i) => buildChunkEmbeddingText(chunks[i]!)),
      'document',
    );

    const retry: Array<{ slot: number; halves: Chunk[] }> = [];
    toEmbed.forEach((slot, k) => {
      const chunk = chunks[slot]!;
      const outcome = outcomes[k]!;
      if (outcome.ok) {
        out[slot] = [{ chunk, vector: outcome.vector }];
        return;
      }
      const msg = outcome.error;
      if (isTooLongError(msg)) {
        const halves = depth < MAX_SPLIT_DEPTH ? splitInTwo(chunk.content) : null;
        if (halves) {
          logger.info(
            `chunk too long for the model — splitting it in two and retrying (node: ${nodeId}, chars: ${chunk.content.length})`,
            { nodeId, chars: chunk.content.length, depth },
          );
          retry.push({
            slot,
            halves: halves.map((h) => ({ ...chunk, content: h, contentHash: chunkContentHash(chunk.heading, h) })),
          });
          return;
        }
        logger.warn(
          `chunk still too long for the model after splitting — skipping (node: ${nodeId}, chars: ${chunk.content.length})`,
          { nodeId, chars: chunk.content.length, reason: 'too-long-unsplittable' },
        );
        out[slot] = [{ chunk, failure: { reason: 'too-long-unsplittable', message: msg.slice(0, 500) } }];
        return;
      }
      logger.warn(
        `chunk embed failed — skipping (node: ${nodeId}, chars: ${chunk.content.length}): ${msg}`,
        { nodeId, chars: chunk.content.length, reason: 'embed-error', error: msg },
      );
      out[slot] = [{ chunk, failure: { reason: 'embed-error', message: msg.slice(0, 500) } }];
    });

    if (retry.length > 0) {
      const sub = await this.resolveChunks(
        nodeId,
        retry.flatMap((r) => r.halves),
        depth + 1,
        reusable,
        unsplittable,
      );
      let k = 0;
      for (const r of retry) {
        out[r.slot] = [...sub[k]!, ...sub[k + 1]!];
        k += 2;
      }
    }
    return out;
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
      if (c.unchanged) {
        // Same text and vector — but its position in the file can still move.
        updateChunkLines(this.db, c.id, c.chunk.startLine, c.chunk.endLine);
        continue;
      }
      const rowid = upsertChunkRow(this.db, nodeId, c.chunk);
      // The row now holds new text: a vector stored for the old text must go,
      // or it would be reused for this content forever (and feed the note's
      // overall vector).
      if (!c.vector) deleteChunkVector(this.db, rowid);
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
        // Persist the failure so index_status can show it, and so a chunk
        // that won't fit even when split isn't retried on every pass.
        recordFailedChunk(this.db, c.id, nodeId, c.failure.reason, c.failure.message);
      }
    }

    // Drop stale chunks (the note got shorter, a heading changed, a chunk
    // was split, or the body was emptied to whitespace), with any failure
    // records they left behind.
    const freshIds = new Set(plan.chunks.map((c) => c.id));
    const stale = getChunkIdsForNode(this.db, nodeId).filter((id) => !freshIds.has(id));
    if (stale.length > 0) {
      deleteChunks(this.db, stale);
      const forget = this.db.prepare('DELETE FROM failed_chunks WHERE chunk_id = ?');
      for (const id of stale) forget.run(id);
    }

    // The note's overall vector: the length-weighted mean of its chunk
    // vectors (see prepareNote). It's no longer embedded separately, so the
    // old per-note embedding failure records go too.
    clearFailedChunk(this.db, `${nodeId}#note`);
    try {
      if (plan.noteVector) upsertEmbedding(this.db, nodeId, plan.noteVector);
      else deleteEmbedding(this.db, nodeId);
    } catch (err) {
      // Not fatal: chunk vectors drive semantic search.
      logger.warn(`note vector rejected by the index — skipping (node: ${nodeId}): ${errorMessage(err)}`, { nodeId });
    }

    deleteEdgesBySource(this.db, nodeId);
    for (const edge of nodeEdges) insertEdge(this.db, edge);

    setSyncMtime(this.db, nodeId, mtime);
  }

  private resolveForwardStubs(): void { resolveForwardStubsImpl(this.db); }

  private materialiseStubs(stubIds: Set<string>): number { return materialiseStubsImpl(this.db, stubIds); }
}

/** Why a chunk has no vector. */
type ChunkFailure = { reason: 'too-long-unsplittable' | 'embed-error'; message: string };

/** Per-chunk entry in a {@link NotePlan}. */
interface PlannedChunk {
  id: string;
  chunk: Chunk;
  /** The stored row at this id already holds this chunk and its vector — no write. */
  unchanged: boolean;
  vector?: Float32Array;
  failure?: ChunkFailure;
}

/** A chunk (or a piece of a split chunk) and where its vector comes from. */
interface ResolvedPiece {
  chunk: Chunk;
  vector?: Float32Array;
  /** Rowid of a stored chunk with the same text whose vector is reused. */
  reuseRowid?: number;
  failure?: ChunkFailure;
}

/** Everything computed for one note before its write transaction. */
interface NotePlan {
  noEmbeddableContent: boolean;
  usedTitleFallback: boolean;
  chunks: PlannedChunk[];
  /** Length-weighted mean of the note's chunk vectors; null if none. */
  noteVector: Float32Array | null;
}

/**
 * Resolve a chunk entirely from what's already stored, without the embedder:
 * its own vector by content, or — for a chunk split on an earlier pass —
 * the stored pieces it splits into (splitting is deterministic, so the same
 * text always yields the same pieces). Returns null if any piece would need
 * embedding. Keeps an unchanged note that was split before at zero embedder
 * calls, and stops a chunk that never fits from being re-tried every pass.
 */
function resolveFromStore(
  chunk: Chunk,
  depth: number,
  reusable: ReadonlyMap<string, number>,
  unsplittable: ReadonlySet<string>,
): ResolvedPiece[] | null {
  const rowid = reusable.get(chunk.contentHash);
  if (rowid !== undefined) return [{ chunk, reuseRowid: rowid }];
  if (unsplittable.has(chunk.contentHash)) {
    return [{ chunk, failure: { reason: 'too-long-unsplittable', message: 'too long for the model even after splitting' } }];
  }
  if (depth >= MAX_SPLIT_DEPTH || (reusable.size === 0 && unsplittable.size === 0)) return null;
  const halves = splitInTwo(chunk.content);
  if (!halves) return null;
  const pieces: ResolvedPiece[] = [];
  for (const h of halves) {
    const half: Chunk = { ...chunk, content: h, contentHash: chunkContentHash(chunk.heading, h) };
    const resolved = resolveFromStore(half, depth + 1, reusable, unsplittable);
    if (!resolved) return null;
    pieces.push(...resolved);
  }
  return pieces;
}

/** How many times a too-long chunk may be halved before it's given up on. */
const MAX_SPLIT_DEPTH = 6;

/**
 * Per-database, per-note queue (see applyNode). Per database rather than per
 * IndexPipeline, so every indexer in the process working on the same index
 * — the watcher's, the background pass's — takes turns on a note.
 */
const NOTE_LOCKS = new WeakMap<DatabaseHandle, Map<string, Promise<void>>>();

/**
 * Longest heading kept for indexing. A "heading" longer than this is almost
 * always pasted text that happens to start with `#`; it's sent to the model
 * with every piece of its section, so a huge one leaves no room for content
 * and the section would be split into hundreds of near-empty pieces.
 */
const MAX_HEADING_CHARS = 200;

function capHeading(chunk: Chunk): Chunk {
  const h = chunk.heading;
  if (!h || h.length <= MAX_HEADING_CHARS) return chunk;
  let cut = h.lastIndexOf(' ', MAX_HEADING_CHARS);
  if (cut < MAX_HEADING_CHARS / 2) cut = MAX_HEADING_CHARS;
  if (/[\uD800-\uDBFF]/.test(h[cut - 1] ?? '')) cut--;
  const heading = `${h.slice(0, cut).trimEnd()}…`;
  return { ...chunk, heading, contentHash: chunkContentHash(heading, chunk.content) };
}
/** Pieces of a split chunk aim for this share of the model's token limit. */
const FIT_TARGET_RATIO = 0.95;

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
