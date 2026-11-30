---
title: Models
description: Preset catalogue + BYOM + license notes
---

# Models

> **Looking for pipeline architecture or chunking details?** See [Embedding model](embeddings.md).

## Presets

Use `EMBEDDING_PRESET` to choose a named model without memorising Hugging Face paths. The default preset is `english`.

| Preset | Model | Dim | Size | License | Notes |
|---|---|---|---|---|---|
| `english` *(default)* | `Xenova/bge-small-en-v1.5` | 384 | ~34 MB | MIT | English, asymmetric (BGE-style — `Represent this sentence for searching relevant passages: ` on queries; empty on documents — applied automatically). Best retrieval under a ~60 MB budget. |
| `english-fast` | `MongoDB/mdbr-leaf-ir` | 768 | ~22 MB | Apache-2.0 | Retrieval-tuned 23M-param distillation of `mxbai-embed-large-v1` (Matryoshka student). Asymmetric — `Represent this sentence for searching relevant passages: ` query prefix applied automatically. Sister model `MongoDB/mdbr-leaf-mt` is for general/clustering; `-ir` is what we wire here for RAG. |
| `english-quality` | `Xenova/bge-base-en-v1.5` | 768 | ~110 MB | MIT | Highest English CPU quality. Asymmetric. Over the default size budget but worth it when you have the RAM / disk. |
| `multilingual` | `Xenova/multilingual-e5-small` | 384 | ~135 MB | MIT | 94 languages. Asymmetric (E5 prefixes auto-applied). |
| `multilingual-quality` | `Xenova/multilingual-e5-base` | 768 | ~280 MB | MIT | Highest-quality multilingual preset via transformers.js (no Ollama needed). Asymmetric. See [multilingual-quality and long notes](#multilingual-quality-and-long-notes). |
| `multilingual-ollama` | `qwen3-embedding:0.6b` (via Ollama) | 1024 | ~600 MB | Apache-2.0 | **Highest-quality multilingual preset.** 100+ languages, 32 768-token context, instruction-aware retrieval. Beats `multilingual-quality` by +5.3pp MTEB-multilingual (64.3 vs 59.0) with 64× the context window. Requires Ollama + `ollama pull qwen3-embedding:0.6b`. |
| `multilingual-openai` | `Qwen/Qwen3-Embedding-0.6B` (via llama.cpp etc.) | 1024 | ~640 MB | Apache-2.0 | Same weights and quality as `multilingual-ollama`, served over `POST /v1/embeddings` instead — llama.cpp, LM Studio, vLLM or text-embeddings-inference. Pick this one if you already run llama.cpp; it's the only route that takes **GGUF quantised** weights. Requires a running server (`--embedding --pooling last`). See [Embeddings → OpenAI-compatible servers](embeddings.md#alternative-provider-llamacpp-and-other-openai-compatible-servers). |

Example MCP client config with a preset:

```json
{
  "mcpServers": {
    "obsidian-brain": {
      "command": "npx",
      "args": ["-y", "obsidian-brain@latest", "server"],
      "env": {
        "VAULT_PATH": "/absolute/path/to/your/vault",
        "EMBEDDING_PRESET": "multilingual-ollama"
      }
    }
  }
}
```

## Quality ranking

MTEB scores. Higher is better. Preset names are in bold.

### English presets

| Model | Preset | MTEB eng avg |
|---|---|---|
| `onnx-community/embeddinggemma-300m-ONNX` | *(BYOM — preset candidate)* | 0.6524 |
| `Alibaba-NLP/gte-modernbert-base` | *(BYOM — preset candidate)* | 0.6421 |
| `jinaai/jina-embeddings-v5-text-nano` | *(BYOM — future)* | 0.6286 |
| `Xenova/bge-base-en-v1.5` | **`english-quality`** | 0.6138 |
| `MongoDB/mdbr-leaf-ir` | **`english-fast`** | retrieval-tuned, distilled from `mxbai-embed-large-v1` |
| `Xenova/bge-small-en-v1.5` | **`english`** *(default)* | 0.5863 |

### Multilingual presets

| Model | Preset | MTEB multi avg |
|---|---|---|
| `Qwen/Qwen3-Embedding-0.6B` | **`multilingual-ollama`** / **`multilingual-openai`** | 64.33 |
| `BAAI/bge-m3` | *(BYOM — Ollama route, `ollama pull bge-m3`)* | 59.56 |
| `intfloat/multilingual-e5-large-instruct` | *(BYOM — Ollama route)* | — |
| `Xenova/multilingual-e5-base` | **`multilingual-quality`** | 59.0 |
| `Xenova/multilingual-e5-small` | **`multilingual`** | — |

## How model metadata is resolved

Per-model metadata (output dim, max tokens, query / document prefix) is resolved through a layered chain so canonical presets are zero-network and BYOM models still get the correct prefix without you declaring anything:

0. **User overrides** — `~/.config/obsidian-brain/model-overrides.json`, managed via `npx obsidian-brain models add <id> …` and `models override <id> …`. Topmost layer; survives `npm update`. When a user override fully specifies all three load-bearing fields (`maxTokens`, `queryPrefix`, `documentPrefix`), the resolver short-circuits the rest of the chain entirely — no HF round-trip on first use.
1. **Hot cache** — `embedder_capability` table in your vault DB. **Lives forever** once written; the cached fields are immutable for a given HF id. Invalidate explicitly with `npx obsidian-brain models refresh-cache` (or `--model <id>` for one entry) when you want to pick up an upstream config correction.
2. **Bundled seed** — `data/seed-models.json` shipped in the npm tarball. Regenerated at every release from MTEB's Python registry, plus a few Hugging Face lookups for prompts MTEB doesn't record. Covers several hundred dense, text-only, open-weights embedding models — every canonical preset plus every popular community model. Cache miss + seed hit copies the seed entry into the cache (one-time; subsequent boots are cache hits). A user-fetched copy at `~/.config/obsidian-brain/seed-models.json` (managed via `models fetch-seed`) is used instead whenever it's newer than the bundled one, so users can pull MTEB fixes without waiting for an npm release — but never roll back to older data.
3. **Live HF fetch** — for BYOM models not in the seed, `getEmbeddingMetadata(modelId)` reads `config.json` + `tokenizer_config.json` + `sentence_bert_config.json` + `config_sentence_transformers.json` + `modules.json` in parallel, plus the upstream `base_model`'s same JSON when the direct repo lacks `prompts`. 5s timeout, 2 retries with backoff.
4. **Embedder probe + safe defaults** — if HF is unreachable, dim is probed from the loaded ONNX pipeline; max-tokens defaults to 512; symmetry assumed. Stderr warning surfaces the degraded state. Boot continues.

Prefixes and token limits come from the models' own upstream configs, not from tables maintained by hand in the code.

## Bring Your Own Model (BYOM)

The `EMBEDDING_MODEL` env var accepts any Hugging Face model id supported by transformers.js, any Ollama model, or the model served by an OpenAI-compatible server. Set `EMBEDDING_PROVIDER` to `transformers` (default), `ollama` or `openai-compatible` depending on the model's available route.

```json
{
  "env": {
    "VAULT_PATH": "/path/to/vault",
    "EMBEDDING_MODEL": "Alibaba-NLP/gte-modernbert-base"
  }
}
```

### BYOM Ollama auto-pull (allowlist + opt-in)

For `EMBEDDING_PROVIDER=ollama`, auto-pull behavior depends on whether the model is in Ollama's official `library` namespace:

| `EMBEDDING_MODEL` shape | Auto-pulls on first boot? | Why |
|---|---|---|
| `nomic-embed-text` (no `/`) | ✅ Yes | Official `library` namespace (allowlisted) |
| `library/llama3:8b` (explicit `library/` prefix) | ✅ Yes | Official namespace (allowlisted) |
| `qwen3-embedding:0.6b` (no `/`) | ✅ Yes | Official namespace (allowlisted) |
| `user/custom-fork` (third-party namespace) | ❌ No | Requires `OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL=1` opt-in |
| `myregistry.com/team/model:tag` (third-party) | ❌ No | Same — requires opt-in |
| Any model with `EMBEDDING_PRESET` set | ✅ Yes | Preset path uses default-ON auto-pull |

The allowlist exists because Ollama has no built-in trust gate ([ollama/ollama#11941](https://github.com/ollama/ollama/issues/11941) tracks the proposed "Secure Mode"; CVE-2024-37032 was a real path-traversal exploit via crafted manifests). For BYOM models outside the official namespace, three escape hatches:

1. **Pull manually**: `ollama pull user/custom-fork`
2. **Opt in to auto-pull**: set `OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL=1`
3. **Use a preset instead**: `EMBEDDING_PRESET=multilingual-ollama` (or `multilingual-openai` for the llama.cpp route)

The master kill-switch `OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL=0` overrides everything and disables auto-pull entirely (including preset paths). See [Troubleshooting → Ollama BYOM model not pulling](troubleshooting.md#ollama-byom-model-not-pulling-custom-embedding_model) for the actionable error format.

**Pre-flight a model before committing:**

```bash
npx obsidian-brain models check Alibaba-NLP/gte-modernbert-base
```

`models check` goes directly to the live HuggingFace API (skipping the cache + seed chain — always fresh) (~2s, no model download). Reports dim, max tokens, query / document prefix, prefix source, base model, and ONNX size. Add `--load` to also download + load the ONNX weights for end-to-end validation (~30s).

**Other `models` subcommands** (full reference in [CLI](cli.md)):

| Command | What it does |
|---|---|
| `models list [--all] [--filter <q>]` | Lists the <!-- GENERATED:preset-count -->7<!-- /GENERATED:preset-count --> presets by default. `--all` surfaces every entry in the bundled seed (several hundred models). `--filter` narrows by id substring. Zero network calls. |
| `models recommend` | Scans your vault and recommends `english` or a multilingual preset based on whether your notes look English (non-Latin scripts and non-English Latin-script prose both count) |
| `models prefetch [preset]` | Downloads ONNX weights for a preset's model so first `index` doesn't pay download cost |
| `models check <id>` | Fetches HF metadata directly (~2s). Skips the cache/seed chain — always live HF. Add `--load` to also download + load. |
| `models add <id>` | Register a new model not in the seed (writes to `~/.config/obsidian-brain/model-overrides.json`). Refuses if id already in seed or overrides |
| `models override <id>` | Patch fields on an existing model id (writes to overrides file). Survives `npm update`. `--list` dumps every override; `--remove [--field name]` clears |
| `models fetch-seed` | Download latest seed from `main` branch on GitHub. Bypasses npm-release wait. Schema-version-aware; won't install a seed older than the bundled one |
| `models refresh-cache [--model <id>]` | Invalidate cached metadata. Cheap (~0 HF calls for seeded models). Does NOT require `VAULT_PATH` |

**`EmbedderLoadError` kinds:**

| Kind | Cause | Fix |
|---|---|---|
| `not-found` | Model id doesn't exist on HF Hub | Check the model id — look under `Xenova/` for ONNX ports |
| `no-onnx` | Repo exists but has no ONNX weights | Use a Xenova port, or use Ollama for the model |
| `offline` | Network unavailable at load time | Ensure HF Hub is reachable, or pre-fetch with `models prefetch` |

### BYOM model catalogue

Models documented here are not built-in presets but can be used today (or in the near future) via BYOM configuration.

| Model | License | Route | MTEB eng | MTEB multi | Status |
|---|---|---|---|---|---|
| `jinaai/jina-embeddings-v5-text-nano` | CC-BY-NC-4.0 | — | 0.6286 | — | Future — no ONNX in official repo (GGUF only); Ollama support pending ([#14641](https://github.com/ollama/ollama/issues/14641)) |
| `intfloat/multilingual-e5-large-instruct` | MIT | Ollama (community) | — | 0.7781 | **Usable today** via Ollama |
| `Alibaba-NLP/gte-modernbert-base` | Apache-2.0 | transformers.js | 0.6421 | — | **Usable today**; planned to become `english-longctx` preset in a future release |
| `onnx-community/embeddinggemma-300m-ONNX` | Gemma Terms | transformers.js / Ollama | 0.6524 | — | **Usable today**; preset candidate |
| `onnx-community/mdbr-leaf-mt-ONNX` | Apache-2.0 | transformers.js | — | — | **Usable today**; best sub-30M on MTEB; preset upgrade candidate |

#### intfloat/multilingual-e5-large-instruct — exact recipe

Highest MTEB multilingual score (0.7781) in the catalogue. MIT licensed. No transformers.js ONNX port, but a community Ollama model works:

```bash
ollama pull qllama/multilingual-e5-large-instruct
```

Then configure obsidian-brain:

```json
{
  "env": {
    "VAULT_PATH": "/absolute/path/to/your/vault",
    "EMBEDDING_PROVIDER": "ollama",
    "EMBEDDING_MODEL": "qllama/multilingual-e5-large-instruct"
  }
}
```

#### jinaai/jina-embeddings-v5-text-nano — status

CC-BY-NC-4.0, 212M parameters, 8192-token context, MTEB eng 0.6286 (+6.9pp over `bge-base`). The official HF repo contains only GGUF weights — no ONNX — so it cannot be loaded via transformers.js. Ollama support is tracked at [ollama#14641](https://github.com/ollama/ollama/issues/14641). Not usable via the transformers.js or Ollama providers, but the GGUF weights can be served by `llama-server` and used through the [OpenAI-compatible provider](embeddings.md#alternative-provider-llamacpp-and-other-openai-compatible-servers) — check its licence (non-commercial) before using it.

#### Alibaba-NLP/gte-modernbert-base — BYOM recipe

Apache-2.0, 149M parameters, 8192-token context, MTEB eng 0.6421 (+8.3pp over `bge-base`). ONNX weights are in the official repo; ModernBERT architecture is supported in transformers.js v3.7.0+.

```json
{
  "env": {
    "VAULT_PATH": "/absolute/path/to/your/vault",
    "EMBEDDING_MODEL": "Alibaba-NLP/gte-modernbert-base"
  }
}
```

This model is planned to become the `english-longctx` first-class preset in a future release.

#### onnx-community/embeddinggemma-300m-ONNX — BYOM recipe

Gemma Terms (permissive for embeddings), 308M parameters, MTEB eng 0.6524 (+9.3pp over `bge-base`, highest English score in this catalogue). ONNX weights available (fp32/q8/q4).

```json
{
  "env": {
    "VAULT_PATH": "/absolute/path/to/your/vault",
    "EMBEDDING_MODEL": "onnx-community/embeddinggemma-300m-ONNX"
  }
}
```

This model is planned to become a first-class preset in a future release.

#### onnx-community/mdbr-leaf-mt-ONNX — BYOM recipe

Apache-2.0, 23M parameters — the best sub-30M model on MTEB. ONNX weights available (fp32/q8/q4).

```json
{
  "env": {
    "VAULT_PATH": "/absolute/path/to/your/vault",
    "EMBEDDING_MODEL": "onnx-community/mdbr-leaf-mt-ONNX"
  }
}
```

Preset upgrade candidate for a future release.

## multilingual-quality and long notes

Older docs warned that `multilingual-quality` (`Xenova/multilingual-e5-base`) failed on notes longer than about 400 words with a `"Missing the following inputs: token_type_ids"` error ([transformers.js#267](https://github.com/huggingface/transformers.js/issues/267)). That bug was fixed upstream by [transformers.js PR #403](https://github.com/huggingface/transformers.js/pull/403), released in transformers.js 2.9.0, and obsidian-brain ships a much newer transformers.js. Long multilingual notes embed normally: Croatian, German, Japanese, Russian and Arabic notes of about 1,000 and about 5,000 tokens all produce valid vectors and rank correctly in search. The model reads at most 512 tokens at a time, so long notes are split into chunks first (see [Long-note handling](#long-note-handling) below).

**Which multilingual preset to pick:**

- `multilingual-quality` is the best multilingual option that needs nothing extra installed. It's a one-time ~280 MB download (about twice the size of `multilingual`) and retrieves better than `multilingual`.
- `multilingual-ollama` and `multilingual-openai` (`Qwen3-Embedding-0.6B`) score higher on MTEB multilingual (64.3 vs 59.0) and read up to 32 768 tokens at a time, but they need a separate server: Ollama for `multilingual-ollama`, or llama.cpp, LM Studio, vLLM or another OpenAI-compatible server for `multilingual-openai`.
- `multilingual` (`Xenova/multilingual-e5-small`, ~135 MB) is the smallest option if disk space or download size matters most.

```json
{
  "env": {
    "VAULT_PATH": "/absolute/path/to/your/vault",
    "EMBEDDING_PRESET": "multilingual-quality"
  }
}
```

## Long-note handling

obsidian-brain splits notes at markdown headings (H1–H4) and further splits oversized sections on paragraph and sentence boundaries, keeping code fences and `$$…$$` LaTeX blocks whole where they fit. Notes of any length are handled correctly — you do not need to keep notes short for semantic search to work. A short leftover piece of a split section (typically its last paragraph or sentence) is merged into its neighbour rather than dropped, so no text is left out.

**Token budget** — the chunker first aims for 90% of the model's input limit, estimated from the character count. The limit is read from the tokenizer config (`model_max_length`), from `/api/show` for Ollama, from `/props` for llama.cpp, or from the bundled seed. Models that accept more than 1,024 tokens (for example `qwen3-embedding` or `nomic-embed-text`) are chunked as if their limit were 512 tokens, because retrieval works best with chunks of a few hundred tokens. With the default transformers.js models, a second pass then counts each chunk's exact model input with the model's own tokenizer and splits only the chunks that are still over the limit, into pieces that aim for 95% of it. [Chunk size and the model's limit](embeddings.md#chunk-size-and-the-models-limit) has the details.

**Heading prefix** — each chunk is embedded with its own section heading prepended (the nearest heading above it, not the full heading path), so a chunk from deep inside a long note still carries its topic.

**Override the budget** — if you need a smaller or larger chunk window (e.g. for a model with a stale tokenizer config), set:

```json
{ "env": { "OBSIDIAN_BRAIN_MAX_CHUNK_TOKENS": "512" } }
```

When set, this value replaces the discovered limit entirely, including the 512-token cap for long-context models.

## When your embedder is full

Ollama and OpenAI-compatible servers reject an input that's too long with an error instead of truncating it. The indexer handles this per chunk:

- **Split and retry** — a chunk the server rejects as too long is split in two at the most natural boundary (paragraph, line, sentence, space) and each half retried, up to six times. Only a piece that still doesn't fit is skipped and recorded with reason `too-long-unsplittable`; it isn't retried on every pass.
- **The chunk size never shrinks** — one failing chunk doesn't lower the chunk size for the rest of the vault.
- **`failed_chunks` table** — every skipped chunk is recorded with its chunk id, note path, reason and error message. The table persists across restarts.
- **Visible via `index_status`** — the `index_status` MCP tool reports `chunksSkippedInLastRun` and the most recent `failedChunks`, so you can see how many chunks were skipped and from which notes.

If `chunksSkippedInLastRun` is non-zero, look at the notes in `failedChunks`. Skips with reason `too-long-unsplittable` are rare; `embed-error` means the embedder failed for some other reason. See [Chunk size and the model's limit](embeddings.md#chunk-size-and-the-models-limit) for how splitting works, including the Hugging Face TEI flag needed for oversized chunks to be split at all.

## License catalogue

Quick reference for every model licensed in this document. obsidian-brain ships only model id strings, not weights — license obligations attach to the user who downloads from HF or Ollama.

| License | Models | Interpretation |
|---|---|---|
| MIT | `Xenova/bge-small-en-v1.5`, `Xenova/bge-base-en-v1.5`, `Xenova/multilingual-e5-small`, `Xenova/multilingual-e5-base`, `bge-m3`, `intfloat/multilingual-e5-large-instruct` | Permissive. Commercial use, modification, and distribution allowed with attribution. No copyleft. |
| Apache-2.0 | `Alibaba-NLP/gte-modernbert-base`, `MongoDB/mdbr-leaf-ir`, `MongoDB/mdbr-leaf-mt`, `onnx-community/mdbr-leaf-mt-ONNX`, `Qwen/Qwen3-Embedding-0.6B`, `qwen3-embedding:0.6b` | Permissive. Commercial use allowed. Patent grant included. Attribution required in distributed copies. |
| CC-BY-NC-4.0 | `jinaai/jina-embeddings-v5-text-nano` | Non-commercial only without a separate commercial licence from Jina AI. obsidian-brain does not redistribute weights; the user accepts this licence when downloading from HF. |
| Gemma Terms | `onnx-community/embeddinggemma-300m-ONNX` | Google's Gemma licence. Permissive for most uses including personal and commercial embedding workloads; redistribution of model weights requires attribution and compliance with Gemma's acceptable use policy. |
