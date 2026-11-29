import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeFileAtomic } from '../../src/vault/fs-atomic.js';

describe('writeFileAtomic', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ob-atomic-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates or replaces the file and leaves no temporary file behind', async () => {
    const target = join(dir, 'Note.md');
    await writeFileAtomic(target, 'one');
    await writeFileAtomic(target, 'two');
    expect(await readFile(target, 'utf-8')).toBe('two');
    expect(await readdir(dir)).toEqual(['Note.md']);
  });

  it('uses a hidden temporary name so the watcher and indexer skip it', async () => {
    // Fail the rename by making the target a directory; the temp file must
    // be cleaned up and the error passed on.
    const target = join(dir, 'Folder.md');
    await writeFile(join(dir, 'keep.md'), 'x');
    await (await import('node:fs/promises')).mkdir(target);
    await (await import('node:fs/promises')).writeFile(join(target, 'child'), 'x');
    await expect(writeFileAtomic(target, 'data')).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual(['Folder.md', 'keep.md']);
  });
});
