import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTool, READ_ONLY_TOOL } from './register.js';
import type { ServerContext } from '../context.js';
import { listNodeMeta } from '../store/nodes.js';

/**
 * Frontmatter `tags` as a string list. Obsidian also accepts a single string
 * (`tags: project` or `tags: a, b`); YAML may turn `tags: [2024]` into numbers.
 */
function frontmatterTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((t) => t !== null && t !== undefined).map((t) => String(t));
  if (typeof raw === 'string') return raw.split(/[,\s]+/).filter((t) => t.length > 0);
  return [];
}

/** Obsidian tags compare without the leading `#`, case-insensitively. */
function normTag(tag: string): string {
  return tag.replace(/^#/, '').toLowerCase();
}

export function registerListNotesTool(server: McpServer, ctx: ServerContext): void {
  registerTool(
    server,
    'list_notes',
    'List notes in the vault. Optionally filter by directory prefix or by tag (frontmatter or inline `#tag`). Pass `includeStubs: false` to exclude unresolved wiki-link targets (nodes with `frontmatter._stub: true`) and see only real on-disk notes.',
    {
      directory: z.string().optional().describe('Restrict to notes under this subdirectory prefix.'),
      tag: z.string().optional().describe('Restrict to notes with this tag, in frontmatter `tags` or inline as `#tag` in the body. A leading `#` is optional; matching is case-insensitive.'),
      limit: z.number().int().positive().optional().describe('Max results to return. Default 100.'),
      includeStubs: z.boolean().optional().describe('Default `true`. Set `false` to exclude unresolved wiki-link targets.'),
    },
    async (args) => {
      const { directory, tag, limit, includeStubs } = args;
      const results: Array<{
        id: string;
        title: string;
        tags: string[];
        frontmatter: Record<string, unknown>;
      }> = [];
      const cap = limit ?? 100;
      const excludeStubs = includeStubs === false;
      const wanted = tag !== undefined ? normTag(tag) : undefined;

      // One query for id + title + frontmatter — note bodies are never loaded.
      for (const node of listNodeMeta(ctx.db)) {
        const id = node.id;
        if (directory !== undefined) {
          if (!(id.startsWith(directory + '/') || id === directory)) continue;
        }
        if (excludeStubs && node.frontmatter._stub === true) continue;
        const tags = frontmatterTags(node.frontmatter.tags);
        if (wanted !== undefined) {
          // Inline `#tags` from the body are stored by the parser as
          // `frontmatter.inline_tags` (without the `#`).
          const all = [...tags, ...frontmatterTags(node.frontmatter.inline_tags)];
          if (!all.some((t) => normTag(t) === wanted)) continue;
        }

        results.push({
          id: node.id,
          title: node.title,
          tags,
          frontmatter: node.frontmatter,
        });
        if (results.length >= cap) break;
      }

      return results;
    },
    { annotations: { title: 'List notes', ...READ_ONLY_TOOL } },
  );
}
