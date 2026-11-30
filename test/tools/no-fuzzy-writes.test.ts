/**
 * Tools that modify the vault must not act on a substring guess. With Foo.md
 * gone, `delete_note({name: 'Foo'})` used to resolve 'Foo' to 'Foo Bar.md'
 * (the only substring match) and delete it. delete_note, move_note,
 * edit_note and link_notes (it writes to the source note) now resolve only
 * on id/path, exact title, basename, case-insensitive title or alias; a
 * substring-only match is refused with the candidates and a request for the
 * exact path. dryRun refuses the same way. Read-only tools keep fuzzy
 * matching.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { getNode } from '../../src/store/nodes.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';
import { VaultWriter } from '../../src/vault/writer.js';
import { makeMockServer } from '../helpers/mock-server.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';
import { ALL_TOOL_REGISTRARS } from '../helpers/all-tools.js';
import type { ServerContext } from '../../src/context.js';

let vault: string;
let db: DatabaseHandle;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let tools: Map<string, (args: any) => Promise<any>>;
const BAR_BODY = '# Foo Bar\n\nkeep me\n';

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'no-fuzzy-writes-'));
  await writeFile(join(vault, 'Foo.md'), '# Foo\n\nold\n');
  await writeFile(join(vault, 'Foo Bar.md'), BAR_BODY);
  await writeFile(join(vault, 'Other.md'), '---\naliases: [Otter]\n---\nother\n');
  db = openDb(':memory:');
  const embedder = new InstantMockEmbedder();
  await new IndexPipeline(db, embedder).index(vault);
  const ctx = {
    db,
    embedder,
    writer: new VaultWriter(vault, db),
    config: { vaultPath: vault },
    ensureEmbedderReady: async () => {},
    enqueueBackgroundReindex: () => {},
    pipeline: { index: async () => undefined },
  } as unknown as ServerContext;
  const { server, registered } = makeMockServer();
  for (const register of ALL_TOOL_REGISTRARS) register(server, ctx);
  tools = new Map(registered.map((t) => [t.name, t.cb]));
  // Foo.md is deleted from disk and index: 'Foo' now only substring-matches 'Foo Bar.md'.
  const del = await tools.get('delete_note')!({ name: 'Foo.md', confirm: true });
  expect(del.isError).toBeFalsy();
  expect(getNode(db, 'Foo.md')).toBeUndefined();
});

afterEach(async () => {
  db.close();
  await rm(vault, { recursive: true, force: true });
});

const REFUSAL = /^Error: No note is named "Foo"[\s\S]*- Foo Bar \(Foo Bar\.md\)[\s\S]*exact path/;

describe('modifying tools refuse substring-only matches', () => {
  it.each([
    ['delete_note', { name: 'Foo', confirm: true }],
    ['delete_note', { name: 'Foo', confirm: true, dryRun: true }],
    ['move_note', { source: 'Foo', destination: 'Moved.md' }],
    ['move_note', { source: 'Foo', destination: 'Moved.md', dryRun: true }],
    ['edit_note', { name: 'Foo', mode: 'append', content: 'X' }],
    ['edit_note', { name: 'Foo', mode: 'append', content: 'X', dryRun: true }],
    ['edit_note', { name: 'Foo', edits: [{ mode: 'append', content: 'X' }] }],
    ['link_notes', { source: 'Foo', target: 'Other', context: 'c' }],
    ['link_notes', { source: 'Foo', target: 'Other', context: 'c', dryRun: true }],
  ])('%s %j', async (tool, args) => {
    const res = await tools.get(tool)!(args);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(REFUSAL);
    expect(existsSync(join(vault, 'Foo Bar.md'))).toBe(true);
    expect(await readFile(join(vault, 'Foo Bar.md'), 'utf-8')).toBe(BAR_BODY);
    expect(existsSync(join(vault, 'Moved.md'))).toBe(false);
  });

  it('still acts on exact, case-insensitive and alias matches', async () => {
    expect((await tools.get('edit_note')!({ name: 'foo bar', mode: 'append', content: 'A', dryRun: true })).isError).toBeFalsy();
    expect((await tools.get('edit_note')!({ name: 'Foo Bar', mode: 'append', content: 'A', dryRun: true })).isError).toBeFalsy();
    expect((await tools.get('delete_note')!({ name: 'otter', confirm: true, dryRun: true })).isError).toBeFalsy();
  });

  it('read-only tools keep fuzzy matching', async () => {
    const res = await tools.get('read_note')!({ name: 'Foo' });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text).data.id).toBe('Foo Bar.md');
  });
});
