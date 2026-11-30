/**
 * The one-time repair of indexes built by older versions
 * (src/pipeline/repair.ts): it fixes cut-off, skipped and oversized chunks,
 * unnormalised vectors and old-style note vectors — re-embedding only what
 * has to change, never touching the vault, resumable, and run once.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, statSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { bootstrap } from '../../src/pipeline/bootstrap.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';
import { planRepair, runRepair, repairStatus, removeRepairBackupIfFinished, REPAIR_VERSION } from '../../src/pipeline/repair.js';
import { setMetadata, getMetadata } from '../../src/store/metadata.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';
import { chunkContentHash } from '../../src/embeddings/chunker.js';

/** A tokenizer-backed embedder stand-in: 1 token per 4 chars, a 60-token limit. */
class TokenizingEmbedder extends InstantMockEmbedder {
  calls = 0;
  override async embed(): Promise<Float32Array> {
    this.calls++;
    const v = new Float32Array(384);
    v[this.calls % 384] = 1;
    return v;
  }
  countTokens(text: string): number {
    return Math.ceil(text.length / 4) + 2;
  }
  tokenLimit(): number {
    return 60;
  }
}

const para = (i: number) => `Paragraph ${i} holds ordinary prose about the project and its plans.`;

describe('index repair', () => {
  let root: string;
  let vault: string;
  let dbPath: string;
  let db: DatabaseHandle;

  const vec = (b: Uint8Array) => new Float32Array(new Uint8Array(b).buffer);
  const norm = (v: Float32Array) => Math.hypot(...v);
  const snapshotVault = () =>
    Object.fromEntries(readdirSync(vault).map((f) => [f, [readFileSync(join(vault, f), 'utf-8'), statSync(join(vault, f)).mtimeMs]]));

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'ob-repair-'));
    vault = join(root, 'vault');
    mkdirSync(vault);
    dbPath = join(root, 'kg.db');
    // "Short" fits the 60-token limit; "Long" has one big section (one chunk
    // under the old 2.5-chars-per-token sizing that a tokenizer finds too big).
    writeFileSync(join(vault, 'Short.md'), '# Short\n\nA short note that fits the model with room to spare.\n');
    writeFileSync(join(vault, 'Long.md'), `# Long\n\n${Array.from({ length: 6 }, (_, i) => para(i)).join(' ')}\n`);
    writeFileSync(join(vault, 'Skipped.md'), '# Skipped\n\nThis chunk was skipped as too long by an older version.\n');
    db = openDb(dbPath);
    bootstrap(db, new InstantMockEmbedder());
    // Build the index the way an older version would have: no tokenizer.
    await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    // Older-version leftovers:
    db.prepare('UPDATE chunks_vec SET embedding = ?').run(Buffer.from(new Float32Array(384).fill(1).buffer)); // unnormalised (length ~19.6)
    db.prepare("INSERT INTO failed_chunks (chunk_id, note_id, reason, error_message, failed_at) VALUES ('Short.md#note', 'Short.md', 'note-too-long', 'x', 0)").run();
    db.prepare("INSERT OR REPLACE INTO failed_chunks (chunk_id, note_id, reason, error_message, failed_at) VALUES ('Skipped.md::0', 'Skipped.md', 'too-long', 'input length exceeds the context length', 0)").run();
    db.prepare("DELETE FROM chunks_vec WHERE rowid = (SELECT rowid FROM chunks WHERE id = 'Skipped.md::0')").run();
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('the dry run reports the work and changes nothing', async () => {
    const before = db.prepare('SELECT id, content_hash FROM chunks ORDER BY id').all();
    const syncBefore = db.prepare('SELECT path, mtime FROM sync ORDER BY path').all();
    const plan = await planRepair(db, new TokenizingEmbedder());
    expect(plan.normalizeVectors).toBe(true);
    expect(plan.notesToReparse).toBe(2); // Long (cut off) + Skipped
    expect(plan.reasons.cutOffChunks).toBeGreaterThan(0);
    expect(plan.reasons.skippedTooLong).toBe(1);
    expect(plan.alreadyDone).toBe(false);
    expect(db.prepare('SELECT id, content_hash FROM chunks ORDER BY id').all()).toEqual(before);
    expect(db.prepare('SELECT path, mtime FROM sync ORDER BY path').all()).toEqual(syncBefore);
    expect(existsSync(`${dbPath}.before-repair-v${REPAIR_VERSION}.bak`)).toBe(false);
  });

  it('repairs the index, re-embeds only the new pieces, and never touches the vault', async () => {
    const vaultBefore = snapshotVault();
    const shortChunkBefore = db.prepare("SELECT rowid, content_hash FROM chunks WHERE node_id = 'Short.md'").all();
    const embedder = new TokenizingEmbedder();

    const result = await runRepair(db, embedder, { dbPath });
    expect(result.ran).toBe(true);
    expect(result.backupPath).toBe(`${dbPath}.before-repair-v${REPAIR_VERSION}.bak`);
    expect(existsSync(result.backupPath!)).toBe(true);
    expect(embedder.calls).toBe(0); // the repair itself never embeds

    // Every stored vector is unit length now.
    for (const r of db.prepare('SELECT embedding FROM chunks_vec').all() as Array<{ embedding: Uint8Array }>) {
      expect(norm(vec(r.embedding))).toBeCloseTo(1, 5);
    }
    // Old note-level failure records are gone; note vectors exist and are unit length.
    expect(db.prepare("SELECT COUNT(*) AS n FROM failed_chunks WHERE chunk_id LIKE '%#note'").get()).toEqual({ n: 0 });
    const noteVec = db.prepare("SELECT embedding FROM nodes_vec WHERE rowid = (SELECT rowid FROM nodes WHERE id = 'Short.md')").get() as { embedding: Uint8Array };
    expect(norm(vec(noteVec.embedding))).toBeCloseTo(1, 5);
    // Only the affected notes are flagged for re-chunking.
    const flagged = (db.prepare('SELECT path FROM sync WHERE mtime = 0 ORDER BY path').all() as Array<{ path: string }>).map((r) => r.path);
    expect(flagged).toEqual(['Long.md', 'Skipped.md']);
    expect(repairStatus(db)).toMatchObject({ done: true, pendingNotes: 2 });

    // The next index pass re-chunks just those notes.
    await new IndexPipeline(db, embedder).index(vault);
    const longChunks = db.prepare("SELECT content FROM chunks WHERE node_id = 'Long.md' ORDER BY chunk_index").all() as Array<{ content: string }>;
    expect(longChunks.length).toBeGreaterThan(1);
    for (const c of longChunks) expect(embedder.countTokens(`Long\n\n${c.content}`)).toBeLessThanOrEqual(60);
    for (let i = 0; i < 6; i++) expect(longChunks.map((c) => c.content).join(' ')).toContain(para(i));
    // Embedder calls = the new pieces of Long + the previously skipped chunk; Short untouched.
    expect(embedder.calls).toBe(longChunks.length + 1);
    expect(db.prepare("SELECT rowid, content_hash FROM chunks WHERE node_id = 'Short.md'").all()).toEqual(shortChunkBefore);
    expect(db.prepare("SELECT COUNT(*) AS n FROM failed_chunks WHERE reason = 'too-long'").get()).toEqual({ n: 0 });
    expect(repairStatus(db).pendingNotes).toBe(0);

    // The vault is byte-for-byte unchanged, mtimes included.
    expect(snapshotVault()).toEqual(vaultBefore);

    // The backup stays until the flagged notes are re-indexed, then goes.
    expect(existsSync(result.backupPath!)).toBe(true);
    expect(removeRepairBackupIfFinished(db)).toBe(true);
    expect(existsSync(result.backupPath!)).toBe(false);
    expect(repairStatus(db).backup).toBeNull();

    // Runs once.
    const again = await runRepair(db, embedder, { dbPath });
    expect(again.ran).toBe(false);
  });

  it('resumes after a crash part-way through', async () => {
    // As if the process died after normalising, before finishing.
    setMetadata(db, 'index_repair_step', '1');
    const result = await runRepair(db, new TokenizingEmbedder(), { dbPath });
    expect(result.ran).toBe(true);
    expect(getMetadata(db, 'index_repair_step')).toBeUndefined();
    expect(repairStatus(db).done).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM failed_chunks WHERE chunk_id LIKE '%#note'").get()).toEqual({ n: 0 });
  });

  it('--run-repairs (force) runs it again', async () => {
    await runRepair(db, new TokenizingEmbedder(), { dbPath });
    const forced = await runRepair(db, new TokenizingEmbedder(), { dbPath, force: true });
    expect(forced.ran).toBe(true);
  });

  it('flags chunks sized to a long-context window', async () => {
    // A long-context model (8,192 tokens) and a chunk built to its old budget.
    const embedder = new InstantMockEmbedder();
    db.prepare(
      "INSERT OR REPLACE INTO embedder_capability (embedder_id, model_hash, advertised_max_tokens, discovered_max_tokens, method) VALUES (?, ?, 8192, 8192, 'api_show')",
    ).run(embedder.modelIdentifier(), createHash('sha256').update(embedder.modelIdentifier()).digest('hex').slice(0, 32));
    db.prepare("UPDATE chunks SET content = ? WHERE id = 'Short.md::0'").run('x'.repeat(5000));
    const plan = await planRepair(db, embedder);
    expect(plan.reasons.longContextChunks).toBe(1);
    expect(plan.notesToReparse).toBeGreaterThanOrEqual(1);
  });

  it('removes the backup straight away when no note needed re-chunking', async () => {
    // Only the vector fixes apply: no cut-off or skipped chunks.
    db.prepare("DELETE FROM failed_chunks WHERE reason = 'too-long'").run();
    const result = await runRepair(db, new InstantMockEmbedder(), { dbPath });
    expect(result.ran).toBe(true);
    expect(result.notesToReparse).toBe(0);
    expect(result.backupPath).toBeNull();
    expect(existsSync(`${dbPath}.before-repair-v${REPAIR_VERSION}.bak`)).toBe(false);
  });

  it('flags a note whose short closing paragraph was dropped, and re-chunking keeps it', async () => {
    const long = Array.from({ length: 40 }, (_, i) => `Sentence ${i} describes the harbour, its boats and the weather that week.`).join(' ');
    writeFileSync(join(vault, 'Trip.md'), `# Trip\n\n${long}\n\nSee you soon.\n`);
    await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    // As an older version stored it: the closing paragraph missing.
    const last = db.prepare("SELECT rowid, heading, content FROM chunks WHERE node_id = 'Trip.md' ORDER BY chunk_index DESC LIMIT 1").get() as { rowid: number; heading: string | null; content: string };
    expect(last.content.endsWith('\n\nSee you soon.')).toBe(true); // current chunker: merged in
    const old = last.content.replace(/\n\nSee you soon\.$/, '');
    db.prepare('UPDATE chunks SET content = ?, content_hash = ? WHERE rowid = ?').run(old, chunkContentHash(last.heading, old), last.rowid);

    const plan = await planRepair(db, new InstantMockEmbedder());
    expect(plan.reasons.droppedShortPieces).toBe(1);
    expect(plan.notesToReparse).toBe(1); // just Trip (the index pass above already healed the skipped note)

    await runRepair(db, new InstantMockEmbedder(), { dbPath });
    await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    const chunks = db.prepare("SELECT content FROM chunks WHERE node_id = 'Trip.md'").all() as Array<{ content: string }>;
    expect(chunks.some((c) => c.content.endsWith('See you soon.'))).toBe(true);
  });

  it('skips the backup (and still repairs) when there is no room on the disk', async () => {
    const result = await runRepair(db, new TokenizingEmbedder(), { dbPath: join(root, 'does-not-exist', 'kg.db') });
    expect(result.ran).toBe(true);
    expect(result.backupPath).toBeNull();
  });
});
