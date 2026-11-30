/**
 * Regression: the package is ESM, so a bare `require(...)` is a ReferenceError
 * at runtime. The fatal-error paths in src/server.ts and src/cli/index.ts
 * called `require('node:fs').writeSync(...)` — always throwing into the
 * async-stderr fallback the sync write was there to avoid. Use static
 * imports or `createRequire(import.meta.url)` instead.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? tsFiles(join(dir, d.name)) : d.name.endsWith('.ts') ? [join(dir, d.name)] : [],
  );
}

describe('src/ has no bare require() calls', () => {
  it('every require is created via createRequire', () => {
    const offenders: string[] = [];
    for (const file of tsFiles('src')) {
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '');
        if (/^\s*\*/.test(code)) return; // block-comment line
        if (/(?<![\w.])require\s*\(/.test(code)) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
