/**
 * List a vault folder the way Obsidian sees it: symlinked folders and files
 * count as the folders and files they point to.
 *
 * Every walk over the vault (the indexer, `move_note`'s link rewriting,
 * `vault_health`) lists folders through `listVaultDir`, so they all agree on
 * what's in the vault. A walk passes one `visited` set through all its calls:
 * a folder whose real location was already listed comes back empty, so a
 * symlink loop (a link to a parent folder) or two links to the same place
 * can't make a walk run forever or see the same notes twice.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';

export interface VaultDirEntry {
  name: string;
  /** A folder, or a symlink to one. */
  isDirectory: boolean;
  /** A file, or a symlink to one. Broken symlinks are neither. */
  isFile: boolean;
}

/**
 * Entries of `rel` (vault-relative, '' for the root). Returns `[]` for a
 * folder already listed in this walk, and for one that has gone missing
 * (removed mid-walk, or a scope that doesn't exist) when `missingOk`.
 */
export async function listVaultDir(
  vaultPath: string,
  rel: string,
  visited: Set<string>,
  opts: { missingOk?: boolean } = {},
): Promise<VaultDirEntry[]> {
  const abs = join(vaultPath, rel);
  let real: string;
  let dirents;
  try {
    real = await realpath(abs);
    if (visited.has(real)) return [];
    visited.add(real);
    dirents = await readdir(abs, { withFileTypes: true });
  } catch (err) {
    if (opts.missingOk && (err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }

  const out: VaultDirEntry[] = [];
  for (const d of dirents) {
    if (d.isSymbolicLink()) {
      const target = await stat(join(abs, d.name)).catch(() => null); // broken link → skip
      if (!target) continue;
      out.push({ name: d.name, isDirectory: target.isDirectory(), isFile: target.isFile() });
    } else {
      out.push({ name: d.name, isDirectory: d.isDirectory(), isFile: d.isFile() });
    }
  }
  return out;
}
