import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode } from '../../src/store/nodes.js';
import {
  detectIndexedLanguage,
  detectVaultLanguage,
  evenlySpaced,
  languageMismatchWarning,
  sampleIndexedNotes,
  sampleVaultFromDisk,
} from '../../src/embeddings/vault-language.js';

const ENGLISH =
  'I spent most of the afternoon reading about how the brain consolidates memories during sleep, ' +
  'and it is clear that the hippocampus replays recent experiences while we rest.';
const CROATIAN =
  'Danas sam cijeli dan radio na projektu i nisam stigao završiti sve što sam planirao. ' +
  'Sutra ću se probati fokusirati na najvažnije zadatke, a ostatak ću prebaciti na sljedeći tjedan.';
const FRENCH =
  'Il explique que le doute méthodique est le point de départ de toute connaissance certaine, ' +
  'et que la seule chose dont on ne peut pas douter est le fait de penser.';

function addNote(db: DatabaseHandle, id: string, content: string, frontmatter: Record<string, unknown> = {}): void {
  upsertNode(db, { id, title: id, content, frontmatter });
}

describe('evenlySpaced', () => {
  it('returns everything when under the cap', () => {
    expect(evenlySpaced([1, 2, 3], 5)).toEqual([1, 2, 3]);
  });
  it('spreads picks across the whole list when over the cap', () => {
    expect(evenlySpaced([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 5)).toEqual([0, 2, 4, 6, 8]);
  });
});

describe('sampleVaultFromDisk / detectVaultLanguage', () => {
  let vault: string;
  beforeEach(() => {
    vault = mkdtempSync(join(tmpdir(), 'ob-vault-lang-'));
  });
  afterEach(() => rmSync(vault, { recursive: true, force: true }));

  it('reads at most `max` notes', async () => {
    for (let i = 0; i < 10; i++) writeFileSync(join(vault, `n${i}.md`), `note ${i}`);
    const samples = await sampleVaultFromDisk(vault, 4);
    expect(samples).toHaveLength(4);
    expect(samples[0]).toBe('note 0');
  });

  it('missing vault → empty sample, english verdict', async () => {
    expect(await sampleVaultFromDisk(join(vault, 'nope'))).toEqual([]);
    const r = await detectVaultLanguage(join(vault, 'nope'));
    expect(r.language).toBe('english');
    expect(r.reason).toBe('no notes to sample');
  });

  it('Croatian notes on disk → non-english', async () => {
    writeFileSync(join(vault, 'a.md'), CROATIAN);
    writeFileSync(join(vault, 'b.md'), ENGLISH);
    expect((await detectVaultLanguage(vault)).language).toBe('non-english');
  });
});

describe('sampleIndexedNotes / detectIndexedLanguage', () => {
  let db: DatabaseHandle;
  beforeEach(() => {
    db = openDb(':memory:');
  });
  afterEach(() => db.close());

  it('skips stubs and empty notes, caps at `max`', () => {
    addNote(db, 'a.md', 'alpha');
    addNote(db, 'b.md', 'beta');
    addNote(db, 'c.md', 'gamma');
    addNote(db, 'empty.md', '');
    addNote(db, '_stub/x.md', 'stub body', { _stub: true });
    expect(sampleIndexedNotes(db).sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(sampleIndexedNotes(db, 2)).toHaveLength(2);
  });

  it('empty DB → empty sample', () => {
    expect(sampleIndexedNotes(db)).toEqual([]);
  });

  it('caches per DB and recomputes when notes are added', () => {
    addNote(db, 'a.md', ENGLISH);
    const first = detectIndexedLanguage(db);
    expect(first.language).toBe('english');
    expect(detectIndexedLanguage(db)).toBe(first); // same object → cache hit

    addNote(db, 'b.md', CROATIAN);
    addNote(db, 'c.md', FRENCH);
    const second = detectIndexedLanguage(db);
    expect(second).not.toBe(first);
    expect(second.language).toBe('non-english');
  });
});

describe('languageMismatchWarning', () => {
  let db: DatabaseHandle;
  beforeEach(() => {
    db = openDb(':memory:');
  });
  afterEach(() => db.close());

  function seedNonEnglish(): void {
    addNote(db, 'a.md', CROATIAN);
    addNote(db, 'b.md', FRENCH);
    addNote(db, 'c.md', CROATIAN);
    addNote(db, 'd.md', ENGLISH);
  }

  it('English-only model + mostly non-English notes → warning', () => {
    seedNonEnglish();
    const w = languageMismatchWarning(db, 'Xenova/bge-small-en-v1.5');
    expect(w).not.toBeNull();
    expect(w!.code).toBe('language_mismatch');
    expect(w!.message).toMatch(/^Most of your notes don't look English \(3 of 4 classifiable notes \(75%\)/);
    expect(w!.message).toContain('English-only model (Xenova/bge-small-en-v1.5)');
    expect(w!.message).toContain('EMBEDDING_PRESET=multilingual-quality (or multilingual / multilingual-ollama / multilingual-openai)');
  });

  it('minority non-English (≥20%, ≤50%) → "About N%" wording', () => {
    addNote(db, 'a.md', CROATIAN);
    addNote(db, 'b.md', ENGLISH);
    addNote(db, 'c.md', ENGLISH);
    addNote(db, 'd.md', ENGLISH);
    expect(languageMismatchWarning(db, 'ollama:nomic-embed-text')!.message).toMatch(/^About 25% of your notes/);
  });

  it('multilingual or unknown model → no warning', () => {
    seedNonEnglish();
    expect(languageMismatchWarning(db, 'Xenova/multilingual-e5-small')).toBeNull();
    expect(languageMismatchWarning(db, 'some/custom-model')).toBeNull();
  });

  it('English notes → no warning', () => {
    for (const id of ['a.md', 'b.md', 'c.md']) addNote(db, id, ENGLISH);
    expect(languageMismatchWarning(db, 'Xenova/bge-small-en-v1.5')).toBeNull();
  });

  it('too few classifiable notes → no warning', () => {
    addNote(db, 'a.md', CROATIAN);
    addNote(db, 'b.md', CROATIAN);
    expect(languageMismatchWarning(db, 'Xenova/bge-small-en-v1.5')).toBeNull();
  });

  it('DB error → no warning, no throw', () => {
    db.exec('DROP TABLE nodes');
    expect(languageMismatchWarning(db, 'Xenova/bge-small-en-v1.5')).toBeNull();
  });
});
