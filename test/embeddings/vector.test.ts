import { describe, it, expect } from 'vitest';
import { l2Normalize, weightedMeanNormalized, vectorFromBlob } from '../../src/embeddings/vector.js';

const norm = (v: ArrayLike<number>) => Math.hypot(...Array.from(v));

describe('l2Normalize', () => {
  it('scales a vector to unit length, keeping its direction', () => {
    const v = l2Normalize([3, 4]);
    expect(Array.from(v)).toEqual([expect.closeTo(0.6, 6), expect.closeTo(0.8, 6)]);
    expect(norm(v)).toBeCloseTo(1, 6);
  });

  it('is idempotent, and leaves an all-zero vector alone', () => {
    const once = l2Normalize([1, 2, 3]);
    expect(Array.from(l2Normalize(once))).toEqual(Array.from(once));
    expect(Array.from(l2Normalize([0, 0, 0]))).toEqual([0, 0, 0]);
  });

  it('normalises an Ollama-sized vector (length ~20)', () => {
    const raw = Array.from({ length: 768 }, (_, i) => Math.sin(i) * 0.7);
    expect(norm(raw)).toBeGreaterThan(10);
    expect(norm(l2Normalize(raw))).toBeCloseTo(1, 5);
  });
});

describe('weightedMeanNormalized', () => {
  it('returns null for no vectors', () => {
    expect(weightedMeanNormalized([], [])).toBeNull();
  });

  it('averages by weight and returns a unit vector', () => {
    const v = weightedMeanNormalized([new Float32Array([1, 0]), new Float32Array([0, 1])], [3, 1])!;
    expect(norm(v)).toBeCloseTo(1, 6);
    expect(v[0] / v[1]).toBeCloseTo(3, 5); // the longer chunk pulls three times as hard
  });

  it('a single vector comes back normalised', () => {
    const v = weightedMeanNormalized([new Float32Array([0, 5])], [10])!;
    expect(Array.from(v)).toEqual([0, 1]);
  });
});

describe('vectorFromBlob', () => {
  it('reads a vector from a blob at any byte offset', () => {
    const src = new Float32Array([0.25, -1.5, 3]);
    const buf = new Uint8Array(src.byteLength + 1);
    buf.set(new Uint8Array(src.buffer), 1); // misaligned for Float32Array
    expect(Array.from(vectorFromBlob(buf.subarray(1)))).toEqual([0.25, -1.5, 3]);
  });
});
