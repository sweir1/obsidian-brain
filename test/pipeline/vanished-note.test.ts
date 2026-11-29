/**
 * A note renamed or deleted while an index pass is running is skipped, not
 * fatal: before, the pass listed the vault, then failed outright with ENOENT
 * when it reached the note — e.g. when `move_note` ran during a background
 * reindex.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const vanish = new Set<string>();
vi.mock('fs/promises', async (importOriginal) => {
  const orig = await importOriginal<typeof import('fs/promises')>();
  const gone = (p: unknown) => {
    const err = Object.assign(new Error(`ENOENT: no such file or directory, open '${String(p)}'`), { code: 'ENOENT' });
    return Promise.reject(err);
  };
  return {
    ...orig,
    readFile: ((p: unknown, ...rest: unknown[]) =>
      [...vanish].some((v) => String(p).endsWith(v)) ? gone(p) : (orig.readFile as (...a: unknown[]) => unknown)(p, ...rest)) as typeof orig.readFile,
    stat: ((p: unknown, ...rest: unknown[]) =>
      [...vanish].some((v) => String(p).endsWith(v)) ? gone(p) : (orig.stat as (...a: unknown[]) => unknown)(p, ...rest)) as typeof orig.stat,
  };
});

const { openDb } = await import('../../src/store/db.js');
const { bootstrap } = await import('../../src/pipeline/bootstrap.js');
const { IndexPipeline } = await import('../../src/pipeline/indexer.js');
const { parseVault } = await import('../../src/vault/parser.js');
const { InstantMockEmbedder } = await import('../helpers/mock-embedders.js');

describe('a note that vanishes mid-pass', () => {
  let vault: string;

  beforeEach(() => {
    vault = mkdtempSync(join(tmpdir(), 'ob-vanish-'));
    writeFileSync(join(vault, 'Stays.md'), '# Stays\n\nThis note stays where it is for the whole pass.\n');
    writeFileSync(join(vault, 'Moves.md'), '# Moves\n\nThis note is renamed while the pass is running.\n');
    vanish.clear();
  });

  afterEach(() => {
    vanish.clear();
    rmSync(vault, { recursive: true, force: true });
  });

  it('parseVault leaves out a note deleted after the folder was listed', async () => {
    vanish.add('Moves.md');
    const { nodes } = await parseVault(vault);
    expect(nodes.map((n) => n.id)).toEqual(['Stays.md']);
  });

  it('the index pass carries on and indexes the rest', async () => {
    const db = openDb(':memory:');
    bootstrap(db, new InstantMockEmbedder());
    vanish.add('Moves.md');
    const stats = await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    expect(stats.nodesIndexed).toBe(1);
    db.close();
  });
});
