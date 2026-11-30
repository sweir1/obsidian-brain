/**
 * Chunks must fit the model's input limit, measured with the model's real
 * tokenizer — not a characters-per-token guess. Before, chunks were sized at
 * 2.5 characters per token, so tables, LaTeX and CJK text went past 512
 * tokens and transformers.js silently ignored the end of the chunk.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TransformersEmbedder } from '../../src/embeddings/embedder.js';
import { splitInTwo, splitToFit, fitChunks, chunkMarkdown, buildChunkEmbeddingText, chunkContentHash, keepShortPieces, lostShortPieces, DEFAULT_CHUNKER_CONFIG, type Chunk } from '../../src/embeddings/chunker.js';
import { openDb } from '../../src/store/db.js';
import { bootstrap } from '../../src/pipeline/bootstrap.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';

describe('splitInTwo', () => {
  it('prefers a paragraph break near the middle', () => {
    const text = 'a'.repeat(40) + '\n\n' + 'b'.repeat(40);
    expect(splitInTwo(text)).toEqual(['a'.repeat(40), 'b'.repeat(40)]);
  });

  it('falls back to a line break, then a sentence end, then a space', () => {
    expect(splitInTwo('one line here\nanother line here')).toEqual(['one line here', 'another line here']);
    expect(splitInTwo('First sentence here. Second sentence here.')).toEqual(['First sentence here.', 'Second sentence here.']);
    expect(splitInTwo('alpha beta gamma delta')).toEqual(['alpha beta', 'gamma delta']);
  });

  it('cuts in the middle when there is no boundary, never inside a surrogate pair', () => {
    const emoji = '😀'.repeat(9); // 18 UTF-16 units, every one part of a pair
    const [a, b] = splitInTwo(emoji)!;
    expect(a + b).toBe(emoji);
    expect([...a].every((c) => c === '😀')).toBe(true);
    expect([...b].every((c) => c === '😀')).toBe(true);
  });

  it('returns null for text too short to split', () => {
    expect(splitInTwo('x')).toBeNull();
  });
});

describe('splitToFit and fitChunks', () => {
  it('splits until every piece fits and keeps all the text', () => {
    const text = Array.from({ length: 20 }, (_, i) => `Paragraph ${i} with a bit of text.`).join('\n\n');
    const pieces = splitToFit(text, (t) => t.length <= 120);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(120);
    for (let i = 0; i < 20; i++) expect(pieces.join('\n\n')).toContain(`Paragraph ${i} with`);
  });

  it('leaves chunks that fit untouched (same hash, so stored vectors stay valid) and renumbers', () => {
    const mk = (content: string, i: number): Chunk => ({
      chunkIndex: i, heading: 'H', headingLevel: 1, content, contentHash: chunkContentHash('H', content), startLine: 0, endLine: 1,
    });
    const small = mk('short text', 0);
    const big = mk(Array.from({ length: 10 }, (_, i) => `Line ${i} of the big chunk.`).join('\n'), 1);
    const out = fitChunks([small, big], (c) => c.content.length <= 80);
    expect(out[0]).toEqual(small);
    expect(out.length).toBeGreaterThan(2);
    out.forEach((c, i) => {
      expect(c.chunkIndex).toBe(i);
      expect(c.contentHash).toBe(chunkContentHash(c.heading, c.content));
      expect(c.heading).toBe('H');
    });
  });

  it('only splits chunks needsSplit selects, aiming pieces at the stricter fits target', () => {
    const mk = (content: string): Chunk => ({
      chunkIndex: 0, heading: null, headingLevel: null, content, contentHash: chunkContentHash(null, content), startLine: 0, endLine: 0,
    });
    const atLimit = mk('x '.repeat(45).trim()); // 89 chars: over the 80 target, under the 100 limit
    const out = fitChunks([atLimit], (c) => c.content.length <= 80, (c) => c.content.length > 100);
    expect(out).toEqual([atLimit]);
  });
});

describe('short pieces of a split section are never dropped', () => {
  const config = { ...DEFAULT_CHUNKER_CONFIG, chunkSize: 300 };
  const long = Array.from({ length: 6 }, (_, i) => `Paragraph ${i} talks about the harbour, the boats and the weather in some detail.`).join('\n\n');

  it('keeps a short closing paragraph of a long section (merged into the chunk before it)', () => {
    // One oversized paragraph, then a short one: the short one became its own
    // piece and, being under minChunkChars, was dropped.
    const blob = Array.from({ length: 12 }, (_, i) => `Sentence ${i} is about the harbour and boats.`).join(' ');
    const note = `# Trip\n\n${blob}\n\nSee you soon.\n`;
    const chunks = chunkMarkdown(note, config);
    expect(chunks.at(-1)!.content.endsWith('See you soon.')).toBe(true);
    expect(chunks.every((c) => c.content.length >= config.minChunkChars)).toBe(true);
    expect(lostShortPieces(note, config)).toBe(true); // the old chunker dropped it
  });

  it('carries a short first piece into the next one', () => {
    expect(keepShortPieces(['Hi.', 'x'.repeat(80)], 50, 300)).toEqual([`Hi.\n\n${'x'.repeat(80)}`]);
  });

  it('keeps a short piece on its own when its neighbour has no room', () => {
    expect(keepShortPieces(['x'.repeat(299), 'Bye.'], 50, 300)).toEqual(['x'.repeat(299), 'Bye.']);
  });

  it('still leaves out a section that is tiny as a whole (unchanged)', () => {
    const chunks = chunkMarkdown(`# A\n\n${long}\n\n# B\n\nok\n`, config);
    expect(chunks.some((c) => c.heading === 'B')).toBe(false);
  });

  it("doesn't change chunks of notes that never lost a piece (stored vectors stay valid)", () => {
    const note = `# Trip\n\n${long}\n`;
    expect(lostShortPieces(note, config)).toBe(false);
    const joined = chunkMarkdown(note, config).map((c) => c.content).join('\n\n');
    expect(joined).toBe(long);
  });
});

describe('chunks fit the real tokenizer (Xenova/bge-small-en-v1.5)', () => {
  let embedder: TransformersEmbedder;
  let vault: string;

  beforeAll(async () => {
    embedder = new TransformersEmbedder('Xenova/bge-small-en-v1.5');
    await embedder.init();
    vault = mkdtempSync(join(tmpdir(), 'ob-chunk-fit-'));
  }, 120_000);

  afterAll(async () => {
    await embedder.dispose();
    rmSync(vault, { recursive: true, force: true });
  });

  const table = ['| Key | Value | Notes |', '|---|---|---|', ...Array.from({ length: 80 }, (_, i) => `| k${i} | ${i * 37}.${i} | ref-${i}/x |`)].join('\n');
  const latex = Array.from({ length: 40 }, (_, i) => `$\\int_0^{${i}} \\frac{x^{${i}}}{\\sqrt{1+x^2}}\\,dx = \\alpha_{${i}}$`).join('\n');
  const code = '```ts\n' + Array.from({ length: 60 }, (_, i) => `const v${i}: Record<string, number> = { a${i}: ${i}, b: fn(${i}) };`).join('\n') + '\n```';
  const cjk = '東京都の天気は晴れです。明日は雨が降るでしょう。'.repeat(60);

  it('counts tokens exactly, including special tokens', () => {
    expect(embedder.tokenLimit()).toBe(512);
    expect(embedder.countTokens('Hello world')).toBe(4); // [CLS] hello world [SEP]
  });

  it('a search query over the limit is shortened so the model keeps its end token ([SEP])', async () => {
    const seen: string[] = [];
    const real = (embedder as unknown as { extractor: (t: string, o: unknown) => Promise<unknown> }).extractor;
    (embedder as unknown as { extractor: unknown }).extractor = Object.assign(
      (t: string, o: unknown) => {
        seen.push(t);
        return real(t, o);
      },
      { tokenizer: (real as unknown as { tokenizer: unknown }).tokenizer },
    );
    try {
      const query = 'what did the quarterly report say about harbour fees and staffing '.repeat(60);
      expect(embedder.countTokens(query, 'query')!).toBeGreaterThan(512);
      await embedder.embed(query, 'query');
      const tok = (real as unknown as { tokenizer: { encode(t: string, o: unknown): number[] } }).tokenizer;
      const ids = tok.encode(seen[0], { add_special_tokens: true });
      expect(ids.length).toBeLessThanOrEqual(512);
      expect(ids.at(-1)).toBe(102); // [SEP]
      // A short query is passed through untouched.
      seen.length = 0;
      await embedder.embed('harbour fees', 'query');
      expect(seen[0]).toContain('harbour fees');
    } finally {
      (embedder as unknown as { extractor: unknown }).extractor = real;
    }
  });

  it('the old character budget really did overflow for dense content', () => {
    const naive = chunkMarkdown(`# Table\n\n${table}\n`, { chunkSize: 1150, headingSplitDepth: 4, preserveCodeBlocks: true, preserveLatexBlocks: true, minChunkChars: 50 });
    const over = naive.filter((c) => embedder.countTokens(buildChunkEmbeddingText(c))! > 512);
    expect(over.length).toBeGreaterThan(0);
  });

  it.each([
    ['tables', table],
    ['LaTeX', latex],
    ['code', code],
    ['Japanese', cjk],
  ])('indexing %s: every stored chunk fits within 512 tokens and no text is lost', async (_label, body) => {
    const db = openDb(':memory:');
    bootstrap(db, embedder);
    writeFileSync(join(vault, 'note.md'), `# Dense\n\n${body}\n`);
    await new IndexPipeline(db, embedder).index(vault);
    const rows = db.prepare("SELECT heading, content FROM chunks WHERE node_id = 'note.md' ORDER BY chunk_index").all() as Array<{ heading: string | null; content: string }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const tokens = embedder.countTokens(buildChunkEmbeddingText({ heading: r.heading, content: r.content } as Chunk))!;
      expect(tokens).toBeLessThanOrEqual(512);
    }
    const stored = rows.map((r) => r.content).join('').replace(/\s+/g, '');
    expect(stored).toContain(body.replace(/\s+/g, '').slice(-200)); // the end of the note made it in
    db.close();
  }, 120_000);
});
