import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTool, READ_ONLY_TOOL } from './register.js';
import type { ServerContext } from '../context.js';
import { resolveUniqueNote } from '../resolve/name-match.js';
import { getNode } from '../store/nodes.js';
import {
  getEdgeSummariesBySource,
  getEdgeSummariesByTarget,
  getEdgesBySource,
  getEdgesByTarget,
} from '../store/edges.js';
import { computeReadNoteHints } from './hints.js';
import type { NextAction, ToolContext } from './hints.js';

/** Default body window for `full` mode, in UTF-16 code units (JS string length). */
export const DEFAULT_MAX_CONTENT_LENGTH = 24_000;

/**
 * Serialized-response budget at the default window. Claude Code saves any MCP
 * result over 50,000 chars to a file instead of showing it inline, so the
 * whole pretty-printed `{data, context}` stays under this. Edge lists are
 * trimmed first; the body window shrinks only if that is not enough.
 */
export const RESPONSE_CHAR_BUDGET = 45_000;

/**
 * Headroom kept above the body window for metadata, edge lists and hints.
 * `DEFAULT_MAX_CONTENT_LENGTH + RESPONSE_HEADROOM === RESPONSE_CHAR_BUDGET`.
 */
const RESPONSE_HEADROOM = RESPONSE_CHAR_BUDGET - DEFAULT_MAX_CONTENT_LENGTH;

/**
 * Hard ceiling on the serialized response, for callers that ask for a larger
 * `maxContentLength`. Stays under the `anthropic/maxResultSizeChars` value
 * read_note declares so the result still renders inline in Claude Code.
 */
export const MAX_RESPONSE_CHAR_BUDGET = 95_000;

/** Declared result-size ceiling for Claude Code (chars). */
export const READ_NOTE_MAX_RESULT_SIZE_CHARS = 100_000;

/** A line-boundary cut must keep at least this share of the window. */
const LINE_CUT_MIN_FRACTION = 0.8;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export interface BodySlice {
  content: string;
  /** Start of the returned slice (the requested offset, moved back one if it split a surrogate pair). */
  offset: number;
  /** Where the next page starts, or null when this slice reaches the end. */
  nextOffset: number | null;
  totalLength: number;
}

/**
 * Slice `body` starting at `offset`, at most `window` UTF-16 code units long.
 * Ends on a line boundary when the last newline in the window keeps at least
 * 80% of it, and never splits a surrogate pair. Concatenating successive
 * slices (each starting at the previous `nextOffset`) reproduces `body`.
 */
export function sliceBody(body: string, offset: number, window: number): BodySlice {
  const totalLength = body.length;
  if (offset >= totalLength) {
    return { content: '', offset, nextOffset: null, totalLength };
  }
  let start = Math.max(0, offset);
  // A caller-supplied offset may land on the low half of a pair: step back so
  // the emoji (or other astral character) comes back whole.
  if (start > 0 && isLowSurrogate(body.charCodeAt(start)) && isHighSurrogate(body.charCodeAt(start - 1))) {
    start -= 1;
  }
  const win = Math.max(1, Math.floor(window));
  if (start + win >= totalLength) {
    return { content: body.slice(start), offset: start, nextOffset: null, totalLength };
  }
  let end = start + win;
  const lastNewline = body.lastIndexOf('\n', end - 1);
  if (lastNewline >= start && lastNewline + 1 - start >= win * LINE_CUT_MIN_FRACTION) {
    end = lastNewline + 1;
  } else if (isHighSurrogate(body.charCodeAt(end - 1)) && isLowSurrogate(body.charCodeAt(end))) {
    end -= 1;
    // A 1-unit window over an astral character: return the pair rather than
    // an empty page, so pagination always makes progress.
    if (end === start) end = start + 2;
  }
  return {
    content: body.slice(start, end),
    offset: start,
    nextOffset: end < totalLength ? end : null,
    totalLength,
  };
}

/** Same serialization register.ts applies to object results. */
function serializedLength(value: unknown): number {
  return JSON.stringify(value, null, 2).length;
}

/**
 * Frontmatter larger than this (serialized) is trimmed key by key on the
 * first page and in brief mode. Dataview inline `key:: value` fields are
 * merged into frontmatter, so without a cap a field-heavy note repeats most
 * of its body as metadata.
 */
export const FRONTMATTER_CHAR_CAP = 8_000;

/** Pages after the first repeat the frontmatter only when it's this small. */
const CONTINUATION_FRONTMATTER_CAP = 1_000;

/** Cap on the list of omitted frontmatter key names. */
const OMITTED_KEYS_CHAR_CAP = 4_000;

/**
 * A body page doesn't shrink below this many characters (or the requested
 * window, if smaller) while frontmatter can still be dropped instead.
 */
export const MIN_PAGE_CHARS = 4_000;

interface FrontmatterView {
  frontmatter: Record<string, unknown>;
  /** Flags merged into `data`, present only when something was left out. */
  extra: Record<string, unknown>;
}

function pickFrontmatter(fm: Record<string, unknown>, keys: string[] | undefined): Record<string, unknown> {
  if (keys === undefined) return fm;
  const out: Record<string, unknown> = {};
  for (const k of keys) if (Object.hasOwn(fm, k)) out[k] = fm[k];
  return out;
}

/** Keep frontmatter keys (in order) while the serialized size stays under `cap`. */
function fitFrontmatter(fm: Record<string, unknown>, cap: number): FrontmatterView {
  if (serializedLength(fm) <= cap) return { frontmatter: fm, extra: {} };
  const keys = Object.keys(fm);
  const kept: Record<string, unknown> = {};
  const omitted: string[] = [];
  let size = 2;
  for (const key of keys) {
    // `"key": value,` on its own line at the nesting depth the response uses.
    const entry = JSON.stringify(key).length + serializedLength(fm[key]) + 10;
    if (size + entry <= cap) {
      kept[key] = fm[key];
      size += entry;
    } else {
      omitted.push(key);
    }
  }
  const listed: string[] = [];
  let listedSize = 0;
  for (const key of omitted) {
    listedSize += JSON.stringify(key).length + 8;
    if (listedSize > OMITTED_KEYS_CHAR_CAP) break;
    listed.push(key);
  }
  return {
    frontmatter: kept,
    extra: {
      frontmatterTrimmed: true,
      frontmatterKeysTotal: keys.length,
      frontmatterOmittedKeys: listed,
      ...(listed.length < omitted.length ? { frontmatterOmittedKeysTruncated: true } : {}),
    },
  };
}

function omitFrontmatter(fm: Record<string, unknown>): FrontmatterView {
  return { frontmatter: {}, extra: { frontmatterOmitted: true, frontmatterKeysTotal: Object.keys(fm).length } };
}

function continuationAction(
  id: string,
  slice: BodySlice,
  maxContentLength: number | undefined,
): NextAction | undefined {
  if (slice.nextOffset === null) return undefined;
  const next = slice.nextOffset;
  const shown =
    slice.offset === 0
      ? `${next} of ${slice.totalLength} characters shown`
      : `characters ${slice.offset} to ${next} of ${slice.totalLength} shown`;
  const args: Record<string, unknown> = { name: id, mode: 'full', offset: next };
  if (maxContentLength !== undefined) args.maxContentLength = maxContentLength;
  return {
    description: `Continue reading ${id} from offset ${next}`,
    tool: 'read_note',
    args,
    reason: `Body truncated: call read_note with offset=${next} to read the rest (${shown})`,
  };
}

/**
 * A link target with no real note behind it: either no node row at all, or a
 * `_stub/…` placeholder the indexer materialises for a broken `[[link]]`.
 */
function isUnresolvedTarget(ctx: ServerContext, targetId: string): boolean {
  const node = getNode(ctx.db, targetId);
  return node === undefined || node.frontmatter._stub === true;
}

/** The link text a target stands for: `_stub/folder/Name.md` → `folder/Name`. */
function linkTargetName(targetId: string): string {
  return targetId.replace(/^_stub\//, '').replace(/\.md$/, '');
}

export function registerReadNoteTool(server: McpServer, ctx: ServerContext): void {
  registerTool(
    server,
    'read_note',
    "Read a note's content. Brief mode (default) returns title + metadata + linked-note titles; full mode returns the body + edge context. Full mode returns up to `maxContentLength` characters of the body (default 24000) starting at `offset`, plus `totalLength` and `nextOffset`. When `truncated` is true, call read_note again with `offset` set to `nextOffset` to read the next page; `context.next_actions` carries that exact call. The whole response stays under about 45,000 characters (more when a larger `maxContentLength` is requested): frontmatter over about 8,000 characters (e.g. thousands of Dataview `key:: value` fields) is trimmed (`frontmatterTrimmed`, with the left-out names in `frontmatterOmittedKeys` — fetch them with `frontmatterKeys`), very long outgoing/incoming edge lists are trimmed next (`edgesTrimmed`, with full counts in `outgoingTotal`/`incomingTotal`), and only then does the body page shrink. Pages after the first (`offset` > 0) leave out the edge lists (`edgesOmitted`) and any large frontmatter (`frontmatterOmitted`) — page 1 already returned them. Response is wrapped as `{data, context}` where `context.next_actions` also suggests follow-ups like creating missing linked notes or exploring outgoing connections.",
    {
      name: z.string().describe('Path, filename, or fuzzy match for the note to read.'),
      mode: z.enum(['brief', 'full']).optional().describe('Default `"brief"` (metadata + linked-note titles). `"full"` adds the body + edge context.'),
      maxContentLength: z.number().int().positive().optional().describe('In `full` mode, max body characters per page. Default 24000.'),
      offset: z.number().int().min(0).optional().describe('In `full` mode, body character offset to start reading from. Default 0. Pass the previous response\'s `nextOffset` to read the next page.'),
      frontmatterKeys: z.array(z.string()).optional().describe('Return only these frontmatter keys — e.g. ones listed in `frontmatterOmittedKeys` when a large frontmatter was trimmed.'),
    },
    async (args) => {
      const { name, mode, maxContentLength, offset, frontmatterKeys } = args;
      const first = resolveUniqueNote(name, ctx.db);

      const id = first.nodeId;
      const node = getNode(ctx.db, id);
      if (!node) throw new Error(`No note found matching "${name}"`);

      const mode_ = mode ?? 'brief';
      if (mode_ === 'brief') {
        const outgoingSummaries = getEdgeSummariesBySource(ctx.db, id);
        const incomingSummaries = getEdgeSummariesByTarget(ctx.db, id);
        const outgoing = outgoingSummaries.map((e) => ({
          targetId: e.nodeId,
          targetTitle: e.title,
        }));
        const incoming = incomingSummaries.map((e) => ({
          sourceId: e.nodeId,
          sourceTitle: e.title,
        }));
        const unresolvedLinks = Array.from(
          new Set(
            outgoingSummaries
              .filter((e) => isUnresolvedTarget(ctx, e.nodeId))
              .map((e) => linkTargetName(e.nodeId)),
          ),
        );
        const fmView = fitFrontmatter(pickFrontmatter(node.frontmatter, frontmatterKeys), FRONTMATTER_CHAR_CAP);
        const baseContext = computeReadNoteHints({
          id: node.id,
          outgoing: outgoing.map((o) => o.targetId),
          unresolvedLinks,
        });
        // Same budget as full mode: very long edge lists are trimmed (with
        // the full counts alongside) — the normal shape otherwise.
        const buildBrief = (keep: number): { data: unknown; context: ToolContext } => {
          const edgesTrimmed = keep < outgoing.length || keep < incoming.length;
          const data = {
            id: node.id,
            title: node.title,
            frontmatter: fmView.frontmatter,
            ...fmView.extra,
            outgoing: edgesTrimmed ? outgoing.slice(0, keep) : outgoing,
            incoming: edgesTrimmed ? incoming.slice(0, keep) : incoming,
            ...(edgesTrimmed
              ? { outgoingTotal: outgoing.length, incomingTotal: incoming.length, edgesTrimmed }
              : {}),
          };
          const state = edgesTrimmed && baseContext.state
            ? {
                ...baseContext.state,
                last_file_outgoing: baseContext.state.last_file_outgoing?.slice(0, keep),
                last_file_unresolved_links: unresolvedLinks.slice(0, keep),
              }
            : baseContext.state;
          return { data, context: { ...baseContext, state } };
        };
        const allBrief = Math.max(outgoing.length, incoming.length);
        const full = buildBrief(allBrief);
        if (serializedLength(full) <= RESPONSE_CHAR_BUDGET) return full;
        let lo = 0;
        let hi = allBrief;
        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi) / 2);
          if (serializedLength(buildBrief(mid)) <= RESPONSE_CHAR_BUDGET) lo = mid;
          else hi = mid;
        }
        return buildBrief(lo);
      }

      const window = maxContentLength ?? DEFAULT_MAX_CONTENT_LENGTH;
      const budget = Math.min(
        MAX_RESPONSE_CHAR_BUDGET,
        Math.max(RESPONSE_CHAR_BUDGET, window + RESPONSE_HEADROOM),
      );
      const outgoingEdges = getEdgesBySource(ctx.db, id);
      const incomingEdges = getEdgesByTarget(ctx.db, id);
      const outgoing = outgoingEdges.map((e) => {
        const target = getNode(ctx.db, e.targetId);
        return {
          targetId: e.targetId,
          targetTitle: target?.title ?? e.targetId,
          context: e.context,
        };
      });
      const incoming = incomingEdges.map((e) => {
        const source = getNode(ctx.db, e.sourceId);
        return {
          sourceId: e.sourceId,
          sourceTitle: source?.title ?? e.sourceId,
          context: e.context,
        };
      });
      const unresolvedLinks = Array.from(
        new Set(
          outgoingEdges
            .filter((e) => isUnresolvedTarget(ctx, e.targetId))
            .map((e) => linkTargetName(e.targetId)),
        ),
      );
      const outgoingIds = Array.from(new Set(outgoing.map((o) => o.targetId)));
      // Hints are computed from the full lists so their counts stay accurate
      // even when the lists themselves are trimmed below.
      const baseContext = computeReadNoteHints({
        id: node.id,
        outgoing: outgoingIds,
        unresolvedLinks,
      });

      // Build the response keeping at most `keep` entries of each edge list
      // (and of the matching state arrays) around a given body slice.
      const requestedOffset = offset ?? 0;
      // Pages after the first don't repeat what page 1 already returned:
      // no edge lists, and frontmatter only when it's small.
      const continuation = requestedOffset > 0;
      const fmSource = pickFrontmatter(node.frontmatter, frontmatterKeys);
      let fmView: FrontmatterView = continuation
        ? (serializedLength(fmSource) <= CONTINUATION_FRONTMATTER_CAP
            ? { frontmatter: fmSource, extra: {} }
            : omitFrontmatter(fmSource))
        : fitFrontmatter(fmSource, FRONTMATTER_CHAR_CAP);
      const edgesOmitted = continuation && (outgoing.length > 0 || incoming.length > 0);

      const build = (slice: BodySlice, keep: number, fv: FrontmatterView = fmView): { data: unknown; context: ToolContext } => {
        const edgesTrimmed = keep < outgoing.length || keep < incoming.length;
        const data = {
          id: node.id,
          title: node.title,
          frontmatter: fv.frontmatter,
          ...fv.extra,
          content: slice.content,
          truncated: slice.nextOffset !== null,
          offset: slice.offset,
          nextOffset: slice.nextOffset,
          totalLength: slice.totalLength,
          outgoing: edgesTrimmed ? outgoing.slice(0, keep) : outgoing,
          incoming: edgesTrimmed ? incoming.slice(0, keep) : incoming,
          outgoingTotal: outgoing.length,
          incomingTotal: incoming.length,
          edgesTrimmed,
          ...(edgesOmitted ? { edgesOmitted: true } : {}),
        };
        const cont = continuationAction(node.id, slice, maxContentLength);
        const state = edgesTrimmed && baseContext.state
          ? {
              ...baseContext.state,
              last_file_outgoing: outgoingIds.slice(0, keep),
              last_file_unresolved_links: unresolvedLinks.slice(0, keep),
            }
          : baseContext.state;
        const context: ToolContext = {
          state,
          next_actions: cont
            ? [cont, ...(baseContext.next_actions ?? [])]
            : (baseContext.next_actions ?? []),
        };
        return { data, context };
      };

      const fits = (slice: BodySlice, keep: number, fv: FrontmatterView = fmView): boolean =>
        serializedLength(build(slice, keep, fv)) <= budget;
      const slice = sliceBody(node.content, requestedOffset, window);
      const maxKeep = continuation ? 0 : Math.max(outgoing.length, incoming.length);
      if (fits(slice, maxKeep)) return build(slice, maxKeep);

      // 1. Trim edge lists: largest per-list count that fits.
      if (fits(slice, 0)) {
        let lo = 0;
        let hi = maxKeep;
        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi) / 2);
          if (fits(slice, mid)) lo = mid;
          else hi = mid;
        }
        return build(slice, lo);
      }

      // 2. Even with no edges the page is too big: shrink the body window,
      //    but not below `floor` while the frontmatter can go instead.
      const shrink = (floor: number, fv: FrontmatterView): BodySlice | null => {
        let best = sliceBody(node.content, requestedOffset, floor);
        if (!fits(best, 0, fv)) return null;
        let lo = floor;
        let hi = window;
        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi) / 2);
          const candidate = sliceBody(node.content, requestedOffset, mid);
          if (fits(candidate, 0, fv)) {
            lo = mid;
            best = candidate;
          } else {
            hi = mid;
          }
        }
        return best;
      };
      const floor = Math.min(window, MIN_PAGE_CHARS);
      let best = shrink(floor, fmView);
      if (best === null && Object.keys(fmView.frontmatter).length > 0) {
        fmView = omitFrontmatter(fmSource);
        best = shrink(floor, fmView);
      }
      // Last resort (escape-heavy body: every char serializes to ~6): go
      // below the floor rather than over the budget.
      best ??= shrink(1, fmView) ?? sliceBody(node.content, requestedOffset, 1);
      return build(best, 0);
    },
    {
      _meta: { 'anthropic/maxResultSizeChars': READ_NOTE_MAX_RESULT_SIZE_CHARS },
      annotations: { title: 'Read note', ...READ_ONLY_TOOL },
    },
  );
}
