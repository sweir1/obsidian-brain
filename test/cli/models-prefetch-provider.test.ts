/**
 * Regression: `models prefetch multilingual-ollama` / `multilingual-openai`
 * handed an Ollama tag / GGUF-served id to the Hugging Face ONNX prefetcher.
 * Non-transformers presets are refused with what to run instead, and exit
 * non-zero without touching the HF cache.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const { mockPrefetchModel } = vi.hoisted(() => ({ mockPrefetchModel: vi.fn() }));
vi.mock('../../src/embeddings/prefetch.js', () => ({ prefetchModel: mockPrefetchModel }));

import { registerModelsCommands } from '../../src/cli/models.js';
import { _resetAliasWarnings } from '../../src/embeddings/presets.js';

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) { super(`exit ${code}`); }
}

async function run(args: string[]): Promise<{ stderr: string; code: number | undefined }> {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerModelsCommands(program);
  let stderr = '';
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { stderr += String(c); return true; });
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new ExitCalled(code); }) as never);
  let code: number | undefined;
  try {
    await program.parseAsync(['node', 'cli', 'models', ...args]);
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
    code = err.code;
  } finally {
    errSpy.mockRestore();
    outSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { stderr, code };
}

describe('models prefetch — non-transformers presets', () => {
  beforeEach(() => {
    mockPrefetchModel.mockReset();
    mockPrefetchModel.mockResolvedValue({ model: 'x', dim: 1, attempts: 1, cachedAt: 'now' });
  });
  afterEach(() => vi.restoreAllMocks());

  it('refuses multilingual-ollama with an `ollama pull` hint', async () => {
    const { stderr, code } = await run(['prefetch', 'multilingual-ollama']);
    expect(code).toBe(1);
    expect(mockPrefetchModel).not.toHaveBeenCalled();
    expect(stderr).toContain('ollama pull qwen3-embedding:0.6b');
  });

  it('refuses multilingual-openai, pointing at the inference server', async () => {
    const { stderr, code } = await run(['prefetch', 'multilingual-openai']);
    expect(code).toBe(1);
    expect(mockPrefetchModel).not.toHaveBeenCalled();
    expect(stderr).toMatch(/OpenAI-compatible/i);
    expect(stderr).toContain('Qwen/Qwen3-Embedding-0.6B');
  });

  it.each([
    ['fastest', 'english-fast', 'MongoDB/mdbr-leaf-ir'],
    ['balanced', 'english', 'Xenova/bge-small-en-v1.5'],
  ])('resolves the deprecated alias %s like the server, with its deprecation notice', async (alias, canonical, model) => {
    _resetAliasWarnings();
    const { stderr, code } = await run(['prefetch', alias]);
    expect(code).toBeUndefined();
    expect(mockPrefetchModel).toHaveBeenCalledWith(model, expect.anything());
    expect(stderr).toContain(`EMBEDDING_PRESET="${alias}" is deprecated`);
    expect(stderr).toContain(`"${canonical}"`);
    expect(stderr).not.toContain('unknown preset');
  });

  it('still rejects an unknown preset', async () => {
    const { stderr, code } = await run(['prefetch', 'nope']);
    expect(code).toBe(1);
    expect(stderr).toContain('unknown preset "nope"');
    expect(mockPrefetchModel).not.toHaveBeenCalled();
  });

  it('still prefetches a transformers preset', async () => {
    const { code } = await run(['prefetch', 'multilingual']);
    expect(code).toBeUndefined();
    expect(mockPrefetchModel).toHaveBeenCalledWith('Xenova/multilingual-e5-small', expect.anything());
  });
});
