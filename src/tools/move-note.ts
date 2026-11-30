import { basename } from 'path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTool } from './register.js';
import { runBackgroundReindex } from './background-reindex.js';
import type { ServerContext } from '../context.js';
import type { DatabaseHandle } from '../store/db.js';
import { resolveNodeName } from '../resolve/name-match.js';
import { moveNote, normalizeDestination } from '../vault/mover.js';
import { rewriteLinksAcrossVault } from '../vault/link-rewrite.js';
import { resolveVaultPath } from '../vault/paths.js';
import { getEdgesByTarget } from '../store/edges.js';
import { allNodeIds, getNode, migrateStubToReal, pruneOrphanStubs } from '../store/nodes.js';
import { renameNode } from '../store/rename.js';
import { setSyncMtime } from '../store/sync.js';

/**
 * Notes the index says link to `oldPath` — directly, or through the
 * forward-reference stub for its name (`_stub/<name>.md`), which older
 * indexes and watcher-created notes can still route links through. Their bare
 * `[[name]]` links are rewritten even when another note shares the name.
 */
function knownLinkersOf(db: DatabaseHandle, oldPath: string): Set<string> {
  const stubPath = `_stub/${basename(oldPath, '.md')}.md`;
  return new Set(
    [...getEdgesByTarget(db, oldPath), ...getEdgesByTarget(db, stubPath)].map((e) => e.sourceId),
  );
}

/**
 * `move_note` — rename/move a note on disk. After the move, any note that
 * linked to the old stem has its wiki-links rewritten in place so the vault
 * stays consistent without waiting for the next re-index.
 *
 * Returns `{ oldPath, newPath, linksRewritten: { files, occurrences } }`.
 */
export function registerMoveNoteTool(server: McpServer, ctx: ServerContext): void {
  registerTool(
    server,
    'move_note',
    "Rename or move a note. Every link to it is rewritten in place immediately, the way Obsidian does it: wiki-links ([[old]], [[old|alias]], ![[old]] embeds, [[old#heading]]/[[old^block]]), markdown links ([text](folder/old.md), relative or %20-encoded), links in frontmatter properties, and file cards and links in .canvas files. If the note's frontmatter has a `title:` field matching the old basename, it's updated to the new basename (custom titles and missing titles are left alone). The destination must be inside the vault and must not already exist. Response includes `linksRewritten: { files, occurrences }`.",
    {
      source: z.string().describe('Current path or fuzzy match of the note to move.'),
      destination: z.string().min(1).describe('New vault-relative path (including `.md`). `.md` is appended automatically if omitted.'),
      dryRun: z.boolean().optional().describe('If true, report what would be rewritten without mutating any files.'),
    },
    async (args) => {
      const { source, destination, dryRun } = args;

      const fileRelPath = resolveToSinglePath(source, ctx);

      if (dryRun === true) {
        // Compute what would happen without mutating anything.
        const oldPath = fileRelPath;
        // Same destination rules (and the same refusal of paths outside the
        // vault) as the real move.
        const newPath = resolveVaultPath(
          ctx.config.vaultPath,
          normalizeDestination(destination, oldPath),
          'destination',
          { creating: true },
        ).rel;
        const linksToRewrite = await rewriteLinksAcrossVault(ctx.config.vaultPath, oldPath, newPath, {
          knownLinkers: knownLinkersOf(ctx.db, oldPath),
          dryRun: true,
        });
        const totalFiles = linksToRewrite.length;
        const totalOccurrences = linksToRewrite.reduce((sum, r) => sum + r.occurrences, 0);
        return { dryRun: true, oldPath, newPath, linksToRewrite, totalFiles, totalOccurrences };
      }

      // Which notes link here, read while the index still has edges keyed
      // on the old path (renameNode repoints them).
      const knownLinkers = knownLinkersOf(ctx.db, fileRelPath);

      // Atomic DB-level rename, run the instant the file is renamed — before
      // anything is awaited — so a background index pass can't see the file
      // gone and drop the note in between. Every row keyed on the old path —
      // edges (in and out), chunks (+ composite ids), sync entry, community
      // membership — is rewritten in place, so inbound edges and stored
      // vectors survive the rename.
      const result = await moveNote(ctx.config.vaultPath, fileRelPath, destination, (oldRel, newRel) =>
        renameNode(ctx.db, oldRel, newRel),
      );
      // If a pass already in flight removed the old row before the rename
      // landed, rebuild the row from disk so the note is findable now; the
      // next pass re-embeds it.
      if (!getNode(ctx.db, result.newPath)) {
        ctx.writer.indexFile(result.newPath);
      }

      const linksRewritten = await rewriteInboundLinks(
        ctx.db,
        ctx.config.vaultPath,
        result.oldPath,
        result.newPath,
        knownLinkers,
      );

      // If a forward-reference stub for the old stem still has inbound
      // edges (e.g. a source that linked through `_stub/${oldStem}.md` that
      // wasn't migrated yet), absorb its inbound edges onto the renamed
      // real node so no ghost edge is left behind.
      const oldStem = basename(result.oldPath, '.md');
      const stubPath = `_stub/${oldStem}.md`;
      if (getNode(ctx.db, stubPath)) {
        migrateStubToReal(ctx.db, stubPath, result.newPath);
      }

      // Force the next reindex pass to reparse every rewritten source. On
      // filesystems with 1-second mtime resolution, a fast rewrite could
      // land in the same integer second as the previously-recorded mtime
      // and `applyNode`'s `prevMtime >= mtime` check would skip it, leaving
      // edges stale. Zeroing the sync mtime guarantees reparse.
      for (const src of linksRewritten.rewrittenSources) {
        setSyncMtime(ctx.db, src, 0);
      }

      const stubCandidates = allNodeIds(ctx.db).filter((id) =>
        id.startsWith(`_stub/${oldStem}`),
      );
      const stubsPruned = pruneOrphanStubs(ctx.db, stubCandidates);

      // Fire-and-forget reindex: the write has already succeeded; blocking on
      // the embedder init + index run would make this tool call wait minutes on
      // first run, which MCP clients time out. The watcher path already accepts
      // this eventual-consistency window; this matches.
      runBackgroundReindex(ctx);

      return {
        ...result,
        linksRewritten: { files: linksRewritten.files, occurrences: linksRewritten.occurrences },
        stubsPruned,
      };
    },
  );
}

/**
 * Rewrite every link to `oldPath` across the vault's notes and canvases now
 * that the note lives at `newPath`. `rewrittenSources` lists the indexed
 * notes that changed, so the caller can force them to be re-parsed.
 *
 * Exported for testability; not part of the public tool surface.
 */
export async function rewriteInboundLinks(
  db: DatabaseHandle,
  vaultPath: string,
  oldPath: string,
  newPath: string,
  /** Notes known to link to `oldPath`; read from the index if omitted (before the rename). */
  knownLinkers: ReadonlySet<string> = knownLinkersOf(db, oldPath),
): Promise<{ files: number; occurrences: number; rewrittenSources: string[] }> {
  const changed = await rewriteLinksAcrossVault(vaultPath, oldPath, newPath, {
    knownLinkers,
    dryRun: false,
  });
  return {
    files: changed.length,
    occurrences: changed.reduce((sum, c) => sum + c.occurrences, 0),
    rewrittenSources: changed.map((c) => c.file).filter((f) => f.endsWith('.md')),
  };
}

function resolveToSinglePath(name: string, ctx: ServerContext): string {
  const matches = resolveNodeName(name, ctx.db);
  if (matches.length === 0) {
    throw new Error(`No note found matching "${name}"`);
  }
  const first = matches[0]!;
  const ambiguous =
    matches.length > 1 &&
    (first.matchType === 'substring' ||
      first.matchType === 'case-insensitive' ||
      first.matchType === 'alias');
  if (ambiguous) {
    const candidates = matches
      .slice(0, 10)
      .map((m) => `- ${m.title} (${m.nodeId})`)
      .join('\n');
    throw new Error(
      `Multiple notes match "${name}". Please be more specific. Candidates:\n${candidates}`,
    );
  }
  return first.nodeId;
}
