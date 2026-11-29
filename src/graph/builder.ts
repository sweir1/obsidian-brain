import { Graph, type GraphInstance, type ReadonlyGraph } from './graphology-compat.js';
import type { DatabaseHandle } from '../store/db.js';
import { listNodeMeta } from '../store/nodes.js';
import { listAllEdges } from '../store/edges.js';

/**
 * Thin wrapper around a graphology instance built from the SQLite store.
 *
 * Only holds construction + basic accessors. Pure algorithmic operations
 * (paths, centrality, communities) live in sibling modules and accept the
 * graphology instance directly — call `graph()` to get it.
 *
 * Instances returned by `fromStore` are cached and shared between callers,
 * so the graphs they expose are typed `ReadonlyGraph`. Every analytics
 * function here is read-only (Louvain is called in its non-`assign` form,
 * PageRank/betweenness return score maps); code that needs a mutable graph
 * builds its own (`toUndirected`, `rank_notes`' community filter).
 */
export class KnowledgeGraph {
  private readonly g: GraphInstance;
  private undirected: GraphInstance | null = null;

  private constructor(g: GraphInstance) {
    this.g = g;
  }

  /**
   * The directed multigraph for the store's current contents. Adds every
   * node (with title + frontmatter as attributes so community tag summaries
   * work), then every edge whose target exists as a node (dangling edges are
   * silently dropped).
   *
   * `includeStubs` (default `false`): when `true`, includes broken-wikilink
   * stub nodes (`frontmatter._stub: true`) in the graph. Stubs have only one
   * incoming edge each and no outgoing edges, so leaving them in fragments
   * Louvain into thousands of trivial singleton clusters and dominates
   * eigenvector-style centrality with popular-but-empty link targets.
   * Default-excluding makes every graph tool (`detect_themes`, `rank_notes`,
   * `find_connections`, `find_path_between`) operate on the connected
   * "real-notes" graph by default. Pass `{ includeStubs: true }` to opt back
   * into the legacy behaviour.
   *
   * Cached per database handle and `includeStubs` value; the cache is
   * reused until the store changes. See `storeVersion` for how changes are
   * detected, including writes from other processes sharing the file.
   */
  static fromStore(
    db: DatabaseHandle,
    options: { includeStubs?: boolean } = {},
  ): KnowledgeGraph {
    const includeStubs = options.includeStubs ?? false;
    // Inside an open transaction the data may still roll back, and a
    // rollback doesn't move either version counter — never cache there.
    if (db.inTransaction) return KnowledgeGraph.build(db, includeStubs);

    const version = storeVersion(db);
    let perDb = graphCache.get(db);
    if (!perDb) {
      perDb = new Map();
      graphCache.set(db, perDb);
    }
    const hit = perDb.get(includeStubs);
    if (hit && hit.version === version) return hit.kg;

    const kg = KnowledgeGraph.build(db, includeStubs);
    perDb.set(includeStubs, { version, kg });
    return kg;
  }

  /** Build a fresh graph from the store, bypassing the cache. */
  static build(db: DatabaseHandle, includeStubs = false): KnowledgeGraph {
    const g = new Graph({ multi: true, type: 'directed' });
    for (const node of listNodeMeta(db)) {
      if (!includeStubs && node.frontmatter._stub === true) continue;
      g.addNode(node.id, { title: node.title, frontmatter: node.frontmatter });
    }
    for (const edge of listAllEdges(db)) {
      if (g.hasNode(edge.sourceId) && g.hasNode(edge.targetId)) {
        g.addEdge(edge.sourceId, edge.targetId, { context: edge.context });
      }
    }
    return new KnowledgeGraph(g);
  }

  /** The underlying graphology instance — pass to pure analytics functions. */
  graph(): ReadonlyGraph {
    return this.g;
  }

  nodeCount(): number {
    return this.g.order;
  }

  edgeCount(): number {
    return this.g.size;
  }

  hasNode(id: string): boolean {
    return this.g.hasNode(id);
  }

  nodeTitle(id: string): string {
    return this.g.hasNode(id) ? (this.g.getNodeAttribute(id, 'title') as string) : id;
  }

  outNeighbors(id: string): string[] {
    return this.g.outNeighbors(id);
  }

  inNeighbors(id: string): string[] {
    return this.g.inNeighbors(id);
  }

  /**
   * Collapse the directed multigraph into an undirected simple graph. Useful
   * for Louvain/PageRank/betweenness which expect undirected input. Computed
   * once per instance and shared, hence read-only.
   */
  toUndirected(): ReadonlyGraph {
    this.undirected ??= toUndirected(this.g);
    return this.undirected;
  }
}

interface CacheEntry {
  version: string;
  kg: KnowledgeGraph;
}

/** Built graphs per open database handle, keyed by `includeStubs`. */
const graphCache = new WeakMap<DatabaseHandle, Map<boolean, CacheEntry>>();

/**
 * A token that changes whenever the store's contents may have changed:
 *
 *   - `PRAGMA data_version` moves when ANOTHER connection commits — a second
 *     MCP client or CLI process sharing the same kg.db, or a second handle
 *     in this process.
 *   - `total_changes()` counts every row this connection has inserted,
 *     updated or deleted, so it moves on our own writes (which
 *     `data_version` deliberately ignores).
 */
function storeVersion(db: DatabaseHandle): string {
  const dataVersion = db.pragma('data_version', { simple: true }) as number;
  const totalChanges = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  return `${dataVersion}:${totalChanges}`;
}

/**
 * Free function form of KnowledgeGraph#toUndirected for callers that already
 * have a raw graphology instance (e.g. the analytics modules).
 */
export function toUndirected(g: ReadonlyGraph): GraphInstance {
  const u = new Graph({ multi: false, type: 'undirected' });
  g.forEachNode((id, attrs) => u.addNode(id, attrs));
  g.forEachEdge((_edge, _attrs, source, target) => {
    if (!u.hasEdge(source, target)) u.addEdge(source, target);
  });
  return u;
}
