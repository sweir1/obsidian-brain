import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import { errorMessage } from '../util/errors.js';

type InferShape<Shape extends z.ZodRawShape> = z.infer<z.ZodObject<Shape>>;

const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

/**
 * Per-tool default timeouts. Some tools have intrinsically different time
 * budgets — `reindex` on a 10k+ note vault legitimately runs for several
 * minutes (model load + per-chunk embedding + Louvain), and capping it at
 * 30s ships a tool that always times out on real-world vaults. Other
 * tools (`search`, `read_note`) are sub-second.
 *
 * Built-in baseline. Only the tool-specific
 * `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS_<TOOL>` env var overrides it — the general
 * `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS` does not, so lowering the general timeout
 * for snappier tools never cuts a reindex short.
 */
const PER_TOOL_DEFAULT_TIMEOUT_MS: Record<string, number> = {
  reindex: 600_000, // 10 min — covers 10k-note vaults under transformers.js + Louvain
};

/** Parse a positive integer millisecond value from env; undefined when unset or invalid. */
function parseTimeoutEnv(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = parseInt(raw, 10);
  return !Number.isNaN(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Per-tool-call timeout in milliseconds. Resolution precedence:
 *   1. `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS_<TOOL>` (uppercase, hyphens → `_`) —
 *      the tool-specific env override wins over everything else.
 *   2. `PER_TOOL_DEFAULT_TIMEOUT_MS[toolName]` — built-in per-tool baseline
 *      (`reindex` → 10 min). Beats the general env var so a long-running
 *      tool keeps its budget when the user shortens the general timeout.
 *   3. `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS` — general env override for every
 *      other tool.
 *   4. `DEFAULT_TOOL_TIMEOUT_MS` (30s).
 *
 * Tool name normalisation: uppercase + dashes-to-underscores so
 * `find_path_between` looks up `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS_FIND_PATH_BETWEEN`.
 */
export function resolveToolTimeoutMs(toolName?: string): number {
  if (toolName) {
    const perTool = parseTimeoutEnv(
      process.env[`OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS_${toolName.toUpperCase().replace(/-/g, '_')}`],
    );
    if (perTool !== undefined) return perTool;
    if (Object.hasOwn(PER_TOOL_DEFAULT_TIMEOUT_MS, toolName)) return PER_TOOL_DEFAULT_TIMEOUT_MS[toolName]!;
  }
  return parseTimeoutEnv(process.env.OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS) ?? DEFAULT_TOOL_TIMEOUT_MS;
}

export interface RegisterToolOptions {
  /**
   * Tool-level `_meta` advertised in tools/list, e.g.
   * `{ 'anthropic/maxResultSizeChars': 100_000 }` to let Claude Code keep a
   * large result inline instead of saving it to a file.
   */
  _meta?: Record<string, unknown>;
  /**
   * MCP tool annotations advertised in tools/list — behaviour hints clients
   * use to decide e.g. whether a call needs confirmation. Per the spec they
   * are hints, never a security boundary.
   */
  annotations?: ToolAnnotations;
}

/** MCP `ToolAnnotations` (spec 2025-03-26+). */
export interface ToolAnnotations {
  /** Human-readable display name. */
  title?: string;
  /** True when the tool does not modify its environment. */
  readOnlyHint: boolean;
  /** For non-read-only tools: true when it may destroy or overwrite data. */
  destructiveHint: boolean;
  /** True when repeating a call with the same args has no further effect. */
  idempotentHint: boolean;
  /** True when the tool talks to an open-ended set of external entities. */
  openWorldHint: boolean;
}

/**
 * Hints for a tool that only reads the vault / index. `openWorldHint` is
 * false for all of them: they read the local index, or (active_note,
 * dataview_query, base_query) ask the user's own Obsidian via the companion
 * plugin on localhost — one known local app, not an open set of external
 * entities.
 */
export const READ_ONLY_TOOL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const satisfies Omit<ToolAnnotations, 'title'>;

/**
 * Register an MCP tool with a Zod input schema + a handler that returns any
 * JSON-serializable result. The helper:
 *   - wraps the result in the MCP `content` format
 *   - catches exceptions and returns `isError: true` responses
 *   - JSON-stringifies objects (and leaves strings untouched)
 *   - enforces a per-call timeout (see `OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS`) so a
 *     stuck background op (embedder, file lock, index lookup) surfaces as a
 *     diagnosable error instead of a silent hang
 *
 * Use `z.record(z.string(), z.unknown())` for open-ended map params — single-arg
 * `z.record` breaks tools/list under Zod v4 ("_zod" error).
 *
 * v1.5.0 — `next_actions` envelope: handlers may opt in by returning
 * `{ data, context: { state, next_actions } }` (see `./hints.ts`). The shape
 * passes through JSON.stringify unchanged; clients parsing the JSON see
 * `context.next_actions` and can route the agent's next call without asking.
 * Non-opting handlers keep returning bare values — backwards compat preserved.
 */
export function registerTool<Shape extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  description: string,
  schema: Shape,
  handler: (args: InferShape<Shape>) => Promise<unknown>,
  opts?: RegisterToolOptions,
): void {
  // The MCP SDK's callback type is narrower than what we return from the
  // try/catch branches; cast on the way in to keep the caller API clean.
  const cb = async (args: InferShape<Shape>) => {
    // Resolve per-call so per-tool env overrides take effect even when the
    // env var was set after process start (test scenarios) and so each
    // tool's timeout reflects its own override key.
    const timeoutMs = resolveToolTimeoutMs(name);
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<{ __timedOut: true }>((resolve) => {
      timeoutHandle = setTimeout(() => resolve({ __timedOut: true }), timeoutMs);
    });
    try {
      const handlerPromise = handler(args);
      // Swallow late rejections from the background handler so they don't
      // surface as unhandled promise rejections after the timeout wins.
      handlerPromise.catch(() => undefined);
      const raced = await Promise.race([handlerPromise, timeoutPromise]);
      if (
        raced !== null &&
        typeof raced === 'object' &&
        '__timedOut' in raced &&
        (raced as { __timedOut: boolean }).__timedOut === true
      ) {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                `Tool "${name}" timed out after ${timeoutMs}ms. ` +
                `This usually means a background operation (embedder, file lock, or index lookup) is stuck. ` +
                `Check the server log at ~/Library/Logs/Claude/mcp-server-obsidian-brain.log (macOS) for details.`,
            },
          ],
          isError: true,
        };
      }
      const result = raced;
      const text =
        typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      return { content: [{ type: 'text' as const, text }] };
    } catch (err) {
      return {
        content: [{ type: 'text' as const, text: `Error: ${errorMessage(err)}` }],
        isError: true,
      };
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  };

  // Tools that declare `_meta` or `annotations` go through the SDK's
  // config-object `registerTool`, the registration path that carries both
  // into tools/list. Everything else stays on the long-standing `.tool()`
  // path. Both paths register the same `cb`, so the timeout and error
  // wrapping above apply either way. The `typeof` guard keeps doc generators
  // and test doubles that only stub `.tool()` working; the real McpServer
  // always has `registerTool`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyServer = server as any;
  if (
    (opts?._meta !== undefined || opts?.annotations !== undefined) &&
    typeof anyServer.registerTool === 'function'
  ) {
    anyServer.registerTool(
      name,
      {
        description,
        inputSchema: schema,
        ...(opts.annotations !== undefined ? { annotations: opts.annotations } : {}),
        ...(opts._meta !== undefined ? { _meta: opts._meta } : {}),
      },
      cb,
    );
    return;
  }
  anyServer.tool(name, description, schema, cb);
}
