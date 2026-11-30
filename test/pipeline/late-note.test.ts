/**
 * An index pass lists the vault when it starts. A note that appears after
 * that — created, or renamed by `move_note` while a background pass runs —
 * must not be deleted from the index just because the pass didn't list it.
 * Notes whose files are really gone, or now excluded, are still removed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Notes the next parseVault() call should not see (as if listed too early).
const hideFromListing = new Set<string>();
vi.mock('../../src/vault/parser.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/vault/parser.js')>();
  return {
    ...orig,
    parseVault: async (vaultPath: string) => {
      const r = await orig.parseVault(vaultPath);
      return { ...r, nodes: r.nodes.filter((n) => !hideFromListing.has(n.id)) };
    },
  };
});

const { openDb } = await import('../../src/store/db.js');
const { bootstrap } = await import('../../src/pipeline/bootstrap.js');
const { IndexPipeline } = await import('../../src/pipeline/indexer.js');
const { getNode, upsertNode } = await import('../../src/store/nodes.js');
const { setSyncMtime } = await import('../../src/store/sync.js');
const { InstantMockEmbedder } = await import('../helpers/mock-embedders.js');

describe('deleting notes that are missing from an index pass', () => {
  let vault: string;
  let db: ReturnType<typeof openDb>;

  beforeEach(() => {
    vault = mkdtempSync(join(tmpdir(), 'ob-late-'));
    writeFileSync(join(vault, 'Stays.md'), '# Stays\n\nAlways here, always listed by every pass.\n');
    db = openDb(':memory:');
    bootstrap(db, new InstantMockEmbedder());
    hideFromListing.clear();
  });

  afterEach(() => {
    db.close();
    hideFromListing.clear();
    rmSync(vault, { recursive: true, force: true });
  });

  const seedIndexed = (id: string) => {
    upsertNode(db, { id, title: id.replace(/\.md$/, ''), content: 'x', frontmatter: {} });
    setSyncMtime(db, id, 1);
  };

  it('keeps a note that exists on disk but appeared after the pass listed the vault', async () => {
    writeFileSync(join(vault, 'Moved here.md'), '# Moved here\n\nRenamed in while the pass was running.\n');
    seedIndexed('Moved here.md'); // move_note already renamed the index row
    hideFromListing.add('Moved here.md');
    await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    expect(getNode(db, 'Moved here.md')).toBeDefined();
  });

  it('still removes a note whose file is gone', async () => {
    seedIndexed('Deleted.md');
    await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    expect(getNode(db, 'Deleted.md')).toBeUndefined();
  });

  it('still removes a note that is now in an excluded folder', async () => {
    mkdirSync(join(vault, 'Excluded'));
    writeFileSync(join(vault, 'Excluded/Note.md'), '# Note\n\nNow excluded by the ignore file.\n');
    writeFileSync(join(vault, '.obsidianbrainignore'), 'Excluded/\n');
    seedIndexed('Excluded/Note.md');
    await new IndexPipeline(db, new InstantMockEmbedder()).index(vault);
    expect(getNode(db, 'Excluded/Note.md')).toBeUndefined();
  });

  it('removes rows indexed under a second name through a symlink loop, and never indexes them again', async () => {
    symlinkSync(vault, join(vault, 'Loop'), 'dir');
    seedIndexed('Loop/Loop/Stays.md'); // what an older watcher could index
    const pipeline = new IndexPipeline(db, new InstantMockEmbedder());
    await pipeline.index(vault);
    expect(getNode(db, 'Loop/Loop/Stays.md')).toBeUndefined();
    expect(getNode(db, 'Stays.md')).toBeDefined();
    const r = await pipeline.indexSingleNote(vault, 'Loop/Stays.md', 'change');
    expect(r.indexed).toBe(false);
    expect(getNode(db, 'Loop/Stays.md')).toBeUndefined();
  });
});

