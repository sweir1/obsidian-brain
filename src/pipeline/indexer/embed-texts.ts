import type { Embedder } from '../../embeddings/types.js';
import { errorMessage } from '../../util/errors.js';
import { isDeadEmbedderFailure } from './embedder-errors.js';

/** Outcome for one input text: a vector, or the error message it failed with. */
export type EmbedOutcome = { ok: true; vector: Float32Array } | { ok: false; error: string };

/**
 * Texts per `embedBatch()` call. Large enough to amortise the HTTP round-trip,
 * small enough that one oversized input only forces a short per-item retry.
 */
export const EMBED_BATCH_SIZE = 16;

/**
 * Embed `texts` with per-item failure isolation, using the embedder's
 * `embedBatch()` when it has one.
 *
 *   - Batches of `batchSize` go through `embedBatch()`. If a batch rejects
 *     (or returns the wrong number of vectors) with a non-dead-embedder
 *     error, that batch's items are retried one at a time via `embed()`, so
 *     a single bad input only fails itself.
 *   - Without `embedBatch()`, every text goes through `embed()` in order —
 *     the same call sequence the indexer has always made.
 *   - A dead-embedder error (connection refused, DNS, model load failure)
 *     from either path is re-thrown immediately so the whole pass aborts.
 *
 * Returns one outcome per input, in input order.
 */
export async function embedTexts(
  embedder: Embedder,
  texts: readonly string[],
  taskType: 'document' | 'query',
  batchSize: number = EMBED_BATCH_SIZE,
): Promise<EmbedOutcome[]> {
  const out: EmbedOutcome[] = [];
  if (texts.length === 0) return out;

  if (typeof embedder.embedBatch !== 'function') {
    for (const text of texts) out.push(await embedOne(embedder, text, taskType));
    return out;
  }

  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    let vectors: Float32Array[] | null = null;
    try {
      const got = await embedder.embedBatch(batch, taskType);
      if (Array.isArray(got) && got.length === batch.length) vectors = got;
    } catch (err) {
      if (isDeadEmbedderFailure(err)) throw err;
    }
    if (vectors) {
      for (const vector of vectors) out.push({ ok: true, vector });
    } else {
      for (const text of batch) out.push(await embedOne(embedder, text, taskType));
    }
  }
  return out;
}

async function embedOne(
  embedder: Embedder,
  text: string,
  taskType: 'document' | 'query',
): Promise<EmbedOutcome> {
  try {
    return { ok: true, vector: await embedder.embed(text, taskType) };
  } catch (err) {
    if (isDeadEmbedderFailure(err)) throw err;
    return { ok: false, error: errorMessage(err) };
  }
}
