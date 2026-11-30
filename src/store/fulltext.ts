import type { DatabaseHandle } from './db.js';
import type { SearchResult } from '../types.js';
import { escapeFts5Query } from './fts5-escape.js';

interface FtsRow {
  id: string;
  title: string;
  score: number;
  excerpt: string | null;
}

/**
 * FTS5 search across node titles + content.
 *
 * Uses an explicit bm25() with column weights 5.0 (title) and 1.0 (content)
 * so literal-token matches in the title rank above equally-literal matches
 * in the body — the common case when a user types a note name. We negate
 * bm25's output (lower-is-better) so SearchResult.score stays
 * higher-is-better, matching the semantic-search convention.
 */
export function searchFullText(
  db: DatabaseHandle,
  query: string,
  limit = 20,
): SearchResult[] {
  // Blank, wildcard-only or punctuation-only queries have nothing to match
  // and are FTS5 syntax errors ('' / '*' / '**') — answer with no hits.
  if (!/[\p{L}\p{N}]/u.test(query)) return [];
  const escaped = escapeFts5Query(query);
  let rows: FtsRow[];
  try {
    rows = runFts(db, escaped, limit);
  } catch (err) {
    // Barewords pass through unquoted so FTS5 syntax (AND / OR / NEAR,
    // prefix*) keeps working — but a dangling operator (`foo AND`, `NOT x`,
    // `*foo`) is a syntax error. Retry those as a literal phrase.
    if (escaped.startsWith('"') || !/fts5|unknown special query/i.test(String(err))) throw err;
    rows = runFts(db, `"${query.replace(/"/g, '""')}"`, limit);
  }

  return rows.map((row) => ({
    nodeId: row.id,
    title: row.title,
    score: -row.score,
    excerpt: row.excerpt ?? '',
  }));
}

function runFts(db: DatabaseHandle, match: string, limit: number): FtsRow[] {
  return db
    .prepare(
      `SELECT n.id, n.title,
              bm25(nodes_fts, 5.0, 1.0) AS score,
              snippet(nodes_fts, 1, '>>>', '<<<', '...', 40) as excerpt
         FROM nodes_fts f
         JOIN nodes n ON n.rowid = f.rowid
        WHERE nodes_fts MATCH ?
        ORDER BY score
        LIMIT ?`,
    )
    .all(match, limit) as FtsRow[];
}
