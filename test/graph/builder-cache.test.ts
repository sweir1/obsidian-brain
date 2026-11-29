/**
 * KnowledgeGraph.fromStore caching + single-query construction.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode, allNodeIds, getNode, deleteNode } from '../../src/store/nodes.js';
import { insertEdge, getEdgesBySource } from '../../src/store/edges.js';
import { KnowledgeGraph } from '../../src/graph/builder.js';
import { Graph } from '../../src/graph/graphology-compat.js';

function seed(db: DatabaseHandle): void {
  // Insert out of id order so ordering differences would show.
  for (const [id, fm] of [
    ['c.md', {}],
    ['a.md', { tags: ['x'] }],
    ['b.md', {}],
    ['_stub/ghost.md', { _stub: true }],
  ] as const) {
    upsertNode(db, { id, title: id.toUpperCase(), content: 'body', frontmatter: { ...fm } });
  }
  insertEdge(db, { sourceId: 'b.md', targetId: 'c.md', context: 'b1' });
  insertEdge(db, { sourceId: 'a.md', targetId: 'c.md', context: 'a1' });
  insertEdge(db, { sourceId: 'a.md', targetId: 'b.md', context: 'a2' });
  insertEdge(db, { sourceId: 'a.md', targetId: 'c.md', context: 'a3' }); // parallel edge
  insertEdge(db, { sourceId: 'a.md', targetId: '_stub/ghost.md', context: 'a4' });
  insertEdge(db, { sourceId: 'a.md', targetId: 'missing.md', context: 'dangling' });
  insertEdge(db, { sourceId: 'nowhere.md', targetId: 'a.md', context: 'orphan source' });
}

/** The pre-cache construction (one getNode / getEdgesBySource per id), as reference. */
function referenceBuild(db: DatabaseHandle, includeStubs: boolean) {
  const g = new Graph({ multi: true, type: 'directed' });
  const ids = allNodeIds(db);
  const skipped = new Set<string>();
  for (const id of ids) {
    const node = getNode(db, id)!;
    if (!includeStubs && node.frontmatter._stub === true) {
      skipped.add(id);
      continue;
    }
    g.addNode(id, { title: node.title, frontmatter: node.frontmatter });
  }
  for (const id of ids) {
    if (skipped.has(id)) continue;
    for (const edge of getEdgesBySource(db, id)) {
      if (g.hasNode(edge.targetId)) g.addEdge(edge.sourceId, edge.targetId, { context: edge.context });
    }
  }
  return g;
}

function snapshot(g: {
  forEachNode: (cb: (id: string, a: Record<string, unknown>) => void) => void;
  forEachEdge: (cb: (e: string, a: Record<string, unknown>, s: string, t: string) => void) => void;
}) {
  const nodes: unknown[] = [];
  const edges: unknown[] = [];
  g.forEachNode((id, a) => nodes.push([id, a.title, a.frontmatter]));
  g.forEachEdge((_e, a, s, t) => edges.push([s, t, a.context]));
  return { nodes, edges };
}

describe('KnowledgeGraph.build', () => {
  let db: DatabaseHandle;
  beforeEach(() => {
    db = openDb(':memory:');
    seed(db);
  });
  afterEach(() => db.close());

  it.each([false, true])('matches the per-node construction exactly (includeStubs=%s)', (includeStubs) => {
    const kg = KnowledgeGraph.build(db, includeStubs);
    expect(snapshot(kg.graph())).toEqual(snapshot(referenceBuild(db, includeStubs)));
  });
});

describe('KnowledgeGraph.fromStore cache', () => {
  let db: DatabaseHandle;
  beforeEach(() => {
    db = openDb(':memory:');
    seed(db);
  });
  afterEach(() => db.close());

  it('reuses the graph while the store is unchanged', () => {
    const first = KnowledgeGraph.fromStore(db);
    const second = KnowledgeGraph.fromStore(db);
    expect(second).toBe(first);
    expect(second.toUndirected()).toBe(first.toUndirected());
  });

  it('caches separately per includeStubs', () => {
    const without = KnowledgeGraph.fromStore(db);
    const withStubs = KnowledgeGraph.fromStore(db, { includeStubs: true });
    expect(withStubs).not.toBe(without);
    expect(without.hasNode('_stub/ghost.md')).toBe(false);
    expect(withStubs.hasNode('_stub/ghost.md')).toBe(true);
    expect(KnowledgeGraph.fromStore(db, { includeStubs: true })).toBe(withStubs);
    expect(KnowledgeGraph.fromStore(db, { includeStubs: false })).toBe(without);
  });

  it('rebuilds after a write on this connection', () => {
    const first = KnowledgeGraph.fromStore(db);
    upsertNode(db, { id: 'd.md', title: 'D', content: '', frontmatter: {} });
    const second = KnowledgeGraph.fromStore(db);
    expect(second).not.toBe(first);
    expect(second.hasNode('d.md')).toBe(true);
    expect(first.hasNode('d.md')).toBe(false);

    deleteNode(db, 'd.md');
    expect(KnowledgeGraph.fromStore(db).hasNode('d.md')).toBe(false);
  });

  it('rebuilds after an edge-only change', () => {
    const before = KnowledgeGraph.fromStore(db).edgeCount();
    insertEdge(db, { sourceId: 'c.md', targetId: 'a.md', context: 'new' });
    expect(KnowledgeGraph.fromStore(db).edgeCount()).toBe(before + 1);
  });

  it('does not cache a graph built inside an open transaction', () => {
    const outside = KnowledgeGraph.fromStore(db);
    let inside: KnowledgeGraph | undefined;
    try {
      db.transaction(() => {
        upsertNode(db, { id: 'tmp.md', title: 'T', content: '', frontmatter: {} });
        inside = KnowledgeGraph.fromStore(db);
        throw new Error('rollback');
      })();
    } catch {
      // expected
    }
    expect(inside!.hasNode('tmp.md')).toBe(true);
    const after = KnowledgeGraph.fromStore(db);
    expect(after).not.toBe(inside);
    expect(after.hasNode('tmp.md')).toBe(false);
    expect(after.nodeCount()).toBe(outside.nodeCount());
  });

  it('exposes read-only graph views that analytics leave untouched', () => {
    const kg = KnowledgeGraph.fromStore(db);
    const before = snapshot(kg.graph());
    // The tools' read paths: neighbours, undirected projection.
    kg.outNeighbors('a.md');
    kg.toUndirected();
    expect(snapshot(KnowledgeGraph.fromStore(db).graph())).toEqual(before);
  });
});

describe('KnowledgeGraph.fromStore cache across connections', () => {
  let dir: string;
  let a: DatabaseHandle;
  let b: DatabaseHandle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'obs-brain-graph-cache-'));
    const file = join(dir, 'kg.db');
    a = openDb(file);
    seed(a);
    b = openDb(file);
  });

  afterEach(() => {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('invalidates when another connection commits', () => {
    const first = KnowledgeGraph.fromStore(a);
    expect(KnowledgeGraph.fromStore(a)).toBe(first);

    upsertNode(b, { id: 'from-b.md', title: 'B2', content: '', frontmatter: {} });

    const second = KnowledgeGraph.fromStore(a);
    expect(second).not.toBe(first);
    expect(second.hasNode('from-b.md')).toBe(true);
    // And is cached again until the next change.
    expect(KnowledgeGraph.fromStore(a)).toBe(second);
  });
});
