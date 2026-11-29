/**
 * The preflight steps, in run order. Single source of truth for:
 *   - scripts/preflight.mjs (runs them)
 *   - scripts/gen-facts.mjs (renders the step list into RELEASING.md and
 *     docs/development.md, so the docs can't drift from what actually runs)
 *
 * NOTE: if you change a `cmd`/`args` invocation below (flags, env, script name),
 * also update the matching step in `.github/workflows/ci.yml` — the two places
 * must stay in sync or CI and local will drift. After adding, removing or
 * renaming a step, run `npm run gen-facts` to refresh the docs.
 */
export const STEPS = [
  { name: 'gen-docs (check)',       cmd: 'npm',       args: ['run', 'gen-docs', '--', '--check'] },
  { name: 'gen-tools-docs (check)', cmd: 'npm',       args: ['run', 'gen-tools-docs', '--', '--check'] },
  { name: 'gen-readme-recent (check)', cmd: 'npm',    args: ['run', 'gen-readme-recent', '--', '--check'] },
  { name: 'gen-facts (check)',      cmd: 'npm',       args: ['run', 'gen-facts', '--', '--check'] },
  { name: 'check-plugin',           cmd: 'npm',       args: ['run', 'check-plugin'] },
  { name: 'check-env-vars',         cmd: 'npm',       args: ['run', 'check-env-vars'] },
  { name: 'build (tsc)',            cmd: 'npm',       args: ['run', 'build'] },
  { name: 'typecheck (src + tests)', cmd: 'npm',      args: ['run', 'typecheck'] },
  { name: 'lint (oxlint)',          cmd: 'npm',       args: ['run', 'lint'] },
  { name: 'tests + coverage',       cmd: 'npm',       args: ['run', 'test:coverage'] },
  // Native-loader-path dry-run. The `node scripts/prefetch-test-models.mjs`
  // step in CI runs prefetch.ts via Node's native TS strip-only loader (not
  // tsx) — which refuses to rewrite `.js` → `.ts` in import specifiers. If
  // anyone adds a `.js`-extensioned internal import to src/embeddings/prefetch.ts
  // (e.g. `from '../util/logger.js'`), CI fails with `ERR_MODULE_NOT_FOUND`
  // at the prefetch warm-up step. Running with `--dry-run` exercises the
  // SAME loader path locally in ~1s (no model download) so the regression
  // is caught BEFORE the CI round-trip.
  { name: 'prefetch native-loader (dry-run)', cmd: 'node', args: ['scripts/prefetch-test-models.mjs', '--dry-run'] },
  // Python unit tests for scripts/build-seed.py — pure-logic tests with
  // stdlib unittest, no `mteb` dependency. Catches filter / extract /
  // alias-table regressions that ship wrong prefixes or max_tokens to
  // every install via the bundled seed JSON.
  { name: 'test:python (build-seed)', cmd: 'npm',     args: ['run', 'test:python'] },
  { name: 'smoke (MCP client)',     cmd: 'npm',       args: ['run', 'smoke'] },
  { name: 'docs:build (strict)',    cmd: 'npm',       args: ['run', 'docs:build'] },
  // Best-effort: skipped with a warning when the binary isn't on PATH.
  { name: 'codespell',              cmd: 'codespell', args: ['docs/', 'README.md', 'RELEASING.md', '--skip=*.json,*.lock'], optional: true },
];
