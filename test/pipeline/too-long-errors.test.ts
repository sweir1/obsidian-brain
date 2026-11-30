/**
 * The "too long" errors each embedding server really sends, so the indexer
 * splits the chunk and retries instead of skipping it — and connection
 * failures, which must stay "server down" (abort the pass), not "too long".
 */
import { describe, it, expect } from 'vitest';
import { isTooLongError, isDeadEmbedderError } from '../../src/pipeline/indexer/embedder-errors.js';

describe('too-long errors from each server', () => {
  it.each([
    ['Ollama /api/embeddings (HTTP 500)', 'Ollama embeddings failed: HTTP 500 {"error":"the input length exceeds the context length"}'],
    ['Ollama /api/embed with truncate:false', 'HTTP 400: {"error":"input length exceeds the context length"}'],
    ['llama.cpp, batch too small (HTTP 500)', 'HTTP 500: {"error":{"code":500,"message":"input (812 tokens) is too large to process. increase the physical batch size (current batch size: 512)","type":"server_error"}}'],
    ['llama.cpp, over context', 'HTTP 400: {"error":{"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error"}}'],
    ['llama.cpp, older wording', 'input is larger than the max context size. skipping'],
    ['vLLM', "HTTP 400: This model's maximum context length is 512 tokens. However, you requested 734 tokens in the input. Please reduce the length of the input."],
    ['OpenAI', 'HTTP 400: {"error":{"message":"Invalid request","type":"invalid_request_error","code":"context_length_exceeded"}}'],
    ['TEI native /embed', 'HTTP 422: {"error":"Input validation error: `inputs` must have less than 512 tokens. Given: 734","error_type":"Validation"}'],
  ])('%s', (_server, message) => {
    expect(isTooLongError(message)).toBe(true);
    expect(isDeadEmbedderError(message)).toBe(false);
  });

  it.each([
    'fetch failed',
    'Cannot reach http://localhost:11434',
    'connect ECONNREFUSED 127.0.0.1:8080',
  ])('a connection failure is "server down", not too long: %s', (message) => {
    expect(isTooLongError(message)).toBe(false);
    expect(isDeadEmbedderError(message)).toBe(true);
  });

  it('an unrelated server error is neither', () => {
    expect(isTooLongError('HTTP 503: model is loading')).toBe(false);
  });
});
