/**
 * Register every MCP tool against a capturing fake server and return what
 * each one declared: description, Zod input shape, and (when routed through
 * `registerTool`) annotations / `_meta`. Handlers never run, so the context
 * is a do-nothing proxy — the same trick `scripts/gen-tools-docs.mjs` uses.
 */

import type { z } from 'zod';
import { registerSearchTool } from '../../src/tools/search.js';
import { registerReadNoteTool } from '../../src/tools/read-note.js';
import { registerListNotesTool } from '../../src/tools/list-notes.js';
import { registerFindConnectionsTool } from '../../src/tools/find-connections.js';
import { registerFindPathBetweenTool } from '../../src/tools/find-path-between.js';
import { registerDetectThemesTool } from '../../src/tools/detect-themes.js';
import { registerRankNotesTool } from '../../src/tools/rank-notes.js';
import { registerCreateNoteTool } from '../../src/tools/create-note.js';
import { registerEditNoteTool } from '../../src/tools/edit-note.js';
import { registerApplyEditPreviewTool } from '../../src/tools/apply-edit-preview.js';
import { registerLinkNotesTool } from '../../src/tools/link-notes.js';
import { registerMoveNoteTool } from '../../src/tools/move-note.js';
import { registerDeleteNoteTool } from '../../src/tools/delete-note.js';
import { registerReindexTool } from '../../src/tools/reindex.js';
import { registerActiveNoteTool } from '../../src/tools/active-note.js';
import { registerDataviewQueryTool } from '../../src/tools/dataview-query.js';
import { registerBaseQueryTool } from '../../src/tools/base-query.js';
import { registerIndexStatusTool } from '../../src/tools/index-status.js';
import { registerVaultHealthTool } from '../../src/tools/vault-health.js';
import type { ServerContext } from '../../src/context.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyServer = any;

/** Every tool register function, in server.ts order. */
export const ALL_TOOL_REGISTRARS: Array<(server: AnyServer, ctx: ServerContext) => void> = [
  registerSearchTool,
  registerReadNoteTool,
  registerListNotesTool,
  registerFindConnectionsTool,
  registerFindPathBetweenTool,
  registerDetectThemesTool,
  registerRankNotesTool,
  registerCreateNoteTool,
  registerEditNoteTool,
  registerApplyEditPreviewTool,
  registerLinkNotesTool,
  registerMoveNoteTool,
  registerDeleteNoteTool,
  registerReindexTool,
  registerActiveNoteTool,
  registerDataviewQueryTool,
  registerBaseQueryTool,
  registerIndexStatusTool,
  registerVaultHealthTool,
];

export interface CapturedTool {
  name: string;
  description: string;
  schema: z.ZodRawShape;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/** A context whose every property is a callable no-op proxy. */
export function fakeCtx(): ServerContext {
  const fn: unknown = new Proxy(() => {}, {
    get: () => fn,
    apply: () => ({}),
  });
  return new Proxy({}, { get: () => fn }) as unknown as ServerContext;
}

/**
 * Capture every tool. `withRegisterTool: false` (default) gives a `.tool()`
 * only server — the shape doc scripts and most tests use. `true` adds the
 * SDK's config-object `registerTool` so annotation / `_meta` routing is
 * visible.
 */
export function captureAllTools(opts: { withRegisterTool?: boolean } = {}): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const server: AnyServer = {
    tool(name: string, description: string, schema: z.ZodRawShape): void {
      tools.set(name, { name, description, schema });
    },
  };
  if (opts.withRegisterTool) {
    server.registerTool = (
      name: string,
      config: {
        description: string;
        inputSchema: z.ZodRawShape;
        annotations?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
      },
    ): void => {
      tools.set(name, {
        name,
        description: config.description,
        schema: config.inputSchema,
        annotations: config.annotations,
        _meta: config._meta,
      });
    };
  }
  const ctx = fakeCtx();
  for (const register of ALL_TOOL_REGISTRARS) register(server, ctx);
  return tools;
}
