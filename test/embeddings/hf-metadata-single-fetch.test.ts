/**
 * Regression: getEmbeddingMetadata fetched the model's
 * `config_sentence_transformers.json` twice per lookup — once in the
 * parallel config fan-out and again in Tier 1 prompt resolution. Each HF
 * file is fetched once; the prompts come from the fan-out copy.
 */
import { describe, it, expect } from 'vitest';
import { getEmbeddingMetadata } from '../../src/embeddings/hf-metadata.js';

function countingFetcher(routes: Record<string, unknown>): { fetcher: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const entries = Object.entries(routes).sort((a, b) => b[0].length - a[0].length);
  const fetcher = (async (url: string | URL | Request) => {
    const u = typeof url === 'string' ? url : url.toString();
    urls.push(u);
    for (const [key, val] of entries) {
      if (u.includes(key)) {
        return { ok: true, status: 200, json: async () => val, text: async () => JSON.stringify(val) } as unknown as Response;
      }
    }
    return { ok: false, status: 404, json: async () => null, text: async () => '' } as unknown as Response;
  }) as typeof fetch;
  return { fetcher, urls };
}

const base = {
  '/config.json': { hidden_size: 384, num_hidden_layers: 6, max_position_embeddings: 512, model_type: 'bert' },
};

describe('getEmbeddingMetadata — config_sentence_transformers.json fetched once', () => {
  it('with canonical prompts', async () => {
    const { fetcher, urls } = countingFetcher({
      ...base,
      '/config_sentence_transformers.json': { prompts: { query: 'query: ', document: 'passage: ' } },
    });
    const meta = await getEmbeddingMetadata('org/model', { fetcher, retries: 0 });
    expect(meta.queryPrefix).toBe('query: ');
    expect(meta.documentPrefix).toBe('passage: ');
    expect(meta.prefixSource).toBe('metadata');
    expect(urls.filter((u) => u.includes('/org/model/') && u.endsWith('config_sentence_transformers.json'))).toHaveLength(1);
  });

  it('when the file is missing (falls through to later tiers)', async () => {
    const { fetcher, urls } = countingFetcher(base);
    const meta = await getEmbeddingMetadata('org/model', { fetcher, retries: 0 });
    expect(meta.prefixSource).toBe('none');
    expect(urls.filter((u) => u.includes('/org/model/') && u.endsWith('config_sentence_transformers.json'))).toHaveLength(1);
  });
});
