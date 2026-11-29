/**
 * "Is this vault English?" — the pure language classifier shared by
 * `models recommend` / first-boot auto-recommend (`auto-recommend.ts`) and
 * the `index_status` language-mismatch warning (`vault-language.ts`).
 *
 * Nothing here touches the disk or the DB: callers hand in raw note text and
 * get back a verdict. The question it answers is "would an English-only
 * embedding model serve these notes well?", not "which script is this?":
 *
 *   1. Each note is stripped of things that are not prose — frontmatter, code
 *      fences, inline code, math blocks, URLs, wiki-links / embeds, markdown
 *      link targets, HTML, comments, tags — via `stripNonProse`.
 *   2. Each note is classified on its own (`classifyNoteLanguage`):
 *        - non-Latin letters (Unicode `\p{L}` that are not `\p{Script=Latin}`
 *          — CJK, Hangul, Cyrillic, Greek, Arabic, Hebrew, Devanagari, Thai,
 *          Georgian, Armenian, …) make up ≥ 20% of its letters → non-English;
 *        - otherwise the note is Latin-script, and its word tokens are matched
 *          against two function-word lists: common English function words and
 *          common function words of other Latin-script languages (German,
 *          French, Spanish, Portuguese, Italian, Dutch, Croatian/Bosnian/
 *          Serbian, Polish, Czech, Scandinavian, Turkish, Indonesian,
 *          Romanian, Hungarian, Finnish, Vietnamese). Words that are function
 *          words in English AND another language (`a`, `in`, `to`, `on`, `I`,
 *          …) are in neither list. Whichever list matches more tokens wins;
 *          a note with fewer than 12 words or fewer than 3 function-word hits
 *          is "unknown" (to-do lists, link hubs, code-only notes) and is left
 *          out of the vote rather than guessed.
 *   3. The vault is non-English when ≥ 20% of the notes that could be
 *      classified are non-English (`classifyVaultLanguage`). A multilingual
 *      model handles English well; an English-only model handles the rest
 *      badly, so a sizeable minority is enough to tip the verdict.
 */

/** Share of a note's letters that must be non-Latin to call it non-English. */
export const NON_LATIN_NOTE_SHARE = 0.2;
/** Minimum non-Latin letters before the script rule applies (ignores a stray "π" or "→ 東京"). */
const MIN_NON_LATIN_LETTERS = 10;
/** Minimum word tokens before a Latin-script note is classified at all. */
const MIN_WORDS = 12;
/** Minimum function-word hits (either list) before a Latin-script note is classified. */
const MIN_FUNCTION_WORD_HITS = 3;
/** Share of classified notes that must be non-English to call the vault non-English. */
export const NON_ENGLISH_VAULT_SHARE = 0.2;

/** Function words that are frequent in English and not in any other common Latin-script language. */
const ENGLISH_FUNCTION_WORDS = new Set([
  'the', 'and', 'of', 'is', 'that', 'it', 'for', 'with', 'are', 'be', 'this',
  'have', 'has', 'had', 'from', 'or', 'not', 'but', 'they', 'you', 'we', 'he',
  'she', 'his', 'her', 'their', 'which', 'would', 'can', 'could', 'at', 'as',
  'if', 'there', 'been', 'were', 'what', 'when', 'how', 'all', 'about', 'into',
  'than', 'then', 'them', 'these', 'those', 'my', 'your', 'our', 'its', 'does',
  'did', 'just', 'also', 'more', 'should', 'because', 'other', 'some', 'only',
  'who', 'where', 'why', 'after', 'before', 'any', 'each', 'being', 'here',
  'out', 'up', 'very', 'too', 'while', 'such', 'between', 'through', 'without',
  'it\'s', 'don\'t', 'i\'m', 'can\'t', 'isn\'t', 'doesn\'t', 'won\'t', 'i\'ve',
]);

/**
 * Function words of other Latin-script languages. Entries that are also
 * common English words or tech abbreviations (`ten`, `per`, `plus`, `son`,
 * `hat`, `met`, `till`, `care`, `bio`, `non`, `os`, `ci`, `co`, `im`, `um`,
 * `pro`, `var`, …) are deliberately absent.
 */
const OTHER_LATIN_FUNCTION_WORDS = new Set([
  // German
  'der', 'die', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'einen', 'mit',
  'sich', 'auf', 'für', 'den', 'dem', 'des', 'von', 'zu', 'auch', 'wird',
  'sind', 'oder', 'aber', 'wenn', 'wie', 'nach', 'bei', 'noch', 'nur', 'ich',
  'wir', 'sie', 'dass', 'zum', 'zur', 'über', 'kann', 'werden', 'haben',
  'aus', 'diese', 'dieser',
  // French
  'le', 'la', 'les', 'et', 'est', 'une', 'des', 'du', 'en', 'dans', 'pour',
  'pas', 'que', 'qui', 'sur', 'avec', 'au', 'aux', 'ce', 'cette', 'sont',
  'par', 'mais', 'ou', 'il', 'elle', 'nous', 'vous', 'je', 'être', 'avoir',
  'comme', 'été', 'ont', 'leur', 'où', 'très',
  // Spanish
  'el', 'los', 'las', 'es', 'un', 'una', 'por', 'con', 'para', 'del', 'al',
  'lo', 'como', 'más', 'pero', 'su', 'sus', 'está', 'se', 'yo', 'muy',
  'también', 'ya', 'hay', 'esta', 'este', 'cuando', 'sobre',
  // Portuguese
  'uma', 'não', 'em', 'com', 'da', 'dos', 'das', 'ao', 'mas', 'é',
  'são', 'pelo', 'pela', 'você', 'isso', 'muito', 'também', 'quando',
  // Italian
  'il', 'di', 'che', 'è', 'gli', 'della', 'sono', 'nel', 'nella',
  'anche', 'alla', 'questo', 'questa', 'ma', 'si', 'perché', 'più',
  // Dutch
  'de', 'het', 'een', 'van', 'dat', 'op', 'te', 'zijn', 'niet', 'voor',
  'maar', 'ook', 'er', 'als', 'bij', 'nog', 'wel', 'naar', 'wordt', 'dit',
  // Croatian / Bosnian / Serbian (Latin)
  'je', 'na', 'za', 'od', 'su', 'kao', 'ali', 'ili', 'što', 'koji', 'koja',
  'koje', 'bi', 'biti', 'nije', 'smo', 'ste', 'iz', 'li', 'pa', 'još', 'jer',
  'ako', 'kako', 'ovo', 'ova', 'ovaj', 'samo', 'već', 'kad', 'kada', 'gdje',
  'vi', 'oni', 'ono', 'će', 'ću', 'sve', 'bila', 'može', 'treba',
  // Polish / Czech / Slovak
  'się', 'nie', 'jest', 'że', 'jak', 'ale', 'po', 'tak', 'dla', 'czy',
  'już', 'są', 'był', 'była', 'tylko', 'przez', 'jako', 'jsou', 'není', 've',
  'také', 'který', 'která',
  // Swedish / Danish / Norwegian
  'och', 'att', 'det', 'som', 'på', 'är', 'av', 'för', 'med', 'har',
  'inte', 'om', 'ett', 'jag', 'og', 'ikke', 'til', 'af', 'også', 'kan',
  // Turkish
  'bir', 'bu', 'için', 'ile', 'çok', 'ne', 'olarak', 'daha', 'gibi', 'ama',
  'olan',
  // Indonesian / Malay
  'yang', 'dan', 'ini', 'itu', 'dengan', 'untuk', 'tidak', 'dari', 'dalam',
  'akan', 'pada', 'juga', 'ke', 'ada', 'saya',
  // Romanian
  'și', 'în', 'cu', 'pe', 'nu', 'să', 'este', 'din', 'mai', 'ca',
  'pentru',
  // Hungarian
  'az', 'és', 'hogy', 'nem', 'egy', 'meg', 'van',
  // Finnish
  'ja', 'ei', 'että', 'oli', 'kun', 'mutta', 'tai',
  // Vietnamese
  'và', 'của', 'là', 'có', 'không', 'được', 'các', 'cho', 'trong', 'những',
  'một', 'người', 'này',
]);
// The two lists must be disjoint — a shared word would count for both sides.
for (const w of ENGLISH_FUNCTION_WORDS) OTHER_LATIN_FUNCTION_WORDS.delete(w);

/**
 * Remove everything from a markdown note that is not natural-language prose:
 * leading YAML frontmatter, fenced code (``` and ~~~, unterminated fences run
 * to the end), `$$` math blocks, inline code, HTML / Obsidian comments,
 * wiki-links and embeds, image embeds, markdown link targets (the link text
 * is kept), bare URLs, HTML tags and `#tags`.
 */
export function stripNonProse(markdown: string): string {
  return markdown
    .replace(/^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1[ \t]*$|(?![\s\S]))/gm, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/%%[\s\S]*?%%/g, ' ')
    .replace(/!?\[\[[^\]\n]*\]\]/g, ' ')
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, ' ')
    .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')
    .replace(/\bwww\.\S+/gi, ' ')
    .replace(/<\/?[a-z][^>\n]*>/gi, ' ')
    .replace(/(^|\s)#[\p{L}\p{N}_/-]+/gu, '$1');
}

export type NoteLanguage = 'english' | 'non-english' | 'unknown';

export interface NoteLanguageStats {
  language: NoteLanguage;
  /** Why a non-English verdict was reached: letters outside the Latin script, or Latin-script function words. */
  basis: 'non-latin-script' | 'function-words' | 'insufficient-text';
  letters: number;
  nonLatinLetters: number;
  words: number;
  englishHits: number;
  otherHits: number;
}

const LETTER = /\p{L}/u;
const LATIN_LETTER = /\p{Script=Latin}/u;
const WORD = /\p{L}+(?:['’]\p{L}+)*/gu;

/** Classify one note's raw markdown. Pure; strips non-prose itself. */
export function classifyNoteLanguage(markdown: string): NoteLanguageStats {
  const text = stripNonProse(markdown);

  let letters = 0;
  let nonLatinLetters = 0;
  for (const ch of text) {
    if (!LETTER.test(ch)) continue;
    letters++;
    if (!LATIN_LETTER.test(ch)) nonLatinLetters++;
  }

  let words = 0;
  let englishHits = 0;
  let otherHits = 0;
  for (const m of text.matchAll(WORD)) {
    words++;
    const w = m[0].toLowerCase().replace(/’/g, '\'');
    if (ENGLISH_FUNCTION_WORDS.has(w)) englishHits++;
    else if (OTHER_LATIN_FUNCTION_WORDS.has(w)) otherHits++;
  }

  const base = { letters, nonLatinLetters, words, englishHits, otherHits };
  if (nonLatinLetters >= MIN_NON_LATIN_LETTERS && nonLatinLetters / letters >= NON_LATIN_NOTE_SHARE) {
    return { language: 'non-english', basis: 'non-latin-script', ...base };
  }
  if (words < MIN_WORDS || englishHits + otherHits < MIN_FUNCTION_WORD_HITS) {
    return { language: 'unknown', basis: 'insufficient-text', ...base };
  }
  return {
    language: otherHits > englishHits ? 'non-english' : 'english',
    basis: 'function-words',
    ...base,
  };
}

export interface VaultLanguageStats {
  /** Notes handed in. */
  sampled: number;
  english: number;
  nonEnglish: number;
  /** Of `nonEnglish`, how many were decided by script (vs Latin-script function words). */
  nonLatinScript: number;
  /** Too little prose to call either way — excluded from the vote. */
  unknown: number;
  /** nonEnglish / (english + nonEnglish); 0 when nothing was classifiable. */
  nonEnglishShare: number;
}

export interface VaultLanguageResult {
  language: 'english' | 'non-english';
  /** Human-readable one-liner suitable for logs and `models recommend` output. */
  reason: string;
  stats: VaultLanguageStats;
}

/**
 * Classify a vault from a sample of its notes' raw markdown. Pure — sampling
 * lives in `vault-language.ts`. An empty sample, or one with no classifiable
 * prose, is reported as English (the default preset's language).
 */
export function classifyVaultLanguage(samples: readonly string[]): VaultLanguageResult {
  let english = 0;
  let nonEnglish = 0;
  let nonLatinScript = 0;
  let unknown = 0;
  for (const sample of samples) {
    const note = classifyNoteLanguage(sample);
    if (note.language === 'english') english++;
    else if (note.language === 'unknown') unknown++;
    else {
      nonEnglish++;
      if (note.basis === 'non-latin-script') nonLatinScript++;
    }
  }

  const classified = english + nonEnglish;
  const nonEnglishShare = classified === 0 ? 0 : nonEnglish / classified;
  const stats: VaultLanguageStats = {
    sampled: samples.length,
    english,
    nonEnglish,
    nonLatinScript,
    unknown,
    nonEnglishShare,
  };

  if (classified === 0) {
    return {
      language: 'english',
      reason: samples.length === 0
        ? 'no notes to sample'
        : `none of ${samples.length} sampled notes had enough prose to judge`,
      stats,
    };
  }

  const pct = (nonEnglishShare * 100).toFixed(0);
  const detail = nonEnglish === 0
    ? ''
    : ` (${nonLatinScript} non-Latin script, ${nonEnglish - nonLatinScript} Latin-script non-English)`;
  const summary = `${nonEnglish} of ${classified} classifiable notes (${pct}%) look non-English${detail}`;
  const language = nonEnglishShare >= NON_ENGLISH_VAULT_SHARE ? 'non-english' : 'english';
  return {
    language,
    reason: language === 'non-english'
      ? summary
      : `${summary}; below the ${NON_ENGLISH_VAULT_SHARE * 100}% threshold`,
    stats,
  };
}

/**
 * True when `modelId` is confidently an English-only embedding model: the
 * models behind the `english*` presets, plus well-known English-only families
 * (BGE `-en`, all-/paraphrase-MiniLM, MongoDB mdbr-leaf, nomic-embed-text v1 /
 * v1.5, mxbai-embed-large). Provider prefixes (`ollama:`, `openai:`) and Ollama
 * tags (`:latest`) are ignored. Anything multilingual-looking, or unknown,
 * returns false — callers only warn when this is certain.
 */
export function isEnglishOnlyModel(modelId: string | null | undefined): boolean {
  if (!modelId) return false;
  const id = modelId.trim().toLowerCase().replace(/^(?:ollama|openai):/, '');
  if (/multilingual|-m3\b|\bm3\b|-v2-moe/.test(id)) return false;
  const name = id.split('/').pop()!.replace(/:[^:]*$/, '');
  return (
    /^bge-(?:small|base|large)-en(?:-v\d+(?:\.\d+)?)?$/.test(name) ||
    /^all-minilm-l\d+-v\d+$/.test(name) ||
    /^all-minilm$/.test(name) ||
    /^paraphrase-minilm-l\d+-v\d+$/.test(name) ||
    /^mdbr-leaf(?:-[a-z]+)?$/.test(name) ||
    /^nomic-embed-text(?:-v1(?:\.5)?)?$/.test(name) ||
    /^mxbai-embed-large(?:-v1)?$/.test(name)
  );
}
