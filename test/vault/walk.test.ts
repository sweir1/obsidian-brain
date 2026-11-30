import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { listVaultDir, isAliasPath } from '../../src/vault/walk.js';
import { collectMarkdownFiles, collectVaultFiles } from '../../src/vault/parser.js';

/**
 * Symlinked folders and files are part of the vault, as in Obsidian — and no
 * symlink arrangement can make a walk loop forever or count a note twice.
 */
describe('walking a vault with symlinks', () => {
  let root: string;
  let vault: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ob-walk-'));
    vault = join(root, 'vault');
    outside = join(root, 'outside');
    mkdirSync(join(vault, 'Notes'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(vault, 'Notes/A.md'), '# A');
    writeFileSync(join(outside, 'Shared.md'), '# Shared');
    writeFileSync(join(outside, 'Single.md'), '# Single');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('follows a symlinked folder and a symlinked file', async () => {
    symlinkSync(outside, join(vault, 'Linked'), 'dir');
    symlinkSync(join(outside, 'Single.md'), join(vault, 'Notes/Single link.md'));
    expect((await collectMarkdownFiles(vault)).sort()).toEqual([
      'Linked/Shared.md',
      'Linked/Single.md',
      'Notes/A.md',
      'Notes/Single link.md',
    ]);
  });

  it('skips broken symlinks', async () => {
    symlinkSync(join(root, 'nowhere'), join(vault, 'Gone'), 'dir');
    symlinkSync(join(root, 'nowhere.md'), join(vault, 'Notes/Gone.md'));
    expect(await collectMarkdownFiles(vault)).toEqual(['Notes/A.md']);
  });

  it('stops at a symlink loop (a link back to the vault or a parent folder)', async () => {
    symlinkSync(vault, join(vault, 'Notes/Loop'), 'dir');
    symlinkSync(join(vault, 'Notes'), join(vault, 'Notes/Self'), 'dir');
    expect(await collectMarkdownFiles(vault)).toEqual(['Notes/A.md']);
  });

  it('lists a folder reached through two links only once', async () => {
    symlinkSync(outside, join(vault, 'One'), 'dir');
    symlinkSync(outside, join(vault, 'Two'), 'dir');
    const files = await collectMarkdownFiles(vault);
    expect(files.filter((f) => f.endsWith('Shared.md'))).toHaveLength(1);
  });

  it('collectVaultFiles picks up canvases through links too', async () => {
    writeFileSync(join(outside, 'Board.canvas'), '{}');
    symlinkSync(outside, join(vault, 'Linked'), 'dir');
    expect(await collectVaultFiles(vault, { extensions: ['.canvas'], ignore: null })).toEqual(['Linked/Board.canvas']);
  });

  it('listVaultDir: a missing folder is empty only when allowed', async () => {
    await expect(listVaultDir(vault, 'Nope', new Set(), { missingOk: true })).resolves.toEqual([]);
    await expect(listVaultDir(vault, 'Nope', new Set())).rejects.toThrow(/ENOENT/);
  });

  it('listVaultDir reports what symlinks point to', async () => {
    symlinkSync(outside, join(vault, 'Linked'), 'dir');
    const entries = await listVaultDir(vault, '', new Set());
    expect(entries.find((e) => e.name === 'Linked')).toEqual({ name: 'Linked', isDirectory: true, isFile: false });
  });

  it('skips a symlink to a folder or note inside the vault (already indexed at its real path)', async () => {
    symlinkSync(join(vault, 'Notes'), join(vault, 'Alias of Notes'), 'dir');
    symlinkSync(join(vault, 'Notes/A.md'), join(vault, 'A again.md'));
    expect(await collectMarkdownFiles(vault)).toEqual(['Notes/A.md']);
  });

  it('isAliasPath: second names through in-vault links are aliases; real and outside-linked paths are not', () => {
    symlinkSync(join(vault, 'Notes'), join(vault, 'Alias of Notes'), 'dir');
    symlinkSync(vault, join(vault, 'Notes/Loop'), 'dir');
    symlinkSync(outside, join(vault, 'Linked'), 'dir');
    expect(isAliasPath(vault, 'Notes/A.md')).toBe(false);
    expect(isAliasPath(vault, 'Alias of Notes/A.md')).toBe(true);
    expect(isAliasPath(vault, 'Notes/Loop/Notes/A.md')).toBe(true);
    expect(isAliasPath(vault, 'Linked/Shared.md')).toBe(false);
    expect(isAliasPath(vault, 'Does not exist.md')).toBe(false);
  });
});

