---
title: Roadmap
description: Shipped releases, what's next, and what we've deliberately scoped out.
---

# Roadmap

## Recently shipped

<!-- GENERATED:recent-releases -->
{{ recent_releases(5) }}
<!-- /GENERATED:recent-releases -->

## Planned / In progress

> **Note on version numbering.** Planned version numbers have slipped twice. v1.7.0 shipped on 2026-04-24 as the fault-tolerant-embeddings / expanded-presets / BYOM CLI / `index_status` / macOS installer release, and v1.8.0 shipped as the OpenAI-compatible embedding provider / `vault_health` / stability-fixes release (see CHANGELOG). The block-ref editing / FTS5 frontmatter / topic-aware PageRank work below has therefore been renumbered to v1.9.0, and the graph-analytics writeup to v1.10.0.

### Open follow-ups (uncommitted, design TBD)

- **CLI `--accept-byom-pull` flag** — v1.7.23 added the BYOM auto-pull gate with an env-var opt-in (`OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL=1`). A one-shot CLI flag for users running `EMBEDDING_MODEL=user/custom-fork obsidian-brain index` interactively would be more ergonomic than the env var, but needs net-new prompt infrastructure (the CLI is flag-only today). Defer until there's user demand or until the broader Templater-style dynamic tool registration (v2.0) lands the prompt scaffolding.
- **`chokidar` 6** — held back: on macOS a case-only rename (`Case.md` → `case.md`) emits `add` without the matching `unlink`, leaving a ghost note in the index ([paulmillr/chokidar#1502](https://github.com/paulmillr/chokidar/issues/1502)); it also needs Node ≥22.22 and was weeks old with several open v6 regressions. Revisit at 6.0.x/6.1 with a case-rename watcher test in place.
- **`better-sqlite3` 13** — held back: segfaults on Node 22.12 (built with N-API 10, so it really needs ≥22.14 despite its `engines`), and prepared statements are only freed after the event loop turns ([WiseLibs/better-sqlite3#1535](https://github.com/WiseLibs/better-sqlite3/issues/1535)) — a synthetic loop of the store's `insertEdge()` grew RSS ~7× vs 12.x. Before adopting: cache prepared statements in `src/store/*`, raise the Node floor to ≥22.22, and rework the `postinstall` / ABI auto-heal (an N-API build makes `npm rebuild` a no-op and a segfault leaves no message to match).

#### Audit items explicitly accepted as-is

Listed so they're answered, not silently dropped — these are working as designed or not worth the change for the value:

- **D1 — `nodes.content` stored verbatim alongside `chunks.content`.** ~40 MB doubling on a 10k-note vault. Joining-on-read is slower than the current denormalised layout; the disk overhead is acceptable.
- **D2 — two parallel vec0 indexes (note-level + chunk-level).** Powers `unique:notes` vs `unique:chunks` search modes; both are real product features with different recall semantics. Collapsing to one would lose a feature.
- **O6 — boot-time probe of Ollama liveness.** Already addressed via `/api/show` + `/api/tags` calls inside `OllamaEmbedder.init()`. The remaining "fail-loudly-at-boot-if-daemon-down" pattern is partial because the design intentionally lets handshake complete and surfaces the error per-tool-call (so MCP transport stays alive even when Ollama isn't).
- **S3 — `discoveredMaxTokens` vs `advertisedMaxTokens`.** Both fields stay in the schema and in `index_status`. Nothing lowers `discoveredMaxTokens` any more — a chunk a server rejects as too long is split instead — so today the two are equal. See [Architecture → `embedder_capability`](architecture.md#embedder_capability).
- **S4 — no `model_info(preset)` MCP tool.** The CLI's `models check` covers this. Adding an MCP variant would duplicate without a real client need.
- **V3 — companion-plugin error message truncated.** The truncation is the harness's display logic, not the server's stderr. Server error string is fine; consumer should adapt.

### v1.9.0 — block-ref editing + FTS5 frontmatter + topic-aware PageRank (~1-2 weeks)

Pairs with plugin v1.9.0.

- **`edit_note(mode: 'patch_block', block_id: '^abc123')`.** Parse `^[a-zA-Z0-9-]+$` at line end into a new `block_refs(id, node_id, start_line, end_line)` table; boundary is text from ID back to previous blank line or previous block ID. A meaningful gap for Obsidian power users. Adds one tool — count becomes 20.
- **FTS5 frontmatter fielding.** Tokenize frontmatter alongside title + body as a fielded index, moderate 2× boost. Complements v1.4.0's stemming + column-weighted BM25.
- **`find_influential_notes_about(topic)`.** The tool only obsidian-brain can ship because only it co-locates both signals: semantic neighborhood → induced subgraph → PageRank on the subgraph. Replaces the noisy full-vault PageRank for topic-aware "what are the hubs here". One new tool — count becomes 21.
- **Directed PageRank.** `pageRank()` in `src/graph/centrality.ts` runs on the graph as undirected, which blurs a note's incoming authority with how many notes it links out to (an index/MOC note ranks high just for linking a lot). Rank on link direction — or expose both — before `find_influential_notes_about(topic)` builds on it.

- **`base_query` evaluated by Obsidian itself.** The companion currently re-implements the Bases expression language, so `this`, regular expressions and list `filter`/`map`/`reduce` aren't covered. Obsidian's public view API could do the evaluation instead: register a hidden view type, render the base with it off-screen, and read `BasesView.data` (Obsidian's own filtering, formulas, sort and grouping). Needs live-Obsidian testing before it can replace the evaluator; the current one would stay as the fallback.

#### Audit items needing more than a patch

These audit items need schema migrations, new tools, or a multi-tool refactor — too big for a patch release. Bundled here.

- **C2 / C3 — reason codes for unindexed notes in `index_status`.** `failed_chunks` already stores a reason per failure (`too-long-unsplittable`, `embed-error`, `no-embeddable-content`), but `index_status` only shows the 10 most recent rows, and a note counted in `notesMissingEmbeddings` with no `failed_chunks` row has no cause at all. Surface a `reasonCode` per missing note plus per-reason counts through `index_status`, so every "this note isn't indexed" case has a machine-readable cause. No new tool.
- **M1 — response-shape consistency pass.** Currently mixed: some tools return `{data: [...]}`, some return raw arrays, some return flat objects, some return `{data: {nodes, edges}}`. Pick one envelope (`{data, context?}`) and migrate every tool. Likely breaking — clients using `parsed?.data ?? parsed` defensively will keep working, but anyone strict-parsing will break. Plan as opt-in via response version negotiation, or accept the break with a major bump (push to v2.0 if so). **Folds in:** G7 (`rank_notes(metric: 'both')` returns `{influence, bridging}` while singles return `[...]`), M2 (`read_note` brief vs full lacks discriminator field), M4 (`index_status` mixes liveness flags + counts in one envelope — split or accept). Do it together with an MCP `outputSchema` for each tool, so clients (and registries like Glama) can validate results.
- **M3 — typed error codes.** Replace stringly-typed errors (`/companion plugin unavailable/`, `/dimensions not known yet/`, `/expected.*confirm:true/`) with `{code: 'E_PLUGIN_UNAVAILABLE'|...}` envelope. Lets clients handle failures structurally instead of regex-matching prose. Same breaking-vs-additive trade-off as M1. **Folds in:** G8 (`find_path_between` returns `{paths: []}` for both "no path within depth" AND "graph disconnected" — add a `reason` enum to disambiguate).
- **Prepared-statement cache in `src/store/*`.** Most store helpers call `db.prepare(...)` on every call (`getNode`, `insertEdge`, `upsertChunkRow`, …), so bulk indexing compiles the same SQL thousands of times. Cache statements per connection (a `WeakMap<DatabaseHandle, …>`). Best done together with any move to `node:sqlite`, which touches the same layer. It is also a prerequisite for `better-sqlite3` 13 (see Open follow-ups).
- **Comment clean-up.** Many files carry inline mini-changelogs ("v1.7.5 / v1.7.20 / v1.7.23 …") that git history and the CHANGELOG already hold. Rewrite comments to say why the code is the way it is today. No behaviour change, so do it as its own commit.

### v1.10.0 — graph analytics credibility writeup (~1 week)

Pairs with plugin v1.10.0 (alignment, no plugin code changes).

- **Evaluation on a real vault.** Publish top-10 PageRank results on the author's actual vault, manual hit-rate assessment, write up the methodology. Per the competitive-analysis critique: an honest 60% hit rate is more credible than silence.
- Blog post + README "how well does this work" section.
- No feature code — the work is the eval + writeup.

### v2.0 — daemon mode + ecosystem reach

Revisit when user demand (resource cost, install friction) actually surfaces. None of the below is committed or dated.

- **Multi-client daemon mode.** One long-running daemon + per-client stdio-proxy shims. Shared embedder + watcher + SQLite. Saves ~200 MB RAM per extra MCP client. Needs: daemon lifecycle (auto-start, health, restart), Unix socket transport (Windows: named pipe), graceful upgrade, per-client auth. Worth it only when running 3+ simultaneous MCP clients is common.
- **Community plugin registry submission.** PR `obsidian-brain-plugin` to [`obsidianmd/obsidian-releases`](https://github.com/obsidianmd/obsidian-releases) for one-click install from Obsidian's in-app Community Plugins browser (no BRAT required). Wait until the plugin's endpoint surface has stabilised (the Bases evaluation work above is the last planned change to it); registry review is 1–2 weeks and re-submitting after every API change is friction.
- **Dynamic Templater-style tool registration.** If the companion plugin is installed + Templater is enabled, scan the user's templates and register each as a typed MCP tool (parsing `tp.user.askString("X")` prompts into Zod schemas). Lets "Claude, make me a meeting note" become `meeting_notes({title, attendees, date})` with validation. High ceiling, niche audience.
- **Optional git integration** for write auditing. If the vault is a git repo, each agent-initiated edit becomes a commit with attribution (`agent: claude, tool: edit_note, note: X`). Auditable + recoverable. Opt-in config flag so non-git users are unaffected.

### Explicitly NOT planned

Stances worth naming so expectations stay calibrated:

- **First-party cloud embeddings** (OpenAI, Voyage, Cohere). Deliberate local-first stance — every default and preset is zero-egress and works offline. The `openai-compatible` provider is for local servers (llama.cpp, LM Studio, vLLM, TEI); it *can* technically be pointed at a hosted endpoint, but that sends note content off the machine, is an explicit opt-in, and isn't a supported or tested configuration. No cloud presets, no cloud defaults.
- **DQL execution without Obsidian running.** Reimplementing Dataview's query engine + metadata cache outside Obsidian is months of work for no meaningful gain over the companion-plugin approach.
- **Full Bases feature parity** — rendered card / calendar / map views. MCP returns data; rendering is the client's job.
- **DataviewJS / JS-block execution.** Arbitrary JS eval against the vault is a security hole; skip permanently.
- **Plugin writes from the server** (move Obsidian's cursor, open a file in the UI, inject text into the editor). The companion plugin is read-only by design. If we ever want this, it's a separately-scoped feature with its own threat model and opt-in.
- **Rewrite in Rust.** Node + sqlite-vec + transformers.js covers the performance envelope. A Rust rewrite would cost months for no user-visible win.
- **Collapse to 5 hub-tools.** Good pattern for single-surface operations; wrong for a tool set with distinct graph-analytics + writes + search semantics. We keep separate tools and guide between them with `next_actions` hints (v1.5.0).

## Ideas

New ideas go here. To add one from the command line: `npm run idea -- "your idea text"`.

<!-- IDEAS:start -->
- 2026-04-23 · Cross-vault search across multiple VAULT_PATHs
- 2026-04-23 · Auto-tag suggestions from embedding clusters
- 2026-04-23 · Periodic "what have I been working on?" digest tool using recent edit timestamps
<!-- IDEAS:end -->

## Versioning policy

Plugin and server ship aligned at **major.minor** — when server goes `X.Y.0`, plugin goes `X.Y.0` the same day (even if the plugin has no code changes, as a "version alignment" release with a CHANGELOG note). Patch versions may drift. The `capabilities[]` array in `discovery.json` remains the actual compatibility handshake; version numbers are a signal to users that "plugin 1.4.x works with server 1.4.x". The plugin jumps `0.2.1 → 1.4.0` in v1.4.0 to establish the alignment baseline.
