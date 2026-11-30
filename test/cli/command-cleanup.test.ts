/**
 * Regression: the one-shot `index` and `search` commands left the SQLite
 * handle open and the embedder (worker threads / ONNX session) alive after
 * printing their output; `watch` exited on SIGINT/SIGTERM without releasing
 * either. `health` already closed its DB — these now match.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockCreateContext, mockStartWatcher } = vi.hoisted(() => ({
  mockCreateContext: vi.fn(),
  mockStartWatcher: vi.fn(),
}));
vi.mock('../../src/context.js', () => ({ createContext: mockCreateContext }));
vi.mock('../../src/pipeline/watcher.js', () => ({ startWatcher: mockStartWatcher }));
vi.mock('../../src/pipeline/repair.js', () => ({
  planRepair: vi.fn(),
  runRepair: vi.fn(async () => undefined),
  markRepairDone: vi.fn(),
  removeRepairBackupIfFinished: vi.fn(),
}));

import { buildProgram } from '../../src/cli/index.js';

function fakeCtx() {
  return {
    db: { close: vi.fn() },
    embedder: { dispose: vi.fn(async () => undefined), modelIdentifier: () => 'm' },
    config: { vaultPath: '/v', dbPath: '/d/kg.db' },
    ensureEmbedderReady: vi.fn(async () => undefined),
    pipeline: { index: vi.fn(async () => ({ nodesIndexed: 0 })) },
    search: {
      fulltext: vi.fn(() => []),
      semantic: vi.fn(async () => []),
      hybrid: vi.fn(async () => []),
    },
  };
}

describe('CLI one-shot commands release the context', () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mockCreateContext.mockReset();
    outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => outSpy.mockRestore());

  it.each([['fulltext'], ['hybrid']])('search -m %s closes the DB and disposes the embedder', async (mode) => {
    const ctx = fakeCtx();
    mockCreateContext.mockResolvedValue(ctx);
    await buildProgram().parseAsync(['node', 'cli', 'search', 'alpha', '-m', mode]);
    expect(ctx.db.close).toHaveBeenCalledTimes(1);
    expect(ctx.embedder.dispose).toHaveBeenCalledTimes(1);
  });

  it('index closes the DB and disposes the embedder after printing stats', async () => {
    const ctx = fakeCtx();
    mockCreateContext.mockResolvedValue(ctx);
    await buildProgram().parseAsync(['node', 'cli', 'index']);
    expect(ctx.pipeline.index).toHaveBeenCalled();
    expect(outSpy).toHaveBeenCalled();
    expect(ctx.db.close).toHaveBeenCalledTimes(1);
    expect(ctx.embedder.dispose).toHaveBeenCalledTimes(1);
  });

  it('watch releases the context on SIGTERM', async () => {
    const ctx = fakeCtx();
    mockCreateContext.mockResolvedValue(ctx);
    const handle = { close: vi.fn(async () => undefined) };
    mockStartWatcher.mockReturnValue(handle);
    const handlers = new Map<string, () => void>();
    const onSpy = vi.spyOn(process, 'on').mockImplementation(((ev: string, fn: () => void) => {
      handlers.set(ev, fn);
      return process;
    }) as never);
    const stdinSpy = vi.spyOn(process.stdin, 'on').mockImplementation((() => process.stdin) as never);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let exited: () => void = () => {};
    const exitedP = new Promise<void>((r) => { exited = r; });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { exited(); }) as never);
    try {
      void buildProgram().parseAsync(['node', 'cli', 'watch']);
      await vi.waitFor(() => expect(handlers.has('SIGTERM')).toBe(true));
      handlers.get('SIGTERM')!();
      await exitedP;
      expect(handle.close).toHaveBeenCalled();
      expect(ctx.embedder.dispose).toHaveBeenCalledTimes(1);
      expect(ctx.db.close).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      onSpy.mockRestore();
      stdinSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });
});
