/**
 * edit_note regressions:
 *   - `lineOp` is documented with the default the editor really applies
 *     (`after` — non-destructive), not `replace`.
 *   - `from_buffer` + `dryRun` reports the real mode (`replace_window`)
 *     instead of `mode: undefined`, and stores it on the preview.
 *   - every write path returns the vault-relative path like every other
 *     tool, never the absolute host path.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode } from '../../src/store/nodes.js';
import { registerEditNoteTool } from '../../src/tools/edit-note.js';
import { editBuffer } from '../../src/tools/edit-buffer.js';
import { previewStore } from '../../src/tools/preview-store.js';
import { editNote, bulkEditNote } from '../../src/vault/editor.js';
import { makeMockServer, unwrap } from '../helpers/mock-server.js';
import { captureAllTools } from '../helpers/all-tools.js';
import type { ServerContext } from '../../src/context.js';

describe('edit_note — lineOp default', () => {
  it('describes the default the editor applies (after), and at_line without lineOp inserts after', async () => {
    const lineOp = captureAllTools().get('edit_note')!.schema.lineOp as unknown as { description?: string };
    expect(lineOp.description).toMatch(/Default `after`/);
    expect(lineOp.description).not.toMatch(/Default `replace`/);

    const vault = await mkdtemp(join(tmpdir(), 'edit-lineop-'));
    try {
      await writeFile(join(vault, 'n.md'), 'one\ntwo\n');
      await editNote(vault, 'n.md', { kind: 'at_line', line: 1, content: 'X' });
      expect(await readFile(join(vault, 'n.md'), 'utf-8')).toBe('one\nX\ntwo\n');
    } finally {
      await rm(vault, { recursive: true, force: true });
    }
  });
});

describe('edit_note — from_buffer + dryRun and vault-relative paths', () => {
  let vault: string;
  let db: DatabaseHandle;
  const rel = 'sub/draft.md';

  beforeEach(async () => {
    vault = await realpath(await mkdtemp(join(tmpdir(), 'edit-regress-')));
    db = openDb(':memory:');
    await mkdir(join(vault, 'sub'));
    await writeFile(join(vault, rel), '# Draft\n\nThe quick brown fox.\n');
    upsertNode(db, { id: rel, title: 'Draft', content: '', frontmatter: {} });
  });

  afterEach(async () => {
    editBuffer.remove(rel);
    db.close();
    await rm(vault, { recursive: true, force: true });
  });

  function tool(): (args: Record<string, unknown>) => Promise<unknown> {
    const { server, registered } = makeMockServer();
    const ctx = {
      db,
      config: { vaultPath: vault },
      ensureEmbedderReady: async () => {},
      pipeline: { index: async () => undefined },
      enqueueBackgroundReindex: () => {},
    } as unknown as ServerContext;
    registerEditNoteTool(server, ctx);
    return registered.find((t) => t.name === 'edit_note')!.cb;
  }

  it('from_buffer + dryRun returns mode replace_window', async () => {
    editBuffer.push({
      path: rel,
      content: 'The slow brown fox.',
      search: 'The quick brown fox',
      mode: 'replace_window',
      failedAt: Date.now(),
      error: 'NoMatch',
    });
    const res = unwrap(await tool()({ name: rel, from_buffer: true, dryRun: true }));
    expect(res.dryRun).toBe(true);
    expect(res.mode).toBe('replace_window');
    expect(previewStore.get(res.previewId)?.mode).toBe('replace_window');
  });

  it('single and bulk edits return the vault-relative path', async () => {
    const single = unwrap(await tool()({ name: rel, mode: 'append', content: 'A' }));
    expect(single.path).toBe(rel);
    const bulk = unwrap(await tool()({ name: rel, edits: [{ mode: 'append', content: 'B' }] }));
    expect(bulk.path).toBe(rel);
    expect((await editNote(vault, rel, { kind: 'append', content: 'C' })).path).toBe(rel);
    expect((await bulkEditNote(vault, rel, [{ kind: 'append', content: 'D' }])).path).toBe(rel);
  });
});
