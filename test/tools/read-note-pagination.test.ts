import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  registerReadNoteTool,
  sliceBody,
  DEFAULT_MAX_CONTENT_LENGTH,
  RESPONSE_CHAR_BUDGET,
  MAX_RESPONSE_CHAR_BUDGET,
} from '../../src/tools/read-note.js';
import { bootstrap } from '../../src/pipeline/bootstrap.js';
import { openDb, type DatabaseHandle } from '../../src/store/db.js';
import { upsertNode } from '../../src/store/nodes.js';
import { insertEdge } from '../../src/store/edges.js';
import type { ServerContext } from '../../src/context.js';
import type { Embedder } from '../../src/embeddings/types.js';

class StubEmbedder implements Embedder {
  async init(): Promise<void> { /* no-op */ }
  async embed(): Promise<Float32Array> { return new Float32Array(384); }
  dimensions(): number { return 384; }
  modelIdentifier(): string { return 'Xenova/all-MiniLM-L6-v2'; }
  providerName(): string { return 'transformers.js'; }
  async dispose(): Promise<void> { /* no-op */ }
}

interface Registration {
  name: string;
  via: 'tool' | 'registerTool';
  meta?: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cb: (args: any) => Promise<any>;
}

/** Mock McpServer exposing both the deprecated `.tool()` and `registerTool`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeServer(): { server: any; registered: Registration[] } {
  const registered: Registration[] = [];
  const server = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tool(name: string, _d: string, _s: unknown, cb: (args: any) => Promise<any>): void {
      registered.push({ name, via: 'tool', cb });
    },
    registerTool(
      name: string,
      config: { _meta?: Record<string, unknown> },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cb: (args: any) => Promise<any>,
    ): void {
      registered.push({ name, via: 'registerTool', meta: config._meta, cb });
    },
  };
  return { server, registered };
}

let db: DatabaseHandle | undefined;
afterEach(() => {
  db?.close();
  db = undefined;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setup(): { call: (args: Record<string, unknown>) => Promise<{ text: string; json: any }> } {
  db = openDb(':memory:');
  bootstrap(db, new StubEmbedder());
  const ctx = { db } as unknown as ServerContext;
  const { server, registered } = makeServer();
  registerReadNoteTool(server, ctx);
  const tool = registered.find((t) => t.name === 'read_note')!;
  return {
    call: async (args) => {
      const res = await tool.cb(args);
      expect(res.isError).toBeFalsy();
      const text = res.content[0].text as string;
      return { text, json: JSON.parse(text) };
    },
  };
}

/** ~60,000 chars of multi-line text with varied line lengths. */
function longBody(target = 60_000): string {
  const lines: string[] = [];
  let len = 0;
  for (let i = 0; len < target; i++) {
    const line = `line ${String(i).padStart(5, '0')} ${'lorem ipsum '.repeat(1 + (i % 9))}`.trimEnd();
    lines.push(line);
    len += line.length + 1;
  }
  return lines.join('\n').slice(0, target);
}

async function readAllPages(
  call: (args: Record<string, unknown>) => Promise<{ text: string; json: any }>, // eslint-disable-line @typescript-eslint/no-explicit-any
  name: string,
  extra: Record<string, unknown> = {},
): Promise<string[]> {
  const pages: string[] = [];
  let offset: number | null = 0;
  for (let guard = 0; offset !== null && guard < 1000; guard++) {
    const { json } = await call({ name, mode: 'full', offset, ...extra });
    expect(json.data.offset).toBe(offset);
    pages.push(json.data.content);
    offset = json.data.nextOffset;
  }
  expect(offset).toBeNull();
  return pages;
}

describe('read_note full mode — pagination', () => {
  it('returns up to the default window with truncation fields and a continuation hint', async () => {
    const { call } = setup();
    const body = longBody();
    upsertNode(db!, { id: 'long.md', title: 'Long', content: body, frontmatter: {} });

    const { text, json } = await call({ name: 'long.md', mode: 'full' });
    const d = json.data;
    expect(d.totalLength).toBe(body.length);
    expect(d.offset).toBe(0);
    expect(d.truncated).toBe(true);
    expect(d.content.length).toBeLessThanOrEqual(DEFAULT_MAX_CONTENT_LENGTH);
    expect(d.content.length).toBeGreaterThanOrEqual(DEFAULT_MAX_CONTENT_LENGTH * 0.8);
    expect(d.nextOffset).toBe(d.content.length);
    expect(body.startsWith(d.content)).toBe(true);
    expect(text.length).toBeLessThan(RESPONSE_CHAR_BUDGET);

    const hint = json.context.next_actions[0];
    expect(hint.tool).toBe('read_note');
    expect(hint.args).toEqual({ name: 'long.md', mode: 'full', offset: d.nextOffset });
    expect(hint.reason).toContain(`offset=${d.nextOffset}`);
    expect(hint.reason).toContain(`${d.nextOffset} of ${body.length} characters shown`);
  });

  it('cuts on a line boundary when one falls in the last 20% of the window', async () => {
    const { call } = setup();
    const body = longBody();
    upsertNode(db!, { id: 'long.md', title: 'Long', content: body, frontmatter: {} });

    const { json } = await call({ name: 'long.md', mode: 'full' });
    expect(json.data.content.endsWith('\n')).toBe(true);
    // The cut is at the LAST newline inside the window.
    const lastNl = body.lastIndexOf('\n', DEFAULT_MAX_CONTENT_LENGTH - 1);
    expect(json.data.nextOffset).toBe(lastNl + 1);
  });

  it('falls back to a hard cut when the only newline would drop more than 20% of the window', () => {
    const body = 'a'.repeat(10) + '\n' + 'b'.repeat(200);
    const s = sliceBody(body, 0, 100);
    expect(s.content.length).toBe(100);
    expect(s.nextOffset).toBe(100);
  });

  it('continues exactly where the last page left off; pages concatenate to the body', async () => {
    const { call } = setup();
    const body = longBody();
    upsertNode(db!, { id: 'long.md', title: 'Long', content: body, frontmatter: {} });

    const first = (await call({ name: 'long.md', mode: 'full' })).json.data;
    const second = (await call({ name: 'long.md', mode: 'full', offset: first.nextOffset })).json;
    expect(second.data.offset).toBe(first.nextOffset);
    expect(body.slice(first.nextOffset).startsWith(second.data.content)).toBe(true);
    expect(second.context.next_actions[0].reason).toContain(
      `characters ${first.nextOffset} to ${second.data.nextOffset} of ${body.length} shown`,
    );

    const pages = await readAllPages(call, 'long.md');
    expect(pages.length).toBe(3);
    expect(pages.join('')).toBe(body);
  });

  it('never splits a surrogate pair, at a page end or at a caller-supplied offset', async () => {
    const { call } = setup();
    // 'a' then emoji: high surrogates sit at odd indices, so a 24000 window
    // would otherwise end on the high half of a pair.
    const body = 'a' + '😀'.repeat(20_000);
    upsertNode(db!, { id: 'emoji.md', title: 'Emoji', content: body, frontmatter: {} });

    const { json } = await call({ name: 'emoji.md', mode: 'full' });
    const c: string = json.data.content;
    const lastCode = c.charCodeAt(c.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    expect(json.data.nextOffset).toBe(DEFAULT_MAX_CONTENT_LENGTH - 1);

    const pages = await readAllPages(call, 'emoji.md');
    expect(pages.join('')).toBe(body);
    for (const p of pages) {
      expect(p.startsWith('\udE00')).toBe(false);
      expect([...p].every((ch) => ch === 'a' || ch === '😀')).toBe(true);
    }

    // Offset 2 is the low half of the first emoji: the slice steps back to 1.
    const mid = (await call({ name: 'emoji.md', mode: 'full', offset: 2, maxContentLength: 4 })).json.data;
    expect(mid.offset).toBe(1);
    expect(mid.content).toBe('😀😀');
  });

  it('a 1-character window over an emoji still makes progress', () => {
    const s = sliceBody('😀😀', 0, 1);
    expect(s.content).toBe('😀');
    expect(s.nextOffset).toBe(2);
  });

  it('offset past the end returns empty content, nextOffset null, no error', async () => {
    const { call } = setup();
    upsertNode(db!, { id: 'short.md', title: 'Short', content: 'hello\nworld', frontmatter: {} });
    const { json } = await call({ name: 'short.md', mode: 'full', offset: 1_000_000 });
    expect(json.data.content).toBe('');
    expect(json.data.nextOffset).toBeNull();
    expect(json.data.truncated).toBe(false);
    expect(json.data.totalLength).toBe(11);
    expect(json.context.next_actions.some((a: { tool: string }) => a.tool === 'read_note')).toBe(false);
  });

  it('short note comes back whole and untruncated', async () => {
    const { call } = setup();
    upsertNode(db!, { id: 'short.md', title: 'Short', content: 'hello\nworld', frontmatter: {} });
    upsertNode(db!, { id: 'other.md', title: 'Other', content: 'x', frontmatter: {} });
    insertEdge(db!, { sourceId: 'short.md', targetId: 'other.md', context: 'see [[other]]' });
    const { json } = await call({ name: 'short.md', mode: 'full' });
    expect(json.data).toMatchObject({
      content: 'hello\nworld',
      truncated: false,
      offset: 0,
      nextOffset: null,
      totalLength: 11,
      outgoingTotal: 1,
      incomingTotal: 0,
      edgesTrimmed: false,
    });
    expect(json.data.outgoing).toHaveLength(1);
    expect(json.context.next_actions.map((a: { tool: string }) => a.tool)).toEqual(['find_connections']);
  });

  it('brief mode is unchanged', async () => {
    const { call } = setup();
    upsertNode(db!, { id: 'long.md', title: 'Long', content: longBody(), frontmatter: {} });
    const { json } = await call({ name: 'long.md', offset: 500 });
    expect(Object.keys(json.data).sort()).toEqual(['frontmatter', 'id', 'incoming', 'outgoing', 'title']);
  });
});

describe('read_note full mode — response size budget', () => {
  it('trims huge edge lists first, keeping counts, so the response stays under the budget', async () => {
    const { call } = setup();
    const body = longBody();
    upsertNode(db!, { id: 'hub.md', title: 'Hub', content: body, frontmatter: {} });
    const ctxText = 'x'.repeat(120);
    for (let i = 0; i < 2000; i++) {
      // Targets do not exist: also exercises the unresolved-links state array.
      insertEdge(db!, { sourceId: 'hub.md', targetId: `missing-${i}.md`, context: ctxText });
      insertEdge(db!, { sourceId: `src-${i}.md`, targetId: 'hub.md', context: ctxText });
    }

    const { text, json } = await call({ name: 'hub.md', mode: 'full' });
    expect(text.length).toBeLessThanOrEqual(RESPONSE_CHAR_BUDGET);
    const d = json.data;
    expect(d.edgesTrimmed).toBe(true);
    expect(d.outgoingTotal).toBe(2000);
    expect(d.incomingTotal).toBe(2000);
    expect(d.outgoing.length).toBeGreaterThan(0);
    expect(d.outgoing.length).toBeLessThan(2000);
    expect(d.incoming.length).toBeLessThan(2000);
    // Body is not shrunk while trimming edges is enough.
    expect(d.content.length).toBeGreaterThanOrEqual(DEFAULT_MAX_CONTENT_LENGTH * 0.8);
    expect(json.context.state.last_file_outgoing.length).toBeLessThanOrEqual(d.outgoing.length);
    // Hint counts still describe the full lists.
    const explore = json.context.next_actions.find((a: { tool: string }) => a.tool === 'find_connections');
    expect(explore.reason).toContain('2000 notes');
  });

  it('shrinks the body page when it alone overflows the budget, and pagination still covers it', async () => {
    const { call } = setup();
    // Every `"` serializes as `\"`, doubling the body's JSON size.
    const body = '"'.repeat(30_000);
    upsertNode(db!, { id: 'quotes.md', title: 'Quotes', content: body, frontmatter: {} });

    const { text, json } = await call({ name: 'quotes.md', mode: 'full' });
    expect(text.length).toBeLessThanOrEqual(RESPONSE_CHAR_BUDGET);
    expect(json.data.truncated).toBe(true);
    expect(json.data.content.length).toBeLessThan(DEFAULT_MAX_CONTENT_LENGTH);
    expect(json.data.content.length).toBeGreaterThan(RESPONSE_CHAR_BUDGET / 2 - 1000);
    expect(json.data.nextOffset).toBe(json.data.content.length);

    const pages = await readAllPages(call, 'quotes.md');
    expect(pages.join('')).toBe(body);
  });

  it('an explicit larger maxContentLength raises the budget up to the hard ceiling', async () => {
    const { call } = setup();
    const body = longBody(120_000);
    upsertNode(db!, { id: 'big.md', title: 'Big', content: body, frontmatter: {} });

    const { text, json } = await call({ name: 'big.md', mode: 'full', maxContentLength: 60_000 });
    expect(json.data.content.length).toBeGreaterThan(48_000);
    expect(json.data.content.length).toBeLessThanOrEqual(60_000);
    expect(text.length).toBeLessThanOrEqual(MAX_RESPONSE_CHAR_BUDGET);
    // The continuation hint carries the caller's window forward.
    expect(json.context.next_actions[0].args.maxContentLength).toBe(60_000);

    const huge = await call({ name: 'big.md', mode: 'full', maxContentLength: 200_000 });
    expect(huge.text.length).toBeLessThanOrEqual(MAX_RESPONSE_CHAR_BUDGET);
    expect(huge.json.data.truncated).toBe(true);
  });
});

describe('read_note registration _meta', () => {
  it('read_note registers via registerTool with anthropic/maxResultSizeChars', () => {
    const { server, registered } = makeServer();
    registerReadNoteTool(server, {} as ServerContext);
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      name: 'read_note',
      via: 'registerTool',
      meta: { 'anthropic/maxResultSizeChars': 100_000 },
    });
  });

  it('every tool registers via registerTool (for annotations); only read_note carries _meta', async () => {
    const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/tools');
    const fakeCtx = new Proxy({}, {
      get() {
        return new Proxy(() => {}, {
          get() { return new Proxy(() => {}, { get() { return () => {}; }, apply() { return {}; } }); },
          apply() { return {}; },
        });
      },
    });
    const { server, registered } = makeServer();
    for (const f of readdirSync(toolsDir).filter((n) => n.endsWith('.ts')).sort()) {
      const mod = (await import(resolve(toolsDir, f))) as Record<string, unknown>;
      for (const [key, fn] of Object.entries(mod)) {
        if (typeof fn !== 'function' || key === 'registerTool') continue;
        if (!key.startsWith('register') || !key.endsWith('Tool')) continue;
        (fn as (s: unknown, c: unknown) => void)(server, fakeCtx);
      }
    }
    expect(registered.length).toBe(19);
    expect(registered.filter((r) => r.via === 'tool')).toEqual([]);
    const withMeta = registered.filter((r) => r.meta !== undefined).map((r) => r.name);
    expect(withMeta).toEqual(['read_note']);
  });
});
