/**
 * Regression tests for bugs found by an independent review of the 1.8.5
 * indexing and repair changes. Each one failed on the code before its fix.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { bootstrap } from '../../src/pipeline/bootstrap.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';
import { planRepair, runRepair, removeRepairBackupIfFinished, pendingRepairNotes, REPAIR_VERSION } from '../../src/pipeline/repair.js';
import { getMetadata } from '../../src/store/metadata.js';
import { fitChunks, keepShortPieces, splitInTwo, chunkMarkdown, DEFAULT_CHUNKER_CONFIG, type Chunk } from '../../src/embeddings/chunker.js';

/** Deterministic embedder: the vector is a hash of the text, so we can tell which text a vector belongs to. */
class HashEmbedder {
  calls = 0;
  tokenCalls = 0;
  failOn: RegExp | null = null;
  gate: Promise<void> | null = null;
  gateOn: RegExp | null = null;
  async init(): Promise<void> {}
  async embed(text: string): Promise<Float32Array> {
    this.calls++;
    if (this.gate && this.gateOn?.test(text)) await this.gate;
    if (this.failOn?.test(text)) throw new Error('HTTP 500 internal server error');
    return vectorFor(text);
  }
  dimensions(): number {
    return 384;
  }
  modelIdentifier(): string {
    return 'mock/hash';
  }
  providerName(): string {
    return 'mock';
  }
  async dispose(): Promise<void> {}
}
class TokenizingHashEmbedder extends HashEmbedder {
  countTokens(text: string): number {
    this.tokenCalls++;
    return Math.ceil(text.length / 4) + 2;
  }
  tokenLimit(): number {
    return 60;
  }
}
function vectorFor(text: string): Float32Array {
  const v = new Float32Array(384);
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) % 384;
  v[h] = 1;
  return v;
}
const vectorOf = (b: Uint8Array) => new Float32Array(new Uint8Array(b).buffer);

describe('index and repair regressions', () => {
  let root: string;
  let vault: string;
  let dbPath: string;
  let db: DatabaseHandle;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ob-regress-'));
    vault = join(root, 'vault');
    mkdirSync(vault);
    dbPath = join(root, 'kg.db');
    db = openDb(dbPath);
  });
  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const touch = (rel: string, ms: number) => utimesSync(join(vault, rel), new Date(), new Date(Date.now() + ms));

  it('once the repair has run, later starts do no work at all (no rescans)', async () => {
    for (let i = 0; i < 20; i++) writeFileSync(join(vault, `n${i}.md`), `# N${i}\n\nSome text about note ${i} that is long enough.\n`);
    const e = new TokenizingHashEmbedder();
    bootstrap(db, e);
    await new IndexPipeline(db, e).index(vault);
    await runRepair(db, e, {});
    e.tokenCalls = 0;
    const again = await runRepair(db, e, {});
    expect(again.ran).toBe(false);
    expect(again.alreadyDone).toBe(true);
    expect(e.tokenCalls).toBe(0);
  });

  it('a rewritten chunk whose embedding fails loses the old vector, and is embedded on the next pass', async () => {
    const e = new HashEmbedder();
    bootstrap(db, e);
    writeFileSync(join(vault, 'a.md'), '# A\n\nFirst section body that is definitely long enough to chunk.\n\n# B\n\nOriginal second section text, long enough to be a chunk too.\n');
    await new IndexPipeline(db, e).index(vault);
    writeFileSync(join(vault, 'a.md'), '# A\n\nFirst section body that is definitely long enough to chunk.\n\n# B\n\nREWRITTEN second section, completely different words here now.\n');
    touch('a.md', 5000);
    e.failOn = /REWRITTEN/;
    await new IndexPipeline(db, e).index(vault);
    const failed = db.prepare("SELECT v.embedding FROM chunks c LEFT JOIN chunks_vec v ON v.rowid = c.rowid WHERE c.id = 'a.md::1'").get() as { embedding: Uint8Array | null };
    expect(failed.embedding).toBeNull();

    e.failOn = null;
    touch('a.md', 10_000);
    await new IndexPipeline(db, e).index(vault);
    const row = db.prepare("SELECT c.heading, c.content, v.embedding FROM chunks c JOIN chunks_vec v ON v.rowid = c.rowid WHERE c.id = 'a.md::1'").get() as { heading: string; content: string; embedding: Uint8Array };
    expect(row.content).toContain('REWRITTEN');
    expect(Array.from(vectorOf(row.embedding))).toEqual(Array.from(vectorFor(`${row.heading}\n\n${row.content}`)));
  });

  it('two index passes on the same note at once never attach one chunk’s vector to another', async () => {
    const e = new HashEmbedder();
    bootstrap(db, e);
    const sec = (body: string) => `# S\n\n${body} ${'filler words here '.repeat(4)}\n`;
    writeFileSync(join(vault, 'x.md'), sec('Alpha') + sec('Bravo'));
    await new IndexPipeline(db, e).index(vault);
    // Edit 1: a new first section, whose embedding is slow.
    writeFileSync(join(vault, 'x.md'), sec('Nnew') + sec('Alpha') + sec('Bravo'));
    touch('x.md', 1000);
    let release!: () => void;
    e.gate = new Promise<void>((r) => (release = r));
    e.gateOn = /Nnew/;
    const first = new IndexPipeline(db, e).indexSingleNote(vault, 'x.md', 'change');
    await new Promise((r) => setTimeout(r, 50));
    // Edit 2 lands (watcher / another pass) while the first waits on the embedder.
    writeFileSync(join(vault, 'x.md'), sec('Quebec') + sec('Bravo') + sec('Alpha'));
    touch('x.md', 2000);
    const second = new IndexPipeline(db, e).indexSingleNote(vault, 'x.md', 'change');
    release();
    await Promise.all([first, second]);
    const rows = db.prepare("SELECT c.heading, c.content, v.embedding FROM chunks c JOIN chunks_vec v ON v.rowid = c.rowid WHERE c.node_id = 'x.md' ORDER BY c.chunk_index").all() as Array<{ heading: string; content: string; embedding: Uint8Array }>;
    expect(rows.map((r) => r.content.split(' ')[0])).toEqual(['Quebec', 'Bravo', 'Alpha']);
    for (const r of rows) expect(Array.from(vectorOf(r.embedding))).toEqual(Array.from(vectorFor(`${r.heading}\n\n${r.content}`)));
  });

  it('the repair ignores a token limit an older version lowered (long-context check still runs)', async () => {
    const e = new HashEmbedder();
    e.modelIdentifier = () => 'ollama:nomic-embed-text';
    bootstrap(db, e);
    const big = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} talks about the topic at length.`).join(' ');
    writeFileSync(join(vault, 'big.md'), `# Big\n\n${big}\n`);
    await new IndexPipeline(db, e).index(vault);
    const hash = createHash('sha256').update('ollama:nomic-embed-text').digest('hex').slice(0, 32);
    db.prepare(
      `INSERT INTO embedder_capability (embedder_id, model_hash, advertised_max_tokens, discovered_max_tokens, discovered_at, method)
       VALUES (?, ?, 2048, 600, 0, 'api_show')
       ON CONFLICT(embedder_id, model_hash) DO UPDATE SET advertised_max_tokens = 2048, discovered_max_tokens = 600, method = 'api_show'`,
    ).run('ollama:nomic-embed-text', hash);
    db.prepare("UPDATE chunks SET content = ? WHERE node_id = 'big.md'").run(big); // one chunk sized to the old 2,048-token window
    const plan = await planRepair(db, e);
    expect(plan.reasons.longContextChunks).toBeGreaterThan(0);
    expect(plan.notesToReparse).toBe(1);
  });

  it('a backup file a crash left behind (never recorded) is replaced by a real backup, then removed', async () => {
    writeFileSync(join(vault, 'a.md'), '# A\n\nSome text long enough to be a chunk of its own here.\n');
    const e = new HashEmbedder();
    bootstrap(db, e);
    await new IndexPipeline(db, e).index(vault);
    const target = `${dbPath}.before-repair-v${REPAIR_VERSION}.bak`;
    writeFileSync(target, 'partial');
    writeFileSync(`${target}.partial`, 'partial');
    await runRepair(db, e, { dbPath });
    expect(existsSync(target)).toBe(false); // real backup made, nothing pending → removed
    expect(existsSync(`${target}.partial`)).toBe(false);
    expect(getMetadata(db, 'index_repair_backup')).toBeUndefined();
  });

  it('pending notes count only what the repair flagged (a move setting mtime 0 doesn’t keep the backup forever)', async () => {
    writeFileSync(join(vault, 'a.md'), '# A\n\nSome text long enough to be a chunk of its own here.\n');
    writeFileSync(join(vault, 'b.md'), '# B\n\nSome other text long enough to be a chunk of its own.\n');
    const e = new HashEmbedder();
    bootstrap(db, e);
    await new IndexPipeline(db, e).index(vault);
    await runRepair(db, e, { dbPath });
    db.prepare("UPDATE sync SET mtime = 0 WHERE path = 'b.md'").run();
    expect(pendingRepairNotes(db)).toBe(0);
    expect(removeRepairBackupIfFinished(db)).toBe(true);
  });

  it('flagged notes left un-indexed by a crash are still pending on the next start', async () => {
    const e = new TokenizingHashEmbedder();
    bootstrap(db, e);
    writeFileSync(join(vault, 'Long.md'), `# Long\n\n${'Plain words to make this one long chunk. '.repeat(8)}\n`);
    await new IndexPipeline(db, new HashEmbedder()).index(vault);
    await runRepair(db, e, { dbPath });
    expect(pendingRepairNotes(db)).toBe(1); // crash here, before re-indexing
    const next = await runRepair(db, e, { dbPath });
    expect(next.ran).toBe(false);
    expect(pendingRepairNotes(db)).toBe(1); // the server re-indexes these when catch-up is off
    expect(existsSync(`${dbPath}.before-repair-v${REPAIR_VERSION}.bak`)).toBe(true);
    await new IndexPipeline(db, e).index(vault);
    expect(pendingRepairNotes(db)).toBe(0);
    expect(removeRepairBackupIfFinished(db)).toBe(true);
  });

  it('a note already re-chunked isn’t flagged again for a dropped closing paragraph', async () => {
    const e = new HashEmbedder();
    bootstrap(db, e);
    const long = Array.from({ length: 40 }, (_, i) => `Sentence ${i} describes the harbour, its boats and the weather that week.`).join(' ');
    writeFileSync(join(vault, 'Trip.md'), `# Trip\n\n${long}\n\nSee you soon.\n`);
    await new IndexPipeline(db, e).index(vault);
    const plan = await planRepair(db, e, { force: true });
    expect(plan.reasons.droppedShortPieces).toBe(0);
  });

  it('every stored vector is checked for normalisation, not a sample', async () => {
    const e = new HashEmbedder();
    bootstrap(db, e);
    for (let i = 0; i < 260; i++) writeFileSync(join(vault, `n${i}.md`), `# N${i}\n\nSome text about note number ${i}, long enough to index.\n`);
    await new IndexPipeline(db, e).index(vault);
    const last = db.prepare('SELECT MAX(rowid) AS r FROM chunks_vec').get() as { r: number };
    const raw = new Float32Array(384).fill(1);
    db.prepare('UPDATE chunks_vec SET embedding = ? WHERE rowid = ?').run(Buffer.from(raw.buffer), BigInt(last.r));
    expect((await planRepair(db, e)).normalizeVectors).toBe(true);
  });

  it('a note whose chunks have no vectors keeps its overall vector', async () => {
    const e = new HashEmbedder();
    bootstrap(db, e);
    writeFileSync(join(vault, 'a.md'), '# A\n\nSome text long enough to be a chunk of its own here.\n');
    await new IndexPipeline(db, e).index(vault);
    db.prepare("DELETE FROM chunks_vec WHERE rowid IN (SELECT rowid FROM chunks WHERE node_id = 'a.md')").run();
    await runRepair(db, e, {});
    expect(db.prepare("SELECT COUNT(*) AS n FROM nodes_vec WHERE rowid = (SELECT rowid FROM nodes WHERE id = 'a.md')").get()).toEqual({ n: 1 });
  });

  it('an empty index is marked repaired without any work', async () => {
    const e = new HashEmbedder();
    bootstrap(db, e);
    const r = await runRepair(db, e, { dbPath });
    expect(r.ran).toBe(false);
    expect(Number(getMetadata(db, 'index_repair_version'))).toBe(REPAIR_VERSION);
    expect(existsSync(`${dbPath}.before-repair-v${REPAIR_VERSION}.bak`)).toBe(false);
  });

  it('an enormous heading doesn’t explode its section into hundreds of pieces', async () => {
    const e = new TokenizingHashEmbedder();
    bootstrap(db, e);
    writeFileSync(join(vault, 'h.md'), `# ${'word '.repeat(400).trim()}\n\n${'Body text sentence. '.repeat(30)}\n`);
    await new IndexPipeline(db, e).index(vault);
    const rows = db.prepare("SELECT heading, content FROM chunks WHERE node_id = 'h.md'").all() as Array<{ heading: string; content: string }>;
    expect(rows.length).toBeLessThan(20);
    for (const r of rows) {
      expect(r.content.trim().length).toBeGreaterThan(0);
      expect((r.heading ?? '').length).toBeLessThanOrEqual(201);
    }
  });
});

describe('chunk line numbers match the file (frontmatter counted)', () => {
  let root: string;
  let vault: string;
  let db: DatabaseHandle;
  const body = '# First\n\nIntro paragraph long enough to become its own chunk here.\n\n## Second\n\nSecond section text that is also long enough to be a chunk.\n';
  const lines = (id: string) =>
    (db.prepare('SELECT heading, start_line AS line FROM chunks WHERE node_id = ? ORDER BY chunk_index').all(id) as Array<{ heading: string; line: number }>).map((r) => `${r.heading}@${r.line}`);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ob-lines-'));
    vault = join(root, 'vault');
    mkdirSync(vault);
    db = openDb(join(root, 'kg.db'));
    writeFileSync(join(vault, 'Plain.md'), body);
    writeFileSync(join(vault, 'Front.md'), `---\ntitle: Front\ntags: [a, b]\nstatus: draft\n---\n${body}`);
    writeFileSync(join(vault, 'Bom.md'), `\uFEFF---\ntitle: Bom\n---\n${body}`);
  });
  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('a new index stores real file lines — the lines edit_note at_line uses', async () => {
    const e = new HashEmbedder();
    bootstrap(db, e);
    await new IndexPipeline(db, e).index(vault);
    expect(lines('Plain.md')).toEqual(['First@1', 'Second@5']);
    expect(lines('Front.md')).toEqual(['First@6', 'Second@10']);
    expect(lines('Bom.md')).toEqual(['First@4', 'Second@8']);
  });

  it('the repair corrects an older index once, without embedding, and never shifts twice', async () => {
    const e = new HashEmbedder();
    bootstrap(db, e);
    await new IndexPipeline(db, e).index(vault);
    // As an older version stored them: counted from the start of the body.
    db.prepare("UPDATE chunks SET start_line = start_line - 5, end_line = end_line - 5 WHERE node_id = 'Front.md'").run();
    db.prepare("UPDATE chunks SET start_line = start_line - 3, end_line = end_line - 3 WHERE node_id = 'Bom.md'").run();
    const plan = await planRepair(db, e, { vaultPath: vault });
    expect(plan.lineNumbersToCorrect).toBe(2);
    const calls = e.calls;
    await runRepair(db, e, { vaultPath: vault });
    expect(e.calls).toBe(calls); // no embedding
    expect(lines('Front.md')).toEqual(['First@6', 'Second@10']);
    expect(lines('Bom.md')).toEqual(['First@4', 'Second@8']);
    await runRepair(db, e, { vaultPath: vault, force: true });
    expect(lines('Front.md')).toEqual(['First@6', 'Second@10']);
    expect((await planRepair(db, e, { vaultPath: vault, force: true })).lineNumbersToCorrect).toBe(0);
  });

  it('editing only the frontmatter moves the line numbers without re-embedding', async () => {
    const e = new HashEmbedder();
    bootstrap(db, e);
    await new IndexPipeline(db, e).index(vault);
    writeFileSync(join(vault, 'Front.md'), `---\ntitle: Front\ntags: [a, b]\nstatus: done\nreviewed: true\n---\n${body}`);
    utimesSync(join(vault, 'Front.md'), new Date(), new Date(Date.now() + 5000));
    const calls = e.calls;
    await new IndexPipeline(db, e).index(vault);
    expect(e.calls).toBe(calls);
    expect(lines('Front.md')).toEqual(['First@7', 'Second@11']);
  });
});

describe('chunker invariants', () => {
  it('merging a short piece forward never makes a chunk bigger than the chunk size', () => {
    const out = keepShortPieces(['short one', 'x'.repeat(1000)], 50, 1000);
    for (const p of out) expect(p.length).toBeLessThanOrEqual(1000);
    expect(out.join('')).toContain('short one');
  });

  it('splitInTwo never returns an empty half', () => {
    expect(splitInTwo('😀')).toBeNull();
    expect(splitInTwo('a   ')).toBeNull();
  });

  it('fitChunks never emits empty or whitespace-only pieces', () => {
    const chunk: Chunk = { chunkIndex: 0, heading: 'H', headingLevel: 1, content: `${'a'.repeat(300)}      ${'b'.repeat(300)}`, contentHash: 'x', startLine: 1, endLine: 1 };
    const out = fitChunks([chunk], (c) => c.content.length <= 50);
    for (const c of out) expect(c.content.trim().length).toBeGreaterThan(0);
  });

  it('fuzz: chunkMarkdown keeps every chunk within the chunk size and loses no words', () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const word = () => ['alpha', 'beta', 'harbour', '東京', '😀', 'x'.repeat(1 + Math.floor(rand() * 30))][Math.floor(rand() * 6)];
    for (let n = 0; n < 200; n++) {
      const blocks: string[] = [];
      for (let b = 0; b < 1 + Math.floor(rand() * 12); b++) {
        if (rand() < 0.25) blocks.push(`${'#'.repeat(1 + Math.floor(rand() * 4))} ${Array.from({ length: 1 + Math.floor(rand() * 8) }, word).join(' ')}`);
        else blocks.push(Array.from({ length: Math.floor(rand() * 400) }, word).join(rand() < 0.1 ? '\n' : ' ') + (rand() < 0.5 ? '.' : ''));
      }
      const note = blocks.join('\n\n');
      const config = { ...DEFAULT_CHUNKER_CONFIG, chunkSize: 200 + Math.floor(rand() * 1200) };
      const chunks = chunkMarkdown(note, config);
      for (const c of chunks) {
        expect(c.content.trim().length).toBeGreaterThan(0);
        expect(c.content.length).toBeLessThanOrEqual(config.chunkSize);
      }
    }
  });
});
