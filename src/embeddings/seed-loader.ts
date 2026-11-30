/**
 * Layer 2 (v1.7.5): bundled-seed JSON loader.
 *
 * Reads `data/seed-models.json` (committed anchor; refreshed by
 * `scripts/build-seed.py` at release time) — or the seed a user fetched with
 * `models fetch-seed`, when that one is newer — and exposes a typed Map for
 * O(1) lookups. Pure read; no DB; no fetch.
 *
 * **Schema v2** (current): three load-bearing fields per entry —
 * `maxTokens`, `queryPrefix`, `documentPrefix`. Everything else
 * (`dim`, `sizeBytes`, `prefixSource`, `modelType`, `baseModel`,
 * `hasDenseLayer`, `hasNormalize`, `runnableViaTransformersJs`) was dropped
 * because runtime probes `dim` from the loaded ONNX, and the rest is
 * informational. We also can't trust MTEB's curated `embed_dim` — verified
 * across the canonical presets, BAAI/bge-small-en-v1.5 has `embed_dim=512`
 * in MTEB but the actual model dim is 384.
 *
 * **Schema v1** (older anchors / pre-Python build script): superset shape
 * with all the cosmetic fields. Loaded transparently — the v1→v2 adapter
 * pulls the three fields we still care about and discards the rest.
 *
 * Bad shape / missing file → returns an empty map + writes a single stderr
 * warning. Resolver falls through to the live HF fetcher; we never crash.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { getUserSeedPath } from './user-config.js';
import { debugLog } from '../util/debug-log.js';
import { logger } from '../util/logger.js';

debugLog('module-load: src/embeddings/seed-loader.ts');

export interface SeedEntry {
  /** Effective max input tokens (from MTEB-curated `max_tokens`). Always set. */
  maxTokens: number;
  /** Query-side prefix (sentence-transformer `prompts.query`), or null for symmetric. */
  queryPrefix: string | null;
  /** Document-side prefix; '' for asymmetric models that prepend to queries only. */
  documentPrefix: string | null;
}

/** v1 entry shape — superset of v2 plus cosmetic fields we now drop on read. */
interface SeedEntryV1 {
  dim?: number;
  maxTokens: number;
  queryPrefix: string | null;
  documentPrefix: string | null;
  prefixSource?: string;
  modelType?: string;
  baseModel?: string | null;
  hasDenseLayer?: boolean;
  hasNormalize?: boolean;
  sizeBytes?: number | null;
  runnableViaTransformersJs?: boolean;
}

/** Union type covering both schema versions; the $schemaVersion field
 *  selects which shape applies to each entry. */
interface SeedFile {
  $schemaVersion: number;
  $generatedAt?: number;
  $source?: string;
  $mtebRevision?: string;
  models: Record<string, SeedEntry | SeedEntryV1>;
}

const SUPPORTED_SCHEMA_VERSIONS = new Set<number>([1, 2]);

let cached: Map<string, SeedEntry> | null = null;
let cachedMeta: { generatedAt: number; source: string | null; entries: number } | null = null;

function isValidEntry(entry: unknown): entry is SeedEntry {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Record<string, unknown>;
  if (typeof e.maxTokens !== 'number' || !Number.isFinite(e.maxTokens) || e.maxTokens <= 0) return false;
  if (e.queryPrefix !== null && typeof e.queryPrefix !== 'string') return false;
  if (e.documentPrefix !== null && typeof e.documentPrefix !== 'string') return false;
  return true;
}

/**
 * Project a v1 seed entry down to the v2 shape — drops every field except
 * the load-bearing trio (`maxTokens`, `queryPrefix`, `documentPrefix`).
 *
 * Exported for tests because the committed anchor is always v2, so the
 * live `loadSeed()` path never exercises this adapter; without a direct
 * test, an accidental break would only surface when (a) someone restores
 * a v1 anchor by mistake, or (b) ships an older committed seed via a
 * cherry-pick. Direct unit coverage costs ~10 lines of test and makes
 * the back-compat branch genuinely tested rather than aspirational.
 */
export function _adaptV1Entry(entry: SeedEntryV1): SeedEntry {
  return {
    maxTokens: entry.maxTokens,
    queryPrefix: entry.queryPrefix,
    documentPrefix: entry.documentPrefix,
  };
}

/** Reset the in-process cache (tests). Production code never calls this. */
export function _resetSeedCache(): void {
  cached = null;
  cachedMeta = null;
}

/**
 * Load the seed JSON once per process. Subsequent calls hit the in-memory
 * cache. Empty map on any load failure.
 */
export function loadSeed(): Map<string, SeedEntry> {
  if (cached !== null) return cached;
  cached = new Map();

  // Two possible sources: a seed the user fetched with `obsidian-brain models
  // fetch-seed` (in the config dir), and the copy bundled with this version.
  // The newer one wins, judged by `$generatedAt` — a fetched seed is meant
  // to bring in fixes ahead of a release, never to roll back to older data.
  const userPath = getUserSeedPath();
  let user: unknown;
  if (existsSync(userPath)) {
    try {
      user = JSON.parse(readFileSync(userPath, 'utf-8'));
    } catch (err) {
      const errMsg = (err as Error).message ?? 'parse error';
      logger.warn(
        `seed-loader: user-fetched seed at ${userPath} is invalid JSON — falling back to bundled (${errMsg})`,
        { userPath, error: errMsg },
      );
    }
  }
  const bundled = readBundledSeed();

  const choice = chooseSeed(user, bundled);
  if (choice.source === 'bundled' && user !== undefined) {
    logger.info(
      `seed-loader: the fetched seed at ${userPath} is older than the one bundled with this version — using the bundled one. Delete that file, or run \`obsidian-brain models fetch-seed\` again once upstream has a newer seed.`,
      { userPath, userGeneratedAt: generatedAtOf(user), bundledGeneratedAt: generatedAtOf(bundled) },
    );
  }
  const parsed = choice.seed;
  if (parsed === undefined) {
    logger.warn('seed-loader: no seed JSON could be loaded — proceeding without seed (HF live fetch will populate cache)');
    return cached;
  }

  if (!parsed || typeof parsed !== 'object') {
    logger.warn('seed-loader: seed JSON has invalid shape — ignoring');
    return cached;
  }

  const file = parsed as Partial<SeedFile>;
  const version = file.$schemaVersion;
  if (typeof version !== 'number' || !SUPPORTED_SCHEMA_VERSIONS.has(version)) {
    const supported = [...SUPPORTED_SCHEMA_VERSIONS].join(', ');
    logger.warn(
      `seed-loader: seed JSON schema version ${version ?? '?'} is not supported (expected one of ${supported}) — ignoring`,
      { version: version ?? null, supported },
    );
    return cached;
  }

  if (!file.models || typeof file.models !== 'object') {
    logger.warn('seed-loader: seed JSON has no `models` object — ignoring');
    return cached;
  }

  let kept = 0;
  let dropped = 0;
  for (const [modelId, raw] of Object.entries(file.models)) {
    const entry = version === 1 ? _adaptV1Entry(raw as SeedEntryV1) : (raw as SeedEntry);
    if (isValidEntry(entry)) {
      cached.set(modelId, entry);
      kept++;
    } else {
      dropped++;
    }
  }
  if (dropped > 0) {
    logger.warn(`seed-loader: ${dropped} seed entries skipped due to invalid shape`, { dropped });
  }

  cachedMeta = {
    generatedAt: file.$generatedAt ?? 0,
    source: file.$source ?? file.$mtebRevision ?? null,
    entries: kept,
  };
  return cached;
}

/** `$generatedAt` of a parsed seed file (ms since epoch), or 0 when absent. */
export function generatedAtOf(seed: unknown): number {
  const v = (seed as { $generatedAt?: unknown } | null | undefined)?.$generatedAt;
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** The seed bundled with this version (`data/seed-models.json`), or undefined if it can't be read. */
export function readBundledSeed(): unknown {
  try {
    return createRequire(import.meta.url)('../../data/seed-models.json');
  } catch (err) {
    const errMsg = (err as Error).message ?? 'failed to load seed JSON';
    logger.warn(`seed-loader: bundled seed unavailable: ${errMsg}`, { error: errMsg });
    return undefined;
  }
}

/**
 * Pick between a user-fetched seed and the bundled one: the user's when it's
 * at least as new as the bundled seed (or there's no bundled seed), otherwise
 * the bundled one.
 */
export function chooseSeed(
  user: unknown,
  bundled: unknown,
): { seed: unknown; source: 'user' | 'bundled' | null } {
  if (user !== undefined && (bundled === undefined || generatedAtOf(user) >= generatedAtOf(bundled))) {
    return { seed: user, source: 'user' };
  }
  if (bundled !== undefined) return { seed: bundled, source: 'bundled' };
  return { seed: undefined, source: null };
}

/** Diagnostic — exposed for `index_status` / CLI to surface freshness. */
export function getSeedMeta(): { generatedAt: number; source: string | null; entries: number } | null {
  if (cached === null) loadSeed();
  return cachedMeta;
}
