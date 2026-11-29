import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, readdir, stat, lstat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode } from '../../src/store/nodes.js';
import { VaultWriter } from '../../src/vault/writer.js';
import { moveNote, deleteNote } from '../../src/vault/mover.js';
import { editNote, bulkEditNote } from '../../src/vault/editor.js';
import { registerReadNoteTool } from '../../src/tools/read-note.js';
import { registerApplyEditPreviewTool } from '../../src/tools/apply-edit-preview.js';
import { registerMoveNoteTool } from '../../src/tools/move-note.js';
import { previewStore } from '../../src/tools/preview-store.js';
import type { ServerContext } from '../../src/context.js';
import { makeMockServer } from '../helpers/mock-server.js';

/**
 * Every tool that touches a file stays inside the vault. Each escape route
 * gets its own test, and each test checks the outside file is untouched —
 * not just that an error was thrown.
 *
 * Layout: <root>/vault is the vault; <root>/outside.md and <root>/elsewhere/
 * sit next to it, outside.
 */
describe('no tool can read or write outside the vault', () => {
  let root: string;
  let vault: string;
  let outsideFile: string;
  let db: DatabaseHandle;
  let writer: VaultWriter;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ob-escape-'));
    vault = join(root, 'vault');
    await mkdir(join(vault, 'Notes'), { recursive: true });
    await mkdir(join(root, 'elsewhere'));
    outsideFile = join(root, 'outside.md');
    await writeFile(outsideFile, 'DO NOT TOUCH\n');
    await writeFile(join(vault, 'Notes/A.md'), '---\ntitle: A\n---\nBody A\n');
    db = openDb(':memory:');
    upsertNode(db, { id: 'Notes/A.md', title: 'A', content: 'Body A\n', frontmatter: { title: 'A' } });
    writer = new VaultWriter(vault, db);
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  const outsideUntouched = async () => {
    expect(await readFile(outsideFile, 'utf-8')).toBe('DO NOT TOUCH\n');
    expect(await readdir(join(root, 'elsewhere'))).toEqual([]);
    expect((await readdir(root)).sort()).toEqual(['elsewhere', 'outside.md', 'vault']);
  };

  function ctx(): ServerContext {
    return {
      db,
      writer,
      config: { vaultPath: vault },
      ensureEmbedderReady: async () => {},
      pipeline: { index: async () => undefined },
    } as unknown as ServerContext;
  }

  async function callTool(register: (s: any, c: ServerContext) => void, name: string, args: unknown) {
    const { server, registered } = makeMockServer();
    register(server, ctx());
    return registered.find((t) => t.name === name)!.cb(args);
  }

  describe('create_note', () => {
    it.each([
      ['folder with ..', { directory: '../elsewhere', title: 'x' }],
      ['title with ..', { directory: undefined, title: '../../outside' }],
      ['folder with backslash ..', { directory: '..\\elsewhere', title: 'x' }],
      ['folder with a drive letter', { directory: 'C:\\elsewhere', title: 'x' }],
      ['title with a control character', { directory: undefined, title: 'x\u0000' }],
      ['folder inside .obsidian', { directory: '.obsidian/plugins/evil', title: 'main' }],
    ])('refuses a %s', async (_label, opts) => {
      expect(() => writer.createNode({ ...opts, frontmatter: {}, content: 'x' })).toThrow();
      await outsideUntouched();
      expect(existsSync(join(vault, '.obsidian'))).toBe(false);
    });

    it('treats a leading slash as the vault root', async () => {
      const rel = writer.createNode({ directory: '/elsewhere', title: 'x', frontmatter: {}, content: 'x' });
      expect(rel).toBe('elsewhere/x.md');
      expect(existsSync(join(vault, 'elsewhere/x.md'))).toBe(true);
      await outsideUntouched();
    });

    it('never overwrites an existing note', () => {
      expect(() => writer.createNode({ directory: 'Notes', title: 'A', frontmatter: {}, content: 'new' })).toThrow(/already exists/);
    });
  });

  describe('move_note', () => {
    it.each([
      ['a destination with ..', '../outside.md'],
      ['a destination with .. and no extension', '../../x'],
      ['an absolute destination with a drive letter', 'C:\\elsewhere\\x.md'],
      ['a destination inside .obsidian', '.obsidian/plugins/evil/main.js'],
      ['a destination inside .git', 'Notes/.git/hooks/pre-commit'],
    ])('refuses %s', async (_label, destination) => {
      await expect(moveNote(vault, 'Notes/A.md', destination)).rejects.toThrow();
      expect(await readFile(join(vault, 'Notes/A.md'), 'utf-8')).toContain('Body A');
      await outsideUntouched();
    });

    it('refuses a source outside the vault', async () => {
      await expect(moveNote(vault, '../outside.md', 'Notes/B.md')).rejects.toThrow();
      await outsideUntouched();
    });

    it('never overwrites an existing file', async () => {
      await writeFile(join(vault, 'Notes/B.md'), 'B stays\n');
      await expect(moveNote(vault, 'Notes/A.md', 'Notes/B.md')).rejects.toThrow(/already exists/);
      expect(await readFile(join(vault, 'Notes/B.md'), 'utf-8')).toBe('B stays\n');
      expect(await readFile(join(vault, 'Notes/A.md'), 'utf-8')).toContain('Body A');
    });

    it('the dry run refuses an escaping destination too', async () => {
      const result = await callTool(registerMoveNoteTool, 'move_note', { source: 'Notes/A.md', destination: '../outside', dryRun: true });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/uses "\.\."/);
    });
  });

  describe('edit_note / apply_edit_preview / delete_note / link_notes', () => {
    it('edit refuses a path with ..', async () => {
      await expect(editNote(vault, '../outside.md', { kind: 'append', content: 'x' })).rejects.toThrow();
      await expect(bulkEditNote(vault, '../outside.md', [{ kind: 'append', content: 'x' }])).rejects.toThrow();
      await outsideUntouched();
    });

    it('apply_edit_preview refuses a preview whose path escapes', async () => {
      previewStore.set({
        previewId: 'evil',
        path: '../outside.md',
        originalContent: 'DO NOT TOUCH\n',
        proposedContent: 'pwned\n',
        diff: '',
        mode: 'append',
        createdAt: Date.now(),
      });
      const result = await callTool(registerApplyEditPreviewTool, 'apply_edit_preview', { previewId: 'evil' });
      expect(result.isError).toBe(true);
      await outsideUntouched();
    });

    it('delete refuses a path with .. and leaves the file', async () => {
      await expect(deleteNote(vault, '../outside.md', db)).rejects.toThrow();
      await outsideUntouched();
    });

    it('link_notes refuses a source with ..', async () => {
      expect(() => writer.addLink('../outside.md', 'Notes/A', 'context')).toThrow();
      await outsideUntouched();
    });
  });

  describe('read_note', () => {
    it.each(['../outside.md', '../../outside', '<root>/outside.md', '/etc/passwd'])(
      'only reads notes that are in the index: %s',
      async (template) => {
        const name = template.replace('<root>', root);
        const result = await callTool(registerReadNoteTool, 'read_note', { name, mode: 'full' });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/No note found/);
        expect(result.content[0].text).not.toContain('DO NOT TOUCH');
      },
    );
  });

  describe('symlinks', () => {
    it('editing a note that is itself a symlink writes to the real file and keeps the link', async () => {
      await writeFile(join(root, 'elsewhere/Real.md'), 'real\n');
      await symlink(join(root, 'elsewhere/Real.md'), join(vault, 'Notes/Linked.md'));
      await editNote(vault, 'Notes/Linked.md', { kind: 'append', content: 'more\n' });
      expect(await readFile(join(root, 'elsewhere/Real.md'), 'utf-8')).toBe('real\nmore\n');
      expect((await lstat(join(vault, 'Notes/Linked.md'))).isSymbolicLink()).toBe(true);
      expect((await readdir(join(root, 'elsewhere'))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
      await rm(join(root, 'elsewhere/Real.md'));
    });

    it('a broken symlink at the destination counts as an existing file', async () => {
      await symlink(join(root, 'nowhere.md'), join(vault, 'Notes/Dangling.md'));
      await expect(moveNote(vault, 'Notes/A.md', 'Notes/Dangling.md')).rejects.toThrow(/already exists/);
      expect((await lstat(join(vault, 'Notes/Dangling.md'))).isSymbolicLink()).toBe(true);
      expect(existsSync(join(root, 'nowhere.md'))).toBe(false);
    });

    it('no tool creates symlinks', async () => {
      const { readdirSync, readFileSync } = await import('node:fs');
      const walk = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
        );
      const offenders = walk('src').filter((f) => /\b(symlink|symlinkSync|linkSync)\s*\(|\bfs\.link\s*\(|\{[^}]*\blink\b[^}]*\}\s*from\s*['"](node:)?fs/.test(readFileSync(f, 'utf-8')));
      expect(offenders).toEqual([]);
    });
  });

  describe('folders symlinked into the vault keep working', () => {
    beforeEach(async () => {
      await symlink(join(root, 'elsewhere'), join(vault, 'Linked'), 'dir');
    });

    it('creates, edits, moves and deletes notes inside a symlinked folder', async () => {
      const rel = writer.createNode({ directory: 'Linked', title: 'In link', frontmatter: {}, content: 'hello' });
      expect(rel).toBe('Linked/In link.md');
      expect(await readFile(join(root, 'elsewhere/In link.md'), 'utf-8')).toContain('hello');

      await editNote(vault, 'Linked/In link.md', { kind: 'append', content: '\nmore' });
      expect(await readFile(join(root, 'elsewhere/In link.md'), 'utf-8')).toContain('more');

      await moveNote(vault, 'Linked/In link.md', 'Linked/Renamed.md');
      expect((await stat(join(root, 'elsewhere/Renamed.md'))).isFile()).toBe(true);

      await deleteNote(vault, 'Linked/Renamed.md', db);
      expect(existsSync(join(root, 'elsewhere/Renamed.md'))).toBe(false);
    });
  });
});
