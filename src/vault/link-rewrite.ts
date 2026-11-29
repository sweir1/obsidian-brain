/**
 * Keep every link to a note working after it's moved or renamed.
 *
 * Obsidian updates four kinds of reference when you rename a note in the
 * app, and so does `move_note`:
 *
 *   - wiki links — `[[Note]]`, `[[Folder/Note|alias]]`, `![[Note#Heading]]`
 *   - markdown links — `[text](Folder/Note.md)`, `[text](../Note.md#part)`,
 *     `[text](<Folder/My Note.md>)`, `[text](Folder/My%20Note.md)`
 *   - links in frontmatter properties — `related: "[[Note]]"`
 *   - canvas files — file cards (`"file": "Folder/Note.md"`) and links inside
 *     text cards
 *
 * A link is rewritten in the style it was written in: a relative link stays
 * relative, a `%20`-encoded one stays encoded, one without `.md` stays
 * without it.
 *
 * Bare names (`[[Note]]`, `[text](Note.md)`) are ambiguous when two notes
 * share a name. A bare wiki link is rewritten when no other note has that
 * name or the index says the file links to the moved note; a bare markdown
 * link that points at it by location is spelled out as a path instead.
 */
import { promises as fs } from 'node:fs';
import { posix } from 'node:path';
import { rewriteWikiLinks } from './wiki-links.js';
import { collectVaultFiles } from './parser.js';
import { resolveVaultPath } from './paths.js';
import { writeFileAtomic } from './fs-atomic.js';

export interface RewriteResult {
  text: string;
  occurrences: number;
}

export interface RewriteOptions {
  /** No other note in the vault has the moved note's file name. */
  nameIsUnique: boolean;
  /**
   * The index says this file links to the moved note, so its bare `[[Note]]`
   * links mean this note even if another note shares the name. (Markdown
   * links aren't in the index, so this doesn't vouch for them.)
   */
  knownLinker: boolean;
}

const lower = (s: string) => s.toLowerCase();
const withMd = (p: string) => (lower(p).endsWith('.md') ? p : `${p}.md`);
const stripMd = (p: string) => p.replace(/\.md$/i, '');

function safeDecode(s: string): string {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}

interface ParsedTarget {
  /** Decoded path part, without fragment. */
  path: string;
  /** `#heading` / `#^block`, including the `#`, or ''. */
  fragment: string;
  angle: boolean;
  encoded: boolean;
  /** Trailing link title, e.g. ` "Title"`, or ''. */
  title: string;
}

function parseTarget(raw: string): ParsedTarget {
  let s = raw;
  let title = '';
  let angle = false;
  const angled = /^<([^>\n]*)>(\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*$/.exec(s);
  if (angled) {
    angle = true;
    s = angled[1]!;
    title = angled[2] ?? '';
  } else {
    const t = /\s+("[^"\n]*"|'[^'\n]*')\s*$/.exec(s);
    if (t) {
      title = s.slice(t.index);
      s = s.slice(0, t.index);
    }
  }
  const hash = s.indexOf('#');
  const pathPart = hash === -1 ? s : s.slice(0, hash);
  const fragment = hash === -1 ? '' : s.slice(hash);
  return { path: safeDecode(pathPart), fragment, angle, encoded: /%[0-9a-f]{2}/i.test(pathPart), title };
}

type LinkStyle = 'absolute' | 'relative' | 'root' | 'name';

/** How (if at all) `target`, written in `sourceRel`, points at `oldPath`. */
function matchStyle(target: string, sourceRel: string, oldPath: string, nameIsUnique: boolean): LinkStyle | null {
  if (target === '' || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null; // same-note fragment or URL
  const old = lower(oldPath);
  const dir = posix.dirname(sourceRel);
  const is = (p: string) => !p.startsWith('..') && lower(withMd(posix.normalize(p))) === old;

  if (target.startsWith('/')) return is(target.slice(1)) ? 'absolute' : null;
  if (target.startsWith('./') || target.startsWith('../')) return is(posix.join(dir, target)) ? 'relative' : null;
  if (!target.includes('/')) {
    // A bare name: Obsidian resolves it next to the linking file, then by
    // name anywhere. Keep it a bare name only while the name is unique;
    // otherwise spell out the path so it can't land on the other note.
    if (is(posix.join(dir, target)) || is(target)) return nameIsUnique ? 'name' : 'root';
    if (nameIsUnique && lower(withMd(target)) === lower(posix.basename(oldPath))) return 'name';
    return null;
  }
  if (is(target)) return 'root';
  if (is(posix.join(dir, target))) return 'relative';
  return null;
}

function formatTarget(style: LinkStyle, original: ParsedTarget, sourceRel: string, newPath: string): string {
  let p: string;
  switch (style) {
    case 'absolute':
      p = `/${newPath}`;
      break;
    case 'relative': {
      p = posix.relative(posix.dirname(sourceRel), newPath);
      if (original.path.startsWith('./') && !p.startsWith('../')) p = `./${p}`;
      break;
    }
    case 'root':
      p = newPath;
      break;
    case 'name':
      p = posix.basename(newPath);
      break;
  }
  if (!lower(original.path).endsWith('.md')) p = stripMd(p);
  if (!original.angle && (original.encoded || (/\s/.test(p) && !/\s/.test(original.path)))) {
    p = encodeURI(p);
  }
  p += original.fragment;
  return (original.angle ? `<${p}>` : p) + original.title;
}

// `[text](target)` and `![alt](target)`; the target may be `<...>` (which may
// contain spaces and parentheses) with an optional title after it.
const MD_LINK = /(!?\[(?:\\.|[^\]\\\n])*\]\()(<[^>\n]*>(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*|[^)\n]+)(\))/g;

/** Rewrite markdown-style links in `text` (written in `sourceRel`) from `oldPath` to `newPath`. */
export function rewriteMarkdownLinks(
  text: string,
  sourceRel: string,
  oldPath: string,
  newPath: string,
  opts: RewriteOptions,
): RewriteResult {
  let occurrences = 0;
  const out = text.replace(MD_LINK, (full, open: string, rawTarget: string, close: string) => {
    const target = parseTarget(rawTarget);
    const style = matchStyle(target.path, sourceRel, oldPath, opts.nameIsUnique);
    if (!style) return full;
    const next = formatTarget(style, target, sourceRel, newPath);
    if (next === rawTarget) return full;
    occurrences++;
    return `${open}${next}${close}`;
  });
  return { text: out, occurrences };
}

/**
 * Rewrite every wiki and markdown link to `oldPath` in a note's full text —
 * body and frontmatter properties alike.
 */
export function rewriteLinksInNote(
  text: string,
  sourceRel: string,
  oldPath: string,
  newPath: string,
  opts: RewriteOptions,
): RewriteResult {
  const wiki = rewriteWikiLinks(text, oldPath, newPath, {
    pathQualifiedOnly: !(opts.nameIsUnique || opts.knownLinker),
  });
  const md = rewriteMarkdownLinks(wiki.text, sourceRel, oldPath, newPath, opts);
  return { text: md.text, occurrences: wiki.occurrences + md.occurrences };
}

/** Rewrite file cards and links in text cards of a `.canvas` file. */
export function rewriteCanvasLinks(
  json: string,
  canvasRel: string,
  oldPath: string,
  newPath: string,
  opts: RewriteOptions,
): RewriteResult {
  let data: { nodes?: Array<Record<string, unknown>> };
  try {
    data = JSON.parse(json);
  } catch {
    return { text: json, occurrences: 0 }; // not ours to repair
  }
  if (!data || !Array.isArray(data.nodes)) return { text: json, occurrences: 0 };

  let occurrences = 0;
  for (const node of data.nodes) {
    if (node.type === 'file' && typeof node.file === 'string' && lower(node.file) === lower(oldPath)) {
      node.file = newPath;
      occurrences++;
    } else if (node.type === 'text' && typeof node.text === 'string') {
      const r = rewriteLinksInNote(node.text, canvasRel, oldPath, newPath, opts);
      if (r.occurrences > 0) {
        node.text = r.text;
        occurrences += r.occurrences;
      }
    }
  }
  if (occurrences === 0) return { text: json, occurrences: 0 };

  // Write it back the way Obsidian formats canvas files (tab-indented),
  // or with whatever indentation the file already uses.
  const indent = /\n([ \t]+)"/.exec(json)?.[1] ?? '\t';
  const trailing = json.endsWith('\n') ? '\n' : '';
  return { text: JSON.stringify(data, null, indent) + trailing, occurrences };
}

export interface FileRewrite {
  /** Vault-relative path of the file whose links were (or would be) rewritten. */
  file: string;
  occurrences: number;
}

export interface VaultRewriteOptions {
  /**
   * Files the index says link to the moved note. Bare-name links in these are
   * rewritten even when another note shares the moved note's name.
   */
  knownLinkers: ReadonlySet<string>;
  /** Report what would change without writing anything. */
  dryRun: boolean;
}

/**
 * Rewrite links to a moved note across every note and canvas in the vault,
 * including folders excluded from the index. Returns one entry per file that
 * changed (or would change). Files that can't be read are skipped.
 */
export async function rewriteLinksAcrossVault(
  vaultPath: string,
  oldPath: string,
  newPath: string,
  opts: VaultRewriteOptions,
): Promise<FileRewrite[]> {
  const files = await collectVaultFiles(vaultPath, { extensions: ['.md', '.canvas'], ignore: null });

  const oldName = lower(posix.basename(oldPath));
  const nameIsUnique = !files.some(
    (f) => f !== oldPath && f !== newPath && lower(posix.basename(f)) === oldName,
  );
  // Cheap pre-filter: a file can only link to the note if it mentions its name.
  const oldStem = lower(stripMd(posix.basename(oldPath)));
  const needles = [oldStem, lower(encodeURI(oldStem))];

  const results: FileRewrite[] = [];
  for (const file of files) {
    if (file === oldPath || file === newPath) continue;
    const { abs } = resolveVaultPath(vaultPath, file);
    let text: string;
    try {
      text = await fs.readFile(abs, 'utf-8');
    } catch {
      continue;
    }
    const haystack = lower(text);
    if (!needles.some((n) => haystack.includes(n))) continue;

    const rewriteOpts = { nameIsUnique, knownLinker: opts.knownLinkers.has(file) };
    const r = file.endsWith('.canvas')
      ? rewriteCanvasLinks(text, file, oldPath, newPath, rewriteOpts)
      : rewriteLinksInNote(text, file, oldPath, newPath, rewriteOpts);
    if (r.occurrences === 0) continue;
    if (!opts.dryRun) await writeFileAtomic(abs, r.text);
    results.push({ file, occurrences: r.occurrences });
  }
  return results;
}
