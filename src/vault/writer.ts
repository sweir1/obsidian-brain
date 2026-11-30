import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'fs';
import { dirname } from 'path';
import matter from 'gray-matter';
import type { DatabaseHandle } from '../store/db.js';
import { upsertNode } from '../store/nodes.js';
import { insertEdge } from '../store/edges.js';
import { debugLog } from '../util/debug-log.js';
import { getVaultIgnore } from './ignore.js';
import { buildNote } from './frontmatter.js';
import { noteTitle } from './parser.js';
import { joinVaultRel, resolveVaultPath } from './paths.js';

debugLog('module-load: src/vault/writer.ts');

export interface CreateNodeOptions {
  title: string;
  directory?: string;
  frontmatter: Record<string, unknown>;
  content: string;
}

export class VaultWriter {
  constructor(
    private vaultPath: string,
    private db: DatabaseHandle,
  ) {}

  createNode(opts: CreateNodeOptions): string {
    // Validate folder and title together: either could try to climb out of
    // the vault (`../`, an absolute path, a drive letter).
    const { rel: relPath, abs: absPath } = resolveVaultPath(
      this.vaultPath,
      joinVaultRel(opts.directory, `${opts.title}.md`),
      'note path (directory + title)',
      { creating: true },
    );

    if (existsSync(absPath)) {
      throw new Error(`File already exists: ${relPath}`);
    }
    mkdirSync(dirname(absPath), { recursive: true });

    // Default: auto-inject `title` into frontmatter matching the note's title.
    // Opt-out: caller passes `frontmatter: { title: null }` to suppress
    // injection (the null marker is dropped, no key written).
    // Override: caller passes `frontmatter: { title: 'Custom' }` to set their own.
    const fm: Record<string, unknown> = { ...opts.frontmatter };
    if (!('title' in fm)) {
      fm.title = opts.title;
    } else if (fm.title === null) {
      delete fm.title;
    }
    // `wx`: fail instead of overwriting if the file appeared since the check.
    writeFileSync(absPath, buildNote(fm, opts.content), { encoding: 'utf-8', flag: 'wx' });

    // Index in store
    this.indexFile(relPath);

    return relPath;
  }

  annotateNode(nodeId: string, content: string): void {
    const absPath = resolveVaultPath(this.vaultPath, nodeId, 'note').abs;
    if (!existsSync(absPath)) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    appendFileSync(absPath, content, 'utf-8');

    // Re-index
    this.indexFile(nodeId);
  }

  addLink(sourceId: string, targetRef: string, context: string): void {
    const absPath = resolveVaultPath(this.vaultPath, sourceId, 'source').abs;
    if (!existsSync(absPath)) {
      throw new Error(`Source node not found: ${sourceId}`);
    }

    const line = `\n${context} [[${targetRef}]]`;
    appendFileSync(absPath, line, 'utf-8');

    // Re-index source node
    this.indexFile(sourceId);

    // Add edge to store (not for an excluded note — it has no node row)
    if (getVaultIgnore(this.vaultPath).isUserExcluded(sourceId, false)) return;
    const targetId = targetRef.endsWith('.md') ? targetRef : targetRef + '.md';
    insertEdge(this.db, {
      sourceId,
      targetId,
      context,
    });
  }

  /**
   * Upsert the index row for `relPath` from the file on disk (title,
   * content, frontmatter — no embeddings; the next index pass adds those).
   * Makes a just-written note findable by name immediately.
   */
  indexFile(relPath: string): void {
    // A note written into an excluded folder stays on disk but out of the
    // index, exactly as a full reindex would leave it.
    if (getVaultIgnore(this.vaultPath).isUserExcluded(relPath, false)) return;
    const absPath = resolveVaultPath(this.vaultPath, relPath).abs;
    const raw = readFileSync(absPath, 'utf-8');

    let fm: Record<string, unknown>;
    let content: string;
    try {
      const parsed = matter(raw);
      fm = parsed.data;
      content = parsed.content;
    } catch {
      fm = {};
      content = raw;
    }

    const title = noteTitle(fm, relPath);

    upsertNode(this.db, {
      id: relPath,
      title,
      content,
      frontmatter: fm,
    });
  }
}
