---
title: Troubleshooting
description: Known issues, common gotchas, and the fix for each. Covers install, startup, indexing, watcher, and tool-call failure modes.
---

# Troubleshooting

This guide covers errors and edge cases beyond the short Troubleshooting section in the README. Entries are grouped by symptom. If you only have a moment, scan the headers below and jump to the one that matches what you are seeing.

For architecture context (how the indexer, SQLite cache, and MCP server fit together) see [architecture.md](./architecture.md). For client-specific setup see [jan.md](./jan.md), [launchd.md](./launchd.md), and [systemd.md](./systemd.md).

## Contents

**Install and startup**

- [Connector has no tools available in Claude Desktop](#connector-has-no-tools-available-in-claude-desktop)
- [Client shows "Connected" but no tools, and the crash log says `write EPIPE`](#client-shows-connected-but-no-tools-and-the-crash-log-says-write-epipe)
- [Install fails compiling better-sqlite3 (node-gyp / Python / make errors)](#install-fails-compiling-better-sqlite3-node-gyp-python-make-errors)
- [ERR_DLOPEN_FAILED: NODE_MODULE_VERSION mismatch](#err_dlopen_failed-node_module_version-mismatch)
- [`VAULT_PATH is not set`](#vault_path-is-not-set)
- [First run very slow or appears to hang](#first-run-very-slow-or-appears-to-hang)
- [Claude Desktop / Jan can't find node or npx](#claude-desktop-jan-cant-find-node-or-npx)
- [macOS: vault reads fail or the embedding-model download hangs silently](#macos-vault-reads-fail-or-the-embedding-model-download-hangs-silently)
- [npx is launching an old version](#npx-is-launching-an-old-version)
- [The embedding-model cache looks corrupt](#the-embedding-model-cache-looks-corrupt)
- [Server crashes silently — no error in the MCP log](#server-crashes-silently-no-error-in-the-mcp-log)
- [Transport closed in Jan only (Claude Desktop works fine)](#transport-closed-in-jan-only-claude-desktop-works-fine)
- [tools/list returns -32603 Cannot read properties of undefined (reading '_zod')](#toolslist-returns-32603-cannot-read-properties-of-undefined-reading-_zod)

**Indexing and search**

- [Index stale after a manual edit outside Claude](#index-stale-after-a-manual-edit-outside-claude)
- [Race condition: edit appears in Claude but not in search for 30 min](#race-condition-edit-appears-in-claude-but-not-in-search-for-30-min)
- [Watcher not firing](#watcher-not-firing)
- [launchd job not re-indexing](#launchd-job-not-re-indexing)
- [systemd timer not firing](#systemd-timer-not-firing)
- [SQLite index corrupted or weird schema errors](#sqlite-index-corrupted-or-weird-schema-errors)
- [Embeddings look wrong or search returns irrelevant results](#embeddings-look-wrong-or-search-returns-irrelevant-results)
- [index_status reports a large notesMissingEmbeddings count](#index_status-reports-a-large-notesmissingembeddings-count)
- [After upgrading, semantic search returns {status: "preparing"} for a few minutes](#after-upgrading-semantic-search-returns-status-preparing-for-a-few-minutes)
- [After upgrading, some notes are re-embedded (index repair)](#after-upgrading-some-notes-are-re-embedded-index-repair)
- [Embedding dimension mismatch error on startup](#embedding-dimension-mismatch-error-on-startup)
- [`index_status` shows a `language_mismatch` warning](#index_status-shows-a-language_mismatch-warning)
- [Running multiple MCP clients against the same vault](#running-multiple-mcp-clients-against-the-same-vault)
- [Ghost entries in detect_themes after deleting a note](#ghost-entries-in-detect_themes-after-deleting-a-note)

**Embedding models and providers**

- [Cached model metadata is stale](#cached-model-metadata-is-stale)
- [Wrong query/document prefix shipped upstream](#wrong-querydocument-prefix-shipped-upstream-and-you-dont-want-to-wait-for-an-npm-release)
- [Ollama: I ran `ollama pull` and now retrieval feels worse](#ollama-i-ran-ollama-pull-and-now-retrieval-feels-worse)
- [Wanting to register a model that MTEB doesn't track](#wanting-to-register-a-model-that-mteb-doesnt-track)
- [Ollama BYOM model not pulling (custom `EMBEDDING_MODEL`)](#ollama-byom-model-not-pulling-custom-embedding_model)
- [llama.cpp / LM Studio / OpenAI-compatible server: search stays "preparing" or errors](#llamacpp-lm-studio-openai-compatible-server-search-stays-preparing-or-errors)

**Tool calls**

- [tools/call returns `No note found matching "X"`](#toolscall-returns-no-note-found-matching-x)
- [tools/call returns `Multiple notes match "X"`](#toolscall-returns-multiple-notes-match-x)
- [A tool that changes the vault refuses a partial name](#a-tool-that-changes-the-vault-refuses-a-partial-name)
- [Claude only sees part of a long note](#claude-only-sees-part-of-a-long-note)
- [Collecting MCP server logs](#collecting-mcp-server-logs)
- [Tool calls hang for 4 minutes then time out client-side](#tool-calls-hang-for-4-minutes-then-time-out-client-side)
- [dataview_query returns "Dataview plugin not installed"](#dataview_query-returns-dataview-plugin-not-installed)
- [dataview_query requires companion plugin v0.2.0+](#dataview_query-requires-companion-plugin-v020)
- [dataview_query timed out but the query still runs in Obsidian](#dataview_query-timed-out-but-the-query-still-runs-in-obsidian)
- [`apply_edit_preview` fails with "file has changed since preview"](#apply_edit_preview-fails-with-file-has-changed-since-preview)
- [`edit_note({ mode: "replace_window" })` returns `NoMatch`](#edit_note-mode-replace_window-returns-nomatch)
- [A write tool refuses a path ("uses ..", "outside the vault", "hidden folder")](#a-write-tool-refuses-a-path-uses-outside-the-vault-hidden-folder)
- [`move_note` says the destination "already exists"](#move_note-says-the-destination-already-exists)
- [`edit_note` says the frontmatter "isn't valid YAML"](#edit_note-says-the-frontmatter-isnt-valid-yaml)

**Other**

- ["Failed to parse GITHUB_REGISTRIES_PROXY" in CI runs](#failed-to-parse-github_registries_proxy-in-ci-runs)
- [Still stuck?](#still-stuck)

---

## Connector has no tools available in Claude Desktop

**Summary.** The connector is listed and enabled, but the tools palette is empty.

**Cause.** The server process started (so Claude Desktop shows it as connected) but its first `tools/list` response threw. If you run from a source clone, the most common reason is a stale `dist/` directory compiled against a different version of Zod or of the internal schema module than what is now on disk. With `npx`, it's usually a half-updated package in npm's cache.

**Fix.** From a source clone, rebuild:

```bash
npm run build
```

With `npx`, clear its cache instead: `rm -rf ~/.npm/_npx`. Then fully quit Claude Desktop with Cmd-Q (closing the window is not enough; the background process keeps running) and relaunch. If tools still do not appear, read the real error from the Claude Desktop MCP log:

```bash
tail -n 200 ~/Library/Logs/Claude/mcp-server-obsidian-brain.log
```

The stack trace at the bottom of that file is almost always the actual cause.

---

## Client shows "Connected" but no tools, and the crash log says `write EPIPE`

**Summary.** `claude mcp list` (or your client's server list) shows obsidian-brain as connected, but no tools are available, and `~/.cache/obsidian-brain/last-startup-error.log` contains `Error: write EPIPE` from `logger.js`.

**Cause.** Older releases had no error handler on stdout/stderr. When the client closed a pipe (for example a short-lived health-check connection), the next log line raised an unhandled `EPIPE` that killed the server. All logging goes to stderr; stdout carries only MCP protocol frames.

**Fix.** Upgrade. Current releases ignore a closed stderr and shut down cleanly when stdout closes, so a disconnect is no longer a crash. Make sure your client config uses `obsidian-brain@latest`, not a pinned version, and clear a stale npx cache if needed:

```bash
rm -rf ~/.npm/_npx
```

Then restart the client.

---

## Install fails compiling better-sqlite3 (node-gyp / Python / make errors)

**Summary.** `npx obsidian-brain@latest` (or `npm install`) prints `prebuild-install warn ... No prebuilt binaries found` followed by node-gyp errors about Python, `make`, or a C++ compiler.

**Cause.** `better-sqlite3` ships prebuilt binaries only for supported Node versions. On an unsupported Node (Node 20 and older, which is past end-of-life), npm falls back to compiling from source, which needs a C++ toolchain.

**Fix.** Use Node 22.12 or newer (any Node 24 or 26 is fine), then clear the npx cache and restart your client:

```bash
node -v          # must be v22.12.0 or higher
rm -rf ~/.npm/_npx
```

If several Node versions are installed (Homebrew, nvm, fnm), make sure the client launches the new one. See [Claude Desktop / Jan can't find node or npx](#claude-desktop-jan-cant-find-node-or-npx).

---

## ERR_DLOPEN_FAILED: NODE_MODULE_VERSION mismatch

**Summary.** Startup fails with a line like `ERR_DLOPEN_FAILED: NODE_MODULE_VERSION X ... requires Y`.

**Cause.** A native module (typically `better-sqlite3`) was compiled against one Node major version during `npm install`, but at runtime a different Node is being used. This very commonly happens when you installed with your shell's `node` (for example from Homebrew or nvm) but the client launches the server with a different `node` from its own bundled runtime or from `/usr/local/bin`.

**npx cache poisoning.** A second common variant: if you ran `npx obsidian-brain@latest server` under Node N, npx cached the compiled `better-sqlite3.node` in `~/.npm/_npx/`. If you later upgrade or downgrade Node (including removing an `fnm` / `nvm` version you had active at the time), the cached binary's ABI no longer matches the runtime.

**Auto-heal.** On the first occurrence the server detects the mismatch, spawns a detached `npm rebuild better-sqlite3` in the background, and prints a message telling you to restart your MCP client in about a minute. If you see a line like "Auto-heal: a background rebuild of better-sqlite3 was started (PID …). … restart your MCP client in about 1 minute", just wait and restart — no manual action needed. A marker file at `~/.cache/obsidian-brain/abi-heal-attempted-<ABI>` prevents infinite retry loops: if the rebuild itself fails (typically because the system has no C++ toolchain and no prebuilt is available for your ABI), the second restart falls through to the manual-fix message below.

**Manual fix (if auto-heal fails or you're on an older release):**

```bash
rm -rf ~/.npm/_npx
```

Then restart your MCP client. The next `npx` invocation does a fresh install, which triggers our `postinstall` hook to rebuild `better-sqlite3` against your current Node.

**Fix.** Rebuild the native module under the same Node the client will use:

```bash
# if you installed via npm:
PATH=/opt/homebrew/bin:$PATH npm rebuild -g better-sqlite3

# if you're running from a local source clone:
cd /absolute/path/to/obsidian-brain && PATH=/opt/homebrew/bin:$PATH npm rebuild better-sqlite3
```

Adjust `PATH` so the `node` on it matches the one your client actually launches. If the rebuild itself fails with a missing-compiler error — typical when the initial `npm install` found no prebuilt binary for your Node version and the `node-gyp` fallback didn't have a C++ toolchain to use — install one:

- **macOS**: `xcode-select --install`
- **Debian/Ubuntu**: `sudo apt install build-essential python3`
- **Fedora/RHEL**: `sudo dnf install gcc-c++ make python3`

Then re-run the rebuild command above. To avoid this happening again, prefer the npm-installed path in your client config so the binary is always resolved via Node's own tooling:

```json
{
  "mcpServers": {
    "obsidian-brain": {
      "command": "npx",
      "args": ["-y", "obsidian-brain@latest", "server"],
      "env": {
        "VAULT_PATH": "/absolute/path/to/vault"
      }
    }
  }
}
```

---

## `VAULT_PATH is not set`

**Summary.** The server or a CLI command stops on startup with `VAULT_PATH is not set. Tell obsidian-brain where your Obsidian vault lives.`

**Cause.** The `VAULT_PATH` environment variable is not set in the server's process environment.

**Fix.** Provide it via one of:

- Set it in the `env` block of your MCP client config (see the JSON snippet above).
- For the CLI, export it in the shell or put it before the command: `VAULT_PATH=/path/to/vault obsidian-brain index`.

`KG_VAULT_PATH` is also accepted as a legacy alias; if both are set, `VAULT_PATH` wins. obsidian-brain doesn't read `.env` files, so the variable has to be in the process environment.

---

## First run very slow or appears to hang

**Summary.** The first invocation of any tool takes a minute or more before returning, or the CLI appears frozen.

**Cause.** On first use, the default embedding model (`bge-small-en-v1.5` at ~34 MB; the other built-in transformers.js presets range from 22 MB `english-fast` to ~280 MB `multilingual-quality`) is downloaded into the transformers.js model cache: `TRANSFORMERS_CACHE` or `HF_HOME` if either is set, otherwise the `.cache/` folder inside the installed `@huggingface/transformers` package (`node_modules/@huggingface/transformers/.cache/`; with `npx` that's inside npm's `_npx` cache). No progress is printed to stdout because stdout is the MCP transport.

**Fix.** Wait. Subsequent runs reuse the cached model and start in well under a second. If the download actually failed (network dropped, disk full, etc.) delete the partial download and retry — see [The embedding-model cache looks corrupt](#the-embedding-model-cache-looks-corrupt) for where the cache lives. The next run will re-download cleanly.

---

## Index stale after a manual edit outside Claude

**Summary.** You edited notes directly in Obsidian (or on disk) and `search` does not reflect the change.

**Cause.** The `server` watcher normally picks this up within a few seconds. If search is still stale, one of: the watcher is disabled (`OBSIDIAN_BRAIN_NO_WATCH=1`), the vault lives somewhere FSEvents/inotify can't observe (SMB, NFS, some iCloud setups), or you're running on the scheduled-index fallback which only ticks every 30 minutes. See also [Watcher not firing](#watcher-not-firing).

**Fix.** Either call the `reindex` tool from chat, or run the CLI manually:

```bash
# npm-installed:
VAULT_PATH=/path/to/vault obsidian-brain index

# local source clone:
cd /absolute/path/to/obsidian-brain && VAULT_PATH=/path/to/vault node dist/cli/index.js index
```

---

## tools/call returns `No note found matching "X"`

**Summary.** Tools are listed, but calling one with a name argument returns `No note found matching "X"`.

**Cause.** Nothing in the index matches the name. A note is found by its vault-relative path, its exact title or file name, its title in any letter case, one of its `aliases`, or (for read-only tools) part of its title. A note that isn't indexed yet — just created outside Claude, or in an excluded folder — isn't found either.

**Fix.** Call `search` or `list_notes` first and pass the result's `id` (the vault-relative path, such as `Projects/Plan.md`). Paths always resolve to exactly one note. If the note is new, see [Index stale after a manual edit outside Claude](#index-stale-after-a-manual-edit-outside-claude).

---

## tools/call returns `Multiple notes match "X"`

**Summary.** The tool rejects your input with `Multiple notes match "X". Please be more specific.` and lists up to 10 candidate notes.

**Cause.** The name has no exact match, and several notes match it in another way (different letter case, an alias, or part of their title).

**Fix.** Pass one of the paths from the candidate list instead of the short name. For example, pass `Concepts/Widget Theory.md` rather than `Widget` if both `Concepts/Widget Theory.md` and `Projects/Widget Launch.md` were listed as candidates.

---

## A tool that changes the vault refuses a partial name

**Summary.** `delete_note`, `move_note`, `edit_note` or `link_notes` fails with `No note is named "X" — it only partially matches. Did you mean: …`.

**Cause.** Tools that change the vault never act on a note found only by part of its title, even when just one note matches. Otherwise deleting `Foo` after `Foo.md` was already gone would delete `Foo Bar.md`. They still accept a path, an exact title or file name, a title in any letter case, or an alias. Read-only tools such as `read_note` still accept partial names.

**Fix.** Pass the exact path from the list in the error (for example `Projects/Foo Bar.md`).

---

## Transport closed in Jan only (Claude Desktop works fine)

**Summary.** Jan reports `Transport closed` within seconds of launching the connector; the same server works fine in Claude Desktop.

**Cause.** Jan 0.7.x ships an rmcp client with an open bug ([rust-sdk#468](https://github.com/modelcontextprotocol/rust-sdk/issues/468)) parsing SSE frames from Streamable HTTP MCP servers. This only affects HTTP transports. obsidian-brain is stdio-only at source, so if you are hitting this you have configured Jan to talk to it over HTTP (likely via an HTTP proxy or wrapper).

**Fix.** Remove the HTTP entry and add a stdio entry per [jan.md](./jan.md). The rmcp bug does not apply to stdio, and obsidian-brain is a stdio server; you only want the HTTP path if you have wrapped it in a proxy on purpose.

---

## launchd job not re-indexing

**Summary.** You set up a launchd agent for periodic reindexing on macOS, but the index never refreshes.

**Cause.** Usually the `PATH` inside the plist does not include the directory containing your `node` binary, or `VAULT_PATH` in the plist's `EnvironmentVariables` block points somewhere wrong.

**Fix.** Check the stderr log and reload the job:

```bash
tail -f /tmp/obsidian-brain-index.err
launchctl unload ~/Library/LaunchAgents/com.you.obsidian-brain.plist
launchctl load ~/Library/LaunchAgents/com.you.obsidian-brain.plist
launchctl list | grep obsidian-brain
```

If `launchctl list` shows a non-zero exit status in the second column, the most recent run failed; the stderr log will tell you why. See [launchd.md](./launchd.md) for the full plist template, including the correct `PATH` and `EnvironmentVariables` entries.

---

## systemd timer not firing

**Summary.** You set up a user-level systemd timer on Linux and no reindex ever happens.

**Cause.** Usually the service unit's `ExecStart` points at the wrong `node` binary, or the timer was written but never enabled.

**Fix.**

```bash
systemctl --user status obsidian-brain.service
journalctl --user -u obsidian-brain.service -n 50
systemctl --user list-timers | grep obsidian-brain
```

If `status=203/EXEC` appears, the kernel could not execute the `ExecStart` path — fix the `node` path in the unit file. If the timer is not in `list-timers`, you likely forgot to enable it:

```ini
# Enable and start the timer
systemctl --user enable --now obsidian-brain.timer
```

See [systemd.md](./systemd.md) for the full unit file templates.

---

## SQLite index corrupted or weird schema errors

**Summary.** Startup or queries fail with messages like `database disk image is malformed`, `no such column`, or other schema-level SQLite errors.

**Cause.** Rare but possible after a crash or power loss mid-write. Can also occur if you rolled back to an older server build whose migrations do not match the on-disk schema.

**Fix.** Quit your MCP client, delete the data directory, and restart:

```bash
rm -rf "${DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/obsidian-brain}"
```

The data directory is `DATA_DIR` if you set it, otherwise `$XDG_DATA_HOME/obsidian-brain`, otherwise `~/.local/share/obsidian-brain` — on macOS too. You will lose the SQLite index but not any vault content; the next run rebuilds it from your notes.

---

## Embeddings look wrong or search returns irrelevant results

**Summary.** `search` returns notes that seem unrelated to your query, or misses obviously-matching ones, or top semantic scores are negative.

**Cause.** Three common reasons:

1. **Stale prefix cache (most common cause for negative scores).** Vaults indexed before the bundled-seed mechanism existed, or vaults whose `embedder_capability` cache was populated by the embedder-probe-fallback path (HF unreachable + embedder loaded), can have rows with `query_prefix = NULL`. Asymmetric models (BGE/E5/mdbr-leaf-ir, including the default `english` preset) then embed both queries and documents with no prefix, sending them to different regions of the latent space than the model was trained for — cosine similarities collapse to near-zero or negative. **The current release self-heals this on next boot**: the resolver detects the stale row, promotes the bundled-seed prefixes over it, and triggers a one-time reindex (look for `embedding model X uses different query/document prefixes than before — re-embedding for accurate search` in stderr). If you want to force the rewrite without restarting, run `obsidian-brain models refresh-cache` (see "Cached model metadata is stale" below).
2. The embedding model's notion of semantic similarity does not match what you actually want (this happens often with short or jargon-heavy queries).
3. Your vault is mostly empty or stub notes, so there is not enough signal for embedding-based retrieval to work well.

**Fix.** The default `search` mode is `hybrid` — Reciprocal-Rank-Fused semantic + full-text — so both signals combine out of the box. If the hybrid result still misses literal-token matches you know are in your vault, force FTS:

```json
{ "mode": "fulltext" }
```

passed via `search`. For pure concept queries, force semantic:

```json
{ "mode": "semantic" }
```

If you want better semantic retrieval overall, switch to a larger model — the server stores the active embedding model/dim/provider in `index_metadata` and **auto-reindexes from scratch the next time it boots under a new identifier**. No `--drop` needed:

```bash
EMBEDDING_MODEL=Xenova/bge-base-en-v1.5 obsidian-brain server
# or for the Ollama path:
EMBEDDING_PROVIDER=ollama EMBEDDING_MODEL=nomic-embed-text obsidian-brain server
```

On the next startup the server logs a single reason line (`embedding model changed: X → Y — re-embedding all notes`) and rebuilds per-chunk embeddings. See [Architecture → Why local embeddings](./architecture.md#why-local-embeddings) for the bootstrap flow.

---

## index_status reports a large `notesMissingEmbeddings` count

**Summary.** `index_status` shows e.g. "2,639 / 3,867 notes indexed; 1,228 missing" and the count doesn't change across reindexes.

**Cause.** In older releases, notes whose body produced zero chunks (empty files, frontmatter-only metadata notes, embeds-only collector notes, daily notes with just `# 2026-04-25` and no body, anything shorter than `minChunkChars` after frontmatter strip) were silently dropped by the chunker. The end-of-reindex self-heal would wipe their `sync.mtime` and try again on the next pass — same empty-body, same zero chunks, infinite no-op loop. The missing count stayed pinned regardless of what embedder you used because the cause was structural, not model-specific.

**Fix.** Upgrade to a current release. The indexer now synthesises a fallback chunk from `title + tags + scalar frontmatter values + first 5 wikilink/embed targets` so daily notes etc. stay searchable by name. Notes with literally nothing to embed (no title, no frontmatter, no body) are recorded once in `failed_chunks` with reason `no-embeddable-content` and surfaced as a distinct bucket in `index_status`. After the next reindex, `notesNoEmbeddableContent` will show the count of structurally-unembeddable notes and `notesMissingEmbeddings` will reflect only genuine failures (typically <5% of any normal vault).

**Another cause: chunks that were "too long".** Older releases skipped a chunk the model rejected as too long, and transformers.js silently ignored the end of chunks that went over its limit (tables, LaTeX and CJK text pack in more tokens than the size estimate assumed). Current releases measure chunks with the model's tokenizer, split any chunk that's too long and retry, and the one-time [index repair](#after-upgrading-some-notes-are-re-embedded-index-repair) re-chunks notes affected before the upgrade. A chunk still listed with reason `too-long-unsplittable` didn't fit even after six rounds of splitting — usually one enormous unbroken line, such as pasted base64.

**Another cause: the embedding server was down during a reindex.** In older releases, an Ollama or OpenAI-compatible server that refused connections wasn't recognised as down, so every chunk was recorded as failed — and then never retried once the server was back. Current releases stop indexing when the server can't be reached and re-embed any chunk without a vector on the next pass, so this clears by itself after one reindex with the server running.

---

## After upgrading, semantic search returns `{status: "preparing"}` for a few minutes

**Summary.** After an `npx obsidian-brain@latest` upgrade, the next boot re-embeds the whole vault once.

**Cause.** The server re-embeds everything when what built the stored vectors no longer matches the current setup. It logs the reason on startup, and `index_status` repeats it under `lastReindexReasons`. The usual ones after an upgrade:

- `embedding model changed: X → Y` — the preset you use now points at a different model. For example, `english-fast` used to be `Xenova/paraphrase-MiniLM-L3-v2` and is now `MongoDB/mdbr-leaf-ir`.
- `embedding model X uses different query/document prefixes than before` — the model's query or document prefix was corrected.
- `internal data layout updated` — a release changed how the index is stored.

**Fix.** No action required. Semantic search returns `{status: "preparing"}` during the rebuild; full-text search and every non-semantic tool work throughout. A 3,000-note vault typically re-embeds in 5–15 minutes. To keep an older preset's model, set it explicitly with `EMBEDDING_MODEL` (for example `EMBEDDING_MODEL=Xenova/paraphrase-MiniLM-L3-v2`).

---

## After upgrading, some notes are re-embedded (index repair)

**Summary.** On the first start after an upgrade, the log shows `index repair: …` lines and a few notes are re-indexed in the background.

**Cause.** A one-time repair fixes what older versions left in the index:

- chunks whose end the model never read (they were over its token limit), chunks skipped as "too long", chunks sized to a long-context model's whole window, and short closing paragraphs of long sections that were left out — those notes are re-chunked, and only their new pieces are embedded; every other chunk keeps its stored vector;
- chunk line numbers counted from after the frontmatter, so search's `chunkStartLine` didn't match the file — corrected in place, reading the notes but not re-chunking or embedding them;
- vectors that weren't normalised (Ollama's embeddings endpoint returns raw vectors, which skewed search ranking) — normalised in place, no embedding;
- each note's overall vector — rebuilt from its chunk vectors, no embedding.

Your notes are only read, never written. The index is backed up first (`kg.db.before-repair-v1.bak` next to it, removed once the repair has finished), each note is repaired in one transaction, and a crash or quit resumes where it stopped. The repair runs once; tools keep working while it does, and `index_status` shows its progress under `indexRepair`.

**Check before or after.**

```bash
obsidian-brain index --check-repairs   # what it would change, and roughly how many embeddings — repairs nothing
obsidian-brain index --run-repairs     # run it again on purpose, then index
```

**Rolling back.** The index stays readable by older versions. If you go back to an older version **and use Ollama**, rebuild once with `obsidian-brain index --drop`: older versions store new Ollama vectors unnormalised while the repaired ones are normalised, and mixing the two skews ranking. (The `reindex` tool isn't enough — it only re-embeds notes that changed.)

---

## Claude only sees part of a long note

**Summary.** `read_note` returns the first part of a long note with `truncated: true`.

**Cause.** That's by design. Full mode returns the body in pages of up to 24,000 characters, and keeps the whole response under 45,000 characters so it always shows inline in Claude Code (which saves results over 50,000 characters to a file instead). Each response gives `totalLength` and `nextOffset`, and `context.next_actions` holds the exact call for the next page, so Claude normally keeps reading on its own.

**Fix.** Ask Claude to read the rest, or to call `read_note` with `offset` set to `nextOffset`. For bigger pages pass `maxContentLength` (responses can then grow to about 95,000 characters). `read_note` tells Claude Code it may return up to 100,000 characters, so those pages still show inline: for a tool that declares a size like this, Claude Code checks text results against it instead of `MAX_MCP_OUTPUT_TOKENS`.

---

## Cached model metadata is stale

**Summary.** A model author fixed an upstream config (e.g. corrected a `tokenizer_config.json` `model_max_length` that used to lie) and you want the new value picked up. The metadata cache lives forever once written — there's no automatic refetch, so you have to invalidate it explicitly.

**Fix.** Run the CLI command, then restart your MCP client:

```bash
# Invalidate every cached model metadata entry
npx obsidian-brain models refresh-cache

# Or just one model
npx obsidian-brain models refresh-cache --model Xenova/bge-small-en-v1.5
```

Output looks like:

```json
{
  "dbPath": "/Users/you/.local/share/obsidian-brain/kg.db",
  "scope": "all",
  "rowsCleared": 2,
  "nextBoot": "will refetch via metadata-resolver chain (cache miss → seed → live HF). Restart the server for the change to take effect."
}
```

After the next boot the resolver re-runs the seed → HF chain. If `dim` or the prefix changed, the existing prefix-strategy reindex trigger fires automatically; otherwise the change is invisible (metadata correction with no behaviour delta).

`refresh-cache` is cheap: ~0 HF calls for any model in the bundled seed (the bundled seed re-populates the cache instantly on next boot) and exactly 1 HF call per non-seeded BYOM id. Safe to run any time you suspect cached metadata is stale. Only edge case: if you run it OFFLINE on a non-seeded BYOM id, fallback safe defaults (512 max-tokens, no prefixes) get cached — fix by running again online, or by setting an explicit `models override`.

---

## Wrong query/document prefix shipped upstream (and you don't want to wait for an npm release)

**Summary.** MTEB's curated metadata or HuggingFace's `config_sentence_transformers.json` has a wrong prefix for a model you actually run, and the bug is silently degrading retrieval quality. Symptoms: cosine similarity for query/document pairs is much lower than expected; semantic search returns junk; the prefix strings printed by `npx obsidian-brain models check <id>` don't match what the model author documents.

**Fix.** Two options, both survive `npm update obsidian-brain`:

```bash
# Option 1: pull the latest seed from upstream main (if the fix already
# landed in the repo but isn't on npm yet). It's only installed if it's
# newer than the seed bundled with your version.
npx obsidian-brain models fetch-seed

# Option 2: hand-fix the prefix locally without waiting for any release.
npx obsidian-brain models override <model-id> \
  --query-prefix "Represent this sentence for searching relevant passages: " \
  --document-prefix ""

# Then invalidate the cache so the override takes effect on the next boot
# even for the row that was already populated:
npx obsidian-brain models refresh-cache --model <model-id>
```

Both files live in `~/.config/obsidian-brain/` (or `$XDG_CONFIG_HOME/obsidian-brain/`, or `$OBSIDIAN_BRAIN_CONFIG_DIR`, or `%APPDATA%/obsidian-brain/` on Windows). The override file is a flat JSON dict keyed on model id — easy to share via dotfiles. On the next boot the server notices the changed prefix and re-embeds the vault once. See the [CLI reference](cli.md) for every `models override` flag.

---

## Ollama: I ran `ollama pull` and now retrieval feels worse

**Summary.** Ollama tags are mutable: `ollama pull bge-m3` can replace local weights with a newer build under the same tag. obsidian-brain auto-detects this and triggers a re-embed, but only when Ollama is reachable at boot.

**How the auto-detect works.** On startup the server calls Ollama's `/api/tags` and reads the manifest digest (`sha256:…`) for your active model. The digest is stored in `index_metadata` as `embedder_identity_hash` and compared on every later boot. When it differs (because Ollama swapped weights underneath), the server logs that the model weights were updated, drops the stored vectors and re-embeds the vault, the same as a model change.

**When auto-detect doesn't fire.**

- **Ollama wasn't running at boot** — `/api/tags` failed, the digest came back null, the comparison was skipped. Fix: start Ollama, restart the server. The next boot stamps the current digest; the boot AFTER that catches any subsequent `ollama pull`.
- **You're on a very old Ollama version that doesn't return `digest` in `/api/tags`** — same skip, same fix (upgrade Ollama).
- **You want to force a rebuild right now** without waiting for the next pull:

  ```bash
  obsidian-brain index --drop
  ```

**Pinning a tag if you want stricter identity.** Ollama tags like `bge-m3` resolve to whatever the registry currently calls "latest." If you want a stable pin that obsidian-brain treats as a different model whenever it changes, pin the explicit tag:

```bash
ollama pull bge-m3:567ca40d
# then in your MCP client config:
EMBEDDING_MODEL=bge-m3:567ca40d
```

A different tag is a different model id, so changing it counts as a model switch and re-embeds the vault even when the digest can't be read.

---

## Wanting to register a model that MTEB doesn't track

**Summary.** You're running an obscure HF model (research preview, fork, or a community Ollama model) that's not in the bundled seed. Without registration, every first-use boot triggers a live HF fetch (slow), and prefix resolution falls back to Tier 3 README fingerprinting (often wrong on long-form READMEs).

**Fix.** Use `models add` to register the model with its load-bearing fields:

```bash
npx obsidian-brain models add my-org/exotic-embedder \
  --max-tokens 4096 \
  --query-prefix "Query: " \
  --document-prefix "Document: "
```

When all three fields are specified, the resolver short-circuits the HF lookup entirely for this id — your override IS the metadata. `models add` refuses if the id is already in the seed (use `models override` to patch existing entries) or already has an override (use `models override <id> --remove` to clear first, then `add` again). No silent overwrites.

---

## tools/list returns -32603 Cannot read properties of undefined (reading '_zod')

**Summary.** The client gets JSON-RPC error `-32603` with the message `Cannot read properties of undefined (reading '_zod')` when listing tools.

**Cause.** A tool handler somewhere uses the deprecated single-argument form `z.record(x)`. Newer Zod versions require the two-argument form `z.record(z.string(), x)`.

**Fix.** In the handler file, change:

```ts
z.record(someSchema)
```

to:

```ts
z.record(z.string(), someSchema)
```

Rebuild and restart the client. This is rare in our code (we have fixed it once already), but worth knowing if you are writing your own tools against the same SDK.

---

## Race condition: edit appears in Claude but not in search for 30 min

**Summary.** You wrote a note via an MCP tool. It shows up on disk and in Obsidian immediately, but `search` does not find it until much later.

**Cause.** The write tool refreshes the affected file in the index immediately after the write succeeds, and the live watcher catches it on disk as a second-chance. If both failed (transient SQLite lock, filesystem error, or watcher disabled on a vault FSEvents can't observe), the file won't show up in search until the next scheduled pass from launchd or systemd — which only runs if you've set up a timer-based fallback, otherwise never.

**Fix.** Check the MCP server log for a re-index error near the time of the write:

```bash
tail -n 200 ~/Library/Logs/Claude/mcp-server-obsidian-brain.log
```

You can force a refresh immediately by calling the `reindex` tool, or by running the CLI command shown in the "Index stale" section above.

---

## Watcher not firing

**Summary.** `obsidian-brain server` is running but edits made in Obsidian don't show up in `search` until you call `reindex` manually.

**Cause.** One of:

1. Vault on a network drive. macOS FSEvents and Linux inotify don't reliably observe changes on SMB/NFS shares (and iCloud Drive is its own mess). Workaround: set `OBSIDIAN_BRAIN_NO_WATCH=1` and use a scheduled `obsidian-brain index` via launchd / systemd instead.
2. `OBSIDIAN_BRAIN_NO_WATCH=1` is set somewhere you forgot about — inherited from a shell, a launchd `EnvironmentVariables` block, or a systemd `Environment=` line.
3. Obsidian's own save debounce is longer than our reindex debounce. If the file hasn't actually landed on disk yet, chokidar can't see it. Check Obsidian → Settings → Files and links.
4. The file isn't a `.md`. The watcher ignores everything else by design.

**Fix.** First confirm the watcher started — on stderr you should see a line like:

```
obsidian-brain: watching /absolute/path/to/vault for changes
```

If that line is missing, check `OBSIDIAN_BRAIN_NO_WATCH`. If it's present, the issue is one of the platform causes above.

---

## Embedding dimension mismatch error on startup

**Summary.** Server aborts with an error about embedding dimensions not matching the stored index.

**Cause.** You're running an old server and changed `EMBEDDING_MODEL` to a model whose output dimensionality differs from the stored index (e.g. 384 → 768). Older servers couldn't auto-migrate across dim changes.

**Fix.** Upgrade to a current release. The server records the active model and its dimensions in the `index_metadata` table and, when either differs on startup, drops the stored vectors and rebuilds them with the new model. No `--drop` flag required; just set the new env var and restart:

```bash
EMBEDDING_MODEL=Xenova/bge-base-en-v1.5 obsidian-brain server
```

If you are stuck on an older release and cannot upgrade, delete the data directory and let the fresh index build under the new model (vault content is untouched):

```bash
rm -rf "${DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/obsidian-brain}"
```

---

## Collecting MCP server logs

**Summary.** You're debugging a hang, a timeout, or weird tool output and want to see what the server actually did.

**Where the logs live.**

- **macOS (Claude Desktop)**: `~/Library/Logs/Claude/mcp-server-obsidian-brain.log`
- **Windows (Claude Desktop)**: `%APPDATA%\Claude\logs\mcp-server-obsidian-brain.log`
- **Linux (Claude Desktop)**: `~/.config/Claude/logs/mcp-server-obsidian-brain.log`
- **Other clients** (Cursor, Jan, VS Code, Cline, Zed, etc.): each writes to its own location — check the client's own logs directory.

**What the log contains.** Every inbound `Message from client` and outbound `Message from server` line is logged with an ISO timestamp. Each tool call has a matching `id` on both sides.

**Quick way to see round-trip times per tool call.** Extract just the `tools/call` requests and their matching responses with the time delta:

```bash
grep -E 'Message from (client|server)' ~/Library/Logs/Claude/mcp-server-obsidian-brain.log \
  | grep -E '"method":"tools/call"|"result":|"error":' \
  | awk -F'[T"]' '{print substr($0,1,23), $0}'
```

If request `id=N` has a `Message from client` and then a `Message from server` with the same `id` milliseconds later, the server responded fast. If there's a big gap between the client message and the server's response, the server was busy. **If there's NO server response at all for an `id`, the server never received it** — that's a client-side transport problem, not ours.

**Note**: tool calls time out after 30 seconds (`reindex` after 10 minutes). If the server hits that internally, it returns a visible error rather than hanging silently. Set `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS=<millis>` to change it for every tool except `reindex`, or `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS_<TOOL>` (for example `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS_REINDEX`) for one tool.

---

## Tool calls hang for 4 minutes then time out client-side

**Summary.** A tool call appears to hang until your MCP client gives up with a "No result received" message after ~4 minutes. Subsequent calls in the same session also hang. Restarting the client fixes it.

**Cause.** Almost always a client-side stdio transport stall, not a server-side hang. Both Claude Desktop and some other MCP clients have intermittent buffer/write issues where a request you think you sent never actually makes it down the pipe. The server sits there waiting; the client's internal timeout eventually trips.

**How to tell.** Compare the request `id` in the client's log against the server log at the path above. If the request never appears in the server log's `Message from client` lines, the server never saw it — confirms it's a client issue.

**Fix / mitigation.**

- Restart the MCP client (⌘Q in Claude Desktop, then reopen).
- The server itself times out any tool handler that runs longer than `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS` (default 30000; `reindex` gets 10 minutes) and returns an actionable error. So a future hang that IS server-side will surface much faster.
- If it's reproducible, please attach the server log (macOS path above) to an issue at <https://github.com/sweir1/obsidian-brain/issues>.

---

## Running multiple MCP clients against the same vault

**Summary.** You have `obsidian-brain` configured in two clients (e.g. Claude Desktop AND Cursor) pointing at the same `VAULT_PATH`.

**How it works.** Each MCP client spawns its own `obsidian-brain server` process. Both processes share the vault directory and the default `DATA_DIR`, which means they share the SQLite index file.

**Correctness.** Fine. SQLite is in WAL mode plus a 5-second `busy_timeout`, so concurrent writers serialise cleanly instead of throwing `SQLITE_BUSY`. Reads from one process don't block writes from the other.

**Use the same embedding settings in every client.** The index stores which embedding model built it. A server that starts with a different `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL` or `EMBEDDING_PRESET` treats that as a model switch: it drops every stored vector and rebuilds the index for its own model, and the other client then does the same on its next start. Copy the embedding variables exactly between client configs, or give each client its own `DATA_DIR` if you really want two different models.

**Efficiency caveats.**

- Both processes run a startup catchup reindex on boot → duplicate work on every relaunch. Set `OBSIDIAN_BRAIN_NO_CATCHUP=1` in the less-used client's config to skip it there.
- Both chokidar watchers fire on every file change → duplicate live-reindexing. Set `OBSIDIAN_BRAIN_NO_WATCH=1` in one of the client configs if you want only one watcher live.
- Each process loads its own embedder (~200 MB RAM, the model files on disk are shared through the transformers.js cache, so there's only one download).

**If you hit `SQLITE_BUSY` despite the timeout**: one of your processes is holding a very long write transaction. Most likely a stuck catchup indexing a huge backlog. `OBSIDIAN_BRAIN_NO_CATCHUP=1` in all but one client fixes it.

---

## Ghost entries in `detect_themes` after deleting a note

**Summary.** `detect_themes` lists a cluster member that no longer exists on disk — the file was deleted but the id keeps showing up. `reindex` didn't clean it up either.

**Cause.** Older `delete_note` cascaded to nodes, edges, embeddings, and sync state — but NOT to the `communities` table. The deleted note's id stayed in the JSON `node_ids` array of whichever community it belonged to. Since the incremental index run skipped community-refresh when nothing was indexed, the ghost persisted indefinitely.

**Fix.** Upgrade to a current release. Deleting a note now removes it from every cached cluster, `detect_themes` drops any member that no longer exists (and reports how many in `staleMembersFiltered`), and `reindex` recomputes the clusters whenever a `resolution` is passed or a deletion is detected.

To clean up existing ghosts after upgrading, run once:

```bash
VAULT_PATH=/path/to/vault obsidian-brain index --resolution 1.0
```

The `--resolution` argument is the explicit-intent signal that forces the community refresh. Any positive value works — `1.0` is the default Louvain resolution.

**Related change.** `detect_themes` no longer accepts a `resolution` parameter — it was silently ignored before. To recompute with a different resolution, call `reindex({ resolution: X })` first, then `detect_themes` to read the updated cache.

---

## dataview_query returns "Dataview plugin not installed"

**Summary.** The tool returns an error like *"The Dataview community plugin is not installed or not enabled in this vault. Install it from Settings → Community plugins and retry."*

**Cause.** The companion plugin proxies DQL through Dataview's own `api.query()`. If the Dataview plugin isn't installed (or isn't enabled) in the same vault, the companion responds with HTTP 424 and the server surfaces the remediation text.

**Fix.**

1. Open Obsidian → Settings → Community plugins → Browse → search "Dataview" (by blacksmithgu) → install → enable.
2. Reload Obsidian. The companion checks for Dataview via the plugin global at request time; a fresh install occasionally needs a reload before `app.plugins.plugins.dataview.api` appears.
3. Re-run the tool.

Dataview and obsidian-brain companion are independent plugins — you need both enabled.

---

## dataview_query requires companion plugin v0.2.0+

**Summary.** The tool fails fast with *"dataview_query requires the companion plugin v0.2.0 or later. Your installed plugin version is 0.1.x."*

**Cause.** The server reads a `capabilities: string[]` field from the plugin's discovery file and gates `dataview_query` on the `"dataview"` capability *before* making the HTTP call. v0.1.x plugins don't advertise this capability, so the server refuses rather than opaque-404ing at `/dataview`.

**Fix.** Upgrade the plugin:

- **BRAT** — open the BRAT command palette → `Plugins: Check for updates` → confirm `obsidian-brain-companion` is on v0.2.0.
- **Manual** — download `main.js` + `manifest.json` from the [latest plugin release](https://github.com/sweir1/obsidian-brain-plugin/releases/latest), overwrite the existing files under `{VAULT}/.obsidian/plugins/obsidian-brain-companion/`, then disable + re-enable the plugin under Settings → Community plugins so the HTTP server rebinds with the new route table.

After the plugin restarts, its `discovery.json` will contain `"capabilities": ["status", "active", "dataview"]` and the tool works.

---

## dataview_query timed out but the query still runs in Obsidian

**Summary.** `dataview_query` returns *"Dataview query exceeded timeoutMs=30000. The query is still running inside Obsidian (Dataview has no cancellation API). Add LIMIT to your DQL or raise timeoutMs."*

**Cause.** Dataview's `api.query()` does not accept an AbortSignal or a timeout parameter. The server's `timeoutMs` is a bound on the HTTP wait only — when it fires, the plugin side keeps working on the original query until it completes, at which point its response is simply discarded. For very large vaults or broad queries, this can burn CPU for minutes.

**Fix.**

1. **Add `LIMIT N`** to your DQL — almost any TABLE / LIST query benefits from `LIMIT 100`. DQL evaluates LIMIT server-side inside Dataview, so the work stops early.
2. **Narrow the FROM clause** — prefer `FROM #specific-tag` over bare `FROM ""`, or restrict by folder via `FROM "2024/journal"`.
3. **Raise `timeoutMs`** only if the query is genuinely expensive and you're willing to wait; retrying with a larger budget doesn't speed up the current in-flight query since it's still running.

The companion plugin serialises `/dataview` requests — a second call queues behind the first, so retries don't stack CPU load. Concurrency is one in-flight query at a time per plugin.

---

## `apply_edit_preview` fails with "file has changed since preview"

You called `edit_note({ dryRun: true })`, got a `previewId`, but between then and `apply_edit_preview(previewId)` the target file was modified (either by you, Obsidian's autosave, or another tool call). The preview's cached `originalContent` no longer matches what's on disk, and the tool refuses to apply rather than clobber intervening changes.

**Fix:** regenerate the preview. Re-call `edit_note({ dryRun: true, ...same args... })` — you'll get a fresh `previewId` computed against the current file content. Then `apply_edit_preview(newPreviewId)`.

Preview TTL is 5 minutes. If you wait longer than that between dry-run and apply, you'll see `"Preview <previewId> not found or expired"` instead — same fix.

---

## A write tool refuses a path ("uses ..", "outside the vault", "hidden folder")

**Summary.** `create_note`, `move_note`, `edit_note`, `delete_note`, `link_notes` or `apply_edit_preview` fails with an error such as `destination "../x.md" uses ".."`, `… is outside the vault`, `… contains a drive letter` or `… is inside a hidden folder`.

**Cause.** Every tool that writes a file only writes inside the vault. A path is refused if it contains `..`, a drive letter or network path, a control character, or a hidden (dot-prefixed) folder or file such as `.obsidian` or `.git` — those hold Obsidian's settings and plugins, never notes. This stops an AI client from being steered (by text in a note or a web page) into writing anywhere else on your disk.

**Fix.** Use a path inside the vault, relative to its root: `Projects/Plan.md`, or `/Projects/Plan.md` (a leading `/` means the vault root). Folders you've symlinked into the vault work normally.

On Windows, a new note or folder also can't use a name Windows reserves — `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with or without an extension — or end in a dot or space, or contain `< > : " | ? *`. Pick another name; existing notes with such names can still be read and edited.

**About symlinks.** A symlink you create inside the vault can point outside it, and obsidian-brain follows it just as Obsidian does: notes there are indexed and searchable, and tools can edit them. A symlink that points somewhere *inside* the vault (or back to a parent folder) isn't followed — those notes are indexed once, at their real path — so loops and duplicates can't happen. No tool can create a symlink, so only you can add one.

---

## `move_note` says the destination "already exists"

**Summary.** `move_note` fails with `<path> already exists; choose another destination or move that file first`.

**Cause.** A move never replaces an existing file — doing so would silently delete it. (Renaming only the letter case, `Note.md` → `note.md`, is fine; that's the same file.)

**Fix.** Pick a different destination, or move or rename the existing file first. `dryRun: true` shows where a note would go and which links would change, without touching anything.

---

## `edit_note` says the frontmatter "isn't valid YAML"

**Summary.** `edit_note` in `patch_frontmatter` mode (or `move_note` updating a `title:`) fails with `the note's frontmatter isn't valid YAML (…)`.

**Cause.** Property edits change only the one property, leaving the rest of the block exactly as written. That needs the block to be valid YAML; rather than guess and rewrite a broken block, the edit is refused. Obsidian shows the same note's properties as invalid too.

**Fix.** Open the note and fix the frontmatter — usually an unclosed `[` or quote, or a tab used for indentation. The error message names the problem.

---

## `index_status` shows a `language_mismatch` warning

**Summary.** `index_status` returns `warnings: [{ code: "language_mismatch", … }]`.

**Cause.** A sample of your notes doesn't look English (any non-Latin script, or Latin-script text whose common words aren't English, such as Croatian or French), but the index uses an English-only model. Search works much better with a model trained on your notes' language.

**Fix.** Set `EMBEDDING_PRESET=multilingual-quality` (or `multilingual` for a smaller ~135 MB download, or `multilingual-ollama` / `multilingual-openai` if you run a local embedding server) in your MCP client config and restart. The vault re-indexes automatically. `obsidian-brain models recommend` picks between these for you.

---

## `edit_note({ mode: "replace_window" })` returns `NoMatch`

Your `search` string didn't match anything in the target file. Three common causes: (a) the file content changed since you read it, (b) the search string has subtle whitespace / punctuation drift, (c) you're editing a note that was re-generated and the anchor text no longer exists.

**Quick fix — retry with `from_buffer`:**

```json
edit_note({ "name": "foo.md", "from_buffer": true })
```

When `replace_window` fails with `NoMatch`, obsidian-brain buffers the proposed `content` + `search` under the file path. A follow-up call with `from_buffer: true` retrieves the buffered content and retries with `fuzzy: true, fuzzyThreshold: 0.5` — tolerant enough to match through whitespace drift and minor wording changes.

**Manual alternative:** re-issue the original call with `fuzzy: true` + a lower `fuzzyThreshold` (e.g. `0.5`) yourself, tightening the `search` string to match what's actually in the file.

Buffer TTL is 30 minutes; per-entry content cap is 512 KB. If your `replace_window` content is larger than that, the buffer refuses to accept it — the tool response will include a `reason` field explaining why.

---

## Claude Desktop / Jan can't find node or npx

**Symptom.** The client's MCP log shows `spawn npx ENOENT` or `spawn node ENOENT`.

**Cause.** GUI apps on macOS inherit a minimal PATH (`/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin`) and don't see `/opt/homebrew/bin` where Homebrew installs node.

**Fix.**

```bash
sudo mkdir -p /usr/local/bin
sudo ln -sf "$(which node)" /usr/local/bin/node
sudo ln -sf "$(which npx)" /usr/local/bin/npx
```

Then restart the client. **Alternative:** use absolute paths in the client config (`"command": "/opt/homebrew/bin/npx"`). The symlink is preferred because it survives config-shape churn across client updates.

---

## macOS: vault reads fail or the embedding-model download hangs silently

**Symptom.** The server starts but `search` returns zero results, or the first-boot model download never finishes (no progress in the log).

**Cause.** macOS Full Disk Access not granted to the client. obsidian-brain inherits the client's filesystem privileges.

**Fix.** Open **System Settings → Privacy & Security → Full Disk Access**, enable the client (Claude Desktop / Jan / Cursor / etc.), then quit and relaunch the client.

Note: granting *Files & Folders* access for the specific vault folder is not sufficient — transformers.js downloads the model to a cache path that usually falls outside any per-folder grant. Full Disk Access is required.

---

## npx is launching an old version

**Symptom.** Logs show obsidian-brain starting under an older version even though npm shows a newer one as `latest`.

**Cause.** npx caches resolved versions under `~/.npm/_npx`. If the cached entry for `obsidian-brain` is stale and the config uses `npx obsidian-brain` (no `@latest`), npx reuses the cache.

**Fix.**

```bash
rm -rf ~/.npm/_npx
```

Then restart the client. **Prevention:** always use `obsidian-brain@latest` in your client config — the `@latest` tag forces npx to re-resolve from npm on every launch. All config examples in this repo use `@latest` for this reason.

---

## The embedding-model cache looks corrupt

**Symptom.** `onnxruntime` errors, or `Invalid model file` at boot.

**Cause.** An interrupted model download left a truncated file in the transformers.js cache.

**Fix.** Delete the cache directory and let it re-download:

```bash
# If you set TRANSFORMERS_CACHE (or HF_HOME), the models live there, one
# folder per model id, e.g.:
rm -rf "${TRANSFORMERS_CACHE:?}/Xenova/bge-small-en-v1.5"
# Otherwise they live inside the installed @huggingface/transformers package.
# For a global npm install:
rm -rf "$(npm root -g)/obsidian-brain/node_modules/@huggingface/transformers/.cache"
# For npx, find the copy in npm's npx cache:
find ~/.npm/_npx -path '*@huggingface/transformers/.cache' -type d -prune
```

`DATA_DIR` holds the index database, not the model files. When loading fails with one of these corrupt-file errors, obsidian-brain clears that model's cache folder and retries once by itself, so a manual delete is only needed if that retry fails too.

Then restart the client. First boot will re-download (~34 MB for the english preset, ~135 MB for multilingual).

---

## Server crashes silently — no error in the MCP log

**Summary.** The MCP client (Claude Desktop / Claude Code / Cursor / Jan / etc.) shows the connector as disconnected and there's no useful error in `~/Library/Logs/Claude/mcp-server-obsidian-brain.log`. Just the boot banner and silence.

**Cause.** Three known failure classes:

1. **Top-level native-module load failure** (`better-sqlite3` / `sqlite-vec` ABI mismatch after a Node version change). The preflight wrapper records to `~/.cache/obsidian-brain/last-startup-error.log`.
2. **Unhandled async rejection** (something throws after `startServer()` returns — chokidar event handler, MCP SDK callback, transitive-dep EventEmitter, fire-and-forget block). Global error nets record the same crash log file.
3. **`npm 11.x` stdio-pipe bug under `npx -y obsidian-brain@latest`**. External — can't fix from inside our code; the workaround is in the next subsection.

**Fix.**

1. **First, check `~/.cache/obsidian-brain/last-startup-error.log`.** Both preflight and the global error nets write to that file synchronously, so it survives any Claude Desktop logger truncation. The header lines tell you which crash class:
   - `module: better-sqlite3` / `module: sqlite-vec` (under `# obsidian-brain native-module load failure`) → ABI mismatch, see [`ERR_DLOPEN_FAILED` section](#err_dlopen_failed-node_module_version-mismatch).
   - `type: uncaught-exception` / `type: unhandled-rejection` → an async error escaped a handler. The stack trace is in the same file. Open a GitHub issue with that file's contents.

2. **If the file doesn't exist OR has no useful trace, enable debug mode:**
   ```jsonc
   {
     "mcpServers": {
       "obsidian-brain": {
         "command": "npx",
         "args": ["-y", "obsidian-brain@latest", "server"],
         "env": {
           "VAULT_PATH": "/path/to/your/vault",
           "OBSIDIAN_BRAIN_DEBUG": "1"
         }
       }
     }
   }
   ```
   Restart your MCP client. The log now shows a step-by-step trace of every startup phase:
   ```
   obsidian-brain debug [+65ms]: preflight: starting native-module checks
   obsidian-brain debug [+66ms]: preflight: better-sqlite3 loaded successfully
   obsidian-brain debug [+115ms]: cli: 'server' subcommand action entered
   obsidian-brain debug [+117ms]: createContext: entry, calling resolveConfig
   obsidian-brain debug [+125ms]: startServer: server.connect returned — transport is live
   obsidian-brain debug [+125ms]: background: dbIsEmpty branch — first-boot, calling ensureEmbedderReady
   …
   ```
   The **last line before silence** is the step that hung or crashed. Include it in any bug report.

3. **If debug mode shows the server reached `server.connect returned` but nothing happened after that** — and you're using `npx -y obsidian-brain@latest` — you're hitting the npm 11.x stdio bug. Workaround: install globally (`npm install -g obsidian-brain`) and launch it with `node` instead of `npx`, so npm isn't between the client and the server:
   ```jsonc
   "command": "node",
   "args": ["/absolute/path/to/node_modules/obsidian-brain/dist/cli/index.js", "server"]
   ```
   `npm root -g` prints the folder that holds `obsidian-brain`. To update later, run `npm install -g obsidian-brain@latest`.

## Ollama BYOM model not pulling (custom `EMBEDDING_MODEL`)

**Symptom:** when you set `EMBEDDING_PROVIDER=ollama` plus a custom `EMBEDDING_MODEL=user/custom-fork` (not from a known preset), the server refuses to auto-pull and the MCP response / CLI stderr shows:

```
Ollama model 'user/custom-fork' is not pulled and auto-pull was skipped.
Reason: third-party namespace 'user' is not in the auto-pull allowlist
(only Ollama's official 'library' models auto-pull by default for BYOM).
To fix:
  1. Run manually: ollama pull user/custom-fork
  2. Or opt in: OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL=1
  3. Or switch to a preset: EMBEDDING_PRESET=multilingual-ollama (uses qwen3-embedding:0.6b)
```

**Why this happens:** Ollama itself has no built-in "verified-model" trust gate ([ollama/ollama#11941](https://github.com/ollama/ollama/issues/11941) tracks a proposed but unshipped "Secure Mode"; CVE-2024-37032 was a real path-traversal exploit via crafted manifests). To prevent silently downloading arbitrary user-named artifacts from third-party namespaces, obsidian-brain auto-pulls only:

- Preset-known models (when `EMBEDDING_PRESET=multilingual-ollama` is set — `qwen3-embedding:0.6b` auto-pulls)
- Bare model ids with no `/` (Ollama's official `library` namespace — `nomic-embed-text`, `bge-m3`, `qwen3-embedding:0.6b` all auto-pull)
- `library/<name>` explicitly-prefixed ids (also official — `library/llama3:8b` auto-pulls)

Anything with a third-party namespace prefix (`user/fork`, `myregistry.com/team/model`) requires the explicit opt-in env var.

**Three fixes, in order of preference:**

1. **Run the pull manually** — fast, no config change needed:
   ```bash
   ollama pull user/custom-fork
   ```
   Then restart your MCP client.

2. **Opt in to BYOM auto-pull** — set `OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL=1` in your MCP client's env block. Future BYOM models will auto-pull on first boot. This is the right choice if you regularly try different forks.

3. **Switch to a preset** — if the BYOM model isn't load-bearing, `EMBEDDING_PRESET=multilingual-ollama` (or any other listed preset) covers the common cases and continues to auto-pull by default.

Note: the master kill-switch `OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL=0` overrides ALL auto-pull (including presets and library models) and falls back to a "HTTP 404 — try: ollama pull <model>" error path.

## llama.cpp / LM Studio / OpenAI-compatible server: search stays "preparing" or errors

**Summary.** With `EMBEDDING_PROVIDER=llamacpp` (or `openai-compatible`, `lmstudio`, `vllm`, `tei`), search returns a "preparing" message that never clears, or errors mention the embedding server.

**Cause.** obsidian-brain doesn't start or download anything for this provider. The server at `EMBEDDING_BASE_URL` (default `http://localhost:8080`) must already be running, with embeddings enabled.

**Fix.**

```bash
curl -s http://localhost:8080/v1/embeddings \
  -H 'Content-Type: application/json' \
  -d '{"input":"hello","model":"x"}' | head -c 200
```

- **Connection refused:** start the server, or point `EMBEDDING_BASE_URL` at the right host/port. A trailing `/v1` is fine either way.
- **404:** for `llama-server`, start it with `--embedding`. For LM Studio, load an *embedding* model.
- **Errors on long notes:** obsidian-brain splits a chunk the server rejects as too long and retries the halves, so occasional "too long" errors in the log are expected and nothing is lost. If they're constant, the server's context (`-c` for llama-server) is much smaller than it reports; obsidian-brain reads llama.cpp's `-c` from `/props` and budgets chunks to it, and for other servers you can raise the context size or set `OBSIDIAN_BRAIN_MAX_CHUNK_TOKENS`.
- **Hugging Face TEI:** start it with `--auto-truncate=false`. By default its `/v1/embeddings` silently drops whatever doesn't fit, which obsidian-brain can't detect.
- **Qwen3-Embedding returns poor results:** start llama-server with `--pooling last` (see [Embedding model](embeddings.md#alternative-provider-llamacpp-and-other-openai-compatible-servers)).

---

## "Failed to parse GITHUB_REGISTRIES_PROXY" in CI runs

**Symptom:** the repo's Dependabot Updates workflow logs `Failed to parse GITHUB_REGISTRIES_PROXY environment variable` on every run. PR creation succeeds (Dependabot still opens version-bump and security PRs), but the workflow-runner step records the warning.

**Why:** known benign warning from GitHub's hosted Dependabot runner — tracked upstream at [dependabot/dependabot-core#13328](https://github.com/dependabot/dependabot-core/issues/13328). The runner emits the line when no `registries:` section is defined in `.github/dependabot.yml`. There is no repo-side fix; the warning does not affect Dependabot's behavior.

**Action:** none. Ignore the line. When upstream ships a fix the warning will stop appearing.

## Still stuck?

If none of the above matches, the places to look next are:

- **`~/.cache/obsidian-brain/last-startup-error.log`** — the synchronous crash log. The preflight wrapper writes native-module load failures here; the global error nets write uncaught-exception / unhandled-rejection here too. It survives logger truncation that the MCP client's stderr capture is prone to.
- **The Claude Desktop MCP log** at `~/Library/Logs/Claude/mcp-server-obsidian-brain.log` (macOS) or the equivalent on your platform. With `OBSIDIAN_BRAIN_DEBUG=1` set in the env block, the stderr trace will include every startup checkpoint — the last line before any silent failure tells you exactly which step the server reached. For other clients, consult that client's own log location.
- **The GitHub issues tracker** at [https://github.com/sweir1/obsidian-brain/issues](https://github.com/sweir1/obsidian-brain/issues). Search for your error text first; if nothing matches, open a new issue. Include:
  - Output of `~/.cache/obsidian-brain/last-startup-error.log` (or note that it doesn't exist)
  - The boot-banner line from the MCP log (it has Node version, ABI, npm version, platform)
  - The full debug trace (with `OBSIDIAN_BRAIN_DEBUG=1` enabled)
  - Your MCP client and version
