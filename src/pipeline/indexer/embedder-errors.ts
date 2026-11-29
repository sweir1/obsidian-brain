/**
 * Regex patterns that indicate a chunk is too large for the embedder.
 * On these errors we skip the chunk and continue rather than aborting the
 * entire reindex (research-backed: NAACL 2025 + production libraries
 * LangChain / LlamaIndex / FastEmbed / Haystack all do skip+log).
 */
const TOO_LONG_PATTERNS = [
  /input length exceeds/i,
  /context length/i,
  /too many tokens/i,
  /maximum context length/i,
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
