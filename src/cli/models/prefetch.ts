import type { Command } from 'commander';
import {
  EMBEDDING_PRESETS,
  DEFAULT_PRESET,
  resolvePresetConfig,
  type EmbeddingPresetName,
} from '../../embeddings/presets.js';
import { prefetchModel } from '../../embeddings/prefetch.js';
import { printJson } from './output.js';

export function registerPrefetchCommand(parent: Command): void {
  // -------------------------------------------------------------------------
  // models prefetch [preset]
  // -------------------------------------------------------------------------
  parent
    .command('prefetch [preset]')
    .description(
      `Warm the HF cache for a preset's model. Defaults to the "${DEFAULT_PRESET}" preset.`,
    )
    // No --timeout option: `prefetchModel` has its own retry+backoff loop and
    // doesn't expose a top-level timeout. The flag was declared but `void`-ed
    // in pre-v1.7.5 code; removed rather than silently lying to users about
    // what it does.
    .action(async (presetArg: string | undefined) => {
      // Resolve exactly as the server resolves EMBEDDING_PRESET, so the
      // deprecated aliases (`fastest`, `balanced`) map to their canonical
      // preset with the same deprecation notice.
      let presetName: EmbeddingPresetName;
      try {
        presetName = resolvePresetConfig({
          EMBEDDING_PRESET: presetArg?.toLowerCase().trim() ?? DEFAULT_PRESET,
        }).presetName ?? DEFAULT_PRESET;
      } catch {
        const valid = Object.keys(EMBEDDING_PRESETS).join(', ');
        process.stderr.write(
          `obsidian-brain: unknown preset "${presetArg}". Valid presets: ${valid}\n`,
        );
        process.exit(1);
      }

      const preset = EMBEDDING_PRESETS[presetName];

      const modelId = preset.model;

      // Only transformers.js presets download into the HF cache. The Ollama
      // and OpenAI-compatible presets name a model the external server owns
      // (an Ollama tag / a GGUF it serves) — there's nothing here to fetch.
      if (preset.provider !== 'transformers') {
        const how =
          preset.provider === 'ollama'
            ? `this preset runs on Ollama — run \`ollama pull ${modelId}\` instead`
            : `this preset runs on your OpenAI-compatible server (llama.cpp, vLLM, LM Studio, …) — ` +
              `load ${modelId} there instead`;
        process.stderr.write(
          `obsidian-brain: nothing to prefetch for preset "${presetName}": ${how}.\n`,
        );
        process.exit(1);
      }

      const started = Date.now();

      process.stderr.write(
        `obsidian-brain: prefetching model "${modelId}" (preset: ${presetName})…\n`,
      );

      const result = await prefetchModel(modelId, {
        backoffBaseMs: 1000,
      });

      const durationMs = Date.now() - started;

      printJson({
        model: result.model,
        dim: result.dim,
        cachedAt: result.cachedAt,
        durationMs,
      });
    });
}
