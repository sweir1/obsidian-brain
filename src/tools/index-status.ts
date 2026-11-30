import { z } from 'zod';
import { repairStatus } from '../pipeline/repair.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTool, READ_ONLY_TOOL } from './register.js';
import type { ServerContext } from '../context.js';
import { getMetadata } from '../store/metadata.js';
import { languageMismatchWarning, type ToolWarning } from '../embeddings/vault-language.js';

const NoArgs = z.object({}).strict();

/**
 * Call an embedder getter that may throw before `init()` has finished (remote
 * embedders don't know their dimension until the first successful call) —
 * index_status has to answer exactly then, so a throw becomes `null`.
 */
function safely<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

export function registerIndexStatusTool(server: McpServer, ctx: ServerContext): void {
  registerTool(
    server,
    'index_status',
    'Report the current state of the vault index: embedder model + dim, count of notes / chunks indexed, chunks skipped during the last reindex (if any), advertised vs discovered max tokens, last reindex reasons, whether a reindex is currently in flight, and the last init error. When there is something the user should act on (e.g. the notes look non-English but the model is English-only) a `warnings` array of `{ code, message }` is included. `indexRepair` shows the one-time repair of indexes built by older versions (done, and how many notes are still waiting to be re-chunked). Read-only — does not mutate anything.',
    NoArgs.shape,
    async () => {
      const db = ctx.db;

      // Pure SQL reads — no embedder touch
      const notesTotal = (db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE frontmatter NOT LIKE ?').get('%_stub":true%') as { n: number }).n;
      const notesWithEmbeddings = (db.prepare(
        'SELECT COUNT(DISTINCT node_id) AS n FROM chunks JOIN chunks_vec ON chunks.rowid = chunks_vec.rowid'
      ).get() as { n: number }).n;
      const chunksTotal = (db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n;

      // v1.7.3 — three-bucket missing breakdown so MCP clients (Claude) can
      // explain "X / Y indexed" honestly. The previous behaviour conflated
      // "note has no body to embed" with "embedder failed", which produced
      // misleading "1,228 missing" reports for vaults full of daily-note
      // stubs. `notesNoEmbeddableContent` are notes recorded with the new
      // 'no-embeddable-content' reason in `failed_chunks`. The remaining
      // missing notes (genuinely failed) are surfaced as
      // `notesMissingEmbeddings` so the user sees a small honest number,
      // not the daily-note tail.
      let notesNoEmbeddableContent = 0;
      try {
        notesNoEmbeddableContent = (db.prepare(
          `SELECT COUNT(DISTINCT note_id) AS n FROM failed_chunks WHERE reason = 'no-embeddable-content'`,
        ).get() as { n: number }).n;
      } catch (err) {
        if (!/no such table/i.test(String(err))) throw err;
      }

      // `embedder_capability` and `failed_chunks` (schema v6+) are created by
      // `openDb`, so on any database the server opens they exist. The
      // try/catch is a deliberate last line of defence: index_status is the
      // tool people call when something is broken, so a missing table (a
      // hand-edited or half-migrated kg.db) degrades to empty/null fields
      // instead of failing the whole report. Only "no such table" is
      // tolerated; any other SQL error still surfaces.
      let failedChunks: Array<{ note: string; reason: string; at: number }> = [];
      let failedChunksTotal = 0;
      let discoveredMaxTokens: number | null = null;
      let advertisedMaxTokens: number | null = null;
      try {
        const rows = db.prepare(
          'SELECT note_id AS note, reason, failed_at AS at FROM failed_chunks ORDER BY failed_at DESC LIMIT 50'
        ).all() as Array<{ note: string; reason: string; at: number }>;
        failedChunks = rows;
        failedChunksTotal = (db.prepare('SELECT COUNT(*) AS n FROM failed_chunks').get() as { n: number }).n;
      } catch (err) {
        // Narrow to 'no such table' so schema-missing is tolerated but real SQL
        // failures bubble up. When the failed_chunks table doesn't exist yet
        // (e.g. schema hasn't migrated), we return an empty array gracefully.
        if (!/no such table/i.test(String(err))) throw err;
      }
      try {
        const cap = db.prepare(
          'SELECT advertised_max_tokens AS adv, discovered_max_tokens AS disc FROM embedder_capability WHERE embedder_id = ?'
        ).get(safely(() => ctx.embedder.modelIdentifier())) as { adv: number | null; disc: number | null } | undefined;
        if (cap) {
          advertisedMaxTokens = cap.adv;
          discoveredMaxTokens = cap.disc;
        }
      } catch (err) {
        // Narrow to 'no such table' so schema-missing is tolerated but real SQL
        // failures bubble up. When the embedder_capability table doesn't exist
        // yet (e.g. schema hasn't migrated), we return null token counts gracefully.
        if (!/no such table/i.test(String(err))) throw err;
      }

      // Read existing bootstrap-reported fields. v1.7.20 C8: also include
      // the most recent user-triggered reindex reason so the field isn't
      // empty after a tool-call reindex.
      const bootstrap = ctx.getBootstrap();
      const lastReindexReasons: string[] = [...(bootstrap?.reasons ?? [])];
      if (ctx.lastManualReindexReason) lastReindexReasons.push(ctx.lastManualReindexReason);

      const notesMissingEmbeddings = Math.max(0, notesTotal - notesWithEmbeddings - notesNoEmbeddableContent);
      const summary =
        `${notesWithEmbeddings} / ${notesTotal} notes indexed` +
        (notesNoEmbeddableContent > 0 ? `; ${notesNoEmbeddableContent} have no embeddable content (empty / frontmatter-only)` : '') +
        (notesMissingEmbeddings > 0 ? `; ${notesMissingEmbeddings} failed to embed` : '');

      const embeddingModel = getMetadata(db, 'embedding_model') ?? safely(() => ctx.embedder.modelIdentifier());
      // Advisory only — omitted entirely when empty so the response shape is
      // unchanged for the common case.
      const warnings: ToolWarning[] = [];
      const mismatch = embeddingModel !== null ? languageMismatchWarning(db, embeddingModel) : null;
      if (mismatch) warnings.push(mismatch);

      const storedDim = getMetadata(db, 'embedding_dim');
      const liveDim = storedDim === undefined ? safely(() => ctx.embedder.dimensions()) : null;
      const embeddingDim = storedDim !== undefined ? Number(storedDim) : (liveDim || null);

      // Provenance of the active prefixes, from the metadata the resolver
      // pushed onto the embedder (null until init has resolved it). The
      // resolver's object also carries `overrideApplied`; an override is the
      // only way prefixSource becomes 'override', so fall back to that.
      const meta = safely(() => ctx.embedder.getMetadata?.() ?? null);
      const prefixSource = meta?.prefixSource ?? null;
      const runtimeOverride = (meta as { overrideApplied?: unknown } | null)?.overrideApplied;
      const overrideApplied = meta
        ? (typeof runtimeOverride === 'boolean' ? runtimeOverride : prefixSource === 'override')
        : null;

      return {
        embeddingModel,
        embeddingDim,
        provider: getMetadata(db, 'embedder_provider') ?? safely(() => ctx.embedder.providerName()),
        prefixSource,
        overrideApplied,
        notesTotal,
        notesWithEmbeddings,
        notesNoEmbeddableContent,
        notesMissingEmbeddings,
        summary,
        chunksTotal,
        chunksSkippedInLastRun: failedChunksTotal,
        failedChunks: failedChunks.slice(0, 10),  // first 10 for the response
        failedChunksTotal,
        advertisedMaxTokens,
        discoveredMaxTokens,
        lastReindexReasons,
        reindexInProgress: ctx.reindexInProgress,
        embedderReady: ctx.embedderReady(),
        initError: ctx.initError instanceof Error
          ? `${ctx.initError.name}: ${ctx.initError.message}`
          : (ctx.initError !== undefined ? String(ctx.initError) : null),
        indexRepair: (() => {
          // The one-time repair of indexes built by older versions: whether
          // it has run, and how many notes it flagged are still waiting to
          // be re-chunked (0 once it's finished).
          try {
            const r = repairStatus(db);
            return { done: r.done, notesPending: r.pendingNotes, backup: r.backup };
          } catch {
            return null;
          }
        })(),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
    { annotations: { title: 'Index status', ...READ_ONLY_TOOL } },
  );
}
