import { describe, it, expect } from 'vitest';
import {
  buildNote,
  readFrontmatter,
  setFrontmatterField,
  splitFrontmatter,
  updateFrontmatter,
  FrontmatterError,
} from '../../src/vault/frontmatter.js';

// A block written the way people actually write them: a comment, a date,
// quoted and unquoted strings, a flow list, a block list, a multi-line string,
// a nested map, an empty value and a trailing comment.
const BLOCK = [
  '# Reviewed weekly',
  'title: "Project Alpha"',
  'created: 2026-11-29',
  'due: 2026-12-01T09:30',
  "status: 'active'",
  'tags: [work, alpha]',
  'aliases:',
  '  - Alpha',
  '  - PA',
  'summary: |',
  '  Line one',
  '  Line two',
  'owner:',
  '  name: Sam',
  'empty:',
  'rating: 4 # out of 5',
].join('\n');
const NOTE = `---\n${BLOCK}\n---\n# Alpha\n\nBody text.\n`;

describe('setFrontmatterField leaves everything it did not touch exactly as written', () => {
  it('changing one key changes only that line', () => {
    const next = setFrontmatterField(NOTE, 'status', 'done');
    expect(next).toBe(NOTE.replace("status: 'active'", "status: 'done'"));
  });

  it('keeps dates as dates (no T00:00:00.000Z)', () => {
    const next = setFrontmatterField(NOTE, 'rating', 5);
    expect(next).toContain('created: 2026-11-29\n');
    expect(next).toContain('due: 2026-12-01T09:30\n');
    expect(next).not.toContain('T00:00:00.000Z');
  });

  it('keeps comments, quotes, list styles and key order', () => {
    const next = setFrontmatterField(NOTE, 'rating', 5);
    expect(next).toBe(NOTE.replace('rating: 4 # out of 5', 'rating: 5 # out of 5'));
  });

  it('adds a new key at the end of the block', () => {
    const next = setFrontmatterField(NOTE, 'reviewed', '2026-11-30');
    expect(next).toBe(NOTE.replace('rating: 4 # out of 5\n', 'rating: 4 # out of 5\nreviewed: 2026-11-30\n'));
  });

  it('removes a key with null, leaving the rest', () => {
    const next = setFrontmatterField(NOTE, 'status', null);
    expect(next).toBe(NOTE.replace("status: 'active'\n", ''));
  });

  it('removing a key that is not there changes nothing', () => {
    expect(setFrontmatterField(NOTE, 'missing', null)).toBe(NOTE);
  });

  it('writes lists and objects as YAML', () => {
    const next = setFrontmatterField('---\ntitle: X\n---\nBody\n', 'tags', ['a', 'b']);
    expect(next).toBe('---\ntitle: X\ntags:\n  - a\n  - b\n---\nBody\n');
  });

  it('keeps the list indentation the note already uses', () => {
    const src = '---\ntags:\n- a\n- b\n---\nBody\n';
    expect(setFrontmatterField(src, 'x', 1)).toBe('---\ntags:\n- a\n- b\nx: 1\n---\nBody\n');
  });

  it('adds a frontmatter block to a note without one', () => {
    expect(setFrontmatterField('# Hi\n', 'status', 'draft')).toBe('---\nstatus: draft\n---\n# Hi\n');
  });

  it('keeps Windows line endings and a byte-order mark', () => {
    const src = '﻿---\r\ntitle: X\r\ncreated: 2026-11-29\r\n---\r\nBody\r\n';
    expect(setFrontmatterField(src, 'title', 'Y')).toBe('﻿---\r\ntitle: Y\r\ncreated: 2026-11-29\r\n---\r\nBody\r\n');
  });

  it('leaves an empty block when the last key is removed', () => {
    expect(setFrontmatterField('---\nonly: 1\n---\nBody\n', 'only', null)).toBe('---\n---\nBody\n');
  });

  it('refuses to rewrite a block that is not valid YAML', () => {
    const broken = '---\ntitle: [unclosed\n---\nBody\n';
    expect(() => setFrontmatterField(broken, 'x', 1)).toThrow(FrontmatterError);
  });

  it('refuses a block that is not key: value pairs', () => {
    expect(() => setFrontmatterField('---\n- a\n- b\n---\nBody\n', 'x', 1)).toThrow(/isn't a list of properties/);
  });

  it('updateFrontmatter applies several changes at once', () => {
    const next = updateFrontmatter(NOTE, { status: 'done', rating: null, reviewed: true });
    expect(next).toContain("status: 'done'");
    expect(next).not.toContain('rating:');
    expect(next).toContain('reviewed: true');
    expect(next).toContain('# Reviewed weekly');
  });
});

describe('splitFrontmatter', () => {
  it('splits block and body', () => {
    const s = splitFrontmatter('---\na: 1\n---\nBody');
    expect(s.yaml).toBe('a: 1\n');
    expect(s.body).toBe('Body');
  });

  it('reports no frontmatter when the fence is missing or unclosed', () => {
    expect(splitFrontmatter('Body').yaml).toBeNull();
    expect(splitFrontmatter('---\na: 1\nno closing fence').yaml).toBeNull();
  });

  it('handles an empty block', () => {
    expect(splitFrontmatter('---\n---\nBody').yaml).toBe('');
  });
});

describe('readFrontmatter', () => {
  it('returns the data, with dates left as written', () => {
    expect(readFrontmatter(NOTE).created).toBe('2026-11-29');
    expect(readFrontmatter(NOTE).tags).toEqual(['work', 'alpha']);
  });

  it('returns {} for no block or invalid YAML', () => {
    expect(readFrontmatter('Body')).toEqual({});
    expect(readFrontmatter('---\n: : :\n---\nBody')).toEqual({});
  });
});

describe('buildNote', () => {
  it('writes dates unquoted so Obsidian reads them as dates', () => {
    expect(buildNote({ title: 'X', created: '2026-11-29' }, 'Body')).toBe(
      '---\ntitle: X\ncreated: 2026-11-29\n---\nBody\n',
    );
  });

  it('quotes strings that would otherwise read as numbers or booleans', () => {
    const note = buildNote({ id: '123', flag: 'true' }, 'Body');
    expect(readFrontmatter(note)).toEqual({ id: '123', flag: 'true' });
  });

  it('writes no block when there are no properties', () => {
    expect(buildNote({}, 'Body')).toBe('Body\n');
  });

  it('ends the note with a newline exactly once', () => {
    expect(buildNote({ a: 1 }, 'Body\n')).toBe('---\na: 1\n---\nBody\n');
    expect(buildNote({ a: 1 }, '')).toBe('---\na: 1\n---\n\n');
  });
});
