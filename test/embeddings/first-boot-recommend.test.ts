import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autoRecommendPreset } from '../../src/embeddings/auto-recommend.js';

// Capture stderr writes without printing.
let stderrOutput = '';
beforeEach(() => {
  stderrOutput = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((msg: string | Uint8Array) => {
    stderrOutput += typeof msg === 'string' ? msg : '';
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Create a temp vault with the given files: { relPath: content } */
function makeTempVault(files: Record<string, string>): string {
  const vaultPath = mkdtempSync(join(tmpdir(), 'obsidian-brain-autorecommend-'));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(vaultPath, relPath);
    const dir = absPath.substring(0, absPath.lastIndexOf('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(absPath, content, 'utf-8');
  }
  return vaultPath;
}

function cleanVault(vaultPath: string) {
  rmSync(vaultPath, { recursive: true, force: true });
}

describe('autoRecommendPreset — vault language detection', () => {
  it('English-only vault → recommends english', async () => {
    const vaultPath = makeTempVault({
      'note1.md': 'This is a note about programming and software development.',
      'note2.md': 'Another note about machine learning and artificial intelligence.',
      'note3.md': 'Personal journal about daily activities and reflections.',
    });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.skipped).toBe(false);
      expect(result.preset).toBe('english');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('English-only vault → logs auto-recommend message to stderr', async () => {
    const vaultPath = makeTempVault({
      'note.md': 'Just some plain English text here.',
    });
    try {
      await autoRecommendPreset({}, vaultPath, undefined);
      expect(stderrOutput).toContain('auto-recommended preset "english"');
      expect(stderrOutput).toContain('set EMBEDDING_PRESET explicitly to override');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('Mixed English + Arabic vault → recommends multilingual-quality', async () => {
    const vaultPath = makeTempVault({
      'english.md': 'This is an English note about daily life.',
      // Arabic text: "Hello, how are you today?" with substantial Arabic content
      'arabic.md': 'مرحبا، كيف حالك اليوم؟ أنا بخير شكراً لك. هذا النص يحتوي على كثير من الكلمات العربية لأغراض الاختبار.',
    });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.skipped).toBe(false);
      expect(result.preset).toBe('multilingual-quality');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('Mixed English + Arabic vault → logs multilingual-quality recommendation to stderr', async () => {
    const vaultPath = makeTempVault({
      'english.md': 'Some English text.',
      'arabic.md': 'هذا نص عربي طويل يحتوي على كلمات كثيرة جداً لضمان تجاوز عتبة خمسة بالمئة.',
    });
    try {
      await autoRecommendPreset({}, vaultPath, undefined);
      expect(stderrOutput).toContain('auto-recommended preset "multilingual-quality"');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('Pure CJK vault → recommends multilingual-quality', async () => {
    const vaultPath = makeTempVault({
      // Traditional Chinese text
      'cjk.md': '这是一篇关于编程和软件开发的笔记。机器学习是人工智能的一个重要分支。自然语言处理让计算机能够理解人类语言。',
      'cjk2.md': '日本語のノートです。プログラミングと機械学習について書いています。自然言語処理は重要な技術です。',
    });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.skipped).toBe(false);
      expect(result.preset).toBe('multilingual-quality');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('Empty vault → defaults to english, no crash', async () => {
    const vaultPath = makeTempVault({});
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.skipped).toBe(false);
      expect(result.preset).toBe('english');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('Empty vault → still logs recommendation to stderr', async () => {
    const vaultPath = makeTempVault({});
    try {
      await autoRecommendPreset({}, vaultPath, undefined);
      expect(stderrOutput).toContain('auto-recommended preset');
    } finally {
      cleanVault(vaultPath);
    }
  });
});

describe('autoRecommendPreset — skip conditions', () => {
  it('skips when EMBEDDING_PRESET is set', async () => {
    const vaultPath = makeTempVault({ 'note.md': 'English text.' });
    try {
      const result = await autoRecommendPreset(
        { EMBEDDING_PRESET: 'multilingual' },
        vaultPath,
        undefined,
      );
      expect(result.skipped).toBe(true);
      // No stderr output when skipped
      expect(stderrOutput).not.toContain('auto-recommended');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('skips when EMBEDDING_MODEL is set', async () => {
    const vaultPath = makeTempVault({ 'note.md': 'English text.' });
    try {
      const result = await autoRecommendPreset(
        { EMBEDDING_MODEL: 'custom/model' },
        vaultPath,
        undefined,
      );
      expect(result.skipped).toBe(true);
      expect(stderrOutput).not.toContain('auto-recommended');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('skips when EMBEDDING_MODEL is set even alongside EMBEDDING_PRESET', async () => {
    const vaultPath = makeTempVault({ 'note.md': 'English text.' });
    try {
      const result = await autoRecommendPreset(
        { EMBEDDING_MODEL: 'custom/model', EMBEDDING_PRESET: 'english' },
        vaultPath,
        undefined,
      );
      expect(result.skipped).toBe(true);
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('skips when storedEmbeddingModel is set (DB has prior embedding_model)', async () => {
    const vaultPath = makeTempVault({ 'note.md': 'English text.' });
    try {
      const result = await autoRecommendPreset(
        {},
        vaultPath,
        'Xenova/bge-small-en-v1.5', // DB already knows the model
      );
      expect(result.skipped).toBe(true);
      expect(stderrOutput).not.toContain('auto-recommended');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('does NOT skip when both env vars are empty strings (treated as unset)', async () => {
    const vaultPath = makeTempVault({ 'note.md': 'English text.' });
    try {
      const result = await autoRecommendPreset(
        { EMBEDDING_MODEL: '', EMBEDDING_PRESET: '' },
        vaultPath,
        undefined,
      );
      expect(result.skipped).toBe(false);
    } finally {
      cleanVault(vaultPath);
    }
  });
});

describe('autoRecommendPreset — Cyrillic detection', () => {
  it('Cyrillic-heavy vault → recommends multilingual-quality', async () => {
    const vaultPath = makeTempVault({
      // Russian text
      'russian.md': 'Это заметка о программировании и разработке программного обеспечения. Машинное обучение является важной частью искусственного интеллекта.',
    });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.preset).toBe('multilingual-quality');
    } finally {
      cleanVault(vaultPath);
    }
  });
});

// v1.7.20 Fix 11 (O8): when Ollama is reachable AND a known multilingual
// embedding model is already pulled, prefer `multilingual-ollama` over
// `multilingual-quality` (better MTEB multi score, longer context). Mock the
// /api/tags response via a fetch stub.
describe('autoRecommendPreset — O8 Ollama-aware multilingual recommendation', () => {
  let originalFetch: typeof globalThis.fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('non-English vault + Ollama with qwen3-embedding pulled → recommends multilingual-ollama', async () => {
    // Mock /api/tags to return a pulled qwen3-embedding model.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [
          { name: 'qwen3-embedding:0.6b', digest: 'sha256:abc' },
          { name: 'llama3.2:latest', digest: 'sha256:def' },
        ],
      }),
    } as unknown as Response) as typeof globalThis.fetch;
    const vaultPath = makeTempVault({
      'cyrillic.md': 'Это заметка о программировании и разработке программного обеспечения. Машинное обучение является важной частью искусственного интеллекта.',
    });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.preset).toBe('multilingual-ollama');
      expect(result.skipped).toBe(false);
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('non-English vault + Ollama unreachable → falls back to multilingual-quality', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) as typeof globalThis.fetch;
    const vaultPath = makeTempVault({
      'arabic.md': 'مرحبا، كيف حالك اليوم؟ أنا بخير شكراً لك. هذا النص يحتوي على كثير من الكلمات العربية لأغراض الاختبار.',
    });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.preset).toBe('multilingual-quality');
      expect(result.reason).toContain('~280 MB');
      expect(result.reason).toContain('retrieves better');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('non-English vault + Ollama reachable but no embedding model pulled → falls back to multilingual-quality', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [{ name: 'llama3.2:latest', digest: 'sha256:def' }], // chat model only
      }),
    } as unknown as Response) as typeof globalThis.fetch;
    const vaultPath = makeTempVault({
      'arabic.md': 'مرحبا، كيف حالك اليوم؟ أنا بخير شكراً لك. هذا النص يحتوي على كثير من الكلمات العربية لأغراض الاختبار.',
    });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.preset).toBe('multilingual-quality');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('English vault + Ollama with multilingual model pulled → still recommends english (no probe needed)', async () => {
    // Probe shouldn't fire — but even if the test runner has Ollama running,
    // the English path doesn't hit the probe.
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof globalThis.fetch;
    const vaultPath = makeTempVault({
      'english.md': 'Just plain English text about programming and software.',
    });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.preset).toBe('english');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      cleanVault(vaultPath);
    }
  });
});

// The heuristic asks "is this English?", not "is this Latin script?" — the
// classifier itself is covered in language.test.ts; these pin the wiring.
describe('autoRecommendPreset — non-English Latin-script and other scripts', () => {
  const CROATIAN =
    'Danas sam cijeli dan radio na projektu i nisam stigao završiti sve što sam planirao. ' +
    'Sutra ću se probati fokusirati na najvažnije zadatke, a ostatak ću prebaciti na sljedeći tjedan.';
  const ENGLISH =
    'I spent most of the afternoon reading about how the brain consolidates memories during sleep, ' +
    'and it is clear that the hippocampus replays recent experiences while we rest.';

  beforeEach(() => {
    // Keep the Ollama probe offline and deterministic.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  });

  it('Croatian vault → multilingual-quality, reason names the Latin-script split', async () => {
    const vaultPath = makeTempVault({ 'a.md': CROATIAN, 'b.md': CROATIAN, 'c.md': ENGLISH });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.preset).toBe('multilingual-quality');
      expect(result.reason).toBe(
        'vault scan (2 of 3 classifiable notes (67%) look non-English (0 non-Latin script, 2 Latin-script non-English); ' +
          'multilingual-quality is a larger download (~280 MB) than multilingual (~135 MB) but retrieves better)',
      );
    } finally {
      cleanVault(vaultPath);
    }
  });

  it.each([
    ['Korean', '오늘은 하루 종일 프로젝트 작업을 했다. 생각보다 진행이 느려서 내일은 가장 중요한 일부터 먼저 끝내려고 한다.'],
    ['Greek', 'Σήμερα διάβασα για την ιστορία της αρχαίας Αθήνας και τη γέννηση της δημοκρατίας.'],
  ])('%s vault (scripts the old range table missed) → multilingual-quality', async (_l, text) => {
    const vaultPath = makeTempVault({ 'note.md': text });
    try {
      expect((await autoRecommendPreset({}, vaultPath, undefined)).preset).toBe('multilingual-quality');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('frontmatter and code in English notes do not affect the verdict', async () => {
    const vaultPath = makeTempVault({
      'note.md': `---\ntitle: Notizen\n---\n${ENGLISH}\n\n\`\`\`js\nconst die = das.und(der);\n\`\`\`\n`,
    });
    try {
      expect((await autoRecommendPreset({}, vaultPath, undefined)).preset).toBe('english');
    } finally {
      cleanVault(vaultPath);
    }
  });

  it('notes excluded by .obsidianbrainignore are not sampled', async () => {
    const vaultPath = makeTempVault({
      '.obsidianbrainignore': 'Archive/\n',
      'Archive/a.md': CROATIAN,
      'Archive/b.md': CROATIAN,
      'Archive/c.md': CROATIAN,
      'live.md': ENGLISH,
    });
    try {
      const result = await autoRecommendPreset({}, vaultPath, undefined);
      expect(result.preset).toBe('english');
      expect(result.reason).toMatch(/0 of 1 classifiable notes/);
    } finally {
      cleanVault(vaultPath);
    }
  });
});
