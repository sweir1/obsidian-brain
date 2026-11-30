/**
 * Hint contract (class-of-bug test): every `next_actions` entry any tool can
 * emit must be a call its target tool accepts — the tool exists and the args
 * pass that tool's registered Zod input schema (strict: no unknown args).
 *
 * The tools are driven end-to-end over a real indexed vault through
 * scenarios that trigger each hint. A guard also scans src/tools for every
 * `tool: '<name>'` hint literal, so adding a hint without a scenario here
 * fails the test instead of slipping through. This is what would have caught
 * `find_path_between({source, target})` and `create_note` without `content`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { IndexPipeline } from '../../src/pipeline/indexer.js';
import { Search } from '../../src/search/unified.js';
import { makeMockServer } from '../helpers/mock-server.js';
import { InstantMockEmbedder } from '../helpers/mock-embedders.js';
import { ALL_TOOL_REGISTRARS, captureAllTools } from '../helpers/all-tools.js';
import type { NextAction } from '../../src/tools/hints.js';
import type { ServerContext } from '../../src/context.js';

const schemas = captureAllTools();
const emitted: Array<{ from: string; action: NextAction }> = [];
let vault: string;
let db: DatabaseHandle;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let call: (tool: string, args: Record<string, unknown>) => Promise<any>;

beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), 'hint-contract-'));
  const w = async (p: string, s: string) => {
    await mkdir(join(vault, p, '..'), { recursive: true });
    await writeFile(join(vault, p), s);
  };
  const links = Array.from({ length: 12 }, (_, i) => `[[N${i}]]`).join(' ');
  await w('Hub.md', `# Hub\n\nalpha topic. ${links} [[Missing Note]] [[folder/Later]] [[N0#No Such Heading]]\n\n${'alpha filler line\n'.repeat(3000)}`);
  for (let i = 0; i < 12; i++) await w(`N${i}.md`, `# N${i}\n\nalpha neighbour ${i}\n`);
  await w('Leaf.md', '# Leaf\n\nleaf body\n');
  await w('Linker.md', 'Points at [[Leaf]].\n');
  await w('Orphan.md', '# Orphan\n\nlonely body text\n');
  await w('a/Dup.md', 'dup a [[Hub]]\n');
  await w('b/Dup.md', 'dup b [[Hub]]\n');
  db = openDb(':memory:');
  const embedder = new InstantMockEmbedder();
  await new IndexPipeline(db, embedder).index(vault);
  await w('Drift.md', 'written after indexing\n'); // index_drift → reindex hint

  const ctx = {
    db,
    embedder,
    search: new Search(db, embedder),
    config: { vaultPath: vault },
    embedderReady: () => true,
    reindexInProgress: false,
    initError: undefined,
    ensureEmbedderReady: async () => {},
    enqueueBackgroundReindex: () => {},
    pipeline: { index: async () => undefined },
  } as unknown as ServerContext;
  const { server, registered } = makeMockServer();
  for (const register of ALL_TOOL_REGISTRARS) register(server, ctx);
  call = async (tool, args) => {
    const res = await registered.find((t) => t.name === tool)!.cb(args);
    expect(res.isError, `${tool}: ${res.content?.[0]?.text}`).toBeFalsy();
    const out = JSON.parse(res.content[0].text);
    for (const action of out?.context?.next_actions ?? []) emitted.push({ from: tool, action });
    return out;
  };

  await call('search', { query: 'alpha', mode: 'fulltext' });
  await call('search', { query: 'the quick brown zebra quantum entanglement', mode: 'fulltext' });
  await call('read_note', { name: 'Hub.md' });
  await call('read_note', { name: 'Hub.md', mode: 'full', maxContentLength: 5000 });
  await call('find_connections', { name: 'Hub.md' });
  await call('vault_health', {});
  // Deleting a note with outgoing links → rank_notes hint (its targets may now be orphans).
  await call('delete_note', { name: 'Linker.md', confirm: true });
}, 60_000);

afterAll(async () => {
  db?.close();
  await rm(vault, { recursive: true, force: true });
});

describe('next_actions hint contract', () => {
  it('every emitted hint targets a real tool with args its schema accepts', () => {
    expect(emitted.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const { from, action } of emitted) {
      const target = schemas.get(action.tool);
      if (!target) {
        failures.push(`${from} → unknown tool ${action.tool}`);
        continue;
      }
      const parsed = z.object(target.schema).strict().safeParse(action.args);
      if (!parsed.success) failures.push(`${from} → ${action.tool}(${JSON.stringify(action.args)}): ${parsed.error.message}`);
    }
    expect(failures).toEqual([]);
  });

  it('the scenarios exercise every hint target named in src/tools', async () => {
    const declared = new Set<string>();
    for (const f of await readdir('src/tools')) {
      if (!f.endsWith('.ts')) continue;
      for (const m of (await readFile(join('src/tools', f), 'utf8')).matchAll(/tool: '([a-z_]+)'/g)) declared.add(m[1]!);
    }
    const seen = new Set(emitted.map((e) => e.action.tool));
    expect([...declared].filter((t) => !seen.has(t)).sort()).toEqual([]);
    // Each source → target pair the tools are known to emit.
    const pairs = new Set(emitted.map((e) => `${e.from}→${e.action.tool}`));
    for (const p of [
      'search→read_note', 'search→find_connections', 'search→search',
      'read_note→create_note', 'read_note→find_connections', 'read_note→read_note',
      'find_connections→detect_themes', 'find_connections→find_path_between',
      'vault_health→reindex', 'vault_health→create_note', 'vault_health→read_note',
      'vault_health→search', 'vault_health→move_note', 'delete_note→rank_notes',
    ]) expect(pairs, p).toContain(p);
  });
});
