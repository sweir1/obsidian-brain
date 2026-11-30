/**
 * Frontmatter-shape robustness (class-of-bug test): unusual-but-valid YAML
 * — `aliases: My Alias`, `aliases: [2024]`, `tags: work`, `title: 123`,
 * `title: [a, b]`, nulls, maps — must never turn a tool call into an
 * internal error. A lookup may fail only with a clean "not found" /
 * "multiple notes" message. One such note used to break every fuzzy name
 * lookup in the vault (`aliases.some is not a function`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { getNode } from '../../src/store/nodes.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';
import { Search } from '../../src/search/unified.js';
import { VaultWriter } from '../../src/vault/writer.js';
import { makeMockServer } from '../helpers/mock-server.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';
import { ALL_TOOL_REGISTRARS } from '../helpers/all-tools.js';
import type { ServerContext } from '../../src/context.js';

const NOTES: Record<string, string> = {
  'aliasStr.md': 'aliases: My Alias',
  'aliasNum.md': 'aliases: [2024]',
  'aliasNull.md': 'aliases: null',
  'aliasObj.md': 'aliases: {a: 1}',
  'tagStr.md': 'tags: work',
  'tagNum.md': 'tags: [1, 2]',
  'tagNull.md': 'tags: null',
  'titleNum.md': 'title: 123',
  'titleArr.md': 'title: [a, b]',
  'titleObj.md': 'title: {x: 1}',
};

const CLEAN_ERROR = /^Error: (No note found matching|Multiple notes match)/;

let vault: string;
let db: DatabaseHandle;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let tools: Map<string, (args: any) => Promise<any>>;

beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), 'fm-shapes-'));
  for (const [file, yaml] of Object.entries(NOTES)) {
    await writeFile(join(vault, file), `---\n${yaml}\n---\nBody of ${file} with words and a link to [[Target]] #inline\n`);
  }
  await writeFile(join(vault, 'Target.md'), 'Target body links back to [[aliasStr]].\n');
  db = openDb(':memory:');
  const embedder = new InstantMockEmbedder();
  await new IndexPipeline(db, embedder).index(vault);
  const ctx = {
    db,
    embedder,
    search: new Search(db, embedder),
    writer: new VaultWriter(vault, db),
    config: { vaultPath: vault },
    embedderReady: () => true,
    reindexInProgress: false,
    initError: undefined,
    ensureEmbedderReady: async () => {},
    enqueueBackgroundReindex: () => {},
    pipeline: { index: async () => undefined },
    getBootstrap: () => null,
  } as unknown as ServerContext;
  const { server, registered } = makeMockServer();
  for (const register of ALL_TOOL_REGISTRARS) register(server, ctx);
  tools = new Map(registered.map((t) => [t.name, t.cb]));
}, 60_000);

afterAll(async () => {
  db?.close();
  await rm(vault, { recursive: true, force: true });
});

async function expectClean(tool: string, args: Record<string, unknown>): Promise<void> {
  const res = await tools.get(tool)!(args);
  if (res.isError) expect(res.content[0].text, `${tool}(${JSON.stringify(args)})`).toMatch(CLEAN_ERROR);
}

describe('tools tolerate unusual frontmatter shapes', () => {
  it('every note is indexed with a string title', () => {
    for (const file of [...Object.keys(NOTES), 'Target.md']) {
      const node = getNode(db, file);
      expect(node, file).toBeDefined();
      expect(typeof node!.title, file).toBe('string');
    }
    // A scalar title is used as text; anything else falls back to the
    // filename like a note without a title (it used to be stored as '').
    expect(getNode(db, 'titleNum.md')!.title).toBe('123');
    expect(getNode(db, 'titleArr.md')!.title).toBe('titleArr');
    expect(getNode(db, 'titleObj.md')!.title).toBe('titleObj');
  });

  const names = [
    'aliasStr', 'ALIASSTR', 'My Alias', 'my alias', '2024', 'titleNum.md', '123', 'a,b', 'titlearr',
    'tagStr', 'Target', 'target', 'body', 'No Such Note At All',
  ];

  it.each(names)('name-taking tools on %j', async (name) => {
    await expectClean('read_note', { name });
    await expectClean('read_note', { name, mode: 'full' });
    await expectClean('edit_note', { name, mode: 'append', content: 'x', dryRun: true });
    await expectClean('move_note', { source: name, destination: 'Moved/x.md', dryRun: true });
    await expectClean('delete_note', { name, confirm: true, dryRun: true });
    await expectClean('link_notes', { source: name, target: 'Target', context: 'c', dryRun: true });
    await expectClean('find_connections', { name });
    await expectClean('find_path_between', { from: name, to: 'Target' });
    await expectClean('find_path_between', { from: 'Target', to: name });
  });

  it.each(['work', '#work', '1', 'inline', 'missing'])('list_notes tag %j', async (tag) => {
    await expectClean('list_notes', { tag });
  });

  it('list_notes reports string / numeric tags as string arrays', async () => {
    const res = await tools.get('list_notes')!({});
    const rows = JSON.parse(res.content[0].text) as Array<{ id: string; tags: unknown[] }>;
    expect(rows.find((r) => r.id === 'tagStr.md')!.tags).toEqual(['work']);
    expect(rows.find((r) => r.id === 'tagNum.md')!.tags).toEqual(['1', '2']);
    expect(rows.find((r) => r.id === 'tagNull.md')!.tags).toEqual([]);
  });

  it('create_note with a numeric frontmatter title indexes it as text', async () => {
    const res = await tools.get('create_note')!({ title: 'Made', content: 'x', frontmatter: { title: 456 } });
    expect(res.isError, res.content[0].text).toBeFalsy();
    expect(getNode(db, 'Made.md')!.title).toBe('456');
  });

  it('graph, search and health tools', async () => {
    await expectClean('search', { query: 'body', mode: 'fulltext' });
    await expectClean('search', { query: '123', mode: 'fulltext' });
    await expectClean('vault_health', {});
    await expectClean('detect_themes', {});
    await expectClean('rank_notes', {});
    await expectClean('index_status', {});
  });
});
