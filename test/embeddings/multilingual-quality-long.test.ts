/**
 * Weekly real-model check for the `multilingual-quality` preset
 * (Xenova/multilingual-e5-base, ~280 MB).
 *
 * Long non-English notes used to fail on this model with a transformers.js
 * `token_type_ids` error (transformers.js#267, fixed upstream in 2.9.0 by
 * PR #403). This test embeds ~1,000- and ~5,000-token notes in five
 * languages through the repo's own TransformersEmbedder so a regression in
 * transformers.js, onnxruntime or the model export shows up within a week.
 *
 * Skipped unless OB_WEEKLY_MODELS=1, so `npx vitest run` never downloads the
 * model. Run by .github/workflows/weekly-models.yml. Locally:
 *
 *   OB_WEEKLY_MODELS=1 TRANSFORMERS_CACHE=/path/to/cache \
 *     npx vitest run test/embeddings/multilingual-quality-long.test.ts
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { AutoTokenizer } from '@huggingface/transformers';
import { TransformersEmbedder } from '../../src/embeddings/embedder.js';

const runWeekly = process.env.OB_WEEKLY_MODELS === '1';

const MODEL = 'Xenova/multilingual-e5-base';
const DIM = 768;

/** Several distinct paragraphs per language, repeated until a note is long enough. */
const PARAGRAPHS: Record<string, string[]> = {
  Croatian: [
    'Danas sam cijeli dan radio na projektu i nisam stigao završiti sve što sam planirao. Sutra ću se probati fokusirati na najvažnije zadatke, a ostatak ću prebaciti na sljedeći tjedan.',
    'Na sastanku smo razgovarali o novom rasporedu rada, o podjeli odgovornosti unutar tima i o tome kako bolje pratiti napredak. Svi su se složili da trebamo kraće i češće sastanke.',
    'Navečer sam čitao knjigu o povijesti Dubrovnika, o trgovini Dubrovačke Republike i o diplomaciji koja joj je stoljećima čuvala neovisnost između velikih sila.',
    'Vrt treba zaliti svaki drugi dan dok traju vrućine. Rajčice su već počele dozrijevati, a paprike i tikvice rastu brže nego prošle godine.',
  ],
  German: [
    'Heute habe ich den ganzen Tag an dem Projekt gearbeitet und nicht alles geschafft, was ich mir vorgenommen hatte. Morgen konzentriere ich mich auf die wichtigsten Aufgaben.',
    'In der Besprechung ging es um den neuen Zeitplan, die Verteilung der Verantwortung im Team und darum, wie wir den Fortschritt besser verfolgen können.',
    'Am Abend las ich ein Buch über die Geschichte der Hanse, über den Handel zwischen Lübeck, Hamburg und Bergen und über die Macht der Kaufmannsgilden.',
    'Der Garten muss während der Hitzewelle jeden zweiten Tag gegossen werden. Die Tomaten werden schon rot, und die Zucchini wachsen schneller als im letzten Jahr.',
  ],
  Japanese: [
    '今日は一日中プロジェクトの作業をしていましたが、予定していたことをすべて終えることはできませんでした。明日は最も重要な作業に集中するつもりです。',
    '会議では新しいスケジュール、チーム内での責任の分担、そして進捗をより良く追跡する方法について話し合いました。',
    '夜は京都の歴史についての本を読みました。平安時代の宮廷文化や、寺社が町の発展に果たした役割について詳しく書かれていました。',
    '暑い日が続くので、庭の野菜には一日おきに水をやる必要があります。トマトはもう赤くなり始め、きゅうりは去年よりも早く育っています。',
  ],
  Russian: [
    'Сегодня я весь день работал над проектом и не успел сделать всё, что планировал. Завтра постараюсь сосредоточиться на самых важных задачах.',
    'На совещании мы обсуждали новый график работы, распределение обязанностей в команде и то, как лучше отслеживать прогресс.',
    'Вечером я читал книгу об истории Санкт-Петербурга, о строительстве города на болотах и о том, как он стал столицей империи.',
    'Во время жары огород нужно поливать через день. Помидоры уже начали краснеть, а кабачки растут быстрее, чем в прошлом году.',
  ],
  Arabic: [
    'عملت اليوم طوال النهار على المشروع ولم أتمكن من إنهاء كل ما خططت له. غداً سأحاول التركيز على المهام الأكثر أهمية.',
    'ناقشنا في الاجتماع الجدول الزمني الجديد وتوزيع المسؤوليات داخل الفريق وكيفية متابعة التقدم بشكل أفضل.',
    'في المساء قرأت كتاباً عن تاريخ قرطبة وعن العلماء والمكتبات التي جعلت منها مركزاً للمعرفة في العصور الوسطى.',
    'يجب سقي الحديقة كل يومين خلال موجة الحر. بدأت الطماطم تنضج، والكوسا تنمو أسرع من العام الماضي.',
  ],
};

const STATION_QUERY = 'Kada polazi vlak sa zagrebačkog Glavnog kolodvora za Split?';
const STATION_PASSAGE =
  'Glavni kolodvor u Zagrebu najveća je željeznička stanica u Hrvatskoj. Vlakovi za Split polaze s prvog perona ' +
  'svako jutro u 7:05 i navečer u 21:10, a karte se mogu kupiti na blagajni u predvorju kolodvora ili na internetu.';
const UNRELATED_PASSAGES = [
  // Croatian, unrelated topics
  'Za pripremu sarme potrebno je kiselo zelje, mljeveno meso, riža i malo dimljene slanine. Kuha se polako nekoliko sati.',
  'Plitvička jezera poznata su po šesnaest jezera povezanih slapovima i po šumama bukve i jele koje ih okružuju.',
  'Vrt treba zaliti svaki drugi dan dok traju vrućine. Rajčice su već počele dozrijevati.',
  // Other languages, unrelated topics
  'Der Garten muss während der Hitzewelle jeden zweiten Tag gegossen werden.',
  '夜は京都の歴史についての本を読みました。',
  'Вечером я читал книгу об истории Санкт-Петербурга.',
];

function norm(v: Float32Array): number {
  let s = 0;
  for (const x of v) s += x * x;
  return Math.sqrt(s);
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

describe.skipIf(!runWeekly)('multilingual-quality (multilingual-e5-base) on long non-English notes', () => {
  let embedder: TransformersEmbedder;
  let countRawTokens: (text: string) => number;

  beforeAll(async () => {
    embedder = new TransformersEmbedder(MODEL);
    await embedder.init();
    // Same prefixes and window the seed ships for this model.
    embedder.setMetadata({
      modelId: MODEL,
      dim: DIM,
      maxTokens: 514,
      queryPrefix: 'query: ',
      documentPrefix: 'passage: ',
      prefixSource: 'seed',
      baseModel: null,
      sizeBytes: null,
    });
    // The embedder caps characters before tokenising, so its countTokens()
    // can't report the full length of a 5,000-token note. Count raw tokens
    // with the model's own tokenizer instead.
    const tokenizer = await AutoTokenizer.from_pretrained(MODEL);
    countRawTokens = (text) => tokenizer.encode(text).length;
  }, 15 * 60_000);

  afterAll(async () => {
    await embedder?.dispose();
  });

  /** Repeat the language's paragraphs (numbered so they aren't identical) until the note reaches `targetTokens`. */
  function buildNote(language: string, targetTokens: number): { text: string; tokens: number } {
    const paras = PARAGRAPHS[language];
    const parts: string[] = [];
    let i = 0;
    let text = '';
    let tokens = 0;
    while (tokens < targetTokens) {
      parts.push(`${i + 1}. ${paras[i % paras.length]}`);
      i++;
      // Re-count every few paragraphs to keep this cheap.
      if (i % 4 === 0) {
        text = parts.join('\n\n');
        tokens = countRawTokens(text);
      }
    }
    return { text, tokens };
  }

  for (const language of Object.keys(PARAGRAPHS)) {
    for (const target of [1_000, 5_000]) {
      it(`embeds a ~${target.toLocaleString('en-US')}-token ${language} note`, async () => {
        const note = buildNote(language, target);
        expect(note.tokens).toBeGreaterThanOrEqual(target);

        const vec = await embedder.embed(note.text, 'document');

        expect(vec).toBeInstanceOf(Float32Array);
        expect(vec.length).toBe(DIM);
        expect(vec.every((x) => Number.isFinite(x))).toBe(true);
        expect(norm(vec)).toBeCloseTo(1, 3);
      }, 120_000);
    }
  }

  it('ranks the Croatian railway-station passage first for a Croatian station query', async () => {
    const query = await embedder.embed(STATION_QUERY, 'query');
    const station = dot(query, await embedder.embed(STATION_PASSAGE, 'document'));
    for (const passage of UNRELATED_PASSAGES) {
      const other = dot(query, await embedder.embed(passage, 'document'));
      expect(station, `station passage should outrank: ${passage.slice(0, 40)}…`).toBeGreaterThan(other);
    }
  }, 120_000);
});
