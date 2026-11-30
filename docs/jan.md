---
title: Jan integration
description: Wire obsidian-brain into Jan. Covers STDIO setup, the HTTP transport bug in rmcp, and Jan-specific gotchas.
---

# Wiring obsidian-brain into Jan

## TL;DR

Point Jan at the stdio server directly. It works. Don't use HTTP in Jan 0.7.x.

## Two-minute setup (UI path)

First install the package once — you only need to do this step if you haven't already:

```bash
npm install -g obsidian-brain
which obsidian-brain    # note the absolute path — you'll need it
```

Then in [Jan](https://jan.ai):

1. Navigate to **Settings -> MCP Servers -> + Add**.
2. Fill in the fields:
   - **Name**: `obsidian-brain`
   - **Transport**: **STDIO (local process)**
   - **Command**: the absolute path from `which obsidian-brain` (typically `/opt/homebrew/bin/obsidian-brain` on macOS Homebrew, `/usr/bin/obsidian-brain` or an nvm-scoped path on Linux). Use an absolute path, **not** a bare `obsidian-brain`. Jan spawns subprocesses with a minimal `PATH` that usually doesn't include your shell's install.
   - **Arguments**: `server`
   - **Environment variables**: `VAULT_PATH=/absolute/path/to/your/vault`
3. Save and enable the server. Jan will spawn the process and send `initialize` followed by `tools/list`. The tools appear straight away: the default embedding model (~34 MB) downloads and the vault is indexed in the background, and until that's done semantic search returns a `preparing` status. You should see the <!-- GENERATED:tool-count -->19<!-- /GENERATED:tool-count --> obsidian-brain tools appear in the MCP panel.

### Alternative: npx (no global install)

If you'd rather not install globally, point Jan at `npx` directly:

- **Command**: absolute path to `npx` (e.g. `/opt/homebrew/bin/npx`)
- **Arguments**: `-y`, `obsidian-brain@latest`, `server` (three separate arg entries)
- **Env**: same as above

npx will fetch the package from npm on first launch and cache it locally; subsequent launches are fast.

## Config file path

If you'd rather edit JSON than click through the UI, Jan keeps MCP config here:

- **macOS**: `~/Library/Application Support/Jan/data/mcp_config.json`
- **Linux**: `~/.config/Jan/data/mcp_config.json`
- **Windows**: `%APPDATA%\Jan\data\mcp_config.json`

Jan places server entries at the top level of its MCP config — there is no `mcpServers` wrapper, unlike Claude Desktop.

The JSON shape is roughly:

```json
{
  "obsidian-brain": {
    "command": "npx",
    "args": ["-y", "obsidian-brain@latest", "server"],
    "env": {
      "VAULT_PATH": "/absolute/path/to/your/vault",
      "EMBEDDING_PRESET": "multilingual"
    }
  }
}
```

**Caveat**: Jan's config-file schema is not publicly pinned and has shifted across point releases. Jan prefers the UI as the authoritative path for adding MCP servers. If the shape above stops working after a Jan upgrade, fall back to the UI flow and let Jan regenerate the file.

## Verify it works

Start a new chat in Jan and ask:

> List my obsidian-brain tools.

The assistant should respond naming all <!-- GENERATED:tool-count -->19<!-- /GENERATED:tool-count --> tools:

- `search`
- `read_note`
- `list_notes`
- `find_connections`
- `find_path_between`
- `detect_themes`
- `rank_notes`
- `create_note`
- `edit_note`
- `apply_edit_preview`
- `link_notes`
- `move_note`
- `delete_note`
- `reindex`
- `index_status`
- `vault_health`
- `active_note` *(requires the [companion plugin](./plugin.md) + Obsidian running)*
- `dataview_query` *(requires the [companion plugin](./plugin.md) and the third-party Dataview community plugin by [blacksmithgu](https://github.com/blacksmithgu/obsidian-dataview) installed + enabled in the vault)*
- `base_query` *(requires the [companion plugin](./plugin.md), Obsidian ≥ 1.10.0, and the core Bases plugin enabled)*

Alternatively, open the Jan MCP panel — it lists the tools once `tools/list` succeeds.

## Why not HTTP?

Short version: Jan's HTTP MCP client has a bug that bites on the exact call pattern most MCP servers use. Stdio sidesteps it entirely.

Long version:

- Jan 0.7.x ships [`rmcp`](https://github.com/modelcontextprotocol/rust-sdk) (the Rust MCP SDK) as its client.
- `rmcp`'s `StreamableHttpClientTransport` has an open bug in its SSE frame parsing — see [rust-sdk issue #468](https://github.com/modelcontextprotocol/rust-sdk/issues/468). It reads the first SSE `data:` frame as the JSON-RPC response and then gets confused about stream lifetime when the server closes the HTTP response per-request.
- Most MCP servers that speak Streamable HTTP return a response as a single SSE frame and then close the stream. That is correct per spec. It also trips the rmcp bug. The symptom: `initialize` succeeds, then `tools/list` dies with `Transport closed`, and the session never recovers.
- obsidian-brain avoids the whole problem: it is stdio-only. Newline-delimited JSON over pipes — no SSE frames, no stream lifetime to misparse. Jan's stdio client is a different code path without the bug.

**For Jan, always use stdio.** The fix will eventually land when Jan bumps its `rmcp` dependency past PR #467, but you don't need to wait.

## Troubleshooting

### Tools list is empty but Jan shows the server as connected

The server registers its tools before it loads the embedding model or indexes the vault, so first-boot indexing doesn't hold back `tools/list`. An empty list usually means the server crashed after `initialize`. Two ways to diagnose:

1. Check Jan's MCP server log: **Settings -> MCP Servers -> click the server -> View logs**. Look for an error after startup. The `obsidian-brain: indexed N notes` line on stderr appears once the first-boot index has finished.
2. Run the server by hand and watch stderr:

   ```bash
   VAULT_PATH="/absolute/path/to/your/vault" obsidian-brain server
   ```

   Paste a single `initialize` frame on stdin and confirm you get a JSON-RPC response back.

### `command not found: obsidian-brain`

You used a bare `obsidian-brain` instead of the absolute path. Replace with the output of `which obsidian-brain` (typically `/opt/homebrew/bin/obsidian-brain` on macOS Homebrew).

### `VAULT_PATH is not set`

The `env` block in Jan's UI didn't stick. Open the server entry, re-enter `VAULT_PATH=/absolute/path/to/your/vault` exactly, and save.

### `better-sqlite3` ABI mismatch (`ERR_DLOPEN_FAILED`)

The native module was built against a different Node ABI than the one Jan launches. Rebuild it under the same Node Jan uses (adjust `PATH` so its `node` comes first):

```bash
PATH=/opt/homebrew/bin:$PATH npm rebuild -g better-sqlite3
```

With the npx setup, delete npm's npx cache instead (`rm -rf ~/.npm/_npx`) and restart Jan. More detail: [Troubleshooting → ERR_DLOPEN_FAILED](troubleshooting.md#err_dlopen_failed-node_module_version-mismatch).

### Slow first call / Jan times out on first startup

The server answers `tools/list` straight away and downloads the embedding model and indexes the vault in the background, so the global install starts within Jan's spawn timeout. With the npx setup, the very first launch also waits for npm to download and install the package, which can take longer than Jan's timeout (30 s in some versions). Run it once from a shell to fill npm's cache, then enable the server in Jan again:

```bash
npx -y obsidian-brain@latest --version
```

To have the first search answer at once instead of returning `preparing`, you can also build the index from a shell before connecting:

```bash
VAULT_PATH="/absolute/path/to/your/vault" obsidian-brain index
```
