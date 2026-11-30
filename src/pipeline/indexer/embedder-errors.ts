/**
 * Regex patterns that indicate a chunk is too large for the embedder. The
 * indexer splits such a chunk in two and retries each half. Matched on the
 * error text, not the status code: servers report an oversized input as
 * 400, 413, 422 — and 500 (Ollama's /api/embeddings, llama.cpp).
 */
const TOO_LONG_PATTERNS = [
  // Ollama: "the input length exceeds the context length" (HTTP 500 on
  // /api/embeddings, 400 on /api/embed with truncate:false).
  /input length exceeds/i,
  /context length/i,
  /too many tokens/i,
  // vLLM / OpenAI: "This model's maximum context length is N tokens…",
  // "…Please reduce the length of the input."; OpenAI code context_length_exceeded.
  /maximum context length/i,
  /reduce the length of the input/i,
  /context_length_exceeded/i,
  // llama.cpp llama-server: "input (N tokens) is too large to process.
  // increase the physical batch size" (HTTP 500), "…is larger than the max
  // context size", "request (N tokens) exceeds the available context size",
  // error type exceed_context_size_error.
  /too large to process/i,
  /increase the physical batch size/i,
  /larger than the max context size/i,
  /exceeds the available context size/i,
  /exceed_context_size_error/i,
  // Hugging Face TEI: "`inputs` must have less than 512 tokens. Given: 600".
  /must have less than \d+ tokens/i,
  /HTTP 400.*length/i,
  /input_too_long/i,
  /Cannot broadcast|shape mismatch/i,
];

/**
 * Regex patterns that indicate the embedder itself is dead / unreachable.
 * On these errors we re-throw so the whole reindex pass aborts — per-chunk
 * retry doesn't make sense when the host is down.
 *
 * "Offline / network" means the TCP layer is broken: the host refused the
 * connection, DNS failed, or the connection was reset. We deliberately do NOT
 * match on the bare word "network" because ONNX Runtime surfaces errors like
 * "neural network input tensor shape mismatch" that contain "network" but are
 * actually chunk-too-long errors — those should be skipped, not aborted.
 */
const DEAD_EMBEDDER_PATTERNS = [
  /ECONNREFUSED/i,
  /ENOTFOUND/i,
  /ECONNRESET/i,
  /getaddrinfo/i,
  // Generic phrasing for fetch/HTTP clients that surface "network error",
  // "network down", or "network unreachable" — but not "neural network".
  /network (error|down|unreachable)/i,
  /EmbedderLoadError/i,
  /kind.*offline/i,
  // Node's fetch reports any connection-level failure (refused, DNS, TLS,
  // reset) as a bare "fetch failed" — the code is only on `err.cause` — and
  // the OpenAI-compatible embedder wraps that as "Cannot reach <url>".
  /\bfetch failed\b/i,
  /\bCannot reach\b/,
];

export function isTooLongError(msg: string): boolean {
  return TOO_LONG_PATTERNS.some((re) => re.test(msg));
}

export function isDeadEmbedderError(msg: string): boolean {
  return DEAD_EMBEDDER_PATTERNS.some((re) => re.test(msg));
}

/**
 * Whether a thrown error means the embedder can't be reached at all, so the
 * whole pass should stop. Checks the message and every `cause` beneath it
 * (message and `code`), since Node's fetch keeps the real reason —
 * `ECONNREFUSED`, `ENOTFOUND`, … — on `err.cause`.
 */
export function isDeadEmbedderFailure(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    if (typeof cur === 'string') return isDeadEmbedderError(cur);
    const e = cur as { message?: unknown; code?: unknown; cause?: unknown };
    if (typeof e.message === 'string' && isDeadEmbedderError(e.message)) return true;
    if (typeof e.code === 'string' && isDeadEmbedderError(e.code)) return true;
    cur = e.cause;
  }
  return false;
}
