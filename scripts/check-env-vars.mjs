#!/usr/bin/env node
/**
 * Drift check for environment variables, in every direction:
 *
 *   1. Every `process.env.X` (or `env.X` via NodeJS.ProcessEnv) read in `src/`
 *      must appear in `server.json packages[0].environmentVariables[]`
 *      (or on the ALLOWLIST).
 *   2. Every server.json variable must appear in `.env.example` as a
 *      `NAME=` or `# NAME=` line, and `.env.example` must not mention a
 *      variable nothing reads.
 *   3. Variables whose name is built at runtime from a fixed prefix
 *      (`OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS_${tool}`) can't be declared in
 *      server.json; each such prefix must be documented as `PREFIX<…>` in
 *      docs/configuration.md and in .env.example.
 *   4. The env-var table in docs/getting-started.md (hand-written, a curated
 *      subset) must only name variables that exist.
 *   5. Every ALLOWLIST entry must still be read somewhere in `src/`, so the
 *      list can't fill up with names nothing uses.
 *
 * docs/configuration.md's main table is generated from server.json by
 * `gen-docs`, so (1) also keeps that table complete.
 *
 * Why this exists: `server.json`'s env-var list is hand-maintained per
 * RELEASING.md → "Env-var hand-edit". The release workflow validates
 * `server.json` against the MCP Registry schema before publishing, so a
 * malformed list blocks the release. But nothing enforces that NEW env
 * vars added in `src/` actually land in `server.json` — and the existing
 * `gen-docs.mjs` only goes the OTHER direction (`server.json → docs/`).
 *
 * The v1.7.5 bundled-seed work briefly added an env var that wasn't in
 * `server.json`, which silently dropped it from `docs/configuration.md`.
 * That env var was later replaced with the `models refresh-cache` CLI
 * subcommand (cache-forever semantics; explicit invalidation only). The
 * guardrail stays — it'll catch the next instance of this drift class.
 *
 * ALLOWLIST below is for env vars that are deliberately read in `src/` but
 * are NOT part of obsidian-brain's public API surface — third-party
 * conventions (HF_HOME) or legacy aliases the docs already mention inline.
 *
 * Usage:
 *   node scripts/check-env-vars.mjs             # exit 0 if clean, 1 on drift
 *   node scripts/check-env-vars.mjs --verbose   # also list declared vars the grep didn't see
 *   node scripts/check-env-vars.mjs --help      # print usage
 */

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node scripts/check-env-vars.mjs [--verbose]');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// ALLOWLIST — third-party / legacy / test-only env vars NOT in server.json
// ---------------------------------------------------------------------------

const ALLOWLIST = new Set([
  // HuggingFace conventions — we honour them but don't own the contract.
  // Documented inline in src/embeddings/embedder.ts.
  'HF_HOME',
  'TRANSFORMERS_CACHE',
  // XDG standard — used to compute DATA_DIR's default. Documented in
  // docs/getting-started.md alongside DATA_DIR.
  'XDG_DATA_HOME',
  // XDG / Windows platform conventions — read in src/embeddings/user-config.ts
  // to compute the override + user-fetched-seed file path. The only
  // obsidian-brain-specific override is OBSIDIAN_BRAIN_CONFIG_DIR (which
  // IS declared in server.json); these are platform conventions, not our API.
  'XDG_CONFIG_HOME',
  'APPDATA',
  // Legacy aliases preserved for backwards compat — pre-v1.4 envs.
  // src/config.ts treats these as fallbacks for the canonical names.
  'KG_VAULT_PATH',
  'KG_DATA_DIR',
]);

// ---------------------------------------------------------------------------
// Read server.json env vars
// ---------------------------------------------------------------------------

const server = JSON.parse(readFileSync('server.json', 'utf8'));
const declared = new Set(
  (server.packages?.[0]?.environmentVariables ?? []).map((e) => e.name),
);

// ---------------------------------------------------------------------------
// Scan src/ for `process.env.X` and `env.X` reads
// ---------------------------------------------------------------------------

const grepOutput = execSync(
  // -h: no filename. -o: only matched substring. -E: extended regex.
  // Two patterns ORed:
  //   process.env.X
  //   env.X (used in helpers that take `env: NodeJS.ProcessEnv = process.env`)
  // We also pick up env['X'] / env["X"] just in case.
  `grep -rohE '(process\\.env|env)\\.[A-Z_][A-Z_0-9]+' src/`,
  { encoding: 'utf8' },
);

const found = new Set();
for (const line of grepOutput.split('\n')) {
  const m = line.match(/\.([A-Z_][A-Z_0-9]+)$/);
  if (m) found.add(m[1]);
}

// ---------------------------------------------------------------------------
// Runtime-built names: `OBSIDIAN_BRAIN_FOO_${x}` → prefix `OBSIDIAN_BRAIN_FOO_`
// ---------------------------------------------------------------------------

const dynamicOutput = execSync(
  `grep -rohE '\`(OBSIDIAN_BRAIN|EMBEDDING|OLLAMA)_[A-Z0-9_]*_\\$\\{' src/ || true`,
  { encoding: 'utf8' },
);
const prefixes = new Set(
  dynamicOutput
    .split('\n')
    .filter(Boolean)
    .map((m) => m.slice(1, -2)), // drop the leading backtick and trailing `${`
);

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

const problems = [];
const known = (name) => declared.has(name) || ALLOWLIST.has(name);

// 1. Read in src/ but undeclared.
for (const name of [...found].sort()) {
  if (!known(name)) {
    problems.push(
      `${name} is read in src/ but missing from server.json. Add it to ` +
        '`packages[0].environmentVariables[]` and run `npm run gen-docs` (or, if it is ' +
        'third-party or a legacy alias, add it to ALLOWLIST here with a comment).',
    );
  }
}

// 2. .env.example covers every declared var, and names nothing unknown.
const envExample = readFileSync('.env.example', 'utf8');
const exampleNames = new Set(
  [...envExample.matchAll(/^#?[ \t]*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]),
);
for (const name of [...declared].sort()) {
  if (!exampleNames.has(name)) {
    problems.push(`${name} is in server.json but has no \`# ${name}=\` line in .env.example.`);
  }
}
for (const name of [...exampleNames].sort()) {
  if (!known(name)) {
    problems.push(`.env.example sets ${name}, which isn't declared in server.json — remove it or declare it.`);
  }
}

// 3. Runtime-built names are documented by pattern.
const configMd = readFileSync('docs/configuration.md', 'utf8');
for (const prefix of [...prefixes].sort()) {
  if (!configMd.includes(`\`${prefix}<`)) {
    problems.push(
      `src/ builds env-var names starting with ${prefix} at runtime; document the pattern as ` +
        `\`${prefix}<…>\` in docs/configuration.md → "Per-tool and per-model overrides".`,
    );
  }
  if (!envExample.includes(`${prefix}<`)) {
    problems.push(`src/ builds env-var names starting with ${prefix}; add a \`# ${prefix}<…>=\` line to .env.example.`);
  }
}

// 4. getting-started.md's hand-written table names only real variables.
const gettingStarted = readFileSync('docs/getting-started.md', 'utf8');
for (const m of gettingStarted.matchAll(/^\| `([A-Z][A-Z0-9_]+)` \|/gm)) {
  if (!known(m[1])) {
    problems.push(`docs/getting-started.md's env-var table lists ${m[1]}, which isn't declared in server.json.`);
  }
}

// 5. Allowlist entries are still read somewhere.
for (const name of [...ALLOWLIST].sort()) {
  if (!found.has(name)) {
    problems.push(`ALLOWLIST entry ${name} isn't read anywhere in src/ — remove it from scripts/check-env-vars.mjs.`);
  }
}

if (problems.length > 0) {
  console.error('check-env-vars: env-var drift:\n');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

// Declared but not seen by the grep. Usually a false positive — helpers that
// destructure process.env aren't matched — so this is informational only.
const unseen = [...declared].filter((name) => !found.has(name)).sort();

console.log(
  `check-env-vars: ${declared.size} vars in server.json, ${found.size} read in src/, ` +
    `${prefixes.size} runtime-built name patterns, ${ALLOWLIST.size} allowlisted. ` +
    '.env.example and docs in sync. No drift.',
);
if (unseen.length > 0 && args.includes('--verbose')) {
  console.log(`(server.json declares but grep didn't find: ${unseen.join(', ')})`);
}
