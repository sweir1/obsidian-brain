/**
 * resolveUniqueNote is the one place every note-taking tool resolves a name
 * (read_note, edit_note, link_notes, move_note, delete_note,
 * find_connections, find_path_between). Pins its error texts, which the
 * tools return verbatim.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode } from '../../src/store/nodes.js';
import { resolveUniqueNote } from '../../src/resolve/name-match.js';

describe('resolveUniqueNote', () => {
  let db: DatabaseHandle;
  beforeEach(() => {
    db = openDb(':memory:');
    upsertNode(db, { id: 'People/Alice Smith.md', title: 'Alice Smith', content: '', frontmatter: { aliases: ['A. Smith', 'Shared'] } });
    upsertNode(db, { id: 'Bob.md', title: 'Bob', content: '', frontmatter: { aliases: 'Shared' } });
    upsertNode(db, { id: 'Proj/Alpha Plan.md', title: 'Alpha Plan', content: '', frontmatter: {} });
    upsertNode(db, { id: 'Proj/Alpha Notes.md', title: 'Alpha Notes', content: '', frontmatter: {} });
    upsertNode(db, { id: 'x/one.md', title: 'DUP CASE', content: '', frontmatter: {} });
    upsertNode(db, { id: 'y/two.md', title: 'dup case', content: '', frontmatter: {} });
  });
  afterEach(() => db.close());

  it.each([
    ['People/Alice Smith.md', 'People/Alice Smith.md', 'id'],
    ['Alice Smith', 'People/Alice Smith.md', 'exact'],
    ['alice smith', 'People/Alice Smith.md', 'case-insensitive'],
    ['a. smith', 'People/Alice Smith.md', 'alias'],
    ['Smi', 'People/Alice Smith.md', 'substring'],
  ])('%j resolves uniquely', (name, id, matchType) => {
    expect(resolveUniqueNote(name, db)).toMatchObject({ nodeId: id, matchType });
  });

  it('no match', () => {
    expect(() => resolveUniqueNote('Nope', db)).toThrow(new Error('No note found matching "Nope"'));
  });

  it.each([
    ['shared', '- Alice Smith (People/Alice Smith.md)\n- Bob (Bob.md)'],
    ['alpha', '- Alpha Notes (Proj/Alpha Notes.md)\n- Alpha Plan (Proj/Alpha Plan.md)'],
    ['Dup Case', '- DUP CASE (x/one.md)\n- dup case (y/two.md)'],
  ])('ambiguous %j lists the candidates', (name, candidates) => {
    let message = '';
    try { resolveUniqueNote(name, db); } catch (err) { message = (err as Error).message; }
    expect(message.split('\n')[0]).toBe(`Multiple notes match "${name}". Please be more specific. Candidates:`);
    expect(message.split('\n').slice(1).sort().join('\n')).toBe(candidates);
  });
});
