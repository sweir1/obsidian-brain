import type { Embedder, EmbedderMetadata } from './types.js';
import { l2Normalize } from './vector.js';
import { DEFAULT_OLLAMA_MODEL } from './presets.js';
import { debugLog } from '../util/debug-log.js';
import { logger } from '../util/logger.js';
import { fetchWithRetry, mapWithConcurrency } from './request.js';

/**
 * v1.7.22 (O3/N2): Discriminated union of lifecycle states for an
 * OllamaEmbedder instance. Exposed synchronously via `embedder.phase`
 * so tools that bypass `ensureEmbedderReady()` (the search/reindex
 * preparing-state paths) can render an informative status to clients
 * instead of either throwing or blocking on a multi-minute pull.
 *
 * State diagram:
 *   not-started → probing → (ready | pulling | failed)
 *                 pulling → (probing → ready | failed)
 *                 failed  → terminal until next init() retry
 *
 * Pull progress fields update in-place on the same `pulling` instance
 * each throttle tick (≤1 update/second) — callers read via the getter
 * for whatever the latest snapshot is.
 */
export type OllamaPhase =
  | { status: 'not-started' }
  | { status: 'probing' }
  | {
      status: 'pulling';
      /** Progress in MB (rounded down). 0 before first byte-progress event. */
      completedMb: number;
      /** Total in MB. 0 until Ollama emits a `total` field. */
      totalMb: number;
      /** Percentage 0-100, rounded down. */
      pct: number;
      /** Most recent Ollama status string (e.g. "pulling manifest",
       *  "downloading", "verifying sha256 digest"). */
      phase: string;
    }
  | { status: 'ready' }
  | { status: 'failed'; error: Error };

debugLog('module-load: src/embeddings/ollama.ts');

/**
 * Ollama-backed Embedder. Talks to a local (or remote) Ollama server's
 * `/api/embeddings` endpoint. Task-type prefixes are applied automatically
 * for known asymmetric models (nomic-embed-text, qwen embeddings,
 * mxbai-embed-large / mixedbread) — other models get the raw text through.
 *
 * Dimensions are either supplied up-front via the `expectedDim` constructor
 * arg (typically from `OLLAMA_EMBEDDING_DIM`) or discovered by the first
 * `embed()` call. Callers that need `dimensions()` synchronously before any
 * embed — e.g. the bootstrap compatibility check — should call `init()`,
 * which probes once when no dim was declared.
 */
export class OllamaEmbedder implements Embedder {
  private cachedDim: number | undefined;
  private cachedDigest: string | null = null;
  private cachedContextLength: number | undefined;
  /** True when the most recent `/api/show` returned 404 — distinct from
   *  "cachedDim happens to be undefined." Drives auto-pull (v1.7.21):
   *  pulling a non-existent model is correct; running `/api/pull` against
   *  an existing model with schema variation is incorrect. */
  private modelNotPulled = false;
  /** Last error from init() / embed(). Sticky until cleared by the next
   *  successful call. Surfaced via `dimensions()` so callers that bypass
   *  `ensureEmbedderReady()` (e.g. `index_status` reading the dim directly)
   *  get the actionable cause — "Ollama embed failed: HTTP 404 ... try
   *  ollama pull <model>" — instead of the generic "dim not known yet". */
  private lastError: Error | null = null;
  /** v1.7.22 (O3/N2): current lifecycle phase. Synchronously readable via
   *  the public `phase` getter. Updated at probe entry, pull start, pull
   *  progress (in-place mutation of the same instance for ≤1Hz updates),
   *  ready, and failure. */
  private _phase: OllamaPhase = { status: 'not-started' };
  /** Resolved metadata pushed in by `metadata-resolver.ts` after `bootstrap()`
   *  runs. When set, embed() uses these prefixes instead of the hardcoded
   *  family heuristics in `getPrefix()` — that's how `models override` /
   *  `models add` flow through to Ollama. Null at construction; populated
   *  in production by `context.ts` orchestration. Falls back to the
   *  hardcoded `getPrefix()` when null (init-time, tests). */
  private _metadata: EmbedderMetadata | null = null;
  /** The user's explicit `OLLAMA_NUM_CTX` if they set one, else undefined.
   *  Resolved against the model's real `context_length` (from `/api/show`)
   *  during init() — see `effectiveNumCtx`. */
  private readonly explicitNumCtx: number | undefined;
  /** Fallback when `/api/show` is unreachable and the user didn't set
   *  OLLAMA_NUM_CTX. Most embedding models cap well below this. */
  private static readonly NUM_CTX_FALLBACK = 8192;

  /** v1.7.23: name of the preset that picked this model, or null when the
   *  user supplied `EMBEDDING_MODEL` directly (BYOM). Drives the new BYOM
   *  auto-pull gate — preset-known models always auto-pull (existing v1.7.21
   *  behaviour); BYOM models require an opt-in env var unless the model id
   *  falls in Ollama's official `library/` namespace allowlist. */
  private readonly presetName: string | null;

  constructor(
    // readonly (not private) — capacity probing via Ollama /api/show needs to read it
    readonly baseUrl: string = 'http://localhost:11434',
    private readonly model: string = DEFAULT_OLLAMA_MODEL,
    expectedDim?: number,
    numCtx?: number,
    presetName: string | null = null,
  ) {
    if (expectedDim !== undefined) this.cachedDim = expectedDim;
    this.explicitNumCtx = numCtx;
    this.presetName = presetName;
  }

  /** Resolved `num_ctx` for `/api/embeddings` calls. Precedence:
   *    1. User's `OLLAMA_NUM_CTX` if set (they know what they want).
   *    2. The model's real `context_length` from `/api/show` (verified
   *       live: nomic=2048, mxbai-embed-large=512, all-minilm=512 —
   *       sending the legacy 8192 default to nomic exceeded the model's
   *       hard cap).
   *    3. Fallback `NUM_CTX_FALLBACK` (8192) when neither is available. */
  private get effectiveNumCtx(): number {
    return this.explicitNumCtx ?? this.cachedContextLength ?? OllamaEmbedder.NUM_CTX_FALLBACK;
  }

  async init(): Promise<void> {
    // Two best-effort calls to populate cachedDim, cachedContextLength,
    // and cachedDigest WITHOUT firing a test embedding. Verified live
    // against nomic-embed-text (137M, GGUF F16):
    //
    //   /api/show  → model_info["<family>.embedding_length"] = real dim
    //              → model_info["<family>.context_length"]   = real max-tokens
    //              → capabilities = ["embedding"] (sanity-check this IS
    //                an embedding model, not an LLM accidentally pointed at)
    //   /api/tags  → digest = sha256 of the manifest, shifts when
    //                `ollama pull` swaps the underlying weights under the
    //                same tag. Drives `identityHash()` for change-detection
    //                in bootstrap.ts.
    //
    // Both are best-effort: any failure (Ollama down, schema variation,
    // unknown architecture) falls through to the legacy test-embedding
    // probe so older Ollama versions / unusual architectures still work.
    this.lastError = null;
    this._phase = { status: 'probing' };
    try {
      await this.fetchModelInfo();
      await this.fetchDigest();
      // v1.7.21: auto-pull on missing model (default ON, opt-out via
      // OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL=0). When /api/show returned 404
      // (signal: cachedDim still undefined), kick off /api/pull and
      // re-probe afterward. Choosing an Ollama-backed preset is implicit
      // consent to download its model — matches Ollama's own ergonomic
      // (`ollama run <model>` auto-pulls).
      //
      // v1.7.23 BYOM gate: a custom EMBEDDING_MODEL outside Ollama's
      // official `library/` namespace AND without the explicit BYOM
      // opt-in env var lands here with `isBlockedByByomGate()`. Throw
      // the informative actionable error so the user sees the three
      // escape hatches in their MCP response / CLI stderr, instead of
      // falling through to the legacy embed-probe which would surface a
      // less helpful Ollama-side "model not found" message.
      if (this.modelNotPulled) {
        if (this.shouldAutoPull()) {
          await this.pullModel();
          // After pull, re-probe /api/show + /api/tags to populate dim,
          // context_length, capability sanity-check, and digest.
          this._phase = { status: 'probing' };
          await this.fetchModelInfo();
          await this.fetchDigest();
        } else if (this.isBlockedByByomGate()) {
          throw new Error(this.formatByomBlockedMessage());
        }
        // else: master kill (OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL=0) falls
        // through to the legacy embed-probe below, preserving v1.7.20's
        // actionable "HTTP 404 — try: ollama pull <model>" path.
      }
      // Legacy fallback: if /api/show didn't expose embedding_length and
      // the user didn't supply OLLAMA_EMBEDDING_DIM, probe with an empty
      // embed call. Same behaviour as before this refactor.
      if (this.cachedDim === undefined) {
        await this.embed('', 'document');
      }
      this._phase = { status: 'ready' };
    } catch (err) {
      const wrapped = err instanceof Error ? err : new Error(String(err));
      this.lastError = wrapped;
      this._phase = { status: 'failed', error: wrapped };
      throw err;
    }
  }

  /** v1.7.22 (O3/N2): synchronous read of current lifecycle phase. Tools
   *  that want to render a preparing-state response without blocking on
   *  `ensureEmbedderReady()` read this to differentiate "pulling 612 MB
   *  (38%)" from "still probing /api/show" from "fully ready." */
  get phase(): OllamaPhase {
    return this._phase;
  }

  /** v1.7.23: synchronous read of the preset name (null when BYOM). Exposed
   *  for tests + future `index_status` field so clients can see whether the
   *  current model was chosen via a known preset or supplied directly via
   *  `EMBEDDING_MODEL`. */
  get presetNameForTest(): string | null {
    return this.presetName;
  }

  /** v1.7.23 BYOM-aware auto-pull gate. Evaluation order:
   *    1. Master kill: `OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL=0` → never pull.
   *    2. Preset-known model (`presetName != null`) → always pull.
   *    3. BYOM model in Ollama's official `library/` namespace → pull
   *       (allowlist: ids with no `/` or `library/` prefix are official).
   *    4. BYOM explicit opt-in: `OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL=1`
   *       → pull anything the user named.
   *    5. Otherwise → refuse; init() throws the BYOM-blocked actionable
   *       error so the user sees the three escape hatches in their MCP
   *       response / CLI stderr. */
  private shouldAutoPull(): boolean {
    if (process.env.OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL === '0') return false;
    if (this.presetName !== null) return true;
    if (isOllamaOfficialNamespace(this.model)) return true;
    if (process.env.OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL === '1') return true;
    return false;
  }

  /** v1.7.23: true when the gate refused BYOM auto-pull specifically (model
   *  is custom AND not in the official-namespace allowlist AND opt-in is off).
   *  Used by `init()` to choose between the existing v1.7.20-style HTTP-404
   *  message (master kill) and the new BYOM-blocked actionable message. */
  private isBlockedByByomGate(): boolean {
    if (process.env.OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL === '0') return false;
    if (this.presetName !== null) return false;
    if (isOllamaOfficialNamespace(this.model)) return false;
    if (process.env.OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL === '1') return false;
    return true;
  }

  /** v1.7.23: format the actionable error thrown when the BYOM gate refuses
   *  to auto-pull a custom user-supplied model. The message names exactly
   *  which gate refused and the three escape hatches the user can take. */
  private formatByomBlockedMessage(): string {
    const namespace = ollamaNamespaceOf(this.model) ?? '<none>';
    return (
      `Ollama model '${this.model}' is not pulled and auto-pull was skipped.\n` +
      `Reason: third-party namespace '${namespace}' is not in the auto-pull allowlist ` +
      `(only Ollama's official 'library' models auto-pull by default for BYOM).\n` +
      `To fix:\n` +
      `  1. Run manually: ollama pull ${this.model}\n` +
      `  2. Or opt in: OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL=1\n` +
      `  3. Or switch to a preset: EMBEDDING_PRESET=multilingual-ollama (uses qwen3-embedding:0.6b)`
    );
  }

  /** Issue `/api/pull` and stream NDJSON progress to stderr. Returns when
   *  the pull completes successfully; throws on failure. The caller is
   *  expected to re-probe `/api/show` afterward to populate cachedDim
   *  / cachedContextLength / capability check. */
  private async pullModel(): Promise<void> {
    logger.info(
      `${this.model} not pulled — auto-pulling via Ollama (set OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL=0 to disable)...`,
      { model: this.model, autoPull: true },
    );
    const res = await fetch(`${this.baseUrl}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: this.model, stream: true }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `Ollama auto-pull failed: HTTP ${res.status} ${res.statusText}${body ? ` — ${body}` : ''}. ` +
          `Run \`ollama pull ${this.model}\` manually, or set ` +
          `OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL=0 to disable auto-pull.`,
      );
    }
    if (!res.body) {
      throw new Error('Ollama /api/pull returned no response body');
    }
    // NDJSON streaming parser. Ollama's /api/pull emits one JSON object
    // per line: `{"status":"pulling manifest"}`, then a series of
    // `{"status":"downloading","digest":"sha256:...","total":N,"completed":M}`,
    // then `{"status":"success"}` on completion (or `{"error":"..."}` on
    // failure). Throttle progress updates to ≤1 per second so users with
    // fast connections don't get spammed.
    // v1.7.22 (O3/N2): publish "pulling" phase with progress fields so
    // tools that read `embedder.phase` can render a live status to MCP
    // clients without blocking on the pull.
    this._phase = { status: 'pulling', completedMb: 0, totalMb: 0, pct: 0, phase: 'starting' };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let lastLogMs = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let parsed: { status?: string; total?: number; completed?: number; error?: string };
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (parsed.error) {
          throw new Error(
            `Ollama auto-pull failed: ${parsed.error}. ` +
              `Run \`ollama pull ${this.model}\` manually, or set ` +
              `OBSIDIAN_BRAIN_OLLAMA_AUTO_PULL=0 to disable auto-pull.`,
          );
        }
        if (
          typeof parsed.total === 'number' &&
          typeof parsed.completed === 'number' &&
          parsed.total > 0
        ) {
          const pct = Math.floor((parsed.completed / parsed.total) * 100);
          const totalMb = Math.floor(parsed.total / 1_000_000);
          const completedMb = Math.floor(parsed.completed / 1_000_000);
          // Update the published phase on every progress line (not just
          // throttled stderr lines) so polling MCP clients see fresh data.
          this._phase = {
            status: 'pulling',
            completedMb,
            totalMb,
            pct,
            phase: parsed.status ?? 'downloading',
          };
          const now = Date.now();
          if (now - lastLogMs >= 1000) {
            logger.info(
              `pulling ${this.model} — ${completedMb} MB / ${totalMb} MB (${pct}%)`,
              { model: this.model, completedMb, totalMb, pct, phase: parsed.status ?? 'downloading' },
            );
            lastLogMs = now;
          }
        } else if (parsed.status && parsed.status !== 'success') {
          // Phase markers ("pulling manifest", "verifying sha256 digest", etc.).
          // Update phase string but keep the latest progress numbers.
          let completedMb = 0;
          let totalMb = 0;
          let pct = 0;
          if (this._phase.status === 'pulling') {
            completedMb = this._phase.completedMb;
            totalMb = this._phase.totalMb;
            pct = this._phase.pct;
          }
          this._phase = {
            status: 'pulling',
            completedMb,
            totalMb,
            pct,
            phase: parsed.status,
          };
          logger.info(
            `pulling ${this.model} — ${parsed.status}`,
            { model: this.model, phase: parsed.status },
          );
        }
      }
    }
    logger.info(`✓ pulled ${this.model} successfully`, { model: this.model });
  }

  /** Pull dim, max-tokens, and embedding-capability from `/api/show`. */
  private async fetchModelInfo(): Promise<void> {
    this.modelNotPulled = false;
    try {
      const res = await fetch(`${this.baseUrl}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model }),
      });
      if (!res.ok) {
        // 404 is the canonical "model not pulled" signal — Ollama's
        // /api/show returns it with `{"error":"model 'X' not found, try
        // pulling it first"}`. Track it so init() can decide to auto-pull.
        if (res.status === 404) this.modelNotPulled = true;
        return;
      }
      const body = (await res.json()) as {
        capabilities?: string[];
        model_info?: Record<string, unknown>;
      };
      // Capability sanity check — fail fast if the user pointed us at an
      // LLM by mistake, with a much better error than "Ollama returned
      // an empty embedding" once the first real embed runs.
      if (Array.isArray(body.capabilities) && body.capabilities.length > 0) {
        if (!body.capabilities.includes('embedding')) {
          throw new Error(
            `Ollama model "${this.model}" advertises capabilities ${JSON.stringify(body.capabilities)} ` +
            `but not "embedding". Pick an embedding-capable model (e.g. nomic-embed-text, bge-m3, ` +
            `mxbai-embed-large) and set EMBEDDING_MODEL accordingly.`,
          );
        }
      }
      // Walk model_info for keys ending in `.embedding_length` and
      // `.context_length` — the architecture prefix varies by model
      // (nomic-bert, bert, llama, etc.) so suffix-matching is the
      // architecture-agnostic way to extract these.
      if (body.model_info && typeof body.model_info === 'object') {
        for (const [key, value] of Object.entries(body.model_info)) {
          if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
          if (this.cachedDim === undefined && key.endsWith('.embedding_length')) {
            this.cachedDim = value;
          } else if (this.cachedContextLength === undefined && key.endsWith('.context_length')) {
            this.cachedContextLength = value;
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Ollama model')) throw err;
      // Anything else (network, JSON parse, schema variation) — leave
      // fields unset, init() falls through to the legacy probe path.
    }
  }

  /** Pull manifest digest from `/api/tags` for the active model. */
  private async fetchDigest(): Promise<void> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`);
      if (!res.ok) return;
      const body = (await res.json()) as { models?: Array<{ name?: string; digest?: string }> };
      if (!Array.isArray(body.models)) return;
      // Match by exact name OR by name-without-tag (`bge-m3` matches
      // `bge-m3:latest` since that's the implicit default Ollama applies).
      const wantBare = this.model.includes(':') ? this.model : `${this.model}:latest`;
      for (const m of body.models) {
        if (!m.name) continue;
        if (m.name === this.model || m.name === wantBare) {
          if (typeof m.digest === 'string' && m.digest.length > 0) {
            this.cachedDigest = m.digest;
          }
          return;
        }
      }
    } catch {
      // Best-effort — leave digest null on any failure.
    }
  }

  /** Expose the model's authoritative max-token context (from `/api/show`)
   *  for the capacity layer to read. Null when unavailable. */
  getContextLength(): number | null {
    return this.cachedContextLength ?? null;
  }

  async embed(text: string, taskType: 'document' | 'query' = 'document'): Promise<Float32Array> {
    this.lastError = null;
    try {
      return await this.embedInner(text, taskType);
    } catch (err) {
      this.lastError = err instanceof Error ? err : new Error(String(err));
      throw err;
    }
  }

  /**
   * Embed several texts. Ollama's `/api/embeddings` takes one prompt per
   * request, so the batch is sent as up to `BATCH_CONCURRENCY` concurrent
   * requests, which the server runs in parallel up to its
   * `OLLAMA_NUM_PARALLEL` slots. Each request is exactly what `embed()`
   * sends, so the vectors are identical to the one-at-a-time path.
   *
   * `/api/embed` (which accepts `input: string[]`) is deliberately not used:
   * it silently truncates over-long input by default (it errors only with
   * `truncate: false`), whereas `/api/embeddings` with `num_ctx` reliably
   * returns "the input length exceeds the context length", which the indexer
   * answers by splitting the chunk. Never use Ollama's `/v1/embeddings`: it
   * always truncates. Vector direction is identical across all three
   * endpoints; we normalise on our side.
   */
  async embedBatch(texts: string[], taskType: 'document' | 'query' = 'document'): Promise<Float32Array[]> {
    return mapWithConcurrency(texts, OllamaEmbedder.BATCH_CONCURRENCY, (text) => this.embed(text, taskType));
  }

  /** Max concurrent `/api/embeddings` requests issued by `embedBatch()`.
   *  Matches the upper end of Ollama's automatic `OLLAMA_NUM_PARALLEL`. */
  private static readonly BATCH_CONCURRENCY = 4;

  private async embedInner(text: string, taskType: 'document' | 'query'): Promise<Float32Array> {
    // Prefix resolution. Ollama itself does NOT auto-apply prefixes — its
    // `/api/embeddings` template is `{{ .Prompt }}`, pass-through. The
    // prompt we send is the prompt the model sees, character-for-character.
    // So WE inject the prefix client-side every call.
    //
    // Source-of-truth precedence:
    //   1. Authoritative resolved metadata (override / seed / HF / README) —
    //      `_metadata` is set AND `prefixSource` is something other than
    //      `fallback` / `none`. Reflects user `models override` / `models add`
    //      / bundled seed / Tier 3 README fingerprinting. Wins even if empty
    //      — empty queryPrefix from the seed for symmetric models is the
    //      correct value, and an explicit override-cleared prefix is the
    //      user's deliberate choice.
    //   2. Hardcoded family heuristics (`getPrefix`) — fallback when
    //      metadata isn't populated yet (init-time probe call), or when the
    //      resolver could only attribute the row as `fallback`/`none` (BYOM
    //      Ollama models not in the seed and not on HF — we know nothing
    //      authoritative, so the family heuristic's `qwen → 'Query: '`,
    //      `e5- → 'query: '/'passage: '`, `mxbai → mxbai-instruct` rules
    //      give better defaults than empty prefix).
    const isAuthoritative =
      this._metadata !== null &&
      this._metadata.prefixSource !== 'fallback' &&
      this._metadata.prefixSource !== 'none';
    const prefix = isAuthoritative
      ? (taskType === 'query' ? this._metadata!.queryPrefix : this._metadata!.documentPrefix)
      : this.getPrefix(taskType);
    // Runtime substitution for templates with `{text}` placeholders. The
    // build-seed step (`scripts/build-seed.py:_normalize_prompt_template`)
    // ships either plain prefixes or templates whose only placeholder is
    // `{text}` (single or multiple occurrences, e.g.
    // "Task: {text}\nQuery: {text}"). Anything containing a non-`{text}`
    // placeholder ({task}, {instruction}, ...) is dropped at build time.
    // `replaceAll` (not `replace`) is required: multi-`{text}` templates
    // exist in the wild.
    const prompt = prefix.includes('{text}') ? prefix.replaceAll('{text}', text) : prefix + text;
    const res = await fetchWithRetry(`${this.baseUrl}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.model,
        prompt,
        options: { num_ctx: this.effectiveNumCtx },
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `Ollama embed failed: HTTP ${res.status} ${res.statusText}${body ? ` — ${body}` : ''}. ` +
          `Is Ollama running at ${this.baseUrl} with model "${this.model}" pulled? ` +
          `Try: ollama pull ${this.model}`,
      );
    }
    const { embedding } = (await res.json()) as { embedding?: number[] };
    if (!Array.isArray(embedding) || embedding.length === 0) {
      throw new Error(
        `Ollama /api/embeddings returned an empty vector for model "${this.model}". ` +
          `The model may not be an embedding model — try "nomic-embed-text" or "mxbai-embed-large".`,
      );
    }
    // `/api/embeddings` returns raw, unnormalised vectors for some models
    // (nomic-embed-text: length ~20). The index ranks by L2 distance, which
    // only matches cosine ranking for unit vectors, and every other embedder
    // returns unit vectors — so normalise here.
    const vec = l2Normalize(embedding);
    if (this.cachedDim === undefined) {
      this.cachedDim = vec.length;
    } else if (this.cachedDim !== vec.length) {
      throw new Error(
        `Ollama dim mismatch: expected ${this.cachedDim} but model "${this.model}" returned ${vec.length}. ` +
          `Check OLLAMA_EMBEDDING_DIM matches the model.`,
      );
    }
    return vec;
  }

  dimensions(): number {
    if (this.cachedDim === undefined) {
      // If init() / embed() failed earlier, surface the actionable cause
      // ("HTTP 404 — try ollama pull <model>") instead of the generic
      // "dim not known" message. Tools like `index_status` call this
      // getter directly without going through `ensureEmbedderReady()`,
      // so without this rethrow the real reason gets stranded in stderr
      // while the MCP client only sees the generic shim.
      if (this.lastError) throw this.lastError;
      throw new Error(
        'OllamaEmbedder dimensions not known yet — call init() or embed() once first.',
      );
    }
    return this.cachedDim;
  }

  modelIdentifier(): string {
    return `ollama:${this.model}`;
  }

  providerName(): string {
    return 'ollama';
  }

  /** Manifest digest of the active Ollama model (sha256 from `/api/tags`),
   *  or null when Ollama was unreachable / didn't return one at init time. */
  identityHash(): string | null {
    return this.cachedDigest;
  }

  /** Accept the resolver's authoritative prefix strings. After this call,
   *  embed() prefers these over the hardcoded family heuristics. Called
   *  by context.ts orchestration after `resolveModelMetadata()` finishes. */
  setMetadata(meta: EmbedderMetadata): void {
    this._metadata = meta;
  }

  /** Diagnostic accessor; mirrors TransformersEmbedder.getMetadata(). */
  getMetadata(): EmbedderMetadata | null {
    return this._metadata;
  }

  async dispose(): Promise<void> {
    // No local resources — Ollama owns the model lifecycle.
  }

  private getPrefix(taskType: 'document' | 'query'): string {
    const m = this.model.toLowerCase();
    if (m.includes('nomic')) {
      return taskType === 'query' ? 'search_query: ' : 'search_document: ';
    }
    // E5 family (multilingual-e5-small/base/large and e5-*-v2).
    // Previously fell through silently causing ~20-30% retrieval quality regression.
    if (m.includes('e5-')) {
      return taskType === 'query' ? 'query: ' : 'passage: ';
    }
    // Qwen embedding family (all variants including qwen3-embedding-*) —
    // asymmetric: "Query: " prefix on queries, empty on documents.
    if (m.includes('qwen')) {
      return taskType === 'query' ? 'Query: ' : '';
    }
    if (m.includes('mxbai') || m.includes('mixedbread')) {
      return taskType === 'query'
        ? 'Represent this sentence for searching relevant passages: '
        : '';
    }
    // bge-m3 and all other models: INTENTIONALLY no-prefix per FlagEmbedding research —
    // bge-m3's dense head is trained without task-type prefixes.
    return '';
  }
}

/**
 * v1.7.23 BYOM auto-pull allowlist heuristic. Returns true when `modelId`
 * names a model in Ollama's official `library/` namespace, where auto-pull
 * is considered safe-by-default (the same set of models surfaced by
 * https://ollama.com/library).
 *
 * Allowlist rules:
 *   - No `/` in the id → bare model name → official library
 *     (e.g. `qwen3-embedding:0.6b`, `nomic-embed-text`, `bge-m3`)
 *   - Single `/` AND starts with `library/` → explicit official prefix
 *     (e.g. `library/llama3:8b`)
 *   - Anything else → third-party namespace, returns false
 *     (e.g. `user/custom-fork`, `myregistry.com/team/model:tag`)
 *
 * This is intentionally conservative: when in doubt, refuse. The user can
 * always opt in via `OBSIDIAN_BRAIN_OLLAMA_BYOM_AUTO_PULL=1`.
 */
export function isOllamaOfficialNamespace(modelId: string): boolean {
  if (!modelId.includes('/')) return true;
  if (modelId.startsWith('library/') && modelId.indexOf('/', 8) === -1) return true;
  return false;
}

/**
 * v1.7.23: extract the namespace prefix of an Ollama model id for diagnostic
 * messages. Returns `null` for bare ids with no `/`.
 *   - `qwen3-embedding:0.6b` → null
 *   - `library/llama3:8b` → `'library'`
 *   - `user/custom-fork` → `'user'`
 *   - `registry.example.com/team/model:tag` → `'registry.example.com/team'`
 */
export function ollamaNamespaceOf(modelId: string): string | null {
  const idx = modelId.lastIndexOf('/');
  if (idx === -1) return null;
  return modelId.slice(0, idx);
}
