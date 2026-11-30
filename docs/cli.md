# CLI reference

The `obsidian-brain` binary is the same Node entry-point that MCP clients spawn — when you run it from a shell, it exposes a few subcommands for inspecting and managing the local install. None of them require an MCP client to be running.

```text
obsidian-brain [options] [command]
```

| Top-level option | Description |
|---|---|
| `-v, --version` | Print the installed version (read from `package.json` at runtime, never drifts) |
| `-h, --help` | Display help for command |

## Commands

### `obsidian-brain server`

Start the stdio MCP server. This is what Claude Desktop / Claude Code / Jan / etc. spawn behind the scenes — you rarely run it by hand. No flags; configuration is via env vars (see [Configuration](configuration.md)).

```bash
obsidian-brain server
```

Common env-var combinations:

| Setup | Env vars |
|---|---|
| Default (transformers.js, English) | (no setup — `english` preset auto-selected) |
| Multilingual (transformers.js) | `EMBEDDING_PRESET=multilingual` |
| Ollama with curated preset | `EMBEDDING_PRESET=multilingual-ollama` |
| Ollama BYOM (any model) | `EMBEDDING_PROVIDER=ollama EMBEDDING_MODEL=nomic-embed-text` |
| Ollama at non-default address | `EMBEDDING_PROVIDER=ollama OLLAMA_BASE_URL=http://other-host:11434` |
| BYOM transformers.js model | `EMBEDDING_MODEL=intfloat/e5-mistral-7b-instruct` |
| llama.cpp / LM Studio / vLLM / TEI with curated preset | `EMBEDDING_PRESET=multilingual-openai EMBEDDING_BASE_URL=http://localhost:8080` |
| OpenAI-compatible server, any model | `EMBEDDING_PROVIDER=llamacpp EMBEDDING_MODEL=Qwen/Qwen3-Embedding-0.6B EMBEDDING_BASE_URL=http://localhost:8080` |

There are three independent ways to use Ollama: (1) the `multilingual-ollama` preset (curated `qwen3-embedding:0.6b` default), (2) explicit `EMBEDDING_PROVIDER=ollama` (works with any `EMBEDDING_MODEL` Ollama serves), or (3) `EMBEDDING_PROVIDER=ollama` paired with a preset to override the preset's declared provider. Asymmetric Ollama models (nomic / qwen / mxbai families) get correct query/document prefixes injected automatically — see [Embedding model](embeddings.md) for the full list.

### `obsidian-brain index [options]`

Scan the vault and update the knowledge-graph index incrementally. Reads `VAULT_PATH` from env. Honors the same model / preset config as `server`.

| Flag | Description |
|---|---|
| `-r, --resolution <n>` | Louvain resolution. Passing this forces a community-cache refresh even if no files changed |
| `--drop` | Drop all embeddings + sync state before indexing. Mostly an escape hatch — the bootstrap auto-detects `EMBEDDING_MODEL` / `EMBEDDING_PROVIDER` changes and wipes embedding state on its own |
| `--check-repairs` | Report what the one-time index repair would change — notes to re-chunk (cut-off, skipped or oversized chunks, or a dropped closing paragraph), vectors to normalise — and roughly how many embeddings that needs. Repairs and re-indexes nothing. Run it with the same model settings as your MCP client — it refuses if they differ from the index's |
| `--run-repairs` | Run the index repair again even if it already ran, then index |

```bash
obsidian-brain index
obsidian-brain index --check-repairs
```

The index repair runs once by itself — in the background on the server's first start after an upgrade, or at the start of `obsidian-brain index`. It only changes the index, never your notes; it backs the index up first, and re-embeds only the new pieces of notes it re-chunks. See [After upgrading, some notes are re-embedded](troubleshooting.md#after-upgrading-some-notes-are-re-embedded-index-repair). `--check-repairs` prints JSON like:

```json
{
  "normalizeVectors": false,
  "noteVectorsToRebuild": 1840,
  "lineNumbersToCorrect": 1525,
  "notesToReparse": 37,
  "reasons": { "cutOffChunks": 52, "skippedTooLong": 0, "longContextChunks": 0, "droppedShortPieces": 4 },
  "chunksInFlaggedNotes": 214,
  "estimatedEmbeddings": 108,
  "alreadyDone": false
}
```

### `obsidian-brain watch [options]`

Long-running process: keep the index live by reindexing on vault changes. Useful when running the watcher independently from an MCP client (e.g., via launchd / systemd — see [Scheduled indexing (macOS)](launchd.md) / [(Linux)](systemd.md)).

| Flag | Default | Description |
|---|---|---|
| `--debounce <ms>` | `3000` | Per-file reindex debounce |
| `--community-debounce <ms>` | `60000` | Graph-wide community detection debounce |

### `obsidian-brain search [options] <query>`

Run a single search against the indexed vault and print results to stdout as JSON. Supports the same three modes the MCP `search` tool exposes.

| Flag | Default | Description |
|---|---|---|
| `-l, --limit <n>` | `10` | Maximum results |
| `-m, --mode <mode>` | `hybrid` | `hybrid` (RRF-fused, the production default) \| `semantic` \| `fulltext` |

```bash
obsidian-brain search "semantic search architecture" --mode hybrid --limit 5
```

### `obsidian-brain health [options]`

Lint the vault and print the report to stdout as JSON. Runs the same checks as the MCP [`vault_health`](tools.md#vault_health) tool — broken wiki-links (missing notes and missing attachment files), links to missing headings / block ids, orphan notes, missing frontmatter, near-empty notes, duplicate basenames, and index drift — computed from the existing index plus file mtimes. Reads `VAULT_PATH` (and `DATA_DIR`) from env. Doesn't load the embedding model, so it returns in well under a second on most vaults; it reads whatever the last `index` / `server` / `watch` run left in the index, so run `obsidian-brain index` first if the index might be stale (stale or missing entries show up as `index_drift` findings).

| Flag | Default | Description |
|---|---|---|
| `-c, --checks <list>` | all | Comma-separated subset of `broken_links`, `broken_anchors`, `orphans`, `missing_frontmatter`, `empty_notes`, `duplicate_names`, `index_drift` |
| `-s, --scope <folder>` | whole vault | Only report notes under this vault-relative folder |
| `-l, --limit <n>` | `50` | Max findings listed per check. `counts` and `bySeverity` always cover every finding |
| `--min-body-chars <n>` | `50` | `empty_notes` threshold — notes whose body (frontmatter excluded, whitespace trimmed) is shorter than this are reported |

Exit codes, so the command works as a CI step or git hook:

| Code | Meaning |
|---|---|
| `0` | No error-severity findings (warn / info findings may still be present) |
| `1` | At least one error-severity finding — currently `index_drift` → `missing_on_disk` (an indexed note whose file is gone) |
| `2` | Bad arguments (unknown check, non-integer `--limit`) or missing configuration such as `VAULT_PATH` |
| `3` | Unexpected internal error (e.g. an unreadable index or vault). The error is printed to stderr and no JSON is written |

```bash
obsidian-brain health --checks broken_links,orphans --scope Projects --limit 20
obsidian-brain health | jq '.counts'
```

## `obsidian-brain models` — model inspection + management

A subcommand group covering everything related to the embedding model — listing presets, inspecting metadata, prefetching weights, managing the metadata cache.

### `models list [--all] [--filter <substr>]`

By default, prints the <!-- GENERATED:preset-count -->7<!-- /GENERATED:preset-count --> built-in presets. Pass `--all` to surface every entry in the bundled MTEB-derived seed (several hundred dense, text-only, open-weights embedding models catalogued by MTEB). `--filter` narrows by case-insensitive substring on model id.

```bash
# Default — the built-in presets
obsidian-brain models list

# Every model in the bundled seed
obsidian-brain models list --all

# Find every E5 variant
obsidian-brain models list --all --filter e5

# Find every MongoDB model
obsidian-brain models list --all --filter mongodb
```

Output JSON shape (per entry):

```json
{
  "preset": "english-fast",
  "model": "MongoDB/mdbr-leaf-ir",
  "provider": "transformers",
  "maxTokens": 512,
  "symmetric": false
}
```

Models in the seed but not aliased to a preset have `"preset": null`.

### `models recommend`

Language heuristic you run on demand. It is not applied automatically at startup: with no `EMBEDDING_PRESET` / `EMBEDDING_MODEL` set the server always uses the `english` preset, so set `EMBEDDING_PRESET` to whatever this recommends. Reads the vault from `VAULT_PATH` (or `KG_VAULT_PATH`) and samples up to 300 notes (evenly spread, respecting `.obsidianbrainignore` / `OBSIDIAN_BRAIN_IGNORE`), ignoring frontmatter, code, links and URLs. A note counts as non-English if at least 20% of its letters are in a non-Latin script (CJK, Hangul, Cyrillic, Greek, Arabic, …), or if it is Latin-script prose whose common function words are mostly not English (Croatian, French, German, Spanish, …). Very short notes are left out of the count. If at least 20% of the remaining notes are non-English → recommends `multilingual-ollama` when Ollama is running with qwen3-embedding or bge-m3 already pulled, otherwise `multilingual-quality` (a ~280 MB download, bigger than `multilingual`'s ~135 MB but better at retrieval). Otherwise → `english`. Skipped entirely if `EMBEDDING_MODEL` / `EMBEDDING_PRESET` is already set.

```bash
VAULT_PATH=/path/to/vault obsidian-brain models recommend
```

### `models prefetch [preset]`

Pre-download a preset's model into the transformers.js model cache so the first `index` / `server` run doesn't pay the download cost mid-flight. Defaults to the `english` preset; the old names `fastest` and `balanced` still work.

```bash
obsidian-brain models prefetch english-fast
```

Only takes preset names. For arbitrary HF ids, use `models check <id> --load`. The Ollama and OpenAI-compatible presets (`multilingual-ollama`, `multilingual-openai`) have nothing to download here — the command exits with what to run instead (e.g. `ollama pull qwen3-embedding:0.6b`).

### `models check <id> [--timeout <ms>] [--load]`

Fetch metadata for any HuggingFace model id from the live HF API — does NOT consult the bundled seed. Default path is metadata-only (~1s round-trip): returns dim, max-tokens, query / document prefixes, prefix source, model-type, base-model, ONNX size, etc. Add `--load` to also download + load via transformers.js (~30s) for end-to-end validation.

| Flag | Default | Description |
|---|---|---|
| `--timeout <ms>` | `10000` | HTTP timeout for HF API calls |
| `--load` | `false` | Also download + load the model (slow) |

```bash
obsidian-brain models check intfloat/multilingual-e5-large
obsidian-brain models check intfloat/multilingual-e5-large --load
```

### `models add <id> --max-tokens N [--query-prefix S] [--document-prefix S]`

Register a model that's NOT in the bundled seed. Peer to `models override` (which patches existing entries); `add` is for "I'm running a model MTEB doesn't track and want it cached locally with proper prefixes". Writes to `~/.config/obsidian-brain/model-overrides.json` — same file `override` writes to.

| Flag | Required | Default | Description |
|---|---|---|---|
| `--max-tokens <n>` | yes | — | Effective max input tokens (positive integer; load-bearing for chunker) |
| `--query-prefix <s>` | no | `""` | Query-side prefix string |
| `--document-prefix <s>` | no | `""` | Document-side prefix string |

**Refuses if the id is already in the seed** — points the user at `models override <id>` instead. **Refuses if the id already has an override** — points at `models override <id> --remove` to clear first. No silent overwrites.

```bash
# Register an obscure HF model with its prefixes
obsidian-brain models add my-org/exotic-embedder \
  --max-tokens 4096 \
  --query-prefix "Query: " \
  --document-prefix "Document: "
```

When all three load-bearing fields are present, the resolver short-circuits the HF lookup entirely for this id — your override IS the metadata. No HF round-trip on first use.

### `models override <id> [flags]` / `models override --list`

User-controlled metadata overrides at `~/.config/obsidian-brain/model-overrides.json`. **Survives `npm update obsidian-brain`** because the file lives outside the package directory. Use it to correct upstream MTEB / HF errors locally without forking the package.

The resolver chain applies overrides as the topmost layer (override → cache → seed → HF → embedder probe → fallback). Any overridden field replaces the resolved value; omitted fields fall through to the next layer. Prefix changes auto-trigger a re-embed via the prefix-strategy hash in `bootstrap.ts`; `maxTokens` changes take effect on the next reindex.

| Flag | Description |
|---|---|
| `--max-tokens <n>` | Override `maxTokens` for this model. Positive integer |
| `--query-prefix <s>` | Override the query-side prefix string |
| `--document-prefix <s>` | Override the document-side prefix string |
| `--remove` | Remove the override for `<id>` (or one of its fields with `--field`) |
| `--field <name>` | With `--remove`: clear only this field (`maxTokens` \| `queryPrefix` \| `documentPrefix`) |
| `--list` | Dump every override on disk and exit (no `<id>` required) |

```bash
# Set an override (corrects MTEB's wrong embed_dim or wrong max-tokens for a model you actually use)
obsidian-brain models override BAAI/bge-small-en-v1.5 --max-tokens 1024 --query-prefix "Custom: "

# List every override
obsidian-brain models override --list

# Remove just one field
obsidian-brain models override BAAI/bge-small-en-v1.5 --remove --field maxTokens

# Remove everything for an id
obsidian-brain models override BAAI/bge-small-en-v1.5 --remove
```

After setting, run `models refresh-cache --model <id>` then restart the server to apply immediately. (Without that, the override takes effect on next boot anyway, but cached rows for that model still hold the old value until the resolver rewrites them.)

The override file is JSON and safe to share via dotfiles — the schema is stable across point releases.

### `models fetch-seed [--url <url>] [--check] [--timeout <ms>]`

Download the latest `data/seed-models.json` from the obsidian-brain `main` branch on GitHub and write it to `~/.config/obsidian-brain/seed-models.json`. The seed-loader uses the fetched copy instead of the bundled npm-tarball copy **whenever it's newer** (each seed records when it was generated), so users get upstream MTEB fixes without waiting for an npm release — and a fetched copy can never roll the model data back. A download older than the bundled seed isn't installed; `--check` reports `olderThanBundled` along with both generation dates.

| Flag | Default | Description |
|---|---|---|
| `--url <url>` | GitHub raw URL on `main` | Override the source URL (forks, self-hosted) |
| `--check` | `false` | Download + validate; do not write to disk |
| `--timeout <ms>` | `30000` | HTTP timeout |

```bash
# Pull the latest seed from upstream main
obsidian-brain models fetch-seed

# Validate without writing
obsidian-brain models fetch-seed --check

# Fork / mirror
obsidian-brain models fetch-seed --url https://raw.githubusercontent.com/your-org/obsidian-brain/main/data/seed-models.json
```

The fetched seed must validate against the current schema (`$schemaVersion: 2`). Unsupported schema → refuse to write, print a clear error. Schema bumps require a package update, intentionally — they signal a runtime change that the user-fetched seed alone can't satisfy.

After fetching, run `models refresh-cache` then restart the server to apply to existing cached rows.

### `models refresh-cache [--model <id>]`

Invalidate the metadata cache so the next server boot re-resolves from the seed → HF chain. Cheap for seeded models (~0 HF calls — the bundled seed repopulates the cache instantly); 1 HF call per non-seeded BYOM id.

The prefix-strategy hash auto-detects any prefix change and triggers a re-embed in bootstrap, so it's safe to run any time you suspect cached metadata is stale. Restart the server after running this.

| Flag | Description |
|---|---|
| `--model <id>` | Only invalidate that one row (default: every entry) |

```bash
# Invalidate every cached entry
obsidian-brain models refresh-cache

# Invalidate just one model
obsidian-brain models refresh-cache --model MongoDB/mdbr-leaf-ir
```

**Caveat** — running it offline on a non-seeded BYOM id caches fallback safe defaults. Fix by running again online.

## How the model metadata is resolved

Every embedding-model query flows through this chain (Layer 3 in the architecture):

0. **User overrides** — `~/.config/obsidian-brain/model-overrides.json` (managed via `models override`). Topmost layer; any field set here replaces whatever the lower layers resolved. Survives `npm update`.
1. **Cache** — per-vault SQLite (`embedder_capability` table). Lives forever; only `models refresh-cache` invalidates.
2. **Seed** — `data/seed-models.json`, with two possible sources:
    - `~/.config/obsidian-brain/seed-models.json` if present and newer than the bundled copy (fetched via `models fetch-seed` — pulls from the `main` branch on GitHub). Survives `npm update`; once an update bundles a newer seed, the bundled one wins.
    - Bundled npm-tarball copy as fallback (regenerated at every release via `scripts/build-seed.py` from MTEB's Python registry; several hundred entries).
3. **HF live fetch** — `getEmbeddingMetadata` in `src/embeddings/hf-metadata/`. Five HF config endpoints in parallel, plus optional Tier 2 (upstream `base_model`) and Tier 3 (README fingerprinting) for prompt resolution.
4. **Embedder probe** — when HF is unreachable but the embedder is loaded, use `embedder.dimensions()` from the loaded ONNX. Assumes 512 max-tokens, symmetric, no prompts.
5. **Safe defaults** — last resort. 512 max-tokens, no prompts. Boot continues; warning to stderr.

`models check <id>` skips this chain entirely and goes straight to step 3 (always live HF). `models refresh-cache` clears step 1. `models override` writes to step 0. `models fetch-seed` writes to the user copy of step 2. Other commands respect the full chain.

## Files written outside the package

Two files live in `~/.config/obsidian-brain/` (or `$XDG_CONFIG_HOME/obsidian-brain/`, or `$OBSIDIAN_BRAIN_CONFIG_DIR`, or `%APPDATA%/obsidian-brain/` on Windows). Both are intentionally outside the npm package directory so they survive `npm update obsidian-brain`:

| File | Managed by | Resolution priority | Purpose |
|---|---|---|---|
| `model-overrides.json` | `models override` | Highest (Layer 0) | Per-user fixes for upstream errors. Hand-shareable via dotfiles |
| `seed-models.json` | `models fetch-seed` | Above the bundled copy, while it's the newer of the two | User-fetched fresher seed without waiting for an npm release |
