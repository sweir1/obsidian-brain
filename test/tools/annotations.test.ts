/**
 * Every MCP tool advertises ToolAnnotations in tools/list (through the
 * SDK's config-object `registerTool`), with hints that match what the tool
 * really does, and the registerTool path keeps register.ts's error wrapping
 * and timeout.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ALL_TOOL_REGISTRARS, captureAllTools, fakeCtx } from '../helpers/all-tools.js';
import { registerTool } from '../../src/tools/register.js';

const READ_ONLY = [
  'search', 'read_note', 'list_notes', 'find_connections', 'find_path_between', 'detect_themes',
  'rank_notes', 'index_status', 'vault_health', 'active_note', 'dataview_query', 'base_query',
];
const DESTRUCTIVE = ['edit_note', 'apply_edit_preview', 'move_note', 'delete_note'];
const ADDITIVE_WRITES = ['create_note', 'link_notes', 'reindex'];

async function connect(): Promise<{ client: Client; server: McpServer }> {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  const ctx = fakeCtx();
  for (const register of ALL_TOOL_REGISTRARS) register(server, ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientT);
  return { client, server };
}

describe('tool annotations', () => {
  it('every registered tool declares a full annotation set (capture)', () => {
    const tools = captureAllTools({ withRegisterTool: true });
    expect(tools.size).toBe(19);
    for (const t of tools.values()) {
      expect(t.annotations, t.name).toBeDefined();
      for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        expect(typeof t.annotations![k], `${t.name}.${k}`).toBe('boolean');
      }
      expect(typeof t.annotations!.title).toBe('string');
    }
    expect([...READ_ONLY, ...DESTRUCTIVE, ...ADDITIVE_WRITES].sort()).toEqual([...tools.keys()].sort());
  });

  it('annotations reach tools/list over a real MCP client with the expected hints', async () => {
    const { client, server } = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(19);
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const name of READ_ONLY) {
        expect(byName.get(name)!.annotations, name).toMatchObject({
          readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
        });
      }
      for (const name of DESTRUCTIVE) {
        expect(byName.get(name)!.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      }
      for (const name of ADDITIVE_WRITES) {
        expect(byName.get(name)!.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
      }
      expect(byName.get('reindex')!.annotations!.idempotentHint).toBe(true);
      for (const t of tools) expect(t.annotations!.openWorldHint, t.name).toBe(false);
      // read_note still carries its _meta alongside the annotations.
      expect(byName.get('read_note')!._meta).toEqual({ 'anthropic/maxResultSizeChars': 100_000 });
      // Input schemas still advertised.
      expect(Object.keys(byName.get('find_path_between')!.inputSchema.properties ?? {})).toContain('from');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('registerTool path keeps error wrapping and timeouts', () => {
  const prev = process.env.OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS;
  afterEach(() => {
    if (prev === undefined) delete process.env.OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS;
    else process.env.OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS = prev;
    vi.useRealTimers();
  });

  it('a throwing handler becomes isError, and a hung one times out', async () => {
    process.env.OBSIDIAN_BRAIN_TOOL_TIMEOUT_MS = '50';
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const ann = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    registerTool(server, 'boom', 'd', {}, async () => { throw new Error('kaput'); }, { annotations: ann });
    registerTool(server, 'hang', 'd', {}, () => new Promise(() => {}), { annotations: ann });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: 'c', version: '0' });
    await client.connect(clientT);
    try {
      const boom = await client.callTool({ name: 'boom', arguments: {} });
      expect(boom.isError).toBe(true);
      expect((boom.content as Array<{ text: string }>)[0]!.text).toBe('Error: kaput');
      const hang = await client.callTool({ name: 'hang', arguments: {} });
      expect(hang.isError).toBe(true);
      expect((hang.content as Array<{ text: string }>)[0]!.text).toMatch(/timed out after 50ms/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
