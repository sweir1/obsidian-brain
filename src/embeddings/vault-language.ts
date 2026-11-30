/**
 * Where the language classifier (`language.ts`) gets its notes from, and the
 * `index_status` warning built on it.
 *
 * Two sample sources, one classifier:
 *   - `sampleVaultFromDisk` — before anything is indexed (first-boot
 *     auto-recommend, `models recommend`). Walks the vault with the indexer's
 *     own `collectMarkdownFiles`, so `.obsidianbrainignore` /
 *     `OBSIDIAN_BRAIN_IGNORE` exclusions apply.
 *   - `sampleIndexedNotes` — once a vault is indexed (`index_status`). Reads
 *     note bodies straight from the `nodes` table: no disk walk, exclusions
 *     already applied by the indexer, stubs skipped.
 *
 * Both take an evenly spaced, bounded sample (`MAX_SAMPLE_NOTES`) so a 20k-note
 * vault costs the same as a 300-note one.
 */

import { open } from 'fs/promises';
import { join } from 'path';
import type { DatabaseHandle } from '../store/db.js';
import { collectMarkdownFiles } from '../vault/parser.js';
import { classifyVaultLanguage, isEnglishOnlyModel, type VaultLanguageResult } from './language.js';

/** Upper bound on notes sampled per classification. */
export const MAX_SAMPLE_NOTES = 300;
/** Bytes read from the head of each file (covers long frontmatter + a few paragraphs). */
const SAMPLE_HEAD_BYTES = 16 * 1024;

/** Pick at most `max` items spread evenly across `items` (keeps first/last-folder bias out). */
export function evenlySpaced<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return [...items];
  const step = items.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(items[Math.floor(i * step)]!);
  return out;
}

async function readHead(absPath: string): Promise<string | null> {
  let fh;
  try {
    fh = await open(absPath, 'r');
    const buf = Buffer.alloc(SAMPLE_HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SAMPLE_HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead).toString('utf-8');
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

/** Raw markdown of up to `max` notes the indexer would index. Unreadable vault → []. */
export async function sampleVaultFromDisk(vaultPath: string, max = MAX_SAMPLE_NOTES): Promise<string[]> {
  let relPaths: string[];
  try {
    relPaths = await collectMarkdownFiles(vaultPath);
  } catch {
    return [];
  }
  const heads = await Promise.all(
    evenlySpaced(relPaths.sort(), max).map((rel) => readHead(join(vaultPath, rel))),
  );
  return heads.filter((h): h is string => h !== null);
}

/** Bodies of up to `max` indexed, non-stub notes, evenly spaced by rowid. */
export function sampleIndexedNotes(db: DatabaseHandle, max = MAX_SAMPLE_NOTES): string[] {
  // Pick rowids first so only the sampled bodies are ever loaded.
  const ids = (db.prepare(
    `SELECT rowid AS id FROM nodes WHERE frontmatter NOT LIKE ? AND content != '' ORDER BY rowid`,
  ).all('%_stub":true%') as Array<{ id: number }>).map((r) => r.id);
  const picked = evenlySpaced(ids, max);
  if (picked.length === 0) return [];
  const rows = db.prepare(
    `SELECT substr(content, 1, ?) AS c FROM nodes WHERE rowid IN (${picked.map(() => '?').join(',')})`,
  ).all(SAMPLE_HEAD_BYTES, ...picked) as Array<{ c: string }>;
  return rows.map((r) => r.c);
}

/** `classifyVaultLanguage` over a fresh disk sample. */
export async function detectVaultLanguage(vaultPath: string): Promise<VaultLanguageResult> {
  return classifyVaultLanguage(await sampleVaultFromDisk(vaultPath));
}

const indexedCache = new WeakMap<DatabaseHandle, { key: string; result: VaultLanguageResult }>();

/**
 * `classifyVaultLanguage` over the indexed notes, cached per DB handle and
 * recomputed only when the note count or highest rowid changes — so repeated
 * `index_status` calls cost one `COUNT(*)` after the first.
 */
export function detectIndexedLanguage(db: DatabaseHandle): VaultLanguageResult {
  const { n, maxRowid } = db.prepare(
    'SELECT COUNT(*) AS n, MAX(rowid) AS maxRowid FROM nodes',
  ).get() as { n: number; maxRowid: number | null };
  const key = `${n}:${maxRowid ?? 0}`;
  const cached = indexedCache.get(db);
  if (cached && cached.key === key) return cached.result;
  const result = classifyVaultLanguage(sampleIndexedNotes(db));
  indexedCache.set(db, { key, result });
  return result;
}

/** Minimum classifiable notes before `index_status` will claim a language mismatch. */
const MIN_CLASSIFIED_FOR_WARNING = 3;

export interface ToolWarning {
  code: string;
  message: string;
}

/**
 * The `language_mismatch` warning for `index_status`: returned only when the
 * model is confidently English-only AND the indexed notes look non-English.
 * Returns null otherwise (including on any DB error — a status tool must not
 * fail over an advisory).
 */
export function languageMismatchWarning(db: DatabaseHandle, modelId: string): ToolWarning | null {
  if (!isEnglishOnlyModel(modelId)) return null;
  let result: VaultLanguageResult;
  try {
    result = detectIndexedLanguage(db);
  } catch {
    return null;
  }
  const { stats } = result;
  if (result.language !== 'non-english') return null;
  if (stats.english + stats.nonEnglish < MIN_CLASSIFIED_FOR_WARNING) return null;
  const pct = Math.round(stats.nonEnglishShare * 100);
  const who = stats.nonEnglishShare > 0.5 ? 'Most of your notes' : `About ${pct}% of your notes`;
  return {
    code: 'language_mismatch',
    message:
      `${who} don't look English (${result.reason}), but the index uses an English-only model (${modelId}). ` +
      `Search quality for those notes will be poor. ` +
      `Set EMBEDDING_PRESET=multilingual-quality (or multilingual / multilingual-ollama / multilingual-openai) and restart; the vault re-indexes automatically.`,
  };
}
