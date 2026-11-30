import type { DatabaseHandle } from '../store/db.js';
import type { NameMatch } from '../types.js';

/**
 * Frontmatter `aliases` as a list of strings. Obsidian also accepts a single
 * string (`aliases: My Alias`), and YAML turns `aliases: [2024]` into a
 * number, so anything that isn't an array or a string is ignored and array
 * entries are stringified (nulls dropped).
 */
function normaliseAliases(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((a) => a !== null && a !== undefined).map((a) => String(a));
  if (typeof raw === 'string') return [raw];
  return [];
}

export function resolveNodeName(name: string, db: DatabaseHandle): NameMatch[] {
  const allNodes = db.prepare(
    'SELECT id, title, frontmatter FROM nodes'
  ).all() as Array<{ id: string; title: string; frontmatter: string }>;

  // Priority 0: exact ID match (with or without .md extension)
  const nameWithMd = name.endsWith('.md') ? name : name + '.md';
  const idMatch = allNodes.filter(n => n.id === name || n.id === nameWithMd);
  if (idMatch.length > 0) {
    return idMatch.map(n => ({ nodeId: n.id, title: n.title, matchType: 'id' as const }));
  }

  // Priority 1: exact title match
  const exact = allNodes.filter(n => n.title === name);
  if (exact.length > 0) {
    return exact.map(n => ({ nodeId: n.id, title: n.title, matchType: 'exact' as const }));
  }

  // Priority 1b: filename basename match (Obsidian-style: users reference
  // notes by the last path segment sans `.md`, which often differs from the
  // indexed title — e.g. after move_note renames the file but not the H1).
  const basenameStripped = name.replace(/\.md$/, '');
  const basenameMatch = allNodes.filter((n) => {
    const base = n.id.split('/').pop() ?? n.id;
    return base === name || base === basenameStripped + '.md';
  });
  if (basenameMatch.length > 0) {
    return basenameMatch.map((n) => ({ nodeId: n.id, title: n.title, matchType: 'id' as const }));
  }

  // Priority 2: case-insensitive title match
  const lower = name.toLowerCase();
  const caseInsensitive = allNodes.filter(n => n.title.toLowerCase() === lower);
  if (caseInsensitive.length > 0) {
    return caseInsensitive.map(n => ({
      nodeId: n.id, title: n.title, matchType: 'case-insensitive' as const,
    }));
  }

  // Priority 3: alias match
  const aliasMatches: NameMatch[] = [];
  for (const n of allNodes) {
    const fm = JSON.parse(n.frontmatter);
    if (normaliseAliases(fm.aliases).some(a => a.toLowerCase() === lower)) {
      aliasMatches.push({ nodeId: n.id, title: n.title, matchType: 'alias' });
    }
  }
  if (aliasMatches.length > 0) return aliasMatches;

  // Priority 4: substring match on title
  const substring = allNodes.filter(n => n.title.toLowerCase().includes(lower));
  return substring.map(n => ({
    nodeId: n.id, title: n.title, matchType: 'substring' as const,
  }));
}

/**
 * Resolve `name` to exactly one note, or throw the error every tool reports:
 * `No note found matching "…"` when nothing matches, and `Multiple notes
 * match "…"` (with up to 10 candidates) when the best match is only a
 * case-insensitive, alias or substring match shared by several notes. An id,
 * exact-title or basename match always wins, even with several hits. With
 * `allowFuzzy: false`, a substring-only match is refused too.
 */
export interface ResolveUniqueOptions {
  /**
   * Default `true`. `false` for tools that modify the vault: a note found
   * only by substring is refused (with the candidates) instead of being
   * acted on — `delete_note('Foo')` must never hit `Foo Bar.md` because
   * `Foo.md` is gone. Id/path, exact, basename, case-insensitive and alias
   * matches still resolve.
   */
  allowFuzzy?: boolean;
}

export function resolveUniqueNote(
  name: string,
  db: DatabaseHandle,
  opts: ResolveUniqueOptions = {},
): NameMatch {
  const matches = resolveNodeName(name, db);
  if (matches.length === 0) {
    throw new Error(`No note found matching "${name}"`);
  }
  const first = matches[0]!;
  if (opts.allowFuzzy === false && first.matchType === 'substring') {
    const candidates = matches
      .slice(0, 10)
      .map((m) => `- ${m.title} (${m.nodeId})`)
      .join('\n');
    throw new Error(
      `No note is named "${name}" — it only partially matches. Did you mean:\n${candidates}\n` +
        `This tool changes the vault, so it won't act on a partial match: pass the exact path (e.g. "${first.nodeId}").`,
    );
  }
  const ambiguous =
    matches.length > 1 &&
    (first.matchType === 'substring' ||
      first.matchType === 'case-insensitive' ||
      first.matchType === 'alias');
  if (ambiguous) {
    const candidates = matches
      .slice(0, 10)
      .map((m) => `- ${m.title} (${m.nodeId})`)
      .join('\n');
    throw new Error(
      `Multiple notes match "${name}". Please be more specific. Candidates:\n${candidates}`,
    );
  }
  return first;
}
