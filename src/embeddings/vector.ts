/**
 * Vector maths shared by the embedders, the indexer and the one-time index
 * repair. Every vector stored in the index is unit length (L2-normalised):
 * the vec0 tables rank by L2 distance, which only orders results the way
 * cosine similarity would when all vectors share the same length.
 */

/**
 * L2-normalise. Tolerates an already-normalised input (returned unchanged,
 * so re-normalising stored vectors is idempotent) and a zero vector.
 */
export function l2Normalize(values: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(values);
  let sum = 0;
  for (const v of out) sum += v * v;
  const norm = Math.sqrt(sum);
  // Already unit-length (the common case) or degenerate — leave it alone.
  if (norm === 0 || Math.abs(norm - 1) < 1e-3) return out;
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

/**
 * Weighted mean of equal-length vectors, then L2-normalised — a note's
 * overall vector from its chunk vectors, weighted by each chunk's length so
 * short fallback or trailing chunks don't count as much as full sections.
 * Returns null when there are no vectors (or no positive weight).
 */
export function weightedMeanNormalized(
  vectors: readonly ArrayLike<number>[],
  weights: readonly number[],
): Float32Array | null {
  if (vectors.length === 0) return null;
  const dim = vectors[0]!.length;
  const acc = new Float64Array(dim);
  let total = 0;
  vectors.forEach((v, i) => {
    const w = Math.max(0, weights[i] ?? 1);
    if (w === 0 || v.length !== dim) return;
    total += w;
    for (let d = 0; d < dim; d++) acc[d] += v[d]! * w;
  });
  if (total === 0) return null;
  for (let d = 0; d < dim; d++) acc[d] /= total;
  return l2Normalize(acc);
}

/** A vector read back from a vec0 table (raw float32 bytes) as a Float32Array copy. */
export function vectorFromBlob(blob: Uint8Array): Float32Array {
  // Copy into a fresh, aligned buffer: the blob may be a view at an odd offset.
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}
