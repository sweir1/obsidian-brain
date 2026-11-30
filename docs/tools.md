---
title: Tool reference
description: All 19 MCP tools obsidian-brain exposes — arguments, behaviour, examples.
---

# Tool reference

All <!-- GENERATED:tool-count -->19<!-- /GENERATED:tool-count --> tools, grouped by intent. Every tool description below includes a one-line Claude prompt you can copy-paste into chat to nudge routing in the right direction.

Tools marked **requires companion plugin** only work when the [companion Obsidian plugin](plugin.md) is installed and Obsidian is running. Every other tool works standalone against the vault on disk.

## Find

### `search`

Find notes by meaning (chunk-level semantic similarity) or by exact text (SQLite FTS5 with Porter stemming + BM25 `title:body = 5:1`). The default `hybrid` mode fuses both rankings via Reciprocal Rank Fusion.

<!-- GENERATED:tool:search -->
| Arg | Type | Description |
|---|---|---|
| `query` | string | Natural-language query or keyword phrase. Must not be blank. |
| `mode` | `"hybrid"` \| `"semantic"` \| `"fulltext"`? | Default `hybrid`. Semantic-only queries chunk vectors; fulltext-only queries FTS5. |
| `limit` | number? | Max results to return. Default 20. |
| `unique` | `"notes"` \| `"chunks"`? | Default `"notes"` (one row per note). Set `"chunks"` for raw chunk rows with chunkHeading, chunkStartLine, chunkExcerpt. |
<!-- /GENERATED:tool:search -->

The response is wrapped as `{data, context}` — `context.next_actions` suggests the most useful follow-up call (e.g. `read_note(top hit)`, `find_connections(top-3)`, or a simplified query retry on zero hits). Clients that ignore `context` keep working.

`unique: 'chunks'` (with `hybrid` or `semantic`) returns chunk metadata (including `chunkHeading`, `chunkStartLine`, `chunkExcerpt`); `fulltext` is note-level only and ignores it. `chunkStartLine` is the line in the file, counting frontmatter — the same numbering `edit_note`'s `at_line` uses. FTS5 queries containing `-`, `:`, `/`, or parens are auto-phrase-quoted, so a query like `foo-bar-baz` works. A blank query is rejected.

> *"Use `search` to find notes semantically about supply-chain tax."*

### `list_notes`

List notes, optionally filtered by directory, tag, or link-target status.

<!-- GENERATED:tool:list_notes -->
| Arg | Type | Description |
|---|---|---|
| `directory` | string? | Restrict to notes under this subdirectory prefix. |
| `tag` | string? | Restrict to notes with this tag, in frontmatter `tags` or inline as `#tag` in the body. A leading `#` is optional; matching is case-insensitive. |
| `limit` | number? | Max results to return. Default 100. |
| `includeStubs` | boolean? | Default `true`. Set `false` to exclude unresolved wiki-link targets. |
<!-- /GENERATED:tool:list_notes -->

> *"Use `list_notes` to list every note under `Projects/` tagged `#active`."*

### `read_note`

Read a note's metadata (and optionally its full body). Fuzzy-matches filenames, so "Q4 planning" resolves to `Meetings/2025-Q4 planning.md` if unambiguous.

<!-- GENERATED:tool:read_note -->
| Arg | Type | Description |
|---|---|---|
| `name` | string | Path, filename, or fuzzy match for the note to read. |
| `mode` | `"brief"` \| `"full"`? | Default `"brief"` (metadata + linked-note titles). `"full"` adds the body + edge context. |
| `maxContentLength` | number? | In `full` mode, max body characters per page. Default 24000. |
| `offset` | number? | In `full` mode, body character offset to start reading from. Default 0. Pass the previous response's `nextOffset` to read the next page. |
| `frontmatterKeys` | array? | Return only these frontmatter keys — e.g. ones listed in `frontmatterOmittedKeys` when a large frontmatter was trimmed. |
<!-- /GENERATED:tool:read_note -->

In `full` mode the body comes back one page at a time: up to `maxContentLength` characters (default 24,000) starting at `offset` (default 0). Each page ends on a line break when one falls in the last 20% of the window, and never splits an emoji or other surrogate pair. Alongside `content`, `data` carries:

- `totalLength` — the full body length in characters.
- `offset` — where this page starts (moved back one character if the requested offset fell inside a surrogate pair).
- `nextOffset` — where the next page starts, or `null` when this page reaches the end.
- `truncated` — `true` when more of the body remains.
- `outgoingTotal` / `incomingTotal` — full edge counts, and `edgesTrimmed` — `true` when the `outgoing` / `incoming` lists were cut short (see below).

When `truncated` is `true`, the first `context.next_actions` entry is the exact follow-up call, `read_note` with `offset` set to `nextOffset` (and the same `maxContentLength`, if you passed one), with a reason such as `Body truncated: call read_note with offset=23987 to read the rest (23987 of 60000 characters shown)`. Joining the pages in order reproduces the body exactly. An `offset` past the end returns empty `content` with `nextOffset: null`, not an error.

The whole response, pretty-printed JSON included, stays under 45,000 characters, because Claude Code saves any MCP result over 50,000 characters to a file instead of showing it inline. If the page plus edges plus hints would go over, the `outgoing` / `incoming` lists are trimmed first (and the matching `context.state` link lists with them), then the body page shrinks — but not below 4,000 characters (or your `maxContentLength`, if smaller) while the frontmatter can be left out instead; either way `nextOffset` still points at the first character not returned. Passing a larger `maxContentLength` raises that limit to fit the page, up to 95,000 characters. `read_note` declares `anthropic/maxResultSizeChars: 100000` in its tool `_meta` so those larger pages also stay inline in Claude Code.

Large frontmatter is capped in both modes. Dataview inline `key:: value` fields count as frontmatter, so a field-heavy note would otherwise repeat most of its body as metadata. When the frontmatter is over about 8,000 characters, only the keys that fit are returned, and `data` adds:

- `frontmatterTrimmed` — `true`.
- `frontmatterKeysTotal` — how many keys the note really has.
- `frontmatterOmittedKeys` — the names of the keys left out (the list itself is capped at about 4,000 characters; `frontmatterOmittedKeysTruncated: true` when it was cut short).

Pass `frontmatterKeys: ["key", …]` to get exactly those keys, with full values (still subject to the same cap).

Pages after the first (`offset` > 0) don't repeat what page 1 returned: the `outgoing` / `incoming` lists come back empty with `edgesOmitted: true` (`outgoingTotal` / `incomingTotal` keep the real counts), and frontmatter over about 1,000 characters comes back as `{}` with `frontmatterOmitted: true` and `frontmatterKeysTotal`. None of these fields appear for an ordinary note.

Brief mode stays under the same 45,000-character budget: when the edge lists are too long they are trimmed, and only then does `data` add `edgesTrimmed: true` with `outgoingTotal` / `incomingTotal`. Brief mode ignores `offset` and `maxContentLength`. Both modes are wrapped as `{data, context}` with `next_actions` hints, e.g. `create_note` for unresolved `[[links]]` and `find_connections` for outgoing neighbours.

> *"Use `read_note` to open the note called 'Q4 planning' with `mode: 'full'`."*

## Map the graph

### `find_connections`

N-hop link neighborhood around a note. Returns the notes it links to or is linked from, nearest first (`{id, title}` each), or the full subgraph (`{nodes, edges}`) for visualization.

<!-- GENERATED:tool:find_connections -->
| Arg | Type | Description |
|---|---|---|
| `name` | string | Starting note (path or fuzzy match). |
| `depth` | number? | Number of hops to traverse. Default 1, max 3. |
| `returnSubgraph` | boolean? | Return all edges in the neighborhood as a full subgraph instead of a flat list. |
| `includeStubs` | boolean? | Default `false`. Set `true` to include broken-wikilink stub neighbours (`frontmatter._stub: true`). |
<!-- /GENERATED:tool:find_connections -->

Response is wrapped as `{data, context}` — `context.next_actions` suggests `detect_themes` when the neighbourhood is large (> 10) and `find_path_between` to the furthest neighbour. Clients that ignore `context` keep working.

#### `find_connections` `context` envelope shape

```jsonc
{
  "data": [ /* neighbours, or {nodes, edges} when returnSubgraph: true */ ],
  "context": {
    "state": {
      "last_connections_root": "Epistemology.md",
      "last_connections_count": 7
    },
    "next_actions": [
      { "description": "Cluster these connections into themes", "tool": "detect_themes", "args": {}, "reason": "..." },
      { "description": "Trace path from Epistemology.md to <furthest>", "tool": "find_path_between", "args": { "from": "Epistemology.md", "to": "<furthest>.md" }, "reason": "..." }
    ]
  }
}
```

- `context.state.last_connections_root` — the resolved path of the starting note (lets the client correlate follow-ups).
- `context.state.last_connections_count` — neighbour count returned this call.
- `context.next_actions[]` — ready-to-run follow-up calls (`tool` + `args`, with a `description` and `reason`). `detect_themes` appears only for more than 10 neighbours; the list is empty when there are no neighbours. Skipping `context` is always safe — `data` carries everything load-bearing.

> *"Use `find_connections` to show everything within 2 hops of `Epistemology.md`."*

### `find_path_between`

Every link chain between two notes up to `maxDepth` hops (links followed in either direction), as `{paths}`. With `includeCommon: true` the response is `{paths, common}`, adding the notes both link to.

<!-- GENERATED:tool:find_path_between -->
| Arg | Type | Description |
|---|---|---|
| `from` | string | Source note (path or fuzzy match). |
| `to` | string | Target note (path or fuzzy match). |
| `maxDepth` | number? | Maximum path length in hops. Default 3. |
| `includeCommon` | boolean? | Also return notes that both `from` and `to` link to (shared neighbors). |
| `includeStubs` | boolean? | Default `false`. Set `true` to include broken-wikilink stub nodes (`frontmatter._stub: true`) in the path search. |
<!-- /GENERATED:tool:find_path_between -->

> *"Use `find_path_between` to find how `Bayesian updating` connects to `Kelly criterion`."*

### `detect_themes`

Auto-detected topic clusters via [Louvain community detection](https://en.wikipedia.org/wiki/Louvain_method) over the backlink graph. Served from the community-detection cache; to recompute at a different resolution, call `reindex({resolution: X})` first.

<!-- GENERATED:tool:detect_themes -->
| Arg | Type | Description |
|---|---|---|
| `themeId` | string? | Drill into a single cluster by its id or label. |
| `includeStubs` | boolean? = false | Default `false`. Set `true` to include unresolved wiki-link targets (`frontmatter._stub: true`) in cluster membership. Older cached community data may still carry stub-dominated clusters until the next reindex regenerates the community table. |
<!-- /GENERATED:tool:detect_themes -->

Each cluster carries `staleMembersFiltered` — cached `nodeIds` that no longer exist on disk and were filtered on this read; a positive value triggers live regeneration of `summary` so the two fields stay consistent. When the graph is big enough to score (at least 3 notes and one link), the response is `{clusters, modularity}`; if modularity is below 0.3 it also carries a `warning` — the clusters aren't clearly separable and may not reflect meaningful themes. A graph too small to score returns the bare cluster array.

> *"Use `detect_themes` to surface the main themes across my vault."*

### `rank_notes`

Top notes by `influence` (PageRank over backlinks), `bridging` (betweenness centrality, normalized 0–1 so scores compare across vaults), or `both`.

<!-- GENERATED:tool:rank_notes -->
| Arg | Type | Description |
|---|---|---|
| `metric` | `"influence"` \| `"bridging"` \| `"both"`? | Ranking metric. Default `"both"`. `"influence"` = PageRank; `"bridging"` = betweenness centrality. |
| `limit` | number? | Max results to return. Default 20. |
| `themeId` | string? | Restrict ranking to members of one theme cluster. |
| `includeStubs` | boolean? = false | Default `false`. Set `true` to include unresolved wiki-link target stubs (`frontmatter._stub: true`) in the ranked set. With stubs in, popular link targets dominate eigenvector-style centrality even when they have no real content behind them. |
| `minIncomingLinks` | number? = 2 | Minimum incoming links for influence ranking. Default 2. Pass 0 to see unfiltered PageRank. |
<!-- /GENERATED:tool:rank_notes -->

> *"Use `rank_notes` with `metric: 'influence'` to list the top 10 most-linked-to notes."*

## Write

The tools that change an existing note — `edit_note`, `link_notes` (it appends to the source note), `move_note` and `delete_note` — only act on a note named by its path, exact title (any case) or alias. A name that only partially matches a note (`Foo` when just `Foo Bar.md` exists) is refused with the candidates listed and a request for the exact path, including on `dryRun`. Read-only tools still accept partial names.

### `create_note`

Create a new note with frontmatter and auto-index it. `title:` is auto-injected from the filename unless you explicitly pass `frontmatter: { title: null }`.

<!-- GENERATED:tool:create_note -->
| Arg | Type | Description |
|---|---|---|
| `title` | string | Note title. Used as the filename base and auto-injected into frontmatter. |
| `content` | string | Markdown body (do not include frontmatter here). |
| `directory` | string? | Vault-relative subdirectory to create the note in. |
| `frontmatter` | object? | YAML frontmatter key/value map. `title` is auto-injected unless explicitly set. |
<!-- /GENERATED:tool:create_note -->

Creating a note that matches an existing `[[ForwardRef]]` stub automatically repoints the stub's inbound edges to the real note and deletes the stub.

The folder and title must stay inside the vault: `..`, drive letters and hidden folders such as `.obsidian` are refused, and a leading `/` means the vault root. On Windows, names Windows can't hold (`CON`, `NUL`, names ending in a dot or space) are refused too. Folders symlinked into the vault work, and tools follow such links wherever they point, as Obsidian does. An existing note is never overwritten. Dates passed as `YYYY-MM-DD` strings are written unquoted, so Obsidian reads them as dates.

> *"Use `create_note` to create `Meetings/2026-04-21 standup.md` with tags `[meeting, standup]`."*

### `edit_note`

Modify an existing note. Six modes: `append`, `prepend`, `replace_window` (find-and-replace; optionally fuzzy), `patch_heading`, `patch_frontmatter`, `at_line`.

<!-- GENERATED:tool:edit_note manual -->
| Arg | Type | Description |
|---|---|---|
| `name` | string | Path, exact title (any case) or alias. A partial-name match is refused (see [Write](#write)). |
| `mode` | one of the six | Required unless `edits` is passed. |
| `content` | string | New content (mode-dependent). |
| `search` | string | For `replace_window`: the block of text to locate. |
| `fuzzy` | boolean | For `replace_window`: tolerate whitespace + trailing punctuation drift. |
| `heading` | string | Target heading (for `patch_heading`). |
| `headingOp` | `"replace"` \| `"before"` \| `"after"` | For `patch_heading`. `replace` (default) replaces the section below the heading; `before` / `after` insert adjacent to the heading line. |
| `scope` | `"section"` \| `"body"` | For `patch_heading replace`: `section` (default) consumes until the next same-or-higher heading or EOF; `body` stops at the first blank line. |
| `headingIndex` | number | For `patch_heading` when the heading text appears more than once — 0-indexed top-to-bottom picker. Without it, multiple matches throw `MultipleMatchesError` listing each occurrence with line numbers. |
| `line` / `lineOp` | number / `"before"` \| `"after"` \| `"replace"` | For `at_line`. `line` is 1-indexed and counts from the top of the file, frontmatter included. `lineOp` defaults to `after` — it inserts after the line unless you pass `replace`. |
| `key` / `value` / `valueJson` | | For `patch_frontmatter`. Use `valueJson` from clients that stringify tool params (e.g. `valueJson: 'null'` to clear a key, `valueJson: 'true'` for a real boolean, `valueJson: '42'` for a number). |
<!-- /GENERATED:tool:edit_note -->

`patch_heading` responses include `removedLen` so callers can detect greedy trailing-heading consumption.

`patch_frontmatter` changes only the property you name. The rest of the frontmatter stays exactly as written — dates stay `2026-11-29`, comments, quotes and key order are kept. If the frontmatter isn't valid YAML, the edit is refused instead of rewriting it.

- `dryRun: true` → returns a unified diff + `previewId`; no file is mutated. Commit the preview with `apply_edit_preview({ previewId })`.
- `edits: [...]` — bulk edit array applied atomically on a single file. All or nothing; error names the failing index if any edit fails.
- `fuzzyThreshold: 0–1` on `replace_window` (default `0.7`). Higher = stricter match required.
- `from_buffer: true` — when a `replace_window` edit fails to match, its `search` and `content` are held in a buffer for 30 minutes; calling again with `from_buffer: true` retries them with `fuzzy: true, fuzzyThreshold: 0.5`.

A real edit returns the vault-relative `path`, `mode`, `bytesWritten` and a `diff: {before, after}` (bulk `edits` return `editsApplied` instead of `diff`).

> *"Use `edit_note` to append a 'Follow-ups' section to today's standup note."*

### `apply_edit_preview`

Commit an edit previewed via `edit_note({ dryRun: true })`.

```
apply_edit_preview({ previewId: "prev_..." })
```

<!-- GENERATED:tool:apply_edit_preview -->
| Arg | Type | Description |
|---|---|---|
| `previewId` | string | The previewId returned by `edit_note` with `dryRun: true`. |
<!-- /GENERATED:tool:apply_edit_preview -->

- Preview not found or expired (5 min TTL) → error; regenerate the preview.
- Target file changed since preview was generated → error; regenerate the preview.


### `link_notes`

Add a wiki-link between two notes plus a "why this connects" context sentence placed where the link is inserted.

<!-- GENERATED:tool:link_notes -->
| Arg | Type | Description |
|---|---|---|
| `source` | string | Source note to add the link from. Path, exact title (any case) or alias — a partial-name match is refused rather than acted on. |
| `target` | string | Target note to link to (path, title, or new wiki-link ref). |
| `context` | string | One-sentence explanation of why these notes are connected. |
| `dryRun` | boolean? | If true, return the line that would be appended without writing. |
<!-- /GENERATED:tool:link_notes -->

`dryRun: true` returns the line that would be appended without writing.

> *"Use `link_notes` to link `Bayesian updating` to `Kelly criterion` with a note about risk-adjusted bets."*

### `move_note`

Rename or move a note. Every link to it is rewritten in place, as Obsidian does when you rename a note in the app; graph edges stay intact:

- wiki links — `[[old]]`, `[[old|alias]]`, `![[old]]`, `[[old#heading]]`, `[[old^block]]`, `[[Folder/old]]`
- markdown links — `[text](Folder/old.md)`, relative (`../old.md`), `%20`-encoded or `<angle-bracketed>`, each kept in its own style
- links in frontmatter properties, such as `related: "[[old]]"`
- `.canvas` files — file cards and links inside text cards

Notes in folders excluded from the index are updated too, since their links still work in Obsidian. When another note shares the moved note's name, a bare `[[old]]` is only rewritten in notes the index knows link to the moved one.

The destination must stay inside the vault (no `..`, drive letters, or hidden folders like `.obsidian`), and an existing file there is never overwritten. If the note's `title:` property matched its old file name, only that line is updated.

The note's index entry moves with the file in the same instant, keeping its links and stored vectors, so it's findable under the new name as soon as `move_note` returns — even if a background index pass is running.

<!-- GENERATED:tool:move_note -->
| Arg | Type | Description |
|---|---|---|
| `source` | string | Note to move. Path, exact title (any case) or alias — a partial-name match is refused rather than acted on. |
| `destination` | string | New vault-relative path (including `.md`). `.md` is appended automatically if omitted. |
| `dryRun` | boolean? | If true, report what would be rewritten without mutating any files. |
<!-- /GENERATED:tool:move_note -->

Response adds `linksRewritten: {files, occurrences}` counting the rewrites applied.

`dryRun: true` reports what would be rewritten without mutating. Response on a real move includes `stubsPruned: N`.

> *"Use `move_note` with `source: 'Inbox/thought.md'` and `destination: 'Areas/Ideas/thought.md'`."*

### `delete_note`

Delete a note. Requires `confirm: true` as a Zod-level guard.

<!-- GENERATED:tool:delete_note -->
| Arg | Type | Description |
|---|---|---|
| `name` | string | Note to delete. Path, exact title (any case) or alias — a partial-name match is refused rather than acted on. |
| `confirm` | true | Must literally be `true` to execute. Guards against accidental deletion. |
| `dryRun` | boolean? | If true, report what would be deleted without removing any files. |
<!-- /GENERATED:tool:delete_note -->

When the deleted note had outgoing links (so notes it linked to may now be orphans), the response is wrapped in a `{data, context: {next_actions}}` envelope suggesting `rank_notes({metric: 'influence', minIncomingLinks: 0})` as a follow-up to surface newly orphaned notes.

`dryRun: true` reports what would be deleted. Real deletes surface `deletedFromIndex.stubsPruned: N` when the deleted note's orphan-stub targets were cleaned up.

> *"Use `delete_note` with `confirm: true` to delete `Inbox/obsolete.md`."*

## Live editor

These tools **require the [companion plugin](plugin.md)** installed in your vault and Obsidian running.

### `active_note`

Returns the note currently open in Obsidian — path, cursor position, and selection range. Requires the companion plugin; keep its major.minor version the same as the server's (see [Version compatibility](plugin.md#version-compatibility)).

<!-- GENERATED:tool:active_note -->
_No arguments._
<!-- /GENERATED:tool:active_note -->

> *"Use `active_note` to see what note I'm editing right now."*

### `dataview_query`

Run a [Dataview](https://blacksmithgu.github.io/obsidian-dataview/) DQL query. Returns a normalised discriminated union:

- `kind: "table"` → `{ headers, rows }`
- `kind: "list"` → `{ values }`
- `kind: "task"` → `{ items: [...] }` with full STask fields
- `kind: "calendar"` → `{ events: [...] }`

All Dataview `Link` / `DateTime` / `DataArray` / `Duration` values are flattened to JSON so tools consuming the output don't need Dataview runtime types.

<!-- GENERATED:tool:dataview_query -->
| Arg | Type | Description |
|---|---|---|
| `query` | string | DQL source, e.g. 'TABLE file.name, rating FROM #book WHERE status = "reading" LIMIT 50' |
| `source` | string? | Optional origin file path (vault-relative) to set the DQL origin. Affects `FROM ""` and relative link resolution inside the query. |
| `timeoutMs` | number? | HTTP timeout in ms (default 30000). The Dataview query itself cannot be cancelled; this just bounds how long this tool waits. |
<!-- /GENERATED:tool:dataview_query -->

Requires:

1. The companion plugin installed (see [plugin.md](plugin.md)) — current releases all advertise the `dataview` capability.
2. The third-party **Dataview community plugin** by [blacksmithgu](https://github.com/blacksmithgu/obsidian-dataview) — a separate community plugin with ~4M+ installs, not shipped with Obsidian or by us. Install via Obsidian → Settings → Community plugins → Browse → search "Dataview" → Install → Enable.

If Dataview isn't enabled, the tool returns a 424 with an actionable install message. Full details + DQL syntax reference: [Companion plugin → Dataview](plugin.md#dataview).

> *"Use `dataview_query` to list every note tagged #book with its rating."*

### `base_query`

Evaluate an Obsidian Bases `.base` file and return its rows.

<!-- GENERATED:tool:base_query -->
| Arg | Type | Description |
|---|---|---|
| `file` | string? | Vault-relative path to a `.base` file (e.g. "Bases/Books.base"); absolute paths and `..` are rejected. Either `file` or `yaml` is required. |
| `yaml` | string? | Inline `.base` YAML source. Either `file` or `yaml` is required. |
| `view` | string? | The `name:` of the view to run, e.g. "Reading list". Omit to run the first view. |
| `timeoutMs` | number? | HTTP timeout in ms (default 30000). The plugin evaluator itself cannot be cancelled; this just bounds how long this tool waits. |
<!-- /GENERATED:tool:base_query -->

Response shape: `{view, rows, total, executedAt}`, plus `groupBy` and `groups` for grouped views and `warnings` when a column couldn't be computed. `total` is the pre-limit count; each row has `file: {name, basename, path}` plus the view's `order:` columns, with dates as `YYYY-MM-DD` (no time) or ISO 8601.

Requires:

1. The companion plugin installed (see [plugin.md](plugin.md)) — current releases all advertise the `base` capability.
2. Obsidian ≥ 1.10.0.
3. The **Bases core plugin** enabled (Obsidian → Settings → Core plugins → Bases). Bases is first-party core Obsidian, not a community plugin.

Supported: global and per-view `filters:` (`and` / `or` / `not`), `note.` / `file.` / `formula.` properties, `formulas:`, comparisons, `&&` / `||` / `!`, arithmetic including date ± duration (`now() - "1 week"`), the functions `if`, `now`, `today`, `date`, `duration`, `number`, `list`, `min`, `max`, `file.hasTag` / `inFolder` / `hasLink` / `hasProperty` and the common string, number, list, date and object methods, plus the view's `order`, `sort`, `limit`, `groupBy` and `groupOrder`. `this`, regular expressions, list `filter` / `map` / `reduce` and display-only functions (`link`, `image`, `icon`, `html`, …) return 400 `unsupported_construct` naming the construct; `summaries:` is ignored. Full reference and error list: [Companion plugin → Bases](plugin.md#bases).

> *"Use `base_query` on `Bases/Books.base` with view `active-books` to list everything I'm currently reading."*

## Maintenance

### `reindex`

Force a full re-index. You rarely need this — the live watcher picks up file changes automatically. Fall back to `reindex` if your vault lives somewhere FSEvents/inotify can't observe (SMB, NFS), or after bulk edits outside Claude. A bare `reindex({})` call re-embeds changed notes, prunes orphan stubs, and re-runs Louvain community detection (at resolution `1.0`) only if something changed; pass `resolution` to force a rerun.

<!-- GENERATED:tool:reindex -->
| Arg | Type | Description |
|---|---|---|
| `resolution` | number? | Louvain resolution. Omit to skip community detection on no-op reindexes. Pass a value to force-rerun: 1.0 = equal-weight clusters (default); 0.5 = fewer/broader; 2.0 = more/finer. |
<!-- /GENERATED:tool:reindex -->

Response includes `stubsPruned: N` — the one-shot migration path for users upgrading from older versions with pre-fix orphan stubs.

#### `reindex` response field semantics

The `reindex` response carries several `*Created` / `*Pruned` / `*Indexed` counters. They're all **deltas for this run**, not totals:

- `nodesIndexed` — notes whose content was re-embedded this run.
- `nodesSkipped` — notes whose mtime hasn't changed since the last index pass (skipped via the `sync` table).
- `edgesIndexed` — wiki-link edges materialised this run.
- `stubNodesCreated` — broken-wikilink target stubs (`_stub/Foo.md`) **newly materialised this run**, not the total stub count in the graph. A vault with 2,433 long-standing stubs and zero new ones reports `stubNodesCreated: 0`.
- `stubsPruned` — orphan stub nodes **deleted this run** (stubs whose only inbound edges came from a note that was just deleted, or stubs that got promoted to real notes because a matching `.md` file appeared).
- `communitiesDetected` — community count from this run's Louvain pass. Omitted/zero when the no-op guard short-circuits (no nodes/stubs/deletions changed AND no explicit `resolution` was passed).

> *"Use `reindex` to refresh the index after I bulk-edited files outside Claude."*

### `index_status`

Read-only inspection of index health. Surfaces everything an LLM client needs to answer "is semantic search working?" without mutating any state.

<!-- GENERATED:tool:index_status -->
_No arguments._
<!-- /GENERATED:tool:index_status -->

Response fields:

- `embeddingModel`, `embeddingDim`, `provider` — active embedder identity. `embeddingDim` is `null` until the model has loaded (fresh index, or after a failed load — see `initError`).
- `notesTotal`, `notesWithEmbeddings`, `notesNoEmbeddableContent`, `notesMissingEmbeddings`, `chunksTotal` — coverage counts. `notesNoEmbeddableContent` covers notes recorded with reason `'no-embeddable-content'` in `failed_chunks` (empty / frontmatter-only / sub-`minChunkChars` body), so `notesMissingEmbeddings` reflects only genuine failures, not the daily-note tail.
- `summary` — one-line human-readable string ("X / Y notes indexed; Z have no embeddable content; W failed to embed"), so MCP clients can report status without conflating buckets.
- `chunksSkippedInLastRun`, `failedChunks[]`, `failedChunksTotal` — fault-tolerant skip-log (`failed_chunks` table). `failedChunksTotal` counts every row; `failedChunks` lists the 10 most recent. Each entry has `note`, `reason` (one of `too-long-unsplittable` — still too long for the model after six rounds of splitting, `embed-error`, or `no-embeddable-content`; indexes built by older versions can also show `too-long`, `note-too-long` or `note-embed-error` until the one-time index repair clears them), `at` (epoch ms).
- `advertisedMaxTokens`, `discoveredMaxTokens` — capacity bounds (`embedder_capability` table). `advertised` from the bundled seed / metadata-cache or from the tokenizer / `/api/show`; `discovered` equals it (nothing lowers it any more — a chunk that's too long is split instead) and is reset to `advertised` at the start of every full reindex.
- `indexRepair` — the one-time repair of indexes built by older versions: `{ done, notesPending, backup }`. `notesPending` counts notes it flagged that are still waiting to be re-chunked (0 when finished); `backup` is the path of the index backup, or `null` once the repair has finished and it's been removed.
- `prefixSource` — provenance of the active query/document prefixes. One of `'override'` (user set via `models override` / `models add`), `'seed'` (came from `data/seed-models.json`), `'metadata'` (live HF `config_sentence_transformers.json`), `'metadata-base'` (upstream `base_model`'s same JSON), `'readme'` (Tier 3 README fingerprinting), `'fallback'` (HF unreachable; safe defaults), `'none'` (symmetric — no prefix needed). `null` until the model has loaded.
- `overrideApplied` — boolean; true iff a user override at `~/.config/obsidian-brain/model-overrides.json` patched any of the resolved fields. Useful for diagnostics: distinguishes "the seed says X" from "the user overrode X to Y." `null` until the model has loaded.
- `lastReindexReasons` — the bootstrap's stated reasons for any reindex on last boot (e.g. model switch, prefix-strategy version bump, schema migration).
- `reindexInProgress` — boolean; true while a background reindex is running.
- `embedderReady`, `initError` — live ctx state; any startup failure surfaces in `initError` as `"Name: message"`.
- `warnings` — present only when there is something to act on: an array of `{ code, message }`. Today: `language_mismatch`, when at least 20% of sampled notes don't look English but the active model is English-only (the `english*` presets, bge-*-en, MiniLM, mdbr-leaf, nomic-embed-text v1/v1.5, mxbai-embed-large). The message says to set `EMBEDDING_PRESET=multilingual-quality` (or `multilingual` / `multilingual-ollama` / `multilingual-openai`).

> *"Use `index_status` to check whether semantic search is ready and see how many chunks were skipped in the last reindex."*

### `vault_health`

Read-only vault lint. Answers "is my vault healthy?" from the existing index plus file mtimes — nothing is re-parsed, so it's cheap enough to run right after a batch of writes and self-correct in the same session.

The same report is available from the shell as [`obsidian-brain health`](cli.md#obsidian-brain-health-options), which exits non-zero on error-severity findings.

<!-- GENERATED:tool:vault_health -->
| Arg | Type | Description |
|---|---|---|
| `checks` | array? | Checks to run. Default: all of `broken_links`, `broken_anchors`, `orphans`, `missing_frontmatter`, `empty_notes`, `duplicate_names`, `index_drift`. |
| `scope` | string? | Restrict to notes under this vault-relative folder prefix. Broken links and broken anchors are scoped by their source note; a duplicate-name group is reported when any member is in scope. |
| `limit` | number? | Max findings returned per check. Default 50. Counts always reflect the full total. |
| `minBodyChars` | number? | `empty_notes` threshold: notes whose body (frontmatter excluded, whitespace trimmed) is shorter than this are reported. Default 50. |
<!-- /GENERATED:tool:vault_health -->

Checks:

| Check | Severity | What it reports | How it's computed |
|---|---|---|---|
| `broken_links` | warn | Links that resolve to nothing, with `kind`: `note` — `[[target]]` matches no note; `attachment` — a linked or embedded file (`[[spec.pdf]]`, `![[diagram.png]]`) isn't on disk. One finding per (source, target) with an `occurrences` count. | `note`: edges whose target is an unresolved-link stub (`_stub/<name>.md`, `frontmatter._stub: true`) or has no node row. `attachment`: attachment links create no edges, so each in-scope note's indexed body is scanned for links with an attachment extension (code spans and fences ignored; a link that matches a note such as `x.png.md` is a note link). A file counts as present if the link matches a vault-relative path (or, for `./` / `../`, a path relative to the linking note) or, failing that, any file with that name anywhere in the vault — case-insensitive, as Obsidian resolves them. The file walk skips dot-folders and the indexer's excluded folders but **includes** `attachments/`. Same-note anchor links (`[[#Section]]`) are never broken links — see `broken_anchors`. A link to a note you [excluded from the index](configuration.md#excluding-folders-and-files) isn't broken either: the file is on disk and resolves in Obsidian. |
| `broken_anchors` | warn | `[[Note#Heading]]`, `[[Note#Parent#Child]]`, `[[Note#^blockid]]` / `[[Note^blockid]]`, same-note `[[#Heading]]` / `[[^blockid]]` (and embeds of any of them) where the heading or block doesn't exist. Reports `source`, `target`, `anchor`, `kind` (`heading` \| `block`) and `occurrences`. | Links into another note (or into the same note by name, `[[OwnName#S]]`) come from the anchor stored on the edge; same-note links create no edge and are found by scanning each in-scope note's indexed body. Either way the anchor is looked up in the target's indexed body. Headings follow Obsidian's matching: case-insensitive, whitespace collapsed, inline markup ignored (`**`, `` ` ``, `==`, `~~`, link syntax), and `# \| ^ : %` treated as spaces. `#A#B` means heading B somewhere under heading A (levels may be skipped). Block ids are `^id` at the end of a line, matched case-insensitively. Headings and block ids inside fenced code blocks don't count. Links into a missing note are left to `broken_links`. |
| `orphans` | info | Notes with no links in or out. | No edge to or from another *real* note — embeds (`![[Note]]`) count as links. Self-links and links to stubs don't count — a note whose only link is broken is still disconnected. |
| `missing_frontmatter` | info | Notes with no YAML frontmatter. | Indexed frontmatter minus `inline_tags` and any key that also appears as a Dataview `key::` line in the body. |
| `empty_notes` | warn | Near-empty notes, with `bodyChars`. | Body (frontmatter excluded, whitespace trimmed) shorter than `minBodyChars` (default 50 ≈ one short sentence). |
| `duplicate_names` | warn | Basenames shared by several notes — a bare `[[name]]` to them is ambiguous. | Grouped by basename minus `.md`, case-insensitively (Obsidian resolves `[[notes]]` to `Notes.md` too) and Unicode-normalised; `paths` lists the exact paths, `name` is the basename of the first one. A group is in scope when any member is; all members are listed. |
| `index_drift` | error / warn | `missing_on_disk` (error): indexed, but the file is gone. `not_indexed` (warn): on disk, not in the index. `modified_since_index` (warn): disk mtime newer than the mtime recorded at the last index pass. `excluded` (warn): still indexed, but now covered by an [exclusion rule](configuration.md#excluding-folders-and-files); the next catch-up or `reindex` removes it. | `readdir` + `stat` over the vault (the indexer's own exclusion list: dot-folders and dot-files, plus `attachments`, `_FileOrganizer2000`, `node_modules`, plus your exclusion rules), compared against `nodes` and the `sync` table. |

Response is wrapped as `{data, context}`:

```json
{
  "data": {
    "summary": "9 findings across 8 notes (1 error, 6 warn, 2 info): 3 broken_links, 2 orphans, 1 duplicate_names, 3 index_drift.",
    "scope": null,
    "checksRun": ["broken_links", "orphans", "duplicate_names", "index_drift"],
    "notesScanned": 8,
    "counts": { "broken_links": 3, "orphans": 2, "duplicate_names": 1, "index_drift": 3 },
    "bySeverity": { "error": 1, "warn": 6, "info": 2 },
    "findings": {
      "broken_links": {
        "count": 3, "truncated": false,
        "items": [{ "severity": "warn", "source": "Hub.md", "target": "Missing Idea", "kind": "note", "occurrences": 2 }]
      },
      "index_drift": {
        "count": 3, "truncated": false,
        "items": [{ "severity": "error", "path": "Gone.md", "kind": "missing_on_disk", "indexedMtime": 1767225600000 }]
      }
    }
  },
  "context": {
    "next_actions": [
      { "tool": "reindex", "args": {}, "description": "Re-index the vault to pick up on-disk changes", "reason": "..." },
      { "tool": "create_note", "args": { "title": "Missing Idea", "content": "" }, "description": "Create missing note: Missing Idea", "reason": "..." }
    ]
  }
}
```

`counts` and `bySeverity` always cover every finding; `findings.<check>.items` is capped at `limit` per check (`truncated: true` when capped). `context.next_actions` suggests at most one fix per check: `reindex` for drift, `create_note` for the missing note linked from the most notes (missing attachments get no hint — no tool writes binary files), `read_note` (full mode) on the target of the first broken anchor so you can pick the right heading, `search` on an orphan's title to find notes to connect it to with `link_notes`, and `move_note` to rename one of a duplicate-name group, with a free `destination` that adds the folder name. There is no auto-fix mode.

If the index is empty because the embedding model is still loading on first run, the tool returns the same `{status: "preparing"}` envelope as `search`. While a reindex is in flight (or the embedder is still loading on a later boot), the report carries an `indexWarning` — expect transient `index_drift` findings until catch-up finishes.

Limitations: `broken_anchors` reads the body as indexed, so a heading added on disk since the last index pass reports as missing until the watcher (or `reindex`) catches up — `index_drift` flags those files. Setext headings (text underlined with `===` / `---`) aren't recognised; only `#` headings are. Attachment links are checked by name only — a `#page=3` or `|300` suffix is ignored, and an attachment's contents aren't inspected. An index built before same-note and attachment links stopped producing edges may still hold `_stub/.md` / `_stub/<file>.md` placeholders until the linking note is re-indexed; they are ignored rather than reported twice. Duplicate-name grouping lower-cases with JavaScript's default (locale-independent) rules.

> *"Use `vault_health` to check my vault for broken links and orphan notes, then fix what you can."*

---

## Capability matrix

The last column is what each tool advertises as MCP tool annotations in `tools/list` (`readOnlyHint`, `destructiveHint`, `idempotentHint`; `openWorldHint` is `false` for all 19, since the plugin tools only talk to your own Obsidian on localhost). Clients can use them to decide which calls need confirmation. "Destructive" means the tool can overwrite or remove existing content (`move_note` counts because it rewrites links in other notes); "additive" means it only adds. Every read-only tool is idempotent.

| Tool | Works offline | Needs plugin | Writes to vault | MCP annotations |
|---|:-:|:-:|:-:|---|
| `search` | ✅ | — | — | read-only |
| `list_notes` | ✅ | — | — | read-only |
| `read_note` | ✅ | — | — | read-only |
| `find_connections` | ✅ | — | — | read-only |
| `find_path_between` | ✅ | — | — | read-only |
| `detect_themes` | ✅ | — | — | read-only |
| `rank_notes` | ✅ | — | — | read-only |
| `create_note` | ✅ | — | ✅ | writes, additive |
| `edit_note` | ✅ | — | ✅ | writes, destructive |
| `apply_edit_preview` | ✅ | — | ✅ | writes, destructive |
| `link_notes` | ✅ | — | ✅ | writes, additive |
| `move_note` | ✅ | — | ✅ | writes, destructive |
| `delete_note` | ✅ | — | ✅ | writes, destructive |
| `active_note` | — | ✅ | — | read-only |
| `dataview_query` | — | ✅ + Dataview community plugin | — | read-only |
| `base_query` | — | ✅ + Obsidian ≥ 1.10.0 + Bases core plugin | — | read-only |
| `reindex` | ✅ | — | — | writes the index only, idempotent |
| `index_status` | ✅ | — | — | read-only |
| `vault_health` | ✅ | — | — | read-only |
