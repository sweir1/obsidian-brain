/**
 * First-boot preset auto-recommendation.
 *
 * When neither EMBEDDING_MODEL nor EMBEDDING_PRESET is set AND the DB has no
 * stored `embedding_model` metadata, this module:
 *   1. Samples the vault from disk (`detectVaultLanguage` in
 *      vault-language.ts — the indexer's own walk, so exclusions apply).
 *   2. Classifies it with `classifyVaultLanguage` (language.ts), which asks
 *      "is this English?" rather than "is this Latin script?" — so Croatian,
 *      French, German, … vaults count as non-English, as do Korean, Greek,
 *      CJK, Cyrillic and every other non-Latin script.
 *   3. Picks 'english' or a multilingual preset (`multilingual-ollama` when
 *      Ollama already has a multilingual model pulled, else
 *      `multilingual-quality`).
 *   4. Logs the rationale to stderr and returns the chosen preset name.
 *
 * The caller (bootstrap or server init) persists the result so subsequent
 * boots see a stored embedding_model and skip the auto-recommend path.
 */

import { DEFAULT_PRESET, type EmbeddingPresetName } from './presets.js';
import { debugLog } from '../util/debug-log.js';
import { logger } from '../util/logger.js';
import { detectVaultLanguage } from './vault-language.js';

debugLog('module-load: src/embeddings/auto-recommend.ts');

export interface AutoRecommendResult {
  preset: EmbeddingPresetName;
  reason: string;
  skipped: boolean;
}

/**
 * Run the first-boot preset auto-recommendation.
 *
 * Returns immediately (skipped=true) if:
 *   - EMBEDDING_MODEL or EMBEDDING_PRESET is set in env, OR
 *   - storedEmbeddingModel is truthy (DB already has a model recorded).
 *
 * Otherwise samples the vault, classifies its language, picks a preset,
 * logs to stderr, and returns the recommendation.
 */
export async function autoRecommendPreset(
  env: NodeJS.ProcessEnv,
  vaultPath: string,
  storedEmbeddingModel: string | undefined,
): Promise<AutoRecommendResult> {
  // Skip if user has explicit configuration.
  if ((env.EMBEDDING_MODEL && env.EMBEDDING_MODEL.trim()) ||
      (env.EMBEDDING_PRESET && env.EMBEDDING_PRESET.trim())) {
    return { preset: DEFAULT_PRESET, reason: 'explicit env var set', skipped: true };
  }

  // Skip if DB already has a stored model (not first boot).
  if (storedEmbeddingModel) {
    return { preset: DEFAULT_PRESET, reason: 'stored embedding_model present', skipped: true };
  }

  // Sample the vault and classify.
  const language = await detectVaultLanguage(vaultPath);

  let preset: EmbeddingPresetName;
  let rationale: string;

  if (language.language === 'non-english') {
    // v1.7.20 O8: prefer `multilingual-ollama` over `multilingual` when
    // Ollama is reachable AND a known multilingual embedding model is
    // already pulled. qwen3-embedding:0.6b ranks higher on MTEB multi
    // (64.3 vs e5-base's 59.0) with 32k context — better default for
    // non-English vaults that have already paid the Ollama setup cost.
    const ollamaMultilingualReady = await probeOllamaMultilingual(env);
    if (ollamaMultilingualReady) {
      preset = 'multilingual-ollama';
      rationale = `${language.reason}; Ollama reachable with a multilingual embedding model already pulled`;
    } else {
      // No Ollama: multilingual-e5-base (MTEB multi 59.0) over e5-small.
      // It's a bigger one-time download (~280 MB vs ~135 MB) but retrieves
      // better, and long notes embed fine on current transformers.js.
      preset = 'multilingual-quality';
      rationale = `${language.reason}; multilingual-quality is a larger download (~280 MB) than multilingual (~135 MB) but retrieves better`;
    }
  } else {
    preset = DEFAULT_PRESET;
    rationale = language.reason;
  }

  const reason = `vault scan (${rationale})`;
  logger.info(
    `auto-recommended preset "${preset}" based on vault scan — ` +
      `set EMBEDDING_PRESET explicitly to override`,
    { preset, rationale },
  );

  return { preset, reason, skipped: false };
}

/**
 * Best-effort probe of Ollama's `/api/tags` to detect whether a known
 * multilingual embedding model is already pulled. Bounded by a 500ms
 * AbortSignal — `models recommend` shouldn't hang on an unresponsive
 * Ollama. Any failure (network, parse, timeout) returns false and
 * the existing transformers.js path is used.
 *
 * Recognised multilingual Ollama models (today): qwen3-embedding (any
 * size suffix) and bge-m3. Add more here as the canonical preset set
 * expands.
 */
async function probeOllamaMultilingual(env: NodeJS.ProcessEnv): Promise<boolean> {
  const baseUrl = env.OLLAMA_BASE_URL ?? 'http://localhost:11434';
  try {
    const res = await fetch(`${baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { models?: Array<{ name?: string }> };
    if (!Array.isArray(body.models)) return false;
    return body.models.some((m) => {
      const name = m.name ?? '';
      return name.startsWith('qwen3-embedding') || name.startsWith('bge-m3');
    });
  } catch {
    return false;
  }
}
