import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

/**
 * Doc-drift invariant: references to the code from the docs must stay valid.
 *
 *   1. No `src/file.ts:123` line-number references. Line numbers go stale on
 *      the next edit to the file — name the function instead
 *      (`IndexPipeline.index()` in `src/pipeline/indexer/index.ts`).
 *   2. Every `src/…`, `scripts/…` or `test/…` path a doc mentions must exist.
 *
 * CHANGELOG (history) and roadmap (plans) are exempt: they describe code as it
 * was, or as it will be. Links to other repositories (`[src/x.ts](https://…)`)
 * are ignored — those paths aren't ours.
 */
const DOCS = [
  'README.md',
  'RELEASING.md',
  ...readdirSync('docs')
    .filter((f) => f.endsWith('.md') && f !== 'CHANGELOG.md' && f !== 'roadmap.md')
    .map((f) => `docs/${f}`),
];

/** Doc text with external links removed, so other repos' paths don't count. */
function ownText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\[[^\]]*\]\(https?:\/\/[^)]*\)/g, '');
}

describe('code references in docs', () => {
  it.each(DOCS)('%s has no line-number references into the code', (path) => {
    const refs = [...ownText(path).matchAll(/\b(?:src|scripts|test)\/[\w./-]+\.\w+:\d+/g)].map((m) => m[0]);
    expect(refs, `${path} points at line numbers, which go stale — name the function instead`).toEqual([]);
  });

  it.each(DOCS)('%s only names files that exist', (path) => {
    const paths = new Set(
      [...ownText(path).matchAll(/\b(?:src|scripts|test)\/[\w/.-]*\w\.(?:ts|mjs|js|py|json)\b/g)].map((m) => m[0]),
    );
    const missing = [...paths].filter((p) => !existsSync(p));
    expect(missing, `${path} names files that don't exist`).toEqual([]);
  });
});
