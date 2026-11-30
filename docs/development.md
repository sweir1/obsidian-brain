---
title: Build from source
description: You only need this if you're modifying obsidian-brain. Normal users install from npm via Quick start.
---

# Build from source

You only need this path if you want to modify the server. Normal users install from npm via [Quick start](getting-started.md).

## Setup

```bash
git clone https://github.com/sweir1/obsidian-brain.git
cd obsidian-brain
npm install
npm run build
VAULT_PATH="$HOME/path/to/vault" node dist/cli/index.js server
```

To test a local build in an MCP client, use `"command": "node"` with `"args": ["/absolute/path/to/obsidian-brain/dist/cli/index.js", "server"]` and the usual `VAULT_PATH` env.

## Repo layout

Key directories under `src/`:

```
obsidian-brain/
├── src/
│   ├── server.ts              # MCP server bootstrap
│   ├── cli/index.ts           # `obsidian-brain` CLI
│   ├── config.ts              # env parsing
│   ├── tools/                 # one file per MCP tool
│   ├── store/                 # SQLite schema + CRUD
│   ├── embeddings/            # embedders (transformers.js, Ollama, OpenAI-compatible) + chunker
│   ├── graph/                 # graphology + analytics
│   ├── vault/                 # read/write/edit .md files
│   ├── search/                # semantic + FTS
│   ├── resolve/               # fuzzy note-name matching
│   ├── obsidian/              # companion-plugin client (active_note, dataview_query, base_query)
│   ├── util/                  # logging and error helpers
│   └── pipeline/              # indexing, live watcher, one-time index repair
├── test/                      # vitest
├── scripts/                   # smoke tests + dev helpers
└── dist/                      # tsc output (gitignored)
```

## Common commands

| Command | What it does |
|---|---|
| `npm run build` | Compile TypeScript to `dist/`. |
| `npm test` | Run vitest unit tests. |
| `npm run typecheck` | Type-check `src/` and `test/` together (`tsconfig.test.json`). `npm run build` only checks `src/`, and vitest strips types without checking them. |
| `npm run lint` | Lint with [oxlint](https://oxc.rs/docs/guide/usage/linter.html) (config in `.oxlintrc.json`); warnings fail. Used instead of typescript-eslint, which doesn't support TypeScript 7. |
| `npm run smoke` | End-to-end MCP smoke test against a throwaway temp vault. |
| `npm run dev` | Run the server directly via `tsx` (no build step — handy for iteration). |
| `npm run preflight` | Mirror the CI gate locally: <!-- GENERATED:preflight-steps-inline -->gen-docs (check), gen-tools-docs (check), gen-readme-recent (check), gen-facts (check), check-plugin, check-env-vars, build (tsc), typecheck (src + tests), lint (oxlint), tests + coverage, prefetch native-loader (dry-run), test:python (build-seed), smoke (MCP client), docs:build (strict), codespell<!-- /GENERATED:preflight-steps-inline -->. |
| `npm run gen-facts` | Refresh the counts and lists the docs repeat (tools, presets, preflight steps, tables) from the code. `--check` fails on drift; preflight runs it. |
| `python3 scripts/build-seed.py` | Regenerate `data/seed-models.json` from MTEB's Python registry, plus one Hugging Face lookup per instruction-aware model whose MTEB entry has no prompts (a lookup that fails — gated model, network error, bad response — just leaves that model without prompts). Requires `pip install -r scripts/requirements-build-seed.txt` (the pinned `mteb`) once. Auto-runs at every release in `release.yml`; rarely needs running locally. Takes well under a minute. Its tests (`npm run test:python`) fail on any warning a test doesn't explicitly expect. |
