/**
 * list_notes regressions:
 *   - no per-note body load (it used `getNode` per id — an N+1 that read
 *     every note body just to look at frontmatter);
 *   - `tag` accepts a leading `#`, matches inline `#tags` (stored by the
 *     parser as `frontmatter.inline_tags`) and single-string / `#`-prefixed
 *     frontmatter tags, case-insensitively like Obsidian.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode } from '../../src/store/nodes.js';
import { registerListNotesTool } from '../../src/tools/list-notes.js';
import { makeMockServer, unwrap } from '../helpers/mock-server.js';
import type { ServerContext } from '../../src/context.js';

describe('list_notes — tags and body-free listing', () => {
  let db: DatabaseHandle;
  beforeEach(() => {
    db = openDb(':memory:');
    upsertNode(db, { id: 'fm.md', title: 'FM', content: 'body', frontmatter: { tags: ['project'] } });
    upsertNode(db, { id: 'inline.md', title: 'Inline', content: 'text #project', frontmatter: { inline_tags: ['project'] } });
    upsertNode(db, { id: 'string.md', title: 'String', content: '', frontmatter: { tags: 'Project' } });
    upsertNode(db, { id: 'hash.md', title: 'Hash', content: '', frontmatter: { tags: ['#project', 'other'] } });
    upsertNode(db, { id: 'none.md', title: 'None', content: '', frontmatter: { tags: ['unrelated'] } });
  });
  afterEach(() => db.close());

  async function list(args: Record<string, unknown>): Promise<Array<{ id: string; tags: string[] }>> {
    const { server, registered } = makeMockServer();
    registerListNotesTool(server, { db } as ServerContext);
    return unwrap(await registered[0]!.cb(args));
  }

  it.each(['project', '#project', 'PROJECT'])('tag %j matches frontmatter, inline and string tags', async (tag) => {
    const ids = (await list({ tag })).map((r) => r.id).sort();
    expect(ids).toEqual(['fm.md', 'hash.md', 'inline.md', 'string.md']);
  });

  it('keeps the output shape, with a single-string tag reported as an array', async () => {
    const out = await list({});
    const s = out.find((r) => r.id === 'string.md')!;
    expect(Object.keys(s).sort()).toEqual(['frontmatter', 'id', 'tags', 'title']);
    expect(s.tags).toEqual(['Project']);
  });

  it('never reads note bodies', async () => {
    const sql: string[] = [];
    const orig = db.prepare.bind(db);
    (db as unknown as { prepare: (s: string) => unknown }).prepare = (s: string) => {
      sql.push(s);
      return orig(s);
    };
    await list({ tag: 'project' });
    expect(sql.length).toBeGreaterThan(0);
    expect(sql.filter((s) => /\bcontent\b/.test(s))).toEqual([]);
  });
});
