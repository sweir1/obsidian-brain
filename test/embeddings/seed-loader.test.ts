/**
 * v1.7.5 Layer 2 — bundled-seed JSON loader smoke tests.
 *
 * The committed anchor at `data/seed-models.json` always includes our
 * canonical preset model ids (assert presence + minimum-viable shape).
 * The schema-version handling is exercised via direct loadSeed calls
 * after pre-populating the cache, which avoids needing fixture files
 * on disk (loadSeed reads `data/seed-models.json` via createRequire,
 * so swapping the file underneath would race with the test runner).
 */

import { describe, it, expect } from 'vitest';
import { loadSeed, getSeedMeta, _resetSeedCache, _adaptV1Entry } from '../../src/embeddings/seed-loader.js';

describe('seed-loader anchor', () => {
  it('loads without throwing and exposes a non-empty Map', () => {
    _resetSeedCache();
    const seed = loadSeed();
    expect(seed.size).toBeGreaterThan(0);
  });

  it('contains every canonical preset model id', () => {
    _resetSeedCache();
    const seed = loadSeed();
    const expected = [
      'Xenova/bge-small-en-v1.5',
      'Xenova/bge-base-en-v1.5',
      'MongoDB/mdbr-leaf-ir',
      'Xenova/multilingual-e5-small',
      'Xenova/multilingual-e5-base',
      'qwen3-embedding:0.6b',
    ];
    for (const id of expected) {
      expect(seed.has(id), `seed missing canonical model ${id}`).toBe(true);
    }
  });

  it('every seed entry has the v2 load-bearing fields', () => {
    _resetSeedCache();
    const seed = loadSeed();
    for (const [id, entry] of seed.entries()) {
      expect(typeof entry.maxTokens, `${id} missing maxTokens`).toBe('number');
      expect(entry.maxTokens, `${id} maxTokens must be > 0`).toBeGreaterThan(0);
      expect(
        entry.queryPrefix === null || typeof entry.queryPrefix === 'string',
        `${id} queryPrefix must be string|null`,
      ).toBe(true);
      expect(
        entry.documentPrefix === null || typeof entry.documentPrefix === 'string',
        `${id} documentPrefix must be string|null`,
      ).toBe(true);
    }
  });

  it('asymmetric BGE entry has the canonical query prompt + empty document prompt', () => {
    _resetSeedCache();
    const seed = loadSeed();
    const bge = seed.get('Xenova/bge-small-en-v1.5');
    expect(bge?.queryPrefix).toBe('Represent this sentence for searching relevant passages: ');
    expect(bge?.documentPrefix).toBe('');
  });

  it('asymmetric E5 entry has query/passage prefixes (not symmetric)', () => {
    _resetSeedCache();
    const seed = loadSeed();
    const e5 = seed.get('Xenova/multilingual-e5-small');
    expect(e5?.queryPrefix).toBe('query: ');
    expect(e5?.documentPrefix).toBe('passage: ');
  });

  it('exposes seed metadata via getSeedMeta', () => {
    _resetSeedCache();
    const meta = getSeedMeta();
    expect(meta).not.toBeNull();
    expect(typeof meta?.entries).toBe('number');
    expect(meta!.entries).toBeGreaterThan(0);
    // v2 anchors carry $source ('mteb-<version>'); v1 anchors carried
    // $mtebRevision. Either is exposed via the unified `source` field.
    expect(meta?.source === null || typeof meta?.source === 'string').toBe(true);
  });
});

describe('seed-loader v1→v2 adapter', () => {
  // The committed anchor is always v2, so the adapter never runs against
  // the live file. Direct unit-test the exported `_adaptV1Entry` so the
  // back-compat path is genuinely covered — without this, the only
  // signal of breakage would be a runtime regression on someone pulling
  // an older committed seed via cherry-pick.

  it('keeps maxTokens, queryPrefix, documentPrefix; drops everything else', () => {
    const v1Entry = {
      dim: 384,
      maxTokens: 512,
      queryPrefix: 'Represent this sentence for searching relevant passages: ',
      documentPrefix: '',
      prefixSource: 'metadata',
      modelType: 'bert',
      baseModel: 'BAAI/bge-small-en-v1.5',
      hasDenseLayer: false,
      hasNormalize: true,
      sizeBytes: 35200000,
      runnableViaTransformersJs: true,
    };
    const v2 = _adaptV1Entry(v1Entry);
    expect(Object.keys(v2).sort()).toEqual(['documentPrefix', 'maxTokens', 'queryPrefix']);
    expect(v2.maxTokens).toBe(512);
    expect(v2.queryPrefix).toBe(v1Entry.queryPrefix);
    expect(v2.documentPrefix).toBe('');
  });

  it('preserves null prefixes (symmetric model in v1)', () => {
    const v1Symmetric = {
      dim: 1024,
      maxTokens: 8192,
      queryPrefix: null,
      documentPrefix: null,
      prefixSource: 'none',
      modelType: 'xlm-roberta',
      baseModel: null,
      hasDenseLayer: false,
      hasNormalize: true,
      sizeBytes: null,
      runnableViaTransformersJs: false,
    };
    const v2 = _adaptV1Entry(v1Symmetric);
    expect(v2.queryPrefix).toBeNull();
    expect(v2.documentPrefix).toBeNull();
    expect(v2.maxTokens).toBe(8192);
  });
});

describe('choosing between a fetched seed and the bundled one', () => {
  it('uses the fetched seed when it is at least as new', async () => {
    const { chooseSeed } = await import('../../src/embeddings/seed-loader.js');
    const user = { $generatedAt: 200 };
    const bundled = { $generatedAt: 100 };
    expect(chooseSeed(user, bundled)).toEqual({ seed: user, source: 'user' });
    expect(chooseSeed({ $generatedAt: 100 }, bundled).source).toBe('user');
  });

  it('uses the bundled seed when the fetched one is older, so fetching never rolls data back', async () => {
    const { chooseSeed } = await import('../../src/embeddings/seed-loader.js');
    const bundled = { $generatedAt: 200 };
    expect(chooseSeed({ $generatedAt: 100 }, bundled)).toEqual({ seed: bundled, source: 'bundled' });
    expect(chooseSeed({}, bundled).source).toBe('bundled');
  });

  it('falls back to whichever exists', async () => {
    const { chooseSeed } = await import('../../src/embeddings/seed-loader.js');
    expect(chooseSeed(undefined, { $generatedAt: 1 }).source).toBe('bundled');
    expect(chooseSeed({ $generatedAt: 1 }, undefined).source).toBe('user');
    expect(chooseSeed(undefined, undefined)).toEqual({ seed: undefined, source: null });
  });

  it('loadSeed ignores an older fetched seed on disk', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'ob-seed-choice-'));
    const prior = process.env.OBSIDIAN_BRAIN_CONFIG_DIR;
    process.env.OBSIDIAN_BRAIN_CONFIG_DIR = dir;
    try {
      writeFileSync(join(dir, 'seed-models.json'), JSON.stringify({
        $schemaVersion: 2,
        $generatedAt: 1,
        models: { 'only/in-old-fetch': { maxTokens: 512, queryPrefix: null, documentPrefix: null } },
      }));
      const mod = await import('../../src/embeddings/seed-loader.js');
      mod._resetSeedCache();
      const seed = mod.loadSeed();
      expect(seed.has('only/in-old-fetch')).toBe(false);
      expect(seed.size).toBeGreaterThan(100);

      writeFileSync(join(dir, 'seed-models.json'), JSON.stringify({
        $schemaVersion: 2,
        $generatedAt: Date.now() + 86_400_000,
        models: { 'only/in-new-fetch': { maxTokens: 512, queryPrefix: null, documentPrefix: null } },
      }));
      mod._resetSeedCache();
      expect(mod.loadSeed().has('only/in-new-fetch')).toBe(true);
    } finally {
      if (prior === undefined) delete process.env.OBSIDIAN_BRAIN_CONFIG_DIR;
      else process.env.OBSIDIAN_BRAIN_CONFIG_DIR = prior;
      (await import('../../src/embeddings/seed-loader.js'))._resetSeedCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
