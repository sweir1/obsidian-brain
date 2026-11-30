/**
 * Regression: auto-heal opened the rebuild log in the parent, handed it to
 * the detached `npm` child, and never closed the parent's copy. The child
 * gets its own descriptor at spawn time, so the parent closes its copy right
 * after spawning — on both the spawned and the spawn-failed paths.
 *
 * Everything with side effects (fs writes, spawn) is mocked: this must never
 * actually rebuild a native module or touch ~/.cache.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const fsMock = vi.hoisted(() => ({
  existsSync: vi.fn(() => false),
  mkdirSync: vi.fn(),
  openSync: vi.fn(() => 4242),
  closeSync: vi.fn(),
  unlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
}));
const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:fs', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:fs')>()), ...fsMock }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock,
}));

import { tryAutoHealAbiMismatch } from '../src/auto-heal.js';

describe.skipIf(process.platform === 'win32')('auto-heal — rebuild log descriptor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fsMock.existsSync.mockReturnValue(false);
    fsMock.openSync.mockReturnValue(4242);
  });

  it('closes the parent copy of the log fd after spawning the rebuild', () => {
    spawnMock.mockReturnValue({ pid: 999, unref: vi.fn() });
    expect(() => tryAutoHealAbiMismatch('NODE_MODULE_VERSION 1 vs 2', 'better-sqlite3')).toThrow(/ABI mismatch/);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]![2].stdio).toEqual(['ignore', 4242, 4242]);
    expect(fsMock.closeSync).toHaveBeenCalledWith(4242);
  });

  it('closes it when spawn itself throws', () => {
    spawnMock.mockImplementation(() => { throw new Error('ENOENT npm'); });
    expect(() => tryAutoHealAbiMismatch('NODE_MODULE_VERSION 1 vs 2', 'better-sqlite3')).toThrow(/ABI mismatch/);
    expect(fsMock.closeSync).toHaveBeenCalledWith(4242);
  });
});
