/**
 * List a vault folder the way Obsidian sees it: symlinked folders and files
 * count as the folders and files they point to.
 *
 * Only symlinks that lead OUTSIDE the vault are followed. A symlink to a
 * folder or note inside the vault is just a second route to notes that are
 * already indexed at their real path — following it would index them twice,
 * and a link back to a parent folder would loop. `isAliasPath` applies the
 * same rule to single paths (the watcher, single-note indexing), so every
 * part of the indexer agrees on which path is a note's real one.
 *
 * Every walk over the vault (the indexer, `move_note`'s link rewriting,
 * `vault_health`) lists folders through `listVaultDir`, so they all agree on
 * what's in the vault. A walk passes one `visited` set through all its calls:
 * a folder whose real location was already listed comes back empty, so a
 * symlink loop (a link to a parent folder) or two links to the same place
 * can't make a walk run forever or see the same notes twice.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

function isInside(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

const sameName = (a: string, b: string) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();

/**
 * Whether `rel` reaches a file or folder through a symlink that leads back
 * into the vault — so it's a second name for something that has a real path
 * inside the vault. Paths that don't exist, and paths through symlinks that
 * lead outside the vault, are not aliases.
 */
export function isAliasPath(vaultPath: string, rel: string): boolean {
  let real: string;
  let root: string;
  try {
    real = realpathSync(join(vaultPath, rel));
    root = realpathSync(vaultPath);
  } catch {
    return false;
  }
  if (!isInside(root, real)) return false;
  const canonical = relative(root, real).split(sep).join('/');
  return !sameName(canonical, rel);
}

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

  const root = await realpath(vaultPath);
  const out: VaultDirEntry[] = [];
  for (const d of dirents) {
    if (d.isSymbolicLink()) {
      const linkPath = join(abs, d.name);
      const target = await stat(linkPath).catch(() => null); // broken link → skip
      if (!target) continue;
      // A link to somewhere inside the vault is a second route to notes
      // indexed at their real path (or a loop) — skip it.
      const targetReal = await realpath(linkPath).catch(() => null);
      if (!targetReal || isInside(root, targetReal)) continue;
      out.push({ name: d.name, isDirectory: target.isDirectory(), isFile: target.isFile() });
    } else {
      out.push({ name: d.name, isDirectory: d.isDirectory(), isFile: d.isFile() });
    }
  }
  return out;
}
