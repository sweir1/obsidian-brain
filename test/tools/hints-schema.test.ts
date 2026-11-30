/**
 * Every `next_actions` hint must be a call the target tool accepts: the tool
 * exists, every arg name is in its Zod schema, and (for hints meant to be
 * executed as-is) the args pass the schema. Regression for
 * `find_path_between` being suggested with `{source, target}` while the tool
 * takes `{from, to}`, and for `create_note` hints missing the required
 * `content`.
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  computeSearchHints,
  computeReadNoteHints,
  computeFindConnectionsHints,
  type NextAction,
} from '../../src/tools/hints.js';
import { computeVaultHealthHints, type VaultHealthReport } from '../../src/tools/vault-health.js';
import { captureAllTools } from '../helpers/all-tools.js';

const tools = captureAllTools();

function expectCallable(action: NextAction): void {
  const tool = tools.get(action.tool);
  expect(tool, `hint targets unknown tool "${action.tool}"`).toBeDefined();
  for (const key of Object.keys(action.args)) {
    expect(Object.keys(tool!.schema), `${action.tool} has no arg "${key}"`).toContain(key);
  }
  const parsed = z.object(tool!.schema).strict().safeParse(action.args);
  expect(parsed.success, `${action.tool} rejects ${JSON.stringify(action.args)}: ${parsed.error?.message}`).toBe(true);
}

describe('next_actions hints match the target tool schemas', () => {
  it('search hints', () => {
    const hits = [{ nodeId: 'a.md', title: 'A', score: 0.9 }, { nodeId: 'b.md', title: 'B' }];
    for (const a of computeSearchHints('alpha beta', hits).next_actions!) expectCallable(a);
    for (const a of computeSearchHints('the quick brown fox jumps over', []).next_actions!) expectCallable(a);
  });

  it('read_note hints, including create_note for an unresolved link', () => {
    const ctx = computeReadNoteHints({
      id: 'notes/a.md',
      outgoing: ['notes/b.md'],
      unresolvedLinks: ['folder/Missing Note'],
    });
    const actions = ctx.next_actions!;
    expect(actions.map((a) => a.tool)).toEqual(['create_note', 'find_connections']);
    for (const a of actions) expectCallable(a);
    expect(actions[0]!.args).toEqual({ title: 'Missing Note', content: '', directory: 'folder' });
  });

  it('find_connections hints (detect_themes + find_path_between)', () => {
    const neighbours = Array.from({ length: 12 }, (_, i) => ({ id: `n${i}.md`, title: `N${i}` }));
    const actions = computeFindConnectionsHints('root.md', neighbours).next_actions!;
    expect(actions.map((a) => a.tool)).toEqual(['detect_themes', 'find_path_between']);
    for (const a of actions) expectCallable(a);
    expect(actions[1]!.args).toEqual({ from: 'root.md', to: 'n11.md' });
  });

  it('vault_health hints use real arg names; complete ones validate', () => {
    const item = { severity: 'warn' as const };
    const report = {
      findings: {
        index_drift: { count: 1, truncated: false, items: [{ ...item, path: 'x.md', kind: 'not_indexed' }] },
        broken_links: { count: 1, truncated: false, items: [{ ...item, source: 'a.md', target: 'dir/Gone', kind: 'note', occurrences: 1 }] },
        broken_anchors: { count: 1, truncated: false, items: [{ ...item, source: 'a.md', target: 'b.md', anchor: 'H', kind: 'heading', occurrences: 1 }] },
        orphans: { count: 1, truncated: false, items: [{ ...item, path: 'o.md', title: 'O' }] },
        duplicate_names: { count: 1, truncated: false, items: [{ ...item, name: 'dup', paths: ['a/dup.md', 'b/dup.md'] }] },
      },
    } as unknown as VaultHealthReport;
    const actions = computeVaultHealthHints(report).next_actions!;
    for (const a of actions) {
      const tool = tools.get(a.tool);
      expect(tool, a.tool).toBeDefined();
      for (const key of Object.keys(a.args)) expect(Object.keys(tool!.schema)).toContain(key);
    }
    for (const a of actions.filter((x) => ['reindex', 'create_note', 'read_note'].includes(x.tool))) {
      expectCallable(a);
    }
  });

  it('delete_note hint and description name rank_notes args that exist', () => {
    const rank = tools.get('rank_notes')!;
    const del = tools.get('delete_note')!;
    expect(del.description).not.toMatch(/method=|pagerank,/);
    const m = del.description.match(/rank_notes\(([^)]*)\)/);
    expect(m).not.toBeNull();
    for (const pair of m![1]!.split(',').map((s) => s.trim())) {
      const [key, value] = pair.split('=');
      expect(Object.keys(rank.schema)).toContain(key);
      const ok = z.object(rank.schema).safeParse({ [key!]: Number.isNaN(Number(value)) ? value : Number(value) });
      expect(ok.success, pair).toBe(true);
    }
  });
});
