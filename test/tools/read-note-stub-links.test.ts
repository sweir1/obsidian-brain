/**
 * Regression: unresolved `[[links]]` are materialised as `_stub/<target>.md`
 * nodes (`frontmatter._stub: true`), so read_note's "no node row" check never
 * saw them as unresolved — `last_file_unresolved_links` was always empty and
 * the create_note hint never fired. The hint must also be callable: a real
 * title (not `_stub/x.md`) and the required `content`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { getNode } from '../../src/store/nodes.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';
import { registerReadNoteTool } from '../../src/tools/read-note.js';
import { makeMockServer, unwrap } from '../helpers/mock-server.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';
import type { ServerContext } from '../../src/context.js';

describe('read_note — stub targets count as unresolved links', () => {
  let vault: string;
  let db: DatabaseHandle;

  beforeEach(async () => {
    vault = await mkdtemp(join(tmpdir(), 'read-note-stubs-'));
    db = openDb(':memory:');
    await writeFile(join(vault, 'A.md'), '# A\n\nSee [[Missing Note]], [[ideas/Later]] and [[B]].\n');
    await writeFile(join(vault, 'B.md'), '# B\n\nReal note.\n');
    await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    expect(getNode(db, '_stub/Missing Note.md')?.frontmatter._stub).toBe(true);
  });

  afterEach(async () => {
    await rm(vault, { recursive: true, force: true });
    db.close();
  });

  for (const mode of ['brief', 'full'] as const) {
    it(`${mode} mode lists stub targets as unresolved and suggests a callable create_note`, async () => {
      const { server, registered } = makeMockServer();
      registerReadNoteTool(server, { db, config: { vaultPath: vault } } as unknown as ServerContext);
      const tool = registered.find((t) => t.name === 'read_note')!;
      const res = unwrap(await tool.cb({ name: 'A.md', mode }));

      expect(res.context.state.last_file_unresolved_links.sort()).toEqual(['Missing Note', 'ideas/Later']);
      const create = res.context.next_actions.find((a: { tool: string }) => a.tool === 'create_note');
      expect(create).toBeDefined();
      expect(['Missing Note', 'Later']).toContain(create.args.title);
      expect(create.args.content).toBe('');
      if (create.args.title === 'Later') expect(create.args.directory).toBe('ideas');
      else expect(create.args.directory).toBeUndefined();
      expect(create.args.title).not.toMatch(/_stub|\.md$/);
    });
  }
});
