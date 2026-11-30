/**
 * `models recommend` resolves the vault like every other command:
 * VAULT_PATH, then the legacy KG_VAULT_PATH alias. It used to read
 * process.env.VAULT_PATH only, so KG_VAULT_PATH users were told the vault
 * wasn't set.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const { mockAutoRecommendPreset } = vi.hoisted(() => ({ mockAutoRecommendPreset: vi.fn() }));
vi.mock('../../src/embeddings/auto-recommend.js', () => ({ autoRecommendPreset: mockAutoRecommendPreset }));

import { registerModelsCommands } from '../../src/cli/models.js';

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) { super(`exit ${code}`); }
}

async function run(): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerModelsCommands(program);
  let stdout = '';
  let stderr = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => { stdout += String(c); return true; });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { stderr += String(c); return true; });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new ExitCalled(code); }) as never);
  let code: number | undefined;
  try {
    await program.parseAsync(['node', 'cli', 'models', 'recommend']);
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
    code = err.code;
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { stdout, stderr, code };
}

describe('models recommend — vault path resolution', () => {
  const saved = { VAULT_PATH: process.env.VAULT_PATH, KG_VAULT_PATH: process.env.KG_VAULT_PATH };
  beforeEach(() => {
    delete process.env.VAULT_PATH;
    delete process.env.KG_VAULT_PATH;
    mockAutoRecommendPreset.mockReset();
    mockAutoRecommendPreset.mockResolvedValue({ preset: 'english', reason: 'r', skipped: false });
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('accepts the legacy KG_VAULT_PATH alias', async () => {
    process.env.KG_VAULT_PATH = '/legacy/vault';
    const { stdout, code } = await run();
    expect(code).toBeUndefined();
    expect(mockAutoRecommendPreset).toHaveBeenCalledWith(process.env, '/legacy/vault', undefined);
    expect(JSON.parse(stdout).preset).toBe('english');
  });

  it('prefers VAULT_PATH over KG_VAULT_PATH', async () => {
    process.env.VAULT_PATH = '/new/vault';
    process.env.KG_VAULT_PATH = '/legacy/vault';
    await run();
    expect(mockAutoRecommendPreset).toHaveBeenCalledWith(process.env, '/new/vault', undefined);
  });

  it('exits 1 with the shared "VAULT_PATH is not set" error when neither is set', async () => {
    const { stderr, code } = await run();
    expect(code).toBe(1);
    expect(stderr).toContain('VAULT_PATH is not set');
    expect(stderr).toContain('KG_VAULT_PATH');
    expect(mockAutoRecommendPreset).not.toHaveBeenCalled();
  });
});
