#!/usr/bin/env tsx
/**
 * scripts/gen-facts.mjs
 *
 * Generates the small facts the docs repeat — tool counts, which tools work
 * without the companion plugin, the preset list, the preflight steps, the
 * SQLite tables — from the code that defines them, so the prose can't go
 * stale. Run under tsx so it can import TypeScript source directly.
 *
 * Usage:
 *   tsx scripts/gen-facts.mjs           # rewrite every GENERATED slot
 *   tsx scripts/gen-facts.mjs --check   # exit 1 on drift (preflight + CI)
 *
 * Slots look like this, inline or around a block:
 *
 *   obsidian-brain has <!-- GENERATED:tool-count -->19<!-- /GENERATED:tool-count --> tools
 *
 * Only the keys in FACTS below are owned by this script; other GENERATED
 * slots (env-vars, tool:<name>, recent-releases) belong to their own
 * generators and are left alone. Never start a line with an inline slot:
 * Markdown treats a line that opens with `<!--` as a raw HTML block.
 *
 * It also checks a few hand-written lists against the code (the preset
 * table in models.md, the presets in .env.example and server.json, the
 * coverage exclusions in coverage.md) and fails --check on any mismatch.
 */

import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STEPS } from './preflight-steps.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
const CHECK = process.argv.includes('--check');

const problems = [];

// ── Tools ────────────────────────────────────────────────────────────────────
// Load every src/tools/*.ts module and call its register*Tool export against a
// fake server, recording the tool name and the file that registered it.

const tools = []; // { name, exportName, file }
let current = null;
const fakeServer = {
  tool(name) {
    tools.push({ name, ...current });
  },
};
const fakeCtx = new Proxy({}, {
  get() {
    return new Proxy(() => {}, {
      get() { return new Proxy(() => {}, { get() { return () => {}; }, apply() { return {}; } }); },
      apply() { return {}; },
    });
  },
});

const toolFiles = readdirSync(resolve(ROOT, 'src/tools'))
  .filter((f) => f.endsWith('.ts'))
  .sort();
for (const f of toolFiles) {
  const mod = await import(resolve(ROOT, 'src/tools', f));
  for (const [key, fn] of Object.entries(mod)) {
    // `registerTool` is the shared helper in register.ts, not a tool.
    if (typeof fn !== 'function' || key === 'registerTool') continue;
    if (!key.startsWith('register') || !key.endsWith('Tool')) continue;
    current = { exportName: key, file: `src/tools/${f}` };
    fn(fakeServer, fakeCtx);
  }
}

// Order tools the way src/server.ts registers them, and check that every
// tool module is actually registered (and nothing else is).
const serverTs = read('src/server.ts');
const registered = [...serverTs.matchAll(/^\s*(register\w+Tool)\(server, ctx\);/gm)].map((m) => m[1]);
for (const t of tools) {
  if (!registered.includes(t.exportName)) {
    problems.push(`${t.file} exports ${t.exportName}, but src/server.ts never calls it.`);
  }
}
for (const r of registered) {
  if (!tools.some((t) => t.exportName === r)) {
    problems.push(`src/server.ts calls ${r}, but no src/tools/*.ts module exports it.`);
  }
}
tools.sort((a, b) => registered.indexOf(a.exportName) - registered.indexOf(b.exportName));

// A tool needs the companion plugin iff its handler talks to `ctx.obsidian`.
const needsPlugin = (t) => /\bctx\.obsidian\b/.test(read(t.file));
const standalone = tools.filter((t) => !needsPlugin(t));

const codeList = (names) => names.map((n) => `\`${n}\``).join(', ');

// ── Presets ──────────────────────────────────────────────────────────────────
const { EMBEDDING_PRESETS } = await import(resolve(ROOT, 'src/embeddings/presets.ts'));
const presets = Object.keys(EMBEDDING_PRESETS);

// ── SQLite tables ────────────────────────────────────────────────────────────
const tables = [
  ...new Set(
    [...read('src/store/db.ts').matchAll(/CREATE (?:VIRTUAL )?TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]),
  ),
];

// ── The facts ────────────────────────────────────────────────────────────────
// Block facts start and end with a newline; inline facts don't.
const FACTS = {
  'tool-count': String(tools.length),
  'standalone-tool-count': String(standalone.length),
  'standalone-tools': codeList(standalone.map((t) => t.name)),
  'preset-count': String(presets.length),
  'preset-list': codeList(presets),
  'preflight-steps':
    '\n' +
    STEPS.map((s, i) => {
      const note = s.optional ? ` — best-effort; warns and skips if \`${s.cmd}\` isn't installed` : '';
      return `${i + 1}. \`${s.name}\`${note}`;
    }).join('\n') +
    '\n',
  'preflight-steps-inline': STEPS.map((s) => s.name).join(', '),
  'schema-tables': codeList(tables),
};

// ── Consistency checks on hand-written lists ─────────────────────────────────

// server.json's EMBEDDING_PRESET choices feed docs/configuration.md.
const serverJson = JSON.parse(read('server.json'));
const presetVar = serverJson.packages?.[0]?.environmentVariables?.find((v) => v.name === 'EMBEDDING_PRESET');
const choices = presetVar?.choices ?? [];
if ([...choices].sort().join() !== [...presets].sort().join()) {
  problems.push(
    `server.json EMBEDDING_PRESET choices (${choices.join(', ')}) don't match ` +
      `src/embeddings/presets.ts (${presets.join(', ')}).`,
  );
}

// docs/models.md's "## Presets" table has exactly one row per preset.
const modelsMd = read('docs/models.md');
const presetsStart = modelsMd.indexOf('## Presets');
const presetSection = modelsMd.slice(presetsStart, modelsMd.indexOf('\n## ', presetsStart + 1));
for (const p of presets) {
  if (!new RegExp(`^\\| \`${p}\``, 'm').test(presetSection)) {
    problems.push(`docs/models.md's preset table has no row for \`${p}\`.`);
  }
}
for (const m of presetSection.matchAll(/^\| `([a-z-]+)`(?: \*\(default\)\*)? \|/gm)) {
  if (!presets.includes(m[1])) problems.push(`docs/models.md lists a preset \`${m[1]}\` that doesn't exist.`);
}

// .env.example lists every preset ("#   <name>   <model> …").
const envExample = read('.env.example');
for (const p of presets) {
  if (!new RegExp(`^#\\s+${p}\\s`, 'm').test(envExample)) {
    problems.push(`.env.example's preset list is missing \`${p}\`.`);
  }
}

// docs/coverage.md names exactly the files vitest.config.ts excludes.
const vitestConfig = read('vitest.config.ts');
const excluded = [...vitestConfig.matchAll(/'\*\*\/(src\/[^']+\.ts)'/g)].map((m) => m[1]);
const coverageMd = read('docs/coverage.md');
const section = coverageMd.slice(
  coverageMd.indexOf('Files currently grandfathered'),
  coverageMd.indexOf('Trade-off of `exclude`-based grandfathering'),
);
const documented = [...section.matchAll(/`(src\/[^`]+\.ts)`/g)].map((m) => m[1]);
for (const f of excluded) {
  if (!documented.includes(f)) problems.push(`vitest.config.ts excludes ${f} from coverage, but docs/coverage.md doesn't list it.`);
}
for (const f of new Set(documented)) {
  if (!excluded.includes(f)) problems.push(`docs/coverage.md lists ${f} as excluded from coverage, but vitest.config.ts doesn't exclude it.`);
}

// ── Rewrite the slots ────────────────────────────────────────────────────────
const docFiles = [
  'README.md',
  'RELEASING.md',
  ...readdirSync(resolve(ROOT, 'docs'))
    .filter((f) => f.endsWith('.md') && f !== 'CHANGELOG.md')
    .map((f) => `docs/${f}`),
];

const SLOT_RE = /<!-- GENERATED:([a-z0-9-]+) -->([\s\S]*?)<!-- \/GENERATED:\1 -->/g;
const used = new Set();
const drifted = [];
for (const rel of docFiles) {
  const before = read(rel);
  const after = before.replace(SLOT_RE, (whole, key, inner) => {
    if (!(key in FACTS)) return whole; // owned by another generator
    used.add(key);
    if (inner !== FACTS[key]) drifted.push(`${rel}: ${key} — "${inner.trim()}" → "${FACTS[key].trim()}"`);
    return `<!-- GENERATED:${key} -->${FACTS[key]}<!-- /GENERATED:${key} -->`;
  });
  if (after !== before && !CHECK) writeFileSync(resolve(ROOT, rel), after);
}
for (const key of Object.keys(FACTS)) {
  if (!used.has(key)) problems.push(`No doc uses the \`${key}\` slot — remove it from FACTS or add the slot back.`);
}

// ── Report ───────────────────────────────────────────────────────────────────
const name = basename(fileURLToPath(import.meta.url));
if (problems.length) {
  console.error(`${name}: hand-written docs disagree with the code:\n`);
  for (const p of problems) console.error(`  - ${p}`);
  console.error('');
}
if (CHECK && drifted.length) {
  console.error(`${name} --check: generated facts are stale. Run \`npm run gen-facts\`.\n`);
  for (const d of drifted) console.error(`  - ${d}`);
  process.exit(1);
}
if (problems.length) process.exit(1);
console.log(
  CHECK
    ? `${name} --check: all facts up to date (${tools.length} tools, ${presets.length} presets, ${STEPS.length} preflight steps).`
    : `${name}: ${drifted.length} slot(s) updated.`,
);
