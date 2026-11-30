/** Regression: find_connections documents "max 3" hops; the schema enforces it. */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { captureAllTools } from '../helpers/all-tools.js';

describe('find_connections — depth limit', () => {
  const schema = z.object(captureAllTools().get('find_connections')!.schema);
  it('accepts 1..3 and rejects deeper traversals', () => {
    for (const depth of [1, 2, 3]) expect(schema.safeParse({ name: 'a', depth }).success).toBe(true);
    expect(schema.safeParse({ name: 'a', depth: 4 }).success).toBe(false);
    expect(schema.safeParse({ name: 'a', depth: 50 }).success).toBe(false);
  });
});
