/**
 * `move_note` while a background index pass is running.
 *
 * The pass may see the old file gone and delete the old index row. Before,
 * the index row was only renamed after every link in the vault had been
 * rewritten (many awaits later), so a pass running in that gap left the note
 * missing under both names until the next pass. Now the row is renamed the
 * instant the file is, and if a pass got there first, the row is rebuilt
 * from disk — the note is always findable when move_note returns.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

// Simulate a concurrent pass: when the tool renames the index row, the
// old row has already been deleted by that pass.
const simulateConcurrentDelete = { on: false };
vi.mock('../../../src/store/rename.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../src/store/rename.js')>();
  const { deleteNode } = await import('../../../src/store/nodes.js');
  return {
    ...orig,
    renameNode: (db: Parameters<typeof orig.renameNode>[0], oldId: string, newId: string) => {
      if (simulateConcurrentDelete.on) deleteNode(db, oldId);
      return orig.renameNode(db, oldId, newId);
    },
  };
});

const { openDb } = await import('../../../src/store/db.js');
const { upsertNode, getNode } = await import('../../../src/store/nodes.js');
const { VaultWriter } = await import('../../../src/vault/writer.js');
const { moveNote } = await import('../../../src/vault/mover.js');
const { registerMoveNoteTool } = await import('../../../src/tools/move-note.js');
const { makeMockServer, unwrap } = await import('../../helpers/mock-server.js');

describe('move_note with a background index pass running', () => {
  let vault: string;
  let db: ReturnType<typeof openDb>;

  beforeEach(async () => {
    vault = await mkdtemp(join(tmpdir(), 'ob-move-race-'));
    db = openDb(':memory:');
    simulateConcurrentDelete.on = false;
    await writeFile(join(vault, 'Old.md'), '---\ntitle: Old\n---\n# Old\n\nBody.\n');
    upsertNode(db, { id: 'Old.md', title: 'Old', content: 'Body.', frontmatter: { title: 'Old' } });
  });

  afterEach(async () => {
    db.close();
    await rm(vault, { recursive: true, force: true });
  });

  const runMove = async (destination: string) => {
    const { server, registered } = makeMockServer();
    registerMoveNoteTool(server, {
      db,
      writer: new VaultWriter(vault, db),
      config: { vaultPath: vault },
      ensureEmbedderReady: async () => {},
      pipeline: { index: async () => undefined },
    } as never);
    return unwrap(await registered.find((t) => t.name === 'move_note')!.cb({ source: 'Old.md', destination }));
  };

  it('the note is findable under its new name the moment move_note returns', async () => {
    await runMove('Archive/New.md');
    expect(getNode(db, 'Archive/New.md')).toBeDefined();
    expect(getNode(db, 'Old.md')).toBeUndefined();
  });

  it('...even when a concurrent pass deleted the old row first', async () => {
    simulateConcurrentDelete.on = true;
    await runMove('Archive/New.md');
    const node = getNode(db, 'Archive/New.md');
    expect(node).toBeDefined();
    expect(node!.title).toBe('New'); // rebuilt from disk, title already synced
  });

  it('moveNote calls afterRename as soon as the file has moved, before updating the title', async () => {
    let atCallback: { oldRel: string; newRel: string; oldGone: boolean; content: string } | null = null;
    await moveNote(vault, 'Old.md', 'New.md', (oldRel, newRel) => {
      atCallback = {
        oldRel,
        newRel,
        oldGone: !existsSync(join(vault, 'Old.md')),
        content: readFileSync(join(vault, 'New.md'), 'utf-8'),
      };
    });
    expect(atCallback).toEqual({ oldRel: 'Old.md', newRel: 'New.md', oldGone: true, content: expect.stringContaining('title: Old') });
    await access(join(vault, 'New.md'));
    expect(await readFile(join(vault, 'New.md'), 'utf-8')).toContain('title: New');
  });
});
