/**
 * One-time repair of an existing index, run in the background after an
 * upgrade. It fixes what older versions got wrong in the stored index —
 * without re-embedding notes that were fine, and without ever writing to the
 * vault (note files are only read; only the index database changes).
 *
 * What it repairs:
 *
 *   1. Unnormalised vectors (Ollama's /api/embeddings returns raw vectors;
 *      the index ranks by L2 distance, which matches cosine ranking only for
 *      unit vectors). Normalised in place — plain arithmetic, no embedding.
 *   2. Each note's overall vector, rebuilt as the length-weighted mean of its
 *      stored chunk vectors (it used to be a separate embedding of only the
 *      first ~512 tokens). No embedding.
 *   3. Notes to re-chunk, flagged so the next index pass re-reads them; only
 *      their new pieces are embedded (everything else is reused by content):
 *        - chunks whose real token count exceeds the model's limit, so the
 *          model silently ignored their end (transformers.js);
 *        - chunks earlier versions skipped as "too long";
 *        - chunks sized to a long-context model's whole window, now capped;
 *        - notes whose short closing paragraph of a long section was dropped
 *          (shorter than minChunkChars) — it's now merged into its neighbour.
 *
 * Safety: one backup of the index (`VACUUM INTO`) before the first change,
 * kept until every flagged note has been re-indexed; each step is
 * idempotent and recorded, so a crash or quit resumes where it stopped; the
 * repair runs once per REPAIR_VERSION (`obsidian-brain index --run-repairs`
 * forces it); tables are unchanged, so rolling back to an older version
 * still opens the index.
 */
import { existsSync, renameSync, rmSync, statSync, statfsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bodyStartLineOf } from '../vault/parser.js';
import type { DatabaseHandle } from '../store/db.js';
import type { Embedder } from '../embeddings/types.js';
import { getMetadata, setMetadata, deleteMetadata } from '../store/metadata.js';
import { upsertEmbedding } from '../store/embeddings.js';
import { buildChunkEmbeddingText, shortSplitPieces, DEFAULT_CHUNKER_CONFIG, type Chunk, type ChunkerConfig } from '../embeddings/chunker.js';
import { getCapacity, computeBudget, LONG_CONTEXT_THRESHOLD_TOKENS } from '../embeddings/capacity.js';
import { vectorFromBlob, weightedMeanNormalized } from '../embeddings/vector.js';
import { logger } from '../util/logger.js';
import { errorMessage } from '../util/errors.js';

/** Bump when a release adds a repair existing indexes need. */
export const REPAIR_VERSION = 1;

const KEY_DONE = 'index_repair_version';
const KEY_BACKUP = 'index_repair_backup';
const KEY_STEP = 'index_repair_step';
/** Set once stored chunk line numbers count from the top of the file (never shift twice). */
const KEY_LINES = 'index_chunk_lines_absolute';
/** JSON list of the notes the repair flagged for re-chunking. */
const KEY_FLAGGED = 'index_repair_flagged';

/** Rows read per batch in the full scans; the event loop gets a turn between batches. */
const SCAN_BATCH = 500;

export interface RepairPlan {
  /** Stored vectors aren't unit length and will be normalised in place. */
  normalizeVectors: boolean;
  /** Notes whose overall vector will be rebuilt from their chunk vectors. */
  noteVectorsToRebuild: number;
  /** Notes whose stored chunk line numbers get corrected for their frontmatter (no re-chunking, no embedding). */
  lineNumbersToCorrect: number;
  /** Notes to re-chunk, by reason (a note can have several reasons). */
  notesToReparse: number;
  reasons: { cutOffChunks: number; skippedTooLong: number; longContextChunks: number; droppedShortPieces: number };
  /** Chunks those notes hold now. Most keep their vector; only new pieces of oversized chunks are embedded. */
  chunksInFlaggedNotes: number;
  /** Rough count of chunk embeddings the re-chunking will need. */
  estimatedEmbeddings: number;
  alreadyDone: boolean;
}

export interface RepairOptions {
  /** Path of the index file, for the backup. Omit to skip the backup (tests). */
  dbPath?: string;
  /** The vault, read (never written) to correct chunk line numbers. Omit to skip that step. */
  vaultPath?: string;
  /** Run even if this repair version already completed. */
  force?: boolean;
}

export interface RepairResult extends RepairPlan {
  ran: boolean;
  backupPath: string | null;
}

/** What `runRepair` would do, without changing anything in the index. */
export async function planRepair(db: DatabaseHandle, embedder: Embedder, opts: RepairOptions = {}): Promise<RepairPlan> {
  const alreadyDone = isDone(db) && !opts.force;
  const flagged = await findNotesToReparse(db, embedder);
  const shifts = opts.vaultPath && !getMetadata(db, KEY_LINES) ? await findLineShifts(db, opts.vaultPath) : new Map();
  return { ...toPlan(db, flagged, needsNormalizing(db), alreadyDone), lineNumbersToCorrect: shifts.size };
}

/**
 * Repair the index once (see the module comment). Returns what it found and
 * did. Once it has run, later calls return straight away without scanning
 * anything. A failure of the whole repair is logged by the caller and the
 * repair resumes on the next start.
 */
export async function runRepair(db: DatabaseHandle, embedder: Embedder, opts: RepairOptions = {}): Promise<RepairResult> {
  removeRepairBackupIfFinished(db);
  if (isDone(db) && !opts.force) return { ...emptyPlan(true), ran: false, backupPath: null };
  if (!db.prepare('SELECT 1 FROM nodes LIMIT 1').get()) {
    // An empty index is about to be built by this version: nothing to repair.
    markRepairDone(db);
    return { ...emptyPlan(false), ran: false, backupPath: null };
  }

  const normalize = needsNormalizing(db);
  const backupPath = opts.dbPath ? backUp(db, opts.dbPath) : null;

  // Each step is idempotent, so a crash part-way through just repeats work.
  const step = Number(getMetadata(db, KEY_STEP) ?? 0);
  if (normalize && step < 1) {
    normalizeStoredVectors(db);
    logger.info('index repair: normalised stored vectors to unit length (search ranking is now exact)');
  }
  setMetadata(db, KEY_STEP, '1');

  if (step < 2) {
    const rebuilt = await rebuildNoteVectors(db);
    logger.info(`index repair: rebuilt the overall vector of ${rebuilt} notes from their chunks (no embedding needed)`);
  }
  setMetadata(db, KEY_STEP, '2');

  const flagged = await findNotesToReparse(db, embedder);
  const linesDone = getMetadata(db, KEY_LINES) !== undefined;
  const shifts = opts.vaultPath && !linesDone ? await findLineShifts(db, opts.vaultPath) : new Map<string, LineShift>();
  // Flag the notes, correct line numbers and record the repair as done in
  // one transaction: a crash before it commits simply repeats the steps above
  // (the line shift, not idempotent by itself, is applied only here, once).
  const mark = db.prepare('UPDATE sync SET mtime = 0 WHERE path = ?');
  const syncMtime = db.prepare('SELECT mtime FROM sync WHERE path = ?');
  const shiftLines = db.prepare('UPDATE chunks SET start_line = start_line + ?, end_line = end_line + ? WHERE node_id = ? AND start_line IS NOT NULL');
  let shifted = 0;
  db.transaction(() => {
    for (const [id, s] of shifts) {
      // Skip a note re-indexed meanwhile (the live watcher): its lines are already right.
      if ((syncMtime.get(id) as { mtime: number } | undefined)?.mtime !== s.mtime) continue;
      shiftLines.run(s.offset, s.offset, id);
      shifted++;
    }
    for (const id of flagged.notes) mark.run(id);
    if (opts.vaultPath) setMetadata(db, KEY_LINES, '1');
    setMetadata(db, KEY_FLAGGED, JSON.stringify([...flagged.notes]));
    setMetadata(db, KEY_DONE, String(REPAIR_VERSION));
    deleteMetadata(db, KEY_STEP);
  })();
  if (shifted > 0) {
    logger.info(`index repair: corrected chunk line numbers in ${shifted} note(s) with frontmatter (they now match the file; no embedding needed)`);
  }
  if (flagged.notes.size > 0) {
    logger.info(
      `index repair: ${flagged.notes.size} note(s) will be re-chunked so no text is cut off ` +
        `(${flagged.reasons.cutOffChunks} cut-off chunks, ${flagged.reasons.skippedTooLong} previously skipped, ` +
        `${flagged.reasons.longContextChunks} oversized long-context chunks, ${flagged.reasons.droppedShortPieces} notes ` +
        `missing a short closing paragraph); about ${flagged.estimatedEmbeddings} ` +
        'embeddings, everything else is reused',
    );
  }

  // Nothing left to re-index → the backup has served its purpose.
  const kept = removeRepairBackupIfFinished(db) ? null : backupPath;
  return { ...toPlan(db, flagged, normalize, false), lineNumbersToCorrect: shifted, ran: true, backupPath: kept };
}

/** Record that a freshly built index needs no repair (it is being built by current code). */
export function markRepairDone(db: DatabaseHandle): void {
  setMetadata(db, KEY_DONE, String(REPAIR_VERSION));
  setMetadata(db, KEY_LINES, '1');
}

/** Notes the repair flagged that are still waiting to be re-indexed. */
export function pendingRepairNotes(db: DatabaseHandle): number {
  const raw = getMetadata(db, KEY_FLAGGED);
  if (!raw) return 0;
  let ids: string[];
  try {
    ids = JSON.parse(raw) as string[];
  } catch {
    return 0;
  }
  const pending = db.prepare('SELECT 1 FROM sync WHERE path = ? AND mtime = 0');
  return ids.filter((id) => pending.get(id) !== undefined).length;
}

/** Repair status for `index_status`. */
export function repairStatus(db: DatabaseHandle): { version: number; done: boolean; backup: string | null; pendingNotes: number } {
  const version = Number(getMetadata(db, KEY_DONE) ?? 0);
  return {
    version,
    done: version >= REPAIR_VERSION,
    backup: getMetadata(db, KEY_BACKUP) ?? null,
    pendingNotes: pendingRepairNotes(db),
  };
}

// ---------------------------------------------------------------------------

function isDone(db: DatabaseHandle): boolean {
  return Number(getMetadata(db, KEY_DONE) ?? 0) >= REPAIR_VERSION;
}

function emptyPlan(alreadyDone: boolean): RepairPlan {
  return {
    normalizeVectors: false,
    noteVectorsToRebuild: 0,
    lineNumbersToCorrect: 0,
    notesToReparse: 0,
    reasons: { cutOffChunks: 0, skippedTooLong: 0, longContextChunks: 0, droppedShortPieces: 0 },
    chunksInFlaggedNotes: 0,
    estimatedEmbeddings: 0,
    alreadyDone,
  };
}

function toPlan(db: DatabaseHandle, flagged: Flagged, normalize: boolean, alreadyDone: boolean): RepairPlan {
  const noteIds = db.prepare('SELECT COUNT(DISTINCT node_id) AS n FROM chunks').get() as { n: number };
  return {
    normalizeVectors: normalize,
    noteVectorsToRebuild: noteIds.n,
    lineNumbersToCorrect: 0,
    notesToReparse: flagged.notes.size,
    reasons: flagged.reasons,
    chunksInFlaggedNotes: flagged.chunksInFlaggedNotes,
    estimatedEmbeddings: flagged.estimatedEmbeddings,
    alreadyDone,
  };
}

/** Give the event loop a turn, so MCP requests are answered during long scans. */
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * True when any stored vector isn't unit length. Checks every row, in
 * sqlite-vec (an all-zero vector normalises to NaN, which never compares
 * greater, so it's ignored).
 */
function needsNormalizing(db: DatabaseHandle): boolean {
  const off = (table: string) =>
    db.prepare(`SELECT 1 FROM ${table} WHERE vec_distance_l2(embedding, vec_normalize(embedding)) > 1e-3 LIMIT 1`).get() !== undefined;
  return off('chunks_vec') || off('nodes_vec');
}

function normalizeStoredVectors(db: DatabaseHandle): void {
  // sqlite-vec's vec_normalize, applied in place (UPDATE works on vec0
  // tables). Idempotent — re-normalising a unit vector is a no-op.
  db.transaction(() => {
    db.exec('UPDATE chunks_vec SET embedding = vec_normalize(embedding)');
    db.exec('UPDATE nodes_vec SET embedding = vec_normalize(embedding)');
  })();
}

/**
 * Rebuild every note's overall vector from its chunk vectors. A note whose
 * chunks have no vectors keeps the overall vector it has. Returns how many
 * notes got a rebuilt one.
 */
async function rebuildNoteVectors(db: DatabaseHandle): Promise<number> {
  const noteIds = (db.prepare('SELECT DISTINCT node_id AS id FROM chunks').all() as Array<{ id: string }>).map((r) => r.id);
  const readChunks = db.prepare(
    'SELECT length(c.content) AS len, v.embedding AS embedding FROM chunks c JOIN chunks_vec v ON v.rowid = c.rowid WHERE c.node_id = ?',
  );
  let rebuilt = 0;
  for (let i = 0; i < noteIds.length; i += SCAN_BATCH) {
    db.transaction(() => {
      for (const id of noteIds.slice(i, i + SCAN_BATCH)) {
        const rows = readChunks.all(id) as Array<{ len: number; embedding: Uint8Array }>;
        const vec = weightedMeanNormalized(rows.map((r) => vectorFromBlob(r.embedding)), rows.map((r) => r.len));
        if (vec) {
          upsertEmbedding(db, id, vec);
          rebuilt++;
        }
      }
    })();
    await yieldToEventLoop();
  }
  // The overall vector is no longer embedded on its own, so its old failure records go.
  db.prepare("DELETE FROM failed_chunks WHERE chunk_id LIKE '%#note'").run();
  return rebuilt;
}

interface LineShift {
  /** Lines of frontmatter before the body: added to the note's stored chunk line numbers. */
  offset: number;
  /** The note's sync mtime when the file was read. */
  mtime: number;
}

/**
 * Notes whose chunk line numbers were stored relative to the body (before
 * 1.8.5) and need shifting by their frontmatter's length to match the file.
 * Reads each note with frontmatter from the vault — read only — in batches.
 */
async function findLineShifts(db: DatabaseHandle, vaultPath: string): Promise<Map<string, LineShift>> {
  const shifts = new Map<string, LineShift>();
  const rows = db
    .prepare(
      `SELECT n.id AS id, s.mtime AS mtime FROM nodes n JOIN sync s ON s.path = n.id
       WHERE n.frontmatter NOT IN ('{}', '') AND EXISTS (SELECT 1 FROM chunks c WHERE c.node_id = n.id AND c.start_line IS NOT NULL)`,
    )
    .all() as Array<{ id: string; mtime: number }>;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    let raw: string;
    try {
      raw = await readFile(join(vaultPath, r.id), 'utf-8');
    } catch {
      continue; // gone or unreadable: the next index pass deals with it
    }
    const offset = bodyStartLineOf(raw) - 1;
    if (offset > 0) shifts.set(r.id, { offset, mtime: r.mtime });
    if (i % SCAN_BATCH === SCAN_BATCH - 1) await yieldToEventLoop();
  }
  return shifts;
}

interface Flagged {
  notes: Set<string>;
  reasons: RepairPlan['reasons'];
  chunksInFlaggedNotes: number;
  estimatedEmbeddings: number;
}

async function findNotesToReparse(db: DatabaseHandle, embedder: Embedder): Promise<Flagged> {
  const notes = new Set<string>();
  const reasons = { cutOffChunks: 0, skippedTooLong: 0, longContextChunks: 0, droppedShortPieces: 0 };
  let estimatedEmbeddings = 0;
  const indexed = new Set((db.prepare('SELECT path FROM sync').all() as Array<{ path: string }>).map((r) => r.path));
  const flag = (id: string) => {
    if (indexed.has(id)) notes.add(id);
  };

  // The chunk size this version uses. Older versions could have lowered the
  // stored `discovered_max_tokens` after a failure; the index pass resets
  // it, but this runs first, so size from the model's advertised limit.
  let chunkerConfig: ChunkerConfig = DEFAULT_CHUNKER_CONFIG;
  let longContext = false;
  try {
    const cap = await getCapacity(db, embedder);
    const budget = computeBudget(cap.advertisedMaxTokens, cap.advertisedMaxTokens, cap.method);
    chunkerConfig = { ...DEFAULT_CHUNKER_CONFIG, chunkSize: budget.chunkBudgetChars };
    longContext = cap.method !== 'manual' && cap.advertisedMaxTokens > LONG_CONTEXT_THRESHOLD_TOKENS;
  } catch (err) {
    logger.warn(`index repair: couldn't read the model's capacity — skipping the long-context check: ${errorMessage(err)}`);
  }

  // 1. Chunks the model couldn't read in full — counted with its real tokenizer.
  // 3. Long-context models: chunks sized to the whole window, now capped.
  const limit = embedder.tokenLimit?.() ?? null;
  const counting = embedder.countTokens !== undefined && limit !== null;
  if (counting || longContext) {
    const target = Math.floor((limit ?? 512) * 0.95);
    const page = db.prepare('SELECT rowid, node_id, heading, content FROM chunks WHERE rowid > ? ORDER BY rowid LIMIT ?');
    for (let last = 0; ; ) {
      const rows = page.all(last, SCAN_BATCH) as Array<{ rowid: number; node_id: string; heading: string | null; content: string }>;
      if (rows.length === 0) break;
      for (const r of rows) {
        if (counting) {
          const tokens = embedder.countTokens!(buildChunkEmbeddingText({ heading: r.heading, content: r.content } as Chunk), 'document');
          if (tokens !== null && tokens > limit!) {
            reasons.cutOffChunks++;
            estimatedEmbeddings += Math.ceil(tokens / target);
            flag(r.node_id);
          }
        }
        if (longContext && r.content.length > chunkerConfig.chunkSize) {
          reasons.longContextChunks++;
          estimatedEmbeddings += Math.ceil(r.content.length / chunkerConfig.chunkSize);
          flag(r.node_id);
        }
      }
      last = rows[rows.length - 1].rowid;
      await yieldToEventLoop();
    }
  }

  // 2. Chunks earlier versions skipped as too long, without splitting them.
  for (const r of db.prepare("SELECT DISTINCT note_id FROM failed_chunks WHERE reason = 'too-long'").all() as Array<{ note_id: string }>) {
    reasons.skippedTooLong++;
    estimatedEmbeddings += 2;
    flag(r.note_id);
  }

  // 4. Notes whose chunking dropped the short last piece of a long section
  //    (a closing paragraph or sentence under minChunkChars) — only if the
  //    stored chunks really lack it (a note already re-chunked has it).
  //    Re-chunking merges it into its neighbour: one chunk is re-embedded.
  const stored = db.prepare('SELECT content FROM chunks WHERE node_id = ?');
  const notePage = db.prepare(
    'SELECT n.rowid AS rid, n.id AS id, n.content AS content FROM nodes n JOIN sync s ON s.path = n.id WHERE n.rowid > ? ORDER BY n.rowid LIMIT ?',
  );
  for (let last = 0; ; ) {
    const rows = notePage.all(last, SCAN_BATCH) as Array<{ rid: number; id: string; content: string | null }>;
    if (rows.length === 0) break;
    for (const n of rows) {
      const pieces = n.content ? shortSplitPieces(n.content, chunkerConfig) : [];
      if (pieces.length === 0) continue;
      const text = (stored.all(n.id) as Array<{ content: string }>).map((c) => c.content).join('\n');
      if (pieces.every((p) => text.includes(p))) continue;
      reasons.droppedShortPieces++;
      estimatedEmbeddings += 1;
      flag(n.id);
    }
    last = rows[rows.length - 1].rid;
    await yieldToEventLoop();
  }

  let chunksInFlaggedNotes = 0;
  if (notes.size > 0) {
    const count = db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE node_id = ?');
    for (const id of notes) chunksInFlaggedNotes += (count.get(id) as { n: number }).n;
  }
  return { notes, reasons, chunksInFlaggedNotes, estimatedEmbeddings };
}

/**
 * Copy the index before the first change. Skipped (with a warning) when the
 * disk doesn't have room for it. The copy is written to a temporary name
 * and renamed when complete, so a crash or a full disk never leaves a
 * half-written file posing as the backup. A recorded backup from an
 * unfinished repair is kept — it holds the state before any repair started.
 */
function backUp(db: DatabaseHandle, dbPath: string): string | null {
  const target = `${dbPath}.before-repair-v${REPAIR_VERSION}.bak`;
  const partial = `${target}.partial`;
  if (getMetadata(db, KEY_BACKUP) === target && existsSync(target)) return target;
  try {
    // Leftovers of an interrupted backup (never recorded): start over.
    rmSync(partial, { force: true });
    rmSync(target, { force: true });
    const size = statSync(dbPath).size;
    const fsStats = statfsSync(dirname(dbPath));
    const free = Number(fsStats.bavail) * Number(fsStats.bsize);
    if (free < size * 1.5 + 50 * 1024 * 1024) {
      logger.warn(`index repair: not enough free disk space to back up the index (${Math.round(size / 1e6)} MB) — continuing without a backup`);
      return null;
    }
    db.prepare('VACUUM INTO ?').run(partial);
    renameSync(partial, target);
    setMetadata(db, KEY_BACKUP, target);
    logger.info(`index repair: backed up the index to ${target} (removed once the repair has finished)`);
    return target;
  } catch (err) {
    rmSync(partial, { force: true });
    logger.warn(`index repair: couldn't back up the index — continuing without a backup: ${errorMessage(err)}`);
    return null;
  }
}

/**
 * Remove the backup once the repair is done and every note it flagged has
 * been re-indexed. Called when the repair finishes and after each index pass.
 * Returns true when there is no backup left.
 */
export function removeRepairBackupIfFinished(db: DatabaseHandle): boolean {
  const backup = getMetadata(db, KEY_BACKUP);
  if (!backup) return true;
  if (!isDone(db) || pendingRepairNotes(db) > 0) return false;
  try {
    rmSync(backup, { force: true });
    deleteMetadata(db, KEY_BACKUP);
    logger.info('index repair: finished — removed the backup');
    return true;
  } catch (err) {
    logger.warn(`index repair: couldn't remove the backup ${backup}: ${errorMessage(err)}`);
    return false;
  }
}
