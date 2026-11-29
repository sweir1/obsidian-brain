import { describe, it, expect } from 'vitest';
import {
  classifyNoteLanguage,
  classifyVaultLanguage,
  isEnglishOnlyModel,
  stripNonProse,
} from '../../src/embeddings/language.js';

// Real-world-shaped prose, one paragraph per language.
const ENGLISH =
  'I spent most of the afternoon reading about how the brain consolidates memories during sleep. ' +
  'The main idea is that the hippocampus replays recent experiences, and over time those patterns ' +
  'are transferred to the cortex, where they become part of long-term knowledge. It is a slow process, ' +
  'which is why cramming the night before an exam rarely works as well as spaced practice.';

const ENGLISH_HEAVY_CODE_AND_LINKS = `---
tags: [dev, rust]
aliases: [Tokio notes]
---
# Tokio runtime notes

See [[Async Rust]] and [[Futures|futures primer]], plus https://tokio.rs/tokio/tutorial for the official guide.

\`\`\`rust
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:8080").await?;
    loop { let (socket, _) = listener.accept().await?; tokio::spawn(handle(socket)); }
}
\`\`\`

The runtime is multi-threaded by default. Use \`spawn_blocking\` for CPU-heavy work so that it does not
starve the reactor. Ferris, Alice and Bob from the [Tokio Discord](https://discord.gg/tokio) said this is
the most common mistake they see. #rust #async
`;

const CROATIAN =
  'Danas sam cijeli dan radio na projektu i nisam stigao završiti sve što sam planirao. ' +
  'Sutra ću se probati fokusirati na najvažnije zadatke, a ostatak ću prebaciti na sljedeći tjedan. ' +
  'Ako bude vremena, želim pročitati još jedno poglavlje knjige koju mi je preporučio kolega, ' +
  'jer mislim da je to korisno za posao koji trenutno radimo.';

const FRENCH =
  'Aujourd’hui, j’ai passé la matinée à relire mes notes sur la philosophie de Descartes. ' +
  'Il explique que le doute méthodique est le point de départ de toute connaissance certaine, ' +
  'et que la seule chose dont on ne peut pas douter est le fait de penser. ' +
  'C’est une idée simple mais très puissante, qui a influencé toute la pensée moderne.';

const GERMAN =
  'Heute habe ich mich mit dem Thema Zeitmanagement beschäftigt. Die wichtigste Erkenntnis ist, ' +
  'dass man die großen Aufgaben am Morgen erledigen sollte, wenn die Konzentration noch hoch ist. ' +
  'Außerdem hilft es, die Arbeit in kleine Blöcke zu teilen und zwischendurch kurze Pausen zu machen, ' +
  'damit man nicht so schnell müde wird.';

const SPANISH =
  'Esta semana empecé a estudiar la historia de la Revolución Industrial. Lo que más me sorprendió ' +
  'fue la rapidez con la que cambiaron las ciudades y la vida de los trabajadores. ' +
  'Muchas familias se mudaron del campo a las fábricas, y las condiciones eran muy duras, ' +
  'pero también surgieron nuevas ideas sobre los derechos laborales.';

const KOREAN =
  '오늘은 하루 종일 프로젝트 작업을 했다. 생각보다 진행이 느려서 내일은 가장 중요한 일부터 먼저 끝내려고 한다. ' +
  '시간이 남으면 동료가 추천해 준 책의 다음 장을 읽고 싶다.';

const GREEK =
  'Σήμερα διάβασα για την ιστορία της αρχαίας Αθήνας και τη γέννηση της δημοκρατίας. ' +
  'Οι πολίτες συγκεντρώνονταν στην Πνύκα για να αποφασίσουν για τα κοινά, ' +
  'κάτι που μου φαίνεται ακόμα εντυπωσιακό.';

const JAPANESE =
  '今日は一日中プロジェクトの作業をしていました。思ったより進みが遅かったので、明日は一番大事なタスクから始めようと思います。' +
  '時間があれば、同僚に勧められた本の次の章を読みたいです。';

const RUSSIAN =
  'Сегодня я весь день работал над проектом и не успел закончить всё, что планировал. ' +
  'Завтра постараюсь сосредоточиться на самых важных задачах, а остальное перенесу на следующую неделю.';

describe('stripNonProse', () => {
  it('removes frontmatter, code fences, inline code, URLs, wiki-links, link targets and tags', () => {
    const out = stripNonProse(ENGLISH_HEAVY_CODE_AND_LINKS);
    expect(out).not.toMatch(/aliases:/);
    expect(out).not.toMatch(/TcpListener/);
    expect(out).not.toMatch(/spawn_blocking/);
    expect(out).not.toMatch(/tokio\.rs/);
    expect(out).not.toMatch(/Async Rust|futures primer/);
    expect(out).not.toMatch(/discord\.gg/);
    expect(out).not.toMatch(/#rust/);
    expect(out).toMatch(/Tokio Discord/); // link text kept
    expect(out).toMatch(/multi-threaded by default/);
  });

  it('strips an unterminated code fence to the end of the note', () => {
    expect(stripNonProse('Intro text\n```js\nconst x = 1;\nlet y = 2;')).not.toMatch(/const/);
  });

  it('strips math blocks, HTML comments, Obsidian comments, embeds and HTML tags', () => {
    const out = stripNonProse(
      'Keep $$\\int_0^1 x\\,dx$$ this <!-- hidden --> and %% private %% ![[img.png]] ![alt](a.png) <b>bold</b>',
    );
    expect(out).not.toMatch(/int_0|hidden|private|img\.png|alt|a\.png|<b>/);
    expect(out).toMatch(/Keep/);
    expect(out).toMatch(/bold/);
  });
});

describe('classifyNoteLanguage', () => {
  it.each([
    ['English prose', ENGLISH],
    ['English with heavy code, links and names', ENGLISH_HEAVY_CODE_AND_LINKS],
  ])('%s → english', (_label, text) => {
    const r = classifyNoteLanguage(text);
    expect(r.language).toBe('english');
    expect(r.basis).toBe('function-words');
    expect(r.englishHits).toBeGreaterThan(r.otherHits);
  });

  it.each([
    ['Croatian', CROATIAN],
    ['French', FRENCH],
    ['German', GERMAN],
    ['Spanish', SPANISH],
  ])('%s (Latin script) → non-english via function words', (_label, text) => {
    const r = classifyNoteLanguage(text);
    expect(r.language).toBe('non-english');
    expect(r.basis).toBe('function-words');
    expect(r.nonLatinLetters).toBe(0);
    expect(r.otherHits).toBeGreaterThan(r.englishHits);
  });

  it.each([
    ['Korean (Hangul)', KOREAN],
    ['Greek', GREEK],
    ['Japanese', JAPANESE],
    ['Russian (Cyrillic)', RUSSIAN],
    ['Georgian', 'დღეს მთელი დღე პროექტზე ვმუშაობდი და ყველაფრის დასრულება ვერ მოვასწარი.'],
    ['Armenian', 'Այսօր ամբողջ օրը աշխատեցի նախագծի վրա և չհասցրի ամեն ինչ ավարտել։'],
  ])('%s → non-english via script', (_label, text) => {
    const r = classifyNoteLanguage(text);
    expect(r.language).toBe('non-english');
    expect(r.basis).toBe('non-latin-script');
  });

  it('a stray non-Latin word in English prose stays english', () => {
    const r = classifyNoteLanguage(`${ENGLISH} We ate at a place called 東京 last week.`);
    expect(r.language).toBe('english');
  });

  it('a terse to-do list or a code-only note is unknown, not guessed', () => {
    expect(classifyNoteLanguage('- Buy milk\n- Call Ana\n- Renew passport').language).toBe('unknown');
    expect(classifyNoteLanguage('```python\nprint("hi")\n```').language).toBe('unknown');
    expect(classifyNoteLanguage('').basis).toBe('insufficient-text');
  });
});

describe('classifyVaultLanguage', () => {
  it('empty sample → english with an explanatory reason', () => {
    const r = classifyVaultLanguage([]);
    expect(r.language).toBe('english');
    expect(r.reason).toBe('no notes to sample');
    expect(r.stats.sampled).toBe(0);
  });

  it('only unclassifiable notes → english, reason says so', () => {
    const r = classifyVaultLanguage(['- milk', '[[Link]]']);
    expect(r.language).toBe('english');
    expect(r.reason).toMatch(/none of 2 sampled notes/);
    expect(r.stats.unknown).toBe(2);
  });

  it('all-English vault (prose + code-heavy) → english', () => {
    const r = classifyVaultLanguage([ENGLISH, ENGLISH_HEAVY_CODE_AND_LINKS, ENGLISH]);
    expect(r.language).toBe('english');
    expect(r.stats).toMatchObject({ english: 3, nonEnglish: 0, nonEnglishShare: 0 });
    expect(r.reason).toMatch(/0 of 3 classifiable notes \(0%\) look non-English; below the 20% threshold/);
  });

  it.each([
    ['Croatian', CROATIAN],
    ['French', FRENCH],
    ['German', GERMAN],
    ['Spanish', SPANISH],
    ['Korean', KOREAN],
    ['Greek', GREEK],
    ['Japanese', JAPANESE],
    ['Russian', RUSSIAN],
  ])('%s vault → non-english', (_label, text) => {
    const r = classifyVaultLanguage([text, text, '- short']);
    expect(r.language).toBe('non-english');
    expect(r.stats.nonEnglishShare).toBe(1);
    expect(r.stats.unknown).toBe(1);
  });

  it('mixed vault: 2 Croatian + 1 Korean of 6 → non-english, split reported', () => {
    const r = classifyVaultLanguage([ENGLISH, ENGLISH, ENGLISH, CROATIAN, CROATIAN, KOREAN]);
    expect(r.language).toBe('non-english');
    expect(r.stats).toMatchObject({ english: 3, nonEnglish: 3, nonLatinScript: 1 });
    expect(r.reason).toBe(
      '3 of 6 classifiable notes (50%) look non-English (1 non-Latin script, 2 Latin-script non-English)',
    );
  });

  it('mostly English vault with one French note (10%) → english', () => {
    const notes = [...Array(9).fill(ENGLISH), FRENCH];
    const r = classifyVaultLanguage(notes);
    expect(r.language).toBe('english');
    expect(r.reason).toMatch(/1 of 10 .*below the 20% threshold/);
  });

  it('exactly at the 20% threshold → non-english', () => {
    const r = classifyVaultLanguage([ENGLISH, ENGLISH, ENGLISH, ENGLISH, GERMAN]);
    expect(r.language).toBe('non-english');
  });
});

describe('isEnglishOnlyModel', () => {
  it.each([
    'Xenova/bge-small-en-v1.5',
    'Xenova/bge-base-en-v1.5',
    'BAAI/bge-large-en-v1.5',
    'MongoDB/mdbr-leaf-ir',
    'Xenova/all-MiniLM-L6-v2',
    'Xenova/paraphrase-MiniLM-L3-v2',
    'nomic-embed-text',
    'ollama:nomic-embed-text:latest',
    'nomic-ai/nomic-embed-text-v1.5',
    'ollama:mxbai-embed-large',
    'ollama:all-minilm',
  ])('%s → English-only', (id) => {
    expect(isEnglishOnlyModel(id)).toBe(true);
  });

  it.each([
    'Xenova/multilingual-e5-small',
    'Xenova/multilingual-e5-base',
    'qwen3-embedding:0.6b',
    'ollama:qwen3-embedding:0.6b',
    'openai:Qwen/Qwen3-Embedding-0.6B',
    'bge-m3',
    'ollama:bge-m3',
    'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
    'nomic-embed-text-v2-moe',
    'text-embedding-3-small',
    'mock/instant',
    '',
    null,
    undefined,
  ])('%s → not confidently English-only', (id) => {
    expect(isEnglishOnlyModel(id)).toBe(false);
  });
});
