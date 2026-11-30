---
title: Architecture
description: Why obsidian-brain is stdio-only, SQLite-backed, chunk-level — and how all the pieces fit together.
---

# obsidian-brain architecture

This document explains *why* obsidian-brain is built the way it is. The [Quick start](getting-started.md) and [Tool reference](tools.md) cover *what* it does; this covers the decisions behind the structure, what each one trades away, and when you might want to revisit it.

It describes the code as it is today. Planned changes — new tables, tools and providers — live in the [Roadmap](roadmap.md) until they ship.

## Module layout at a glance

```mermaid
flowchart LR
    CLI["cli/<br/>(user entry)"] --> Server["server.ts"]
    CLI --> Pipeline["pipeline/"]
    Server --> Tools["tools/<br/>(one file per tool)"]
    Tools --> Pipeline
    Tools --> Search["search/"]
    Tools --> Graph["graph/"]
    Tools --> Vault["vault/"]
    Tools --> Resolve["resolve/"]
    Pipeline --> Vault
    Pipeline --> Embedder["embeddings/"]
    Pipeline --> Graph
    Search --> Embedder
    Pipeline --> Store[("store/<br/>SQLite")]
    Search --> Store
    Graph --> Store
    Vault --> Store
    Resolve --> Store
```

One-way-ish deps: everything flows toward `store/`. Most tools go through `search/` / `graph/` / `vault/` / `resolve/`, which own the query shapes; the maintenance and listing tools (`index_status`, `reindex`, `vault_health`, `list_notes` and a few others) call `store/`'s exported functions directly.

## How indexing actually runs

```mermaid
flowchart LR
    Scan["Scan vault<br/>for .md files"] --> Diff{"mtime<br/>changed?"}
    Diff -->|"yes or new"| Parse["Parse frontmatter<br/>+ wiki-links"]
    Diff -->|"no"| Skip[Skip]
    Diff -->|"deleted"| Remove["deleteNode()"]
    Parse --> Chunk["Chunk<br/>(heading-aware,<br/>code/LaTeX preserved)"]
    Chunk --> Embed["Embed per chunk<br/>(SHA-256 content-hash dedup)"]
    Embed --> Store[("SQLite<br/>nodes · edges · chunks<br/>FTS5 · chunks_vec")]
    Remove --> Store
    Skip --> Done
    Store --> Done
    Done["All files handled"] --> Comm["Re-detect<br/>communities (Louvain)"]
    Comm --> Stats["Return IndexStats"]
```

Incremental by default — only files whose `mtime` has changed go through parse + embed. A note missing from a pass's file list is removed from the index only if its file is really gone or now excluded: the list is taken when the pass starts, and a note created or moved since then must survive until the next pass picks it up. That's why a re-index of a 10k-note vault with nothing changed costs roughly one `stat()` per file.

## Why stdio, not HTTP

The single most consequential decision. `startServer()` in `src/server.ts` instantiates a `StdioServerTransport` and nothing else — there is no HTTP listener, no SSE endpoint, no port binding anywhere in the codebase.

Arguments for stdio:

- **No network listener, no network failure modes.** No firewall prompt, no port conflict with whatever else you're running, no auth scheme to implement (and get wrong). The only ambient authority is "whoever can exec our binary."
- **Process lifetime tracks the client.** The MCP host (Claude Desktop, Claude Code, Jan, etc.) spawns the server as a child. When the client exits, the server exits. There is no "I closed Obsidian but the server is still holding a port" failure class, and no orphaned daemons to reap.
- **Immune to a whole class of MCP transport bugs.** The most topical example is [modelcontextprotocol/rust-sdk#468](https://github.com/modelcontextprotocol/rust-sdk/issues/468): rmcp's Streamable-HTTP client mis-parses SSE frames emitted by TypeScript-SDK servers, so the first request works and every subsequent request fails with "Transport closed." It's why Obsidian MCP servers that run inside an Obsidian plugin over HTTP break when paired with Jan. See [Appendix: the rmcp / SSE bug](#appendix-the-rmcp-sse-bug-in-detail) below.

Tradeoff given up: you cannot run obsidian-brain on a remote host and connect to it over LAN. If you need that topology, wrap the stdio server in `mcp-proxy` or similar — the vault is local anyway, and the desktop MCP client is almost always on the same box, so this rarely bites in practice.

## Why SQLite with FTS5 + sqlite-vec

The index is a single `better-sqlite3` file that holds everything: graph nodes, edges, communities, full-text index, vector embeddings, and per-file sync state. No separate vector DB (LanceDB, Chroma, Qdrant), no separate search daemon (Meilisearch, Tantivy).

Reference points in the code:

- Schema: `src/store/db.ts` — `nodes`, `edges`, `communities`, `sync`, `chunks`, `index_metadata`, plus `embedder_capability` (per-model adaptive capacity + metadata cache) and `failed_chunks` (fault-tolerant skip log); the FTS5 virtual table `nodes_fts` (tokenizer `porter unicode61`); and two sqlite-vec virtual tables: `nodes_vec` (each note's overall vector: the length-weighted mean of its chunk vectors) and `chunks_vec` (per-chunk vectors, the main retrieval target). The vec0 dim is reconciled against the embedder at runtime and `index_metadata` records the active embedding model/dim/provider so a mismatch on reboot triggers an auto-reindex (`src/pipeline/bootstrap.ts`). Auto-reindex also fires on schema-version bumps, prefix-strategy changes, and provider switches; every model or provider switch also wipes `embedder_capability` and `failed_chunks` so stale capacity / metadata can't poison the next pass. `embedder_capability` caches per-model `(advertised_max_tokens, discovered_max_tokens, method, dim, query_prefix, document_prefix, prefix_source, base_model, size_bytes, fetched_at)` keyed on `(embedder_id, model_hash)` so the chunker picks a safe token budget AND the embedder applies the correct query/document prefix without re-probing on every boot; the cache lives forever once written (HF model configs are immutable for a given revision), users invalidate explicitly via `obsidian-brain models refresh-cache`. `fetched_at` is informational — surfaced via `index_status` and used by `clearMetadataCache` as the "is this row populated?" sentinel. `failed_chunks` records `(chunk_id, note_id, reason, error_message, failed_at)` for any chunk the fault-tolerant loop skipped (surfaced via the `index_status` tool); reasons include `too-long-unsplittable` (still too long after six rounds of splitting — not retried while the note is unchanged), `embed-error`, and `no-embeddable-content`; `too-long`, `note-too-long` and `note-embed-error` rows written by older versions are cleared by the one-time index repair (empty / frontmatter-only / sub-`minChunkChars` notes recorded once, never retried). `deleteNode` cascades to the `communities` table via `pruneNodeFromCommunities` (`src/store/communities.ts`); that prune also regenerates each affected cluster's `summary` string via `buildSummary` so `nodeIds` and `summary` stay consistent.
- Chunking: `src/embeddings/chunker.ts` — heading-aware recursive chunker, preserves code fences + `$$…$$` LaTeX via U+E000/U+E001 sentinel masking, dedups unchanged chunks across reindexes via SHA-256 content-hash so edits to a single section skip re-embedding the rest — matched by text across the whole note, so a chunk that shifted position (because another one split) keeps its vector. Chunks are sized at 2.5 characters per token (capped at 512 tokens' worth for models whose window exceeds 1,024), then, with an in-process tokenizer, measured exactly (`Embedder.countTokens()`: prefix, heading and special tokens included) and split if they exceed the model's limit (`fitChunks` / `splitInTwo`). Remote servers error on oversized input instead, and the indexer splits and retries up to six levels deep. A chunk counts as unchanged only if its vector is stored (or it's recorded as too long for the model), so a chunk whose embed failed — say, while the embedding server was down — is retried on the next pass. All of a note's writes happen in one transaction, after its embeddings are computed.
- Vector kNN: `src/store/embeddings.ts` + `src/store/chunks.ts` — `embedding MATCH ? AND k = ?` against `vec0`; chunk-level results group by `node_id` with max-score-per-note unless `unique: 'chunks'` is requested.
- Full-text: `src/store/fulltext.ts` — FTS5 `MATCH` with `ORDER BY bm25(nodes_fts, 5.0, 1.0)` (5× title weight vs body) and `snippet()` for excerpts.
- Hybrid fusion: `src/search/unified.ts` `hybrid()` — runs `semantic()` and `fulltext()` in parallel and fuses via Reciprocal Rank Fusion (RRF, k=60). This is the default `search` mode.
- Sync state: `src/store/sync.ts` — tracks `(path, mtime, indexed_at)` for incremental re-index.

Why one file for all of it:

- **One data dir, one backup, one invariant.** If you `cp` the SQLite file, you've copied the entire index atomically. If you delete `DATA_DIR`, everything resets cleanly. There is no "the vector DB is ahead of the graph DB" drift to reason about.
- **Vault-relative path is the universal join key.** Every row everywhere uses the relative path (e.g. `Areas/Ideas/thought.md`) as its ID. Nodes, edges, embeddings, and sync all join on it. See `src/store/nodes.ts`, `src/store/edges.ts`, `src/store/embeddings.ts`.
- **better-sqlite3 is synchronous and fast.** For a single-vault, single-user workload there is no concurrent writer, so we skip connection pooling and async ceremony entirely. `openDb()` in `src/store/db.ts` sets `journal_mode = WAL` for safe reads during writes and that is the whole concurrency story.

**Stub-lifecycle helpers.** `src/store/nodes.ts` ships `pruneOrphanStubs`, `pruneAllOrphanStubs`, and `migrateStubToReal`. `move_note` and `delete_note` call these to clean up zero-inbound stubs left behind when a note is renamed or deleted; `create_note` repoints inbound edges from a matching stub to the new real note. `IndexPipeline` (`src/pipeline/indexer/`) runs `resolveForwardStubs` + `pruneAllOrphanStubs` at the end of every `index()` call as a backstop.

**FTS5 hyphen-safe queries.** `src/store/fts5-escape.ts` phrase-quotes user queries containing characters FTS5 treats as operators (`-`, `:`, `(`, `)`, `*`, etc.) so queries like `foo-bar-baz` don't crash. Pure-alphanumeric queries pass through unchanged, preserving `AND` / `OR` / `NEAR` for power users.

Tradeoff: sqlite-vec does a full scan for kNN. This is fine at the vault sizes we target (50k notes: subsecond on commodity hardware). Past roughly 500k notes you'd want an ANN index and this decision would need re-evaluation.

## Database schema reference

Two SQLite tables that don't have a single owning module ship with their definitions in `src/store/db.ts` and are surfaced here for reference when debugging cache-state issues (e.g. "why does my preset use the wrong dim?", "why isn't the prefix-strategy hash flipping when I'd expect it to?"). The full set of tables is <!-- GENERATED:schema-tables -->`nodes`, `edges`, `communities`, `sync`, `index_metadata`, `chunks`, `nodes_fts`, `nodes_vec`, `chunks_vec`, `embedder_capability`, `failed_chunks`<!-- /GENERATED:schema-tables -->. For the ones not described here, read the source — they're tightly coupled to their consumers in `src/store/`.

### `index_metadata`

Key/value store for migration-driving identity values: `embedding_model`, `embedding_dim`, `embedder_provider`, `embedder_identity`, `schema_version`, `prefix_strategy_version`. Bootstrap (`src/pipeline/bootstrap.ts`) reads/writes these on every boot and decides whether the persistent state is compatible with the live embedder. Mismatch on any of them triggers an auto-reindex.

```sql
CREATE TABLE IF NOT EXISTS index_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

When users report "why is it re-embedding everything?", the answer is in this table: SELECT one of the keys, compare against `embedder.modelIdentifier()` / `embedder.dimensions()` / `embedder.identityHash()`, find the mismatch.

### `embedder_capability`

Per-model metadata cache. Permanent (no TTL); users invalidate explicitly via `obsidian-brain models refresh-cache`. Populated by the resolver chain (`src/embeddings/metadata-resolver.ts`): cache → bundled seed (`data/seed-models.json`) → HF live fetch → embedder probe → safe defaults.

```sql
CREATE TABLE IF NOT EXISTS embedder_capability (
  embedder_id            TEXT NOT NULL,
  model_hash             TEXT NOT NULL,
  advertised_max_tokens  INTEGER,
  discovered_max_tokens  INTEGER,
  discovered_at          INTEGER,
  method                 TEXT,
  dim                    INTEGER,
  query_prefix           TEXT,
  document_prefix        TEXT,
  prefix_source          TEXT,
  base_model             TEXT,
  size_bytes             INTEGER,
  fetched_at             INTEGER,
  PRIMARY KEY (embedder_id, model_hash)
);
```

- `(embedder_id, model_hash)` — composite primary key. `embedder_id` is the full model identifier (e.g. `Xenova/bge-small-en-v1.5`, `ollama:qwen3-embedding:0.6b`); `model_hash` is a sha256-truncated digest used for migration safety.
- `advertised_max_tokens` — value the model's `tokenizer_config.json` declares (or `/api/show.context_length` for Ollama).
- `discovered_max_tokens` — equals `advertised_max_tokens`; nothing lowers it any more (a chunk that's too long is split and retried instead). Older versions lowered it after a "too long" failure, so it's reset to `advertised_max_tokens` at the start of every full reindex.
- `method` — provenance of the discovered value (`tokenizer_config`, `api_show`, `probe`, `manual`, `fallback`, or `metadata-cache` for a row first written by the metadata resolver).
- `dim` — output vector dimensionality. For transformers.js this is read from the loaded ONNX synchronously; for Ollama it's read from `/api/show.embedding_length`.
- `query_prefix` / `document_prefix` — task-type prefixes for asymmetric models (BGE-style `Represent this sentence …`, qwen3-style `Instruct: …\nQuery:`, e5-style `query: ` / `passage: `). NULL means "no prefix known" (probe-fallback row); empty string means "symmetric model, no prefix needed."
- `prefix_source` — provenance: `override` (user `models override`), `seed` (bundled), `metadata` (HF live fetch), `metadata-base` (fallback to base model's metadata), `readme` (Tier-3 fingerprinting), `fallback` (probe), `none` (legacy row before this column existed).
- `base_model` / `size_bytes` — display-only.
- `fetched_at` — Unix-ms timestamp of last write. The canonical "this row is populated" marker (legacy rows have it `NULL` and are treated as a cache miss).

### Per-model overrides

Users can override `maxTokens`, `queryPrefix`, and `documentPrefix` for any model via `obsidian-brain models override <model> [--query-prefix=…] …`. Overrides land in `~/.config/obsidian-brain/model-overrides.json` and are layered on top of the resolved metadata at materialise time — they take precedence even if the cache row says otherwise.

Per-model token budget can also be overridden via env var: `OBSIDIAN_BRAIN_MAX_CHUNK_TOKENS_<MODEL_HASH>=N` (where `<MODEL_HASH>` is the same digest used as the primary key). See `docs/configuration.md`.

## Boot-time version banner

Every server boot logs a single deterministic banner line to stderr as the first emit. Useful for bug reports — paste this line into any troubleshooting issue and the responder has the full runtime context.

```
obsidian-brain: starting (vX.Y.Z, Node vN.N.N, NODE_MODULE_VERSION ABI, npm vN.N.N, platform os-arch, debug=on|off)
```

Field-by-field:

- `vX.Y.Z` — server version (matches `package.json:version`).
- `Node vN.N.N` — runtime Node version.
- `NODE_MODULE_VERSION ABI` — Node's native-module ABI number. Mismatches against built native modules (`better-sqlite3`, `sqlite-vec`) cause the `ERR_DLOPEN_FAILED` class — same banner makes it trivial to spot.
- `npm vN.N.N` — npm CLI version (`n/a` if npm isn't on PATH).
- `os-arch` — `darwin-arm64`, `linux-x64`, etc.
- `debug=on|off` — whether `OBSIDIAN_BRAIN_DEBUG=1` is set (gates the synchronous startup trace; see `src/util/debug-log.ts`).

Emitted via `fs.writeSync(2, …)` (not `process.stderr.write`) so the bytes always reach the pipe before any subsequent crash; see `src/preflight.ts`.

## Why local embeddings

The default model is `Xenova/bge-small-en-v1.5`, run locally via `@huggingface/transformers` with `dtype: 'q8'` quantization (`src/embeddings/embedder.ts`).

**Preset resolver.** Rather than requiring users to memorise HF model paths, `src/embeddings/presets.ts` maps <!-- GENERATED:preset-count -->7<!-- /GENERATED:preset-count --> named presets (<!-- GENERATED:preset-list -->`english`, `english-fast`, `english-quality`, `multilingual`, `multilingual-quality`, `multilingual-ollama`, `multilingual-openai`<!-- /GENERATED:preset-list -->) to concrete model ids. `createEmbedder()` in `src/embeddings/factory.ts` always calls `resolveEmbeddingModel(process.env)` to determine which checkpoint to load, honouring the precedence `EMBEDDING_MODEL > EMBEDDING_PRESET > EMBEDDING_PROVIDER (that provider's default model) > default preset (english)`. The model stored in an existing index is never used to pick the embedder: on startup `bootstrap()` compares it with the resolved one and, if they differ, wipes the embedding state and re-indexes. Language-based recommendation (`src/embeddings/auto-recommend.ts`, which samples up to 300 notes and checks their script and common English function words to suggest `english` or a multilingual preset) is exposed as `obsidian-brain models recommend`; it is not applied automatically at startup. Tests that construct `TransformersEmbedder` directly bypass the factory and therefore bypass the preset resolver — the `DEFAULT_MODEL` constant in `embedder.ts` intentionally stays at `all-MiniLM-L6-v2` so those tests remain deterministic regardless of env state.

**Metadata resolution chain.** Per-model metadata (output dim, max tokens, query / document prefix) isn't hardcoded. After the preset resolver picks a model id and `embedder.init()` loads the weights, `src/embeddings/metadata-resolver.ts` runs through a six-step chain to populate the metadata that `embedder.embed()` and the chunker need:

0. **User override** — `~/.config/obsidian-brain/model-overrides.json` (managed via `obsidian-brain models add` / `models override`). Topmost layer; survives `npm update obsidian-brain`. When the override fully specifies all three load-bearing fields (`maxTokens`, `queryPrefix`, `documentPrefix`), the resolver short-circuits the entire rest of the chain — no HF round-trip on first use. Partial overrides patch fields on top of whatever the lower layers resolved.
1. **`embedder_capability` cache hit** (cache-forever — see metadata-cache.ts header). The cached fields are immutable for a given HF revision, so silent background refetches would burn quota for negligible benefit. Users invalidate explicitly via `obsidian-brain models refresh-cache [--model <id>]`.
2. **Cache miss + seed hit** (`data/seed-models.json`, with two possible sources: `~/.config/obsidian-brain/seed-models.json` if a user ran `models fetch-seed` to pull from upstream `main`, and the bundled npm-tarball copy — whichever has the later `$generatedAt` wins, so a fetched seed can bring fixes forward but never roll data back). The bundled seed is regenerated at every release from MTEB's Python registry by `scripts/build-seed.py` — zero HF API calls for the bulk path, plus one targeted GET of `config_sentence_transformers.json` for each instruction-aware model whose MTEB entry lacks a `model_prompts` dict (Qwen3-Embedding family, e5-mistral-7b-instruct, Snowflake/snowflake-arctic-embed-l, etc.). Ships several hundred dense, text-only, open-weights models — everything MTEB's filter keeps, plus hand-aliased Ollama tags and Xenova mirrors — and grows as MTEB adds models. A Hugging Face lookup that fails (gated or missing model, network error, a response that isn't a JSON object) leaves just that model without prompts; it never drops the model or stops the build. Copy seed entry into the cache.
3. **Seed miss + live HF fetch** (`src/embeddings/hf-metadata.ts` reads `config.json` + `tokenizer_config.json` + `sentence_bert_config.json` + `config_sentence_transformers.json` + `modules.json` in parallel, plus the upstream `base_model`'s same JSON when the direct repo lacks `prompts`; Tier 3 README fingerprinting fills in the gap when sentence-transformers configs ship without a `prompts` field).
4. **HF unreachable + embedder loaded** → probe dim from the loaded pipeline; assume symmetric; 512 max tokens.
5. **All fail** → safe defaults + stderr warning. Boot continues — offline-first promise preserved.

Prefixes and token limits come from upstream model configs (or the user's own override file), not from tables maintained by hand in the code. When an upstream value is wrong, `models override` lets users correct it locally without a fork.

Why the default is local rather than an API like OpenAI's `text-embedding-3-small`:

- **Zero egress.** Vault content never leaves the machine. For people whose notes include journal entries, client names, medical notes, or anything else they'd rather not mail to an LLM vendor, this is the whole game.
- **No API key, no quota, no billing.** Important for a tool that re-embeds on every file save without anyone thinking about it.
- **~34 MB one-time model download** for the default `bge-small-en-v1.5`, then tens of ms per note on CPU. Fast enough that the first full index of a 10k-note vault completes in minutes and incremental re-indexing is imperceptible.

Tradeoff: quality is measurably below modern API embeddings on hard semantic-similarity benchmarks. The embedder is pluggable behind an `Embedder` interface (`src/embeddings/types.ts`). `src/embeddings/factory.ts` selects the backend on `EMBEDDING_PROVIDER` (`transformers` default; `ollama` and `openai-compatible` alternatives); each backend reads `EMBEDDING_MODEL` to pick the specific checkpoint. The `index_metadata` table stores the active `embedding_model` + `embedding_dim` + `embedding_provider`; on startup `src/pipeline/bootstrap.ts` compares them against the current embedder's `modelIdentifier()`/`dimensions()` and auto-clears the chunk + vec tables if they've changed, so switching models is safe — **no manual `--drop` required**. Bootstrap also compares `OllamaEmbedder.identityHash()` (the manifest digest from `/api/tags`) against the stored value, so silent `ollama pull` weight swaps under the same tag also trigger a reindex. The OpenAI-compatible backend (`src/embeddings/openai-compatible.ts`) does the same with `model_path@build_info` from llama.cpp's `/props` extension, so restarting `llama-server` on a different GGUF triggers a reindex even though the configured model id is unchanged; on servers without `/props` the hash is `null` and drift detection falls back to model id + dim. The Ollama backend (`src/embeddings/ollama.ts`) wires the resolver chain's authoritative prefix through `setMetadata` (so `models override` / `models add` flow correctly to Ollama models); the hardcoded family heuristics (`nomic` → `search_query: ` / `search_document: `; `e5-` → `query: ` / `passage: `; `qwen` → `Query: `; `mxbai` / `mixedbread` → `Represent this sentence for searching relevant passages: `) remain only as the init-time-probe fallback before `setMetadata` runs and for tests. The canonical `multilingual-ollama` preset (`qwen3-embedding:0.6b`) ships its instruction-aware query prompt from the seed.

## Why incremental mtime sync

Incremental mtime-based sync is the foundation both the live watcher and the scheduled fallback share. `IndexPipeline.index()` in `src/pipeline/indexer/index.ts` implements the full-vault pipeline: parse vault, diff against `sync` state, upsert the diff, re-run community detection if anything changed. "Anything changed" counts deletions and an explicit `resolution` argument as well as mtime drift — without those, a delete-only run or a resolution-change-with-no-mtime-change would silently skip community refresh and leave ghost node ids in the `communities` table.

Why mtime-keyed incrementality:

- **Incremental is cheap.** The indexer checks `stat.mtimeMs` against the stored mtime in `sync` (`IndexPipeline.applyNode()` in `src/pipeline/indexer/index.ts`); if the file hasn't changed it skips re-parsing and re-embedding entirely. A full re-scan of an already-indexed 10k-note vault costs roughly a `stat()` per file.
- **The per-file primitive is shared between live and batch.** `indexSingleNote` (`src/pipeline/indexer/index.ts`) is what the watcher calls per debounced change; `index()` loops it across the whole vault. Both read the same mtime state, so any path can be reindexed from either entry point without drift.
- **Robust to sleep/resume.** `systemd` with `Persistent=true` catches up on missed timer fires after the machine wakes; `launchd` with `StartInterval` does the equivalent on macOS. See `docs/launchd.md` and `docs/systemd.md` for the scheduled-fallback configs.
- **The fallback exists because watchers across macOS / Linux / iCloud-synced folders are a known rabbit hole.** FSEvents silently drops events under high churn, inotify watchers die on move/rename under some filesystems, and iCloud Drive materialises files lazily. If the watcher misses an event on your setup, disable it (`OBSIDIAN_BRAIN_NO_WATCH=1`) and run `obsidian-brain index` on a timer instead.

Default behaviour: the watcher keeps the index live as you edit. If you disable it or your vault lives somewhere it can't observe, the scheduled-index timer fills the gap. For an ad-hoc refresh after a big manual edit, call the `reindex` MCP tool from chat (`src/tools/reindex.ts`) or run `obsidian-brain index` directly.

## Live sync

The scheduled-index model above is still the fallback. The default is a chokidar watcher spawned inside `obsidian-brain server`. See `src/pipeline/watcher.ts`. Chokidar uses the native platform API (FSEvents on macOS, inotify on Linux, ReadDirectoryChangesW on Windows), not polling, so idle CPU cost is effectively zero.

Each change event is keyed by path and fed through a per-file debounce (`DEFAULT_DEBOUNCE_MS` in `src/pipeline/watcher.ts`, 3000 ms). Obsidian writes files on a ~2s autosave cadence, often multiple times during a single editing burst; the debounce collapses those into a single reindex per pause. When the debounce fires we call `indexSingleNote` (`IndexPipeline.indexSingleNote()` in `src/pipeline/indexer/index.ts`) — the same primitive the write tools use, so incremental and batch paths share one code path: parse frontmatter + inline Dataview fields + wiki-links, re-embed, upsert node + edges, mark the graph dirty.

Community detection is debounced separately on 60 s (`OBSIDIAN_BRAIN_COMMUNITY_DEBOUNCE_MS`). Louvain runs over the entire graph and dominates cost on large vaults, so we batch it across many individual file changes. Per-file reindex stays snappy; community labels lag by up to a minute, which is fine because `detect_themes` is a background-style tool nobody refreshes every second.

Flow in one line: Obsidian saves file → chokidar emits `change` → 3 s debounce → `indexSingleNote` parses, embeds, upserts node + edges → community flagged dirty → 60 s later Louvain re-runs.

When to disable (`OBSIDIAN_BRAIN_NO_WATCH=1`): vault on SMB/NFS/iCloud where FSEvents/inotify don't fire reliably; shared-tenancy machines where you'd rather pay CPU on a fixed schedule than at edit time; or you already run a dedicated `obsidian-brain index` job and don't want two sources of writes.

**Write-safety infrastructure.** Three tool modules support the `dryRun` / `apply_edit_preview` / `edits[]` / `from_buffer` flow:

- `src/tools/preview-store.ts` — in-memory `Map<previewId, PendingEdit>` with 5-minute TTL and 50-entry cap. Process-global (stdio MCP is single-client per process).
- `src/tools/apply-edit-preview.ts` — the `apply_edit_preview` MCP tool. Reads the cached preview, guards against file-changed-since-preview, writes via temp+rename, reindexes.
- `src/tools/edit-buffer.ts` — per-path buffer (30-min TTL, 20-entry cap, 512 KB per entry) of last-failed `replace_window` content for `from_buffer: true` retries.
- `src/vault/editor.ts` exports `applyEdit` + `bulkEditNote`; the latter chains edit modes in memory and writes atomically at the end.
- Unified diffs are generated with the `diff` package (kpdecker/jsdiff).

## Why modular file layout

The directory layout is:

- `src/server.ts` — MCP server bootstrap. Instantiates `McpServer`, wires `StdioServerTransport`, registers every tool, and starts the live watcher.
- `src/config.ts` / `src/context.ts` — env parsing and the shared `ServerContext` object (DB handle, embedder, vault path, pipeline, writer, search) passed to every tool.
- `src/cli/` — the `obsidian-brain` CLI entry point: `server`, `index`, `watch`, `search`, `health` and `models` subcommands.
- `src/store/` — SQLite schema (`db`) and per-table CRUD (`nodes`, `edges`, `chunks`, `embeddings`, `fulltext`, `communities`, `sync`, `metadata`), plus note renames (`rename`) and FTS5 query escaping (`fts5-escape`).
- `src/embeddings/` — embedder backends (`embedder.ts` for TransformersEmbedder, `ollama.ts` for OllamaEmbedder, `openai-compatible.ts` for OpenAICompatibleEmbedder), the metadata-resolution chain (`metadata-resolver.ts`, `metadata-cache.ts`, `seed-loader.ts`, `hf-metadata.ts`), the user-config layer (`overrides.ts`, `user-config.ts`), the chunker (`chunker.ts`), the auto-recommend heuristic (`auto-recommend.ts`), the preset table (`presets.ts`), the embedder factory (`factory.ts`), and per-model adaptive capacity (`capacity.ts`). `vector.ts` holds the shared vector maths (`l2Normalize`, `weightedMeanNormalized`): every stored vector is unit length, which L2-distance ranking needs.
- `src/graph/` — graph construction (`builder`), centrality (`centrality`), Louvain community detection (`communities`), shortest paths (`pathfinding`), and the graphology-compat shim. `KnowledgeGraph.fromStore()` caches the built graph per database connection and reuses it until the index changes (it watches SQLite's `data_version` and `total_changes()`, so writes from another process sharing `kg.db` count too); cached graphs are typed read-only.
- `src/vault/` — reading, writing, parsing, and editing `.md` files on disk; wiki-link resolution; fuzzy filename matching. These shared modules sit under the write tools and the indexer:
    - `paths.ts` — `resolveVaultPath()`, the single check that keeps a caller-supplied path inside the vault (no `..`, drive letters, control characters or hidden folders, and — for new files on Windows — no reserved names). Containment is checked on the path as written, so folders symlinked into the vault work as in Obsidian; a user-made symlink can lead outside the vault and tools follow it. No code path creates symlinks.
    - `frontmatter.ts` — edits a property in place as a YAML document, so the rest of the block (dates, comments, quotes, order) is untouched.
    - `link-rewrite.ts` — rewrites wiki links, markdown links, frontmatter links and `.canvas` references when a note moves.
    - `fs-atomic.ts` — `writeFileAtomic()`: temp file + rename, so a crash never leaves a note half-written. A note that is itself a symlink is written through to its target.
    - `walk.ts` — `listVaultDir()`, the folder lister every vault walk uses (indexer, link rewriting, `vault_health`). It follows symlinks that lead outside the vault, as Obsidian does, and skips ones that lead back inside (those notes are indexed at their real path); a per-walk set of real paths stops two links to the same outside folder from counting twice. `isAliasPath()` applies the same rule to single paths for the watcher and single-note indexing, so a symlink loop can't index a note under a second name.
- `src/search/` — unified semantic + full-text search surface.
- `src/resolve/` — fuzzy note-name resolution used by tools that accept human-typed note titles.
- `src/pipeline/` — the indexing orchestrator (`indexer/`) that stitches vault parsing, store writes, embedding, and community detection together; plus the chokidar watcher (`watcher.ts`) that drives `indexSingleNote` on debounced file-change events. `repair.ts` is the one-time repair of indexes built by older versions: it normalises stored vectors, rebuilds note vectors from chunk vectors, corrects stored chunk line numbers to count from the top of the file, and flags notes with cut-off, skipped or oversized chunks for re-chunking (only their new pieces are embedded). It backs the index up first, records its progress and runs once (`obsidian-brain index --check-repairs` / `--run-repairs`).
- `src/tools/` — one file per MCP tool. `register.ts` is the shared Zod/schema helper + the `{data, context}` envelope wrapper — tools that return a `ContextualResult` get their `context.next_actions` serialised alongside `data`; tools that return a plain payload stay unchanged for backcompat. `hints.ts` holds the hint generators for `search`, `read_note` and `find_connections`; `delete_note` and `vault_health` build their suggestions in their own files.

Why this shape:

- **One graph module would mix** graph construction, pathfinding, centrality, and Louvain. Every change would require re-reading the whole file to make sure you hadn't broken something in an unrelated concern. Splitting it along the natural algorithm boundaries made each piece independently greppable, testable, and swappable.
- **Swap surface area is small and local.** You can replace `src/graph/centrality.ts` with an approximate-pagerank variant without touching anything else; you can replace `src/store/embeddings.ts` with a HNSW-backed implementation without touching the graph code. Tools never reach into stores directly except via the exported functions.
- **The tool layer is flat on purpose.** `src/tools/*.ts` is one-file-per-tool because it matches the MCP surface 1:1 — when a user asks "what does `find_connections` do?", you open exactly one file.

## Features that require a companion plugin

Three capabilities only exist **inside a running Obsidian process** — not in the on-disk vault:

- **Dataview DQL queries** — Dataview's index and query engine live in Obsidian's memory.
- **Obsidian Bases** — view rows are computed against Obsidian's metadata cache.
- **Live-workspace / active-editor awareness** — which note is open and the cursor position only exist in the UI.

For these we ship an **optional** [`obsidian-brain-plugin`](https://github.com/sweir1/obsidian-brain-plugin) that runs inside Obsidian and exposes a localhost-only HTTP endpoint with bearer-token auth. The standalone MCP server discovers the plugin via a vault-scoped discovery file at `{VAULT}/.obsidian/plugins/obsidian-brain-companion/discovery.json` and proxies the plugin-dependent tools through it. The proxied tools are `active_note`, `dataview_query` (also requires the third-party Dataview community plugin by blacksmithgu installed and enabled in the same vault), and `base_query` (also requires Obsidian ≥ 1.10.0 with the core Bases plugin enabled). The companion plugin's major.minor version must match the server's. When the plugin is absent or Obsidian isn't running, those tools surface an actionable install message; every other tool keeps working.

**Capability gating**: the plugin writes `capabilities: string[]` into `discovery.json` — current plugins emit `["status", "active", "dataview", "base"]`. `ObsidianClient.has(capability)` in `src/obsidian/client.ts` reads that list; capability-gated tools check before making the HTTP call and return a clean "upgrade your plugin to vX.Y.Z" error when the installed plugin is too old, instead of opaque 404s from missing routes. Plugins without the `capabilities` field (v0.1.x) are treated as `["status", "active"]` for backward compatibility.

Why this shape (a plugin that's just a data provider, not an MCP server):

- **Keeps the MCP surface stdio-only.** Putting the MCP server inside an Obsidian plugin forces HTTP transport, which is what trips the rmcp SSE bug in Jan. Our stdio server sidesteps that entirely (see Appendix).
- **Keeps the "works without Obsidian" promise.** The standalone server and its <!-- GENERATED:standalone-tool-count -->16<!-- /GENERATED:standalone-tool-count --> non-plugin-dependent tools (of <!-- GENERATED:tool-count -->19<!-- /GENERATED:tool-count --> total) are fully functional with Obsidian closed.
- **Plugin is a data provider, not a full MCP implementation.** It serves a few localhost HTTP routes (status, active note, Dataview, Bases). The tool surface, schema validation, and MCP protocol handling all live in the Node server where they already work.

**Cloud embeddings** (OpenAI / Voyage / Cohere) are not planned, with or without the plugin. Every default and every preset is local — zero egress, works offline. The `openai-compatible` provider exists for local servers (llama.cpp, LM Studio, vLLM, TEI); because it speaks a standard protocol it *can* be pointed at a hosted endpoint with `EMBEDDING_API_KEY`, but that is an explicit opt-in that sends note content off the machine, and it isn't a supported or tested configuration.

## Appendix: the rmcp / SSE bug in detail

This is the bug behind the stdio-only decision. Understanding it makes the stdio choice feel less arbitrary.

The shape of the bug:

- MCP's Streamable HTTP spec allows a POST /mcp response to return either `application/json` (one-shot) or `text/event-stream` (SSE). Servers choose.
- The TypeScript MCP SDK's `StreamableHTTPServerTransport` defaults to SSE, emitting one frame per response and then closing the stream.
- rmcp's (Rust) client reads the first frame correctly but mis-handles the stream close as a transport-level disconnect rather than a normal end-of-response. Every subsequent request then fails with "Transport closed."
- Fixed upstream in [rust-sdk PR #467](https://github.com/modelcontextprotocol/rust-sdk/pull/467), tracked in [rust-sdk#468](https://github.com/modelcontextprotocol/rust-sdk/issues/468). Jan 0.7.x ships an rmcp client without the fix, so pairing it with a TypeScript-SDK server over Streamable HTTP breaks. `docs/jan.md` covers the workaround when you hit it.

Why stdio sidesteps this entirely: there is no stream framing to disagree about. stdio MCP is line-delimited JSON-RPC over a pipe. The transport has essentially no surface area to get wrong. As a class of bug, "SSE framing interop" cannot exist here.

This is also the general argument for stdio over HTTP for local tools: the protocol surface you get with stdio is small enough that implementations tend to agree, and the failure modes when they don't are obvious (the pipe dies, the child exits) rather than subtle (request 2 silently times out).
