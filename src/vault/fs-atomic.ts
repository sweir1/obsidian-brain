/**
 * Write a file so that a crash or a full disk can never leave it half-written:
 * the content goes to a temporary file next to the target, which then
 * replaces the target in one rename. Readers (Obsidian, the watcher, a second
 * MCP client) see either the old file or the new one, never a mix.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export async function writeFileAtomic(absPath: string, content: string): Promise<void> {
  // If the note itself is a symlink, replace the file it points to, not the
  // link — renaming over the link would quietly turn it into a plain file.
  const target = await fs.realpath(absPath).catch(() => absPath);
  // Dot-prefixed so the watcher and the indexer (which skip dot-files) never
  // pick up the temporary file; random suffix so concurrent writers can't
  // collide on the same temp name.
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    await fs.writeFile(tmp, content, 'utf-8');
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
