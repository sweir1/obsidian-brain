/**
 * Regression: blank / wildcard-only queries ('' / '   ' / '*') and dangling
 * FTS5 operators ('foo AND', 'NOT foo', '*foo') used to throw FTS5 syntax
 * errors out of `search`. Blank / wildcard-only → no hits; dangling
 * operators → matched as a literal phrase. The `search` tool rejects a blank
 * query in every mode with a validation error instead of embedding ''.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode } from '../../src/store/nodes.js';
import { searchFullText } from '../../src/store/fulltext.js';
import { captureAllTools } from '../helpers/all-tools.js';

describe('searchFullText — empty and malformed queries', () => {
  let db: DatabaseHandle;
  beforeEach(() => {
    db = openDb(':memory:');
    upsertNode(db, { id: 'a.md', title: 'Alpha', content: 'foo bar and baz', frontmatter: {} });
  });
  afterEach(() => db.close());

  it.each(['', '   ', '*', '**', ' * ', '-', '"'])('returns [] for %j', (q) => {
    expect(searchFullText(db, q)).toEqual([]);
  });

  it.each(['foo AND', 'NOT foo', '*foo', 'foo OR', 'AND'])('does not throw for %j', (q) => {
    expect(() => searchFullText(db, q)).not.toThrow();
  });

  it('still finds a dangling-operator query as a phrase, and keeps FTS5 syntax working', () => {
    expect(searchFullText(db, '*foo').map((r) => r.nodeId)).toEqual(['a.md']);
    expect(searchFullText(db, 'foo AND baz').map((r) => r.nodeId)).toEqual(['a.md']);
    expect(searchFullText(db, 'fo*').map((r) => r.nodeId)).toEqual(['a.md']);
  });
});

describe('search tool — blank query', () => {
  const schema = z.object(captureAllTools().get('search')!.schema);
  it.each(['hybrid', 'semantic', 'fulltext'])('rejects a blank query in %s mode', (mode) => {
    expect(schema.safeParse({ query: '', mode }).success).toBe(false);
    expect(schema.safeParse({ query: '   ', mode }).success).toBe(false);
    expect(schema.safeParse({ query: 'alpha', mode }).success).toBe(true);
  });
});
