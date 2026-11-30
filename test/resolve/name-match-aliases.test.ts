import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode } from '../../src/store/nodes.js';
import { resolveNodeName } from '../../src/resolve/name-match.js';

/**
 * Regression: Obsidian accepts `aliases: My Alias` (a single string) and YAML
 * turns `aliases: [2024]` into a number. The alias pass used to assume an
 * array of strings and threw on both — so one such note broke every
 * non-exact name lookup in the vault.
 */
describe('resolveNodeName — non-array / non-string aliases', () => {
  let db: DatabaseHandle;

  beforeEach(() => {
    db = openDb(':memory:');
    upsertNode(db, { id: 'single.md', title: 'Single', content: '', frontmatter: { aliases: 'My Alias' } });
    upsertNode(db, { id: 'year.md', title: 'Year Note', content: '', frontmatter: { aliases: [2024, null, 'Twenty'] } });
    upsertNode(db, { id: 'obj.md', title: 'Object Alias', content: '', frontmatter: { aliases: { a: 1 } } });
    upsertNode(db, { id: 'num.md', title: 'Scalar Number', content: '', frontmatter: { aliases: 7 } });
  });

  afterEach(() => db.close());

  it('matches a single-string alias', () => {
    const m = resolveNodeName('my alias', db);
    expect(m).toEqual([{ nodeId: 'single.md', title: 'Single', matchType: 'alias' }]);
  });

  it('matches a numeric alias inside an array', () => {
    const m = resolveNodeName('2024', db);
    expect(m).toEqual([{ nodeId: 'year.md', title: 'Year Note', matchType: 'alias' }]);
    expect(resolveNodeName('twenty', db)[0]?.nodeId).toBe('year.md');
  });

  it('does not throw and falls through to substring matching when aliases are odd shapes', () => {
    expect(() => resolveNodeName('object', db)).not.toThrow();
    expect(resolveNodeName('object', db)[0]?.nodeId).toBe('obj.md');
    expect(resolveNodeName('scalar', db)[0]?.nodeId).toBe('num.md');
  });
});
