import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  rewriteMarkdownLinks,
  rewriteLinksInNote,
  rewriteCanvasLinks,
  rewriteLinksAcrossVault,
} from '../../src/vault/link-rewrite.js';

const UNIQUE = { nameIsUnique: true, knownLinker: false };
const SHARED = { nameIsUnique: false, knownLinker: false };

describe('rewriteMarkdownLinks', () => {
  const md = (text: string, source = 'Index.md', opts = UNIQUE) =>
    rewriteMarkdownLinks(text, source, 'Projects/Alpha.md', 'Archive/Alpha Old.md', opts);

  it('rewrites a vault-root link', () => {
    expect(md('[a](Projects/Alpha.md)')).toEqual({ text: '[a](Archive/Alpha%20Old.md)', occurrences: 1 });
  });

  it('keeps angle brackets instead of encoding', () => {
    expect(md('[a](<Projects/Alpha.md>)').text).toBe('[a](<Archive/Alpha Old.md>)');
  });

  it('decodes and re-encodes %20 links', () => {
    const r = rewriteMarkdownLinks('[a](My%20Notes/Alpha.md)', 'Index.md', 'My Notes/Alpha.md', 'Done/Alpha.md', UNIQUE);
    expect(r.text).toBe('[a](Done/Alpha.md)');
    const r2 = rewriteMarkdownLinks('[a](Old%20Place/Alpha.md)', 'Index.md', 'Old Place/Alpha.md', 'New Place/Alpha.md', UNIQUE);
    expect(r2.text).toBe('[a](New%20Place/Alpha.md)');
  });

  it('keeps relative links relative', () => {
    expect(md('[a](../Projects/Alpha.md)', 'Daily/2026-11-29.md').text).toBe('[a](../Archive/Alpha%20Old.md)');
    expect(md('[a](./Alpha.md)', 'Projects/Index.md').text).toBe('[a](../Archive/Alpha%20Old.md)');
  });

  it('keeps a link without .md without it, and keeps #fragments and titles', () => {
    expect(md('[a](Projects/Alpha#Plan "Title")').text).toBe('[a](Archive/Alpha%20Old#Plan "Title")');
  });

  it('keeps vault-absolute links absolute', () => {
    expect(md('[a](/Projects/Alpha.md)').text).toBe('[a](/Archive/Alpha%20Old.md)');
  });

  it('rewrites embeds', () => {
    expect(md('![a](Projects/Alpha.md)').text).toBe('![a](Archive/Alpha%20Old.md)');
  });

  it('matches regardless of case, as Obsidian does', () => {
    expect(md('[a](projects/alpha.md)').occurrences).toBe(1);
  });

  it('rewrites a bare name to the new name when the name is unique', () => {
    expect(md('[a](Alpha.md)').text).toBe('[a](Alpha%20Old.md)');
  });

  it('spells out the path for a bare name next to the note when another note shares the name', () => {
    expect(md('[a](Alpha.md)', 'Projects/Index.md', SHARED).text).toBe('[a](Archive/Alpha%20Old.md)');
  });

  it('leaves a bare name that could mean another note alone', () => {
    expect(md('[a](Alpha.md)', 'Index.md', SHARED).occurrences).toBe(0);
  });

  it('ignores URLs, other notes and same-note fragments', () => {
    const text = '[w](https://x.com/Projects/Alpha.md) [o](Projects/Beta.md) [f](#Alpha) [m](mailto:a@b.c)';
    expect(md(text)).toEqual({ text, occurrences: 0 });
  });
});

describe('rewriteLinksInNote', () => {
  it('rewrites wiki links, markdown links and frontmatter properties together', () => {
    const note = [
      '---',
      'related: "[[Alpha]]"',
      'source: "[[Projects/Alpha]]"',
      '---',
      'See [[Alpha|the plan]] and [details](Projects/Alpha.md#Plan).',
    ].join('\n');
    const r = rewriteLinksInNote(note, 'Index.md', 'Projects/Alpha.md', 'Archive/Beta.md', UNIQUE);
    expect(r.occurrences).toBe(4);
    expect(r.text).toBe([
      '---',
      'related: "[[Beta]]"',
      'source: "[[Archive/Beta]]"',
      '---',
      'See [[Beta|the plan]] and [details](Archive/Beta.md#Plan).',
    ].join('\n'));
  });

  it('only rewrites path-qualified wiki links when the bare name is ambiguous', () => {
    const r = rewriteLinksInNote('[[Alpha]] [[Projects/Alpha]]', 'x.md', 'Projects/Alpha.md', 'Archive/Beta.md', SHARED);
    expect(r.text).toBe('[[Alpha]] [[Archive/Beta]]');
  });

  it('rewrites bare wiki links in a file the index says links to the note', () => {
    const r = rewriteLinksInNote('[[Alpha]]', 'x.md', 'Projects/Alpha.md', 'Archive/Beta.md', { nameIsUnique: false, knownLinker: true });
    expect(r.text).toBe('[[Beta]]');
  });
});

describe('rewriteCanvasLinks', () => {
  const canvas = JSON.stringify({
    nodes: [
      { id: '1', type: 'file', file: 'Projects/Alpha.md', x: 0, y: 0, width: 400, height: 400 },
      { id: '2', type: 'text', text: 'See [[Alpha]] and [x](Projects/Alpha.md)', x: 0, y: 0, width: 1, height: 1 },
      { id: '3', type: 'file', file: 'Projects/Other.md', x: 0, y: 0, width: 1, height: 1 },
    ],
    edges: [{ id: 'e', fromNode: '1', toNode: '2' }],
  }, null, '\t') + '\n';

  it('rewrites file cards and links in text cards, keeping tab indentation', () => {
    const r = rewriteCanvasLinks(canvas, 'Board.canvas', 'Projects/Alpha.md', 'Archive/Alpha.md', UNIQUE);
    // The file card and the markdown link; `[[Alpha]]` still resolves after a
    // folder-only move, so it's left alone.
    expect(r.occurrences).toBe(2);
    const data = JSON.parse(r.text);
    expect(data.nodes[0].file).toBe('Archive/Alpha.md');
    expect(data.nodes[1].text).toBe('See [[Alpha]] and [x](Archive/Alpha.md)');
    expect(data.nodes[2].file).toBe('Projects/Other.md');
    expect(r.text).toContain('\n\t"nodes"');
    expect(r.text.endsWith('}\n')).toBe(true);
  });

  it('leaves an unrelated or unreadable canvas untouched', () => {
    expect(rewriteCanvasLinks(canvas, 'B.canvas', 'Nope.md', 'X.md', UNIQUE)).toEqual({ text: canvas, occurrences: 0 });
    expect(rewriteCanvasLinks('{not json', 'B.canvas', 'Nope.md', 'X.md', UNIQUE).occurrences).toBe(0);
    expect(rewriteCanvasLinks('{"edges":[]}', 'B.canvas', 'Nope.md', 'X.md', UNIQUE).occurrences).toBe(0);
  });
});

describe('rewriteLinksAcrossVault', () => {
  let vault: string;

  beforeEach(async () => {
    vault = await mkdtemp(join(tmpdir(), 'ob-link-rewrite-'));
    await mkdir(join(vault, 'Projects'));
    await mkdir(join(vault, 'Archive'));
    await mkdir(join(vault, 'Excluded'));
    // The note has already been moved to its new place.
    await writeFile(join(vault, 'Archive/Alpha.md'), '# Alpha\n');
    await writeFile(join(vault, 'Index.md'), 'Wiki [[Projects/Alpha]] and md [x](Projects/Alpha.md).\n');
    await writeFile(join(vault, 'Board.canvas'), JSON.stringify({ nodes: [{ id: '1', type: 'file', file: 'Projects/Alpha.md' }] }));
    await writeFile(join(vault, 'Unrelated.md'), 'Nothing to see.\n');
    await writeFile(join(vault, 'Excluded/Ref.md'), '[[Projects/Alpha]]\n');
    await writeFile(join(vault, '.obsidianbrainignore'), 'Excluded/\n');
  });

  afterEach(async () => {
    await rm(vault, { recursive: true, force: true });
  });

  it('dry run reports every file without writing', async () => {
    const before = await readFile(join(vault, 'Index.md'), 'utf-8');
    const r = await rewriteLinksAcrossVault(vault, 'Projects/Alpha.md', 'Archive/Alpha.md', { knownLinkers: new Set(), dryRun: true });
    expect(r.map((x) => x.file).sort()).toEqual(['Board.canvas', 'Excluded/Ref.md', 'Index.md']);
    expect(r.find((x) => x.file === 'Index.md')!.occurrences).toBe(2);
    expect(await readFile(join(vault, 'Index.md'), 'utf-8')).toBe(before);
  });

  it('rewrites notes, canvases and notes in excluded folders, leaving no temp files', async () => {
    await rewriteLinksAcrossVault(vault, 'Projects/Alpha.md', 'Archive/Alpha.md', { knownLinkers: new Set(), dryRun: false });
    expect(await readFile(join(vault, 'Index.md'), 'utf-8')).toBe('Wiki [[Archive/Alpha]] and md [x](Archive/Alpha.md).\n');
    expect(JSON.parse(await readFile(join(vault, 'Board.canvas'), 'utf-8')).nodes[0].file).toBe('Archive/Alpha.md');
    expect(await readFile(join(vault, 'Excluded/Ref.md'), 'utf-8')).toBe('[[Archive/Alpha]]\n');
    expect(await readFile(join(vault, 'Unrelated.md'), 'utf-8')).toBe('Nothing to see.\n');
    expect((await readdir(vault)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('does not rewrite bare names when another note shares the name, unless the file is a known linker', async () => {
    await writeFile(join(vault, 'Projects/Beta.md'), '[[Alpha]]\n');
    await writeFile(join(vault, 'Alpha.md'), '# a different Alpha\n');
    await writeFile(join(vault, 'Known.md'), '[[Alpha]]\n');
    const r = await rewriteLinksAcrossVault(vault, 'Projects/Alpha.md', 'Archive/Gamma.md', {
      knownLinkers: new Set(['Known.md']),
      dryRun: false,
    });
    expect(await readFile(join(vault, 'Projects/Beta.md'), 'utf-8')).toBe('[[Alpha]]\n');
    expect(await readFile(join(vault, 'Known.md'), 'utf-8')).toBe('[[Gamma]]\n');
    expect(r.map((x) => x.file)).toContain('Known.md');
  });
});
