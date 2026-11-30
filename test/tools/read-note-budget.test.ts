/**
 * read_note must respect its response budget whatever the note's metadata
 * looks like. Dataview inline `key:: value` fields are merged into
 * frontmatter by the parser, so a field-heavy note used to repeat most of its
 * body as frontmatter on every page: responses of ~200k chars (over the
 * declared 100k maxResultSizeChars) with 1-char body pages. Same for a note
 * with thousands of YAML keys.
 *
 * Contract:
 *   - every response fits the budget (45k by default, never over 100k);
 *   - body pages never collapse below a few thousand chars — oversized
 *     frontmatter is trimmed (`frontmatterTrimmed`) instead, and the omitted
 *     keys can be fetched with `frontmatterKeys`;
 *   - pages after the first don't repeat edges (`edgesOmitted`) or large
 *     frontmatter (`frontmatterOmitted`);
 *   - brief mode respects the budget too.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { getNode } from '../../src/store/nodes.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';
import {
  registerReadNoteTool,
  RESPONSE_CHAR_BUDGET,
  READ_NOTE_MAX_RESULT_SIZE_CHARS,
} from '../../src/tools/read-note.js';
import { makeMockServer } from '../helpers/mock-server.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';
import type { ServerContext } from '../../src/context.js';

let vault: string;
let db: DatabaseHandle;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let call: (args: Record<string, unknown>) => Promise<{ text: string; json: any }>;

beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), 'read-note-budget-'));
  let inline = '';
  for (let i = 0; i < 4000; i++) inline += `field${i}:: value number ${i} ${'y'.repeat(10)}\n`;
  await writeFile(join(vault, 'inline.md'), inline);
  let fm = '---\n';
  for (let i = 0; i < 3000; i++) fm += `k${i}: "${'z'.repeat(20)}"\n`;
  await writeFile(join(vault, 'bigfm.md'), fm + '---\nbody here\n' + 'body line\n'.repeat(5000));
  let hub = '';
  for (let i = 0; i < 3000; i++) hub += `Line ${i} about [[Missing ${i}]] and more text here.\n`;
  await writeFile(join(vault, 'hub.md'), hub);
  await writeFile(join(vault, 'small.md'), '---\ntags: [a]\n---\nshort body\n');
  db = openDb(':memory:');
  await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
  const { server, registered } = makeMockServer();
  registerReadNoteTool(server, { db, config: { vaultPath: vault } } as unknown as ServerContext);
  const tool = registered.find((t) => t.name === 'read_note')!;
  call = async (args) => {
    const res = await tool.cb(args);
    expect(res.isError, res.content?.[0]?.text).toBeFalsy();
    const text = res.content[0].text as string;
    return { text, json: JSON.parse(text) };
  };
}, 120_000);

afterAll(async () => {
  db?.close();
  await rm(vault, { recursive: true, force: true });
});

async function readAll(name: string, maxContentLength?: number) {
  const pages: Array<{ len: number; content: string; data: Record<string, unknown> }> = [];
  let offset = 0;
  for (;;) {
    const args: Record<string, unknown> = { name, mode: 'full', offset };
    if (maxContentLength !== undefined) args.maxContentLength = maxContentLength;
    const { text, json } = await call(args);
    pages.push({ len: text.length, content: json.data.content, data: json.data });
    if (json.data.nextOffset === null) break;
    offset = json.data.nextOffset;
    if (pages.length > 200) throw new Error('too many pages');
  }
  return pages;
}

describe('read_note — budget with huge metadata', () => {
  it.each(['inline.md', 'bigfm.md'])('%s: pages fit the budget, are a few thousand chars, and reassemble the body', async (name) => {
    expect(JSON.stringify(getNode(db, name)!.frontmatter).length).toBeGreaterThan(60_000);
    const pages = await readAll(name);
    const body = getNode(db, name)!.content;
    expect(pages.map((p) => p.content).join('')).toBe(body);
    for (const p of pages) expect(p.len).toBeLessThanOrEqual(RESPONSE_CHAR_BUDGET);
    for (const p of pages.slice(0, -1)) expect(p.content.length).toBeGreaterThanOrEqual(4_000);
    expect(pages[0]!.data.frontmatterTrimmed).toBe(true);
    expect(pages[0]!.data.frontmatterKeysTotal).toBeGreaterThanOrEqual(3000);
    for (const p of pages.slice(1)) {
      expect(p.data.frontmatter).toEqual({});
      expect(p.data.frontmatterOmitted).toBe(true);
    }
  });

  it('a huge maxContentLength never exceeds the declared maxResultSizeChars', async () => {
    for (const name of ['inline.md', 'bigfm.md', 'hub.md']) {
      for (const p of await readAll(name, 1e9)) expect(p.len).toBeLessThanOrEqual(READ_NOTE_MAX_RESULT_SIZE_CHARS);
    }
  });

  it('omitted frontmatter keys can be fetched with frontmatterKeys', async () => {
    const { json } = await call({ name: 'bigfm.md', mode: 'full' });
    const omitted = json.data.frontmatterOmittedKeys as string[];
    expect(omitted.length).toBeGreaterThan(0);
    expect(Object.keys(json.data.frontmatter)).not.toContain(omitted[0]);
    const { json: picked } = await call({ name: 'bigfm.md', mode: 'brief', frontmatterKeys: [omitted[0], 'k0'] });
    expect(picked.data.frontmatter).toEqual({ [omitted[0]!]: 'z'.repeat(20), k0: 'z'.repeat(20) });
  });

  it('pages after the first omit edges and keep the totals', async () => {
    const pages = await readAll('hub.md');
    expect(pages.length).toBeGreaterThan(1);
    expect((pages[0]!.data.outgoing as unknown[]).length).toBeGreaterThan(0);
    for (const p of pages.slice(1)) {
      expect(p.data.outgoing).toEqual([]);
      expect(p.data.incoming).toEqual([]);
      expect(p.data.edgesOmitted).toBe(true);
      expect(p.data.outgoingTotal).toBe(3000);
    }
  });

  it('brief mode fits the budget with huge frontmatter or edge lists', async () => {
    for (const name of ['inline.md', 'bigfm.md', 'hub.md']) {
      const { text, json } = await call({ name, mode: 'brief' });
      expect(text.length, name).toBeLessThanOrEqual(RESPONSE_CHAR_BUDGET);
      expect(json.data.id).toBe(name);
    }
  });

  it('a normal note keeps the normal shape', async () => {
    const { json } = await call({ name: 'small.md', mode: 'full' });
    expect(json.data.frontmatter).toEqual({ tags: ['a'] });
    expect(json.data.frontmatterTrimmed).toBeUndefined();
    expect(json.data.edgesOmitted).toBeUndefined();
    const { json: brief } = await call({ name: 'small.md' });
    expect(Object.keys(brief.data).sort()).toEqual(['frontmatter', 'id', 'incoming', 'outgoing', 'title']);
  });
});
