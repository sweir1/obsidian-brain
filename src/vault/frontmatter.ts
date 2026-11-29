/**
 * Read and edit a note's YAML frontmatter without disturbing anything the
 * edit didn't touch.
 *
 * Rebuilding the whole block from parsed data (what gray-matter's
 * `stringify` does) loses information: `created: 2026-11-29` comes back as
 * `2026-11-29T00:00:00.000Z` (Obsidian then no longer sees a date), comments
 * disappear, quotes are dropped and lists are reformatted. Here the block is
 * edited as a YAML document instead, so every key you didn't change stays
 * byte-for-byte as it was — dates, comments, quotes, key order, list style.
 *
 * Used by every tool that writes frontmatter: `edit_note` (frontmatter mode),
 * `move_note` (keeping `title:` in step with the file name) and `create_note`.
 */
import { parseDocument, stringify, isMap, type Document } from 'yaml';

export class FrontmatterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FrontmatterError';
  }
}

export interface SplitNote {
  /** A leading byte-order mark, kept as-is. */
  bom: string;
  /** Line ending the file uses (`\n` or `\r\n`). */
  eol: string;
  /** The YAML between the `---` fences (without them), or null when the note has none. */
  yaml: string | null;
  /** Everything after the closing fence. */
  body: string;
}

/** Split a note into frontmatter and body, the way Obsidian reads it. */
export function splitFrontmatter(text: string): SplitNote {
  const bom = text.startsWith('﻿') ? '﻿' : '';
  const rest = text.slice(bom.length);
  const eol = rest.includes('\r\n') ? '\r\n' : '\n';
  const open = /^---[ \t]*\r?\n/.exec(rest);
  if (!open) return { bom, eol, yaml: null, body: rest };

  const afterOpen = open[0].length;
  // The closing fence is a line that is exactly `---` (trailing spaces allowed).
  const close = /^---[ \t]*(?:\r?\n|$)/m;
  const tail = rest.slice(afterOpen);
  const m = close.exec(tail);
  if (!m) return { bom, eol, yaml: null, body: rest };

  return {
    bom,
    eol,
    yaml: tail.slice(0, m.index),
    body: tail.slice(m.index + m[0].length),
  };
}

// Serialisation options that reproduce what an unedited Obsidian-style block
// looks like: no line folding, `[a, b]` without padding.
function toStringOptions(source: string) {
  // Keep the list indentation the note already uses: `key:\n- item` vs
  // `key:\n  - item` (the latter is Obsidian's and the default).
  const indentSeq = !/^[^\s#-][^\n]*:[ \t]*\r?\n-[ \t]/m.test(source);
  return { lineWidth: 0, flowCollectionPadding: false, indentSeq } as const;
}

function parseBlock(yamlText: string): Document {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new FrontmatterError(
      `the note's frontmatter isn't valid YAML (${doc.errors[0]!.message.split('\n')[0]}); fix it before editing frontmatter`,
    );
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new FrontmatterError("the note's frontmatter isn't a list of properties (key: value)");
  }
  return doc;
}

function assemble(split: SplitNote, yamlOut: string): string {
  let block = yamlOut;
  if (block !== '' && !block.endsWith('\n')) block += '\n';
  if (split.eol === '\r\n') block = block.replace(/\r?\n/g, '\r\n');
  return `${split.bom}---${split.eol}${block}---${split.eol}${split.body}`;
}

/**
 * Set (or, with `null` / `undefined`, remove) frontmatter properties. Keys
 * not named in `updates` are left exactly as written. Adds a frontmatter
 * block if the note has none and there is something to set.
 *
 * Throws `FrontmatterError` rather than rewriting a block it can't parse.
 */
export function updateFrontmatter(text: string, updates: Record<string, unknown>): string {
  const split = splitFrontmatter(text);
  const source = split.yaml ?? '';
  const doc = parseBlock(source);

  let changed = false;
  for (const [key, value] of Object.entries(updates)) {
    if (value === null || value === undefined) {
      if (doc.has(key)) {
        doc.delete(key);
        changed = true;
      }
    } else {
      doc.set(key, value);
      changed = true;
    }
  }
  if (!changed) return text;

  const contents = doc.contents;
  const yamlOut = contents !== null && isMap(contents) && contents.items.length === 0
    ? ''
    : doc.toString(toStringOptions(source));
  return assemble(split, yamlOut);
}

/** Set or remove a single frontmatter property. See `updateFrontmatter`. */
export function setFrontmatterField(text: string, key: string, value: unknown): string {
  return updateFrontmatter(text, { [key]: value });
}

/** Read the frontmatter as plain data (`{}` when there is none or it can't be parsed). */
export function readFrontmatter(text: string): Record<string, unknown> {
  const { yaml } = splitFrontmatter(text);
  if (yaml === null) return {};
  const doc = parseDocument(yaml);
  if (doc.errors.length > 0) return {};
  const data = doc.toJS() as unknown;
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
}

/**
 * Build the text of a new note. Dates given as `YYYY-MM-DD` strings are
 * written unquoted, so Obsidian reads them as dates. With no properties the
 * note has no frontmatter block.
 */
export function buildNote(frontmatter: Record<string, unknown>, content: string): string {
  const entries = Object.entries(frontmatter).filter(([, v]) => v !== undefined);
  const body = content.endsWith('\n') ? content : `${content}\n`;
  if (entries.length === 0) return body;
  const yamlOut = stringify(Object.fromEntries(entries), { lineWidth: 0, flowCollectionPadding: false });
  return `---\n${yamlOut}---\n${body}`;
}
