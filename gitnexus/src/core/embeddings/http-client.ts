/**
 * HTTP Embedding Client
 *
 * Shared fetch+retry logic for OpenAI-compatible /v1/embeddings endpoints.
 * Imported by both the core embedder (batch) and MCP embedder (query).
 *
 * Network resilience is delegated to `resilientFetch` from
 * `gitnexus-shared` — bounded retries with exponential-backoff jitter,
 * `Retry-After` honored on 429, and an in-process circuit breaker that
 * fails fast on a flapping endpoint. Per-attempt timeout is enforced
 * via `AbortSignal.timeout` on the underlying fetch.
 */

import { createHash } from 'node:crypto';
import { CircuitOpenError, ResilientFetchExhaustedError, resilientFetch } from 'gitnexus-shared';

// Tuned for remote Voyage / large-repo embedding (matches 172 production).
const HTTP_TIMEOUT_MS = 120_000;
const HTTP_MAX_RETRIES = 2;
const HTTP_RETRY_BACKOFF_MS = 1_000;
const HTTP_BATCH_SIZE = 64;
export const DEFAULT_HTTP_DIMS = 1024;
const DEFAULT_DIMS = DEFAULT_HTTP_DIMS;
const HTTP_BREAKER_KEY = 'embeddings-http';

interface HttpConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  dimensions?: number;
}

/**
 * Build config from the current process.env snapshot.
 * Returns null when GITNEXUS_EMBEDDING_URL + GITNEXUS_EMBEDDING_MODEL are unset.
 * Not cached — env vars are read fresh so late configuration takes effect.
 */
const readConfig = (): HttpConfig | null => {
  const baseUrl = process.env.GITNEXUS_EMBEDDING_URL;
  const model = process.env.GITNEXUS_EMBEDDING_MODEL;
  if (!baseUrl || !model) return null;

  const rawDims = process.env.GITNEXUS_EMBEDDING_DIMS;
  let dimensions: number | undefined;
  if (rawDims !== undefined) {
    if (!/^\d+$/.test(rawDims)) {
      throw new Error(`GITNEXUS_EMBEDDING_DIMS must be a positive integer, got "${rawDims}"`);
    }
    const parsed = parseInt(rawDims, 10);
    if (parsed <= 0) {
      throw new Error(`GITNEXUS_EMBEDDING_DIMS must be a positive integer, got "${rawDims}"`);
    }
    dimensions = parsed;
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    model,
    apiKey: process.env.GITNEXUS_EMBEDDING_API_KEY ?? 'unused',
    dimensions,
  };
};

/**
 * Check whether HTTP embedding mode is active (env vars are set).
 */
export const isHttpMode = (): boolean => readConfig() !== null;

/**
 * Return the configured embedding dimensions for HTTP mode, or undefined
 * if HTTP mode is not active or no explicit dimensions are set.
 */
export const getHttpDimensions = (): number | undefined => readConfig()?.dimensions;

/**
 * Return a safe representation of a URL for logs and error messages.
 * Strips query string (may contain tokens) and userinfo (may contain
 * credentials), keeping protocol + host + path. Exported so the CLI's
 * custom-endpoint confirmation can mask the same way.
 */
export const safeUrl = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '<invalid-url>';
  }
};

interface EmbeddingItem {
  embedding: number[];
}

/**
 * Send a single batch of texts to the embedding endpoint with retry.
 *
 * @param url - Full endpoint URL (e.g. https://host/v1/embeddings)
 * @param batch - Texts to embed
 * @param model - Model name for the request body
 * @param apiKey - Bearer token (only used in Authorization header)
 * @param batchIndex - Logical batch number (for error context)
 * @param dimensions - Optional output-vector size. When provided, sent as
 *   the `dimensions` field in the request body. Endpoints that implement
 *   Matryoshka truncation (OpenAI text-embedding-3-*, Cohere embed-v3,
 *   Voyage) return a truncated vector at that size; endpoints that do not
 *   recognise the field may ignore it or return 400. Leave
 *   `GITNEXUS_EMBEDDING_DIMS` unset for strict backends that reject
 *   unknown fields.
 */
const httpEmbedBatch = async (
  url: string,
  batch: string[],
  model: string,
  apiKey: string,
  batchIndex = 0,
  dimensions?: number,
  options: { signal?: AbortSignal; maxAttempts?: number; inputType?: 'query' | 'document' } = {},
): Promise<EmbeddingItem[]> => {
  const hostname = new URL(url).hostname;
  const isVoyageAi = hostname === 'voyageai.com' || hostname.endsWith('.voyageai.com');
  const requestBody: {
    input: string[];
    model: string;
    dimensions?: number;
    output_dimension?: number;
    input_type?: 'query' | 'document';
  } = {
    input: batch,
    model,
  };
  // Voyage retrieval inputs: https://docs.voyageai.com/reference/embeddings-api
  if (isVoyageAi && options.inputType) requestBody.input_type = options.inputType;
  if (dimensions !== undefined) {
    if (isVoyageAi) {
      requestBody.output_dimension = dimensions;
    } else {
      requestBody.dimensions = dimensions;
    }
  }

  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)])
    : AbortSignal.timeout(HTTP_TIMEOUT_MS);
  let resp: Response;
  try {
    signal.throwIfAborted();
    resp = await resilientFetch(
      url,
      {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(requestBody),
      },
      {
        breakerKey: HTTP_BREAKER_KEY,
        retry: {
          maxAttempts: options.maxAttempts ?? HTTP_MAX_RETRIES + 1,
          baseDelayMs: HTTP_RETRY_BACKOFF_MS,
          ...(options.signal ? { sleep: (ms: number) => abortableDelay(ms, signal) } : {}),
        },
      },
    );
  } catch (err) {
    if (err instanceof CircuitOpenError) {
      throw new Error(
        `Embedding endpoint circuit open (${safeUrl(url)}, batch ${batchIndex}): retry in ${Math.ceil(err.retryAfterMs / 1000)}s`,
      );
    }
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new Error(
        `Embedding request timed out after ${HTTP_TIMEOUT_MS}ms (${safeUrl(url)}, batch ${batchIndex})`,
      );
    }
    if (err instanceof ResilientFetchExhaustedError) {
      throw new Error(
        `Embedding endpoint returned ${err.response.status} (${safeUrl(url)}, batch ${batchIndex})`,
      );
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Embedding request failed (${safeUrl(url)}, batch ${batchIndex}): ${reason}`);
  }

  if (!resp.ok) {
    // resilientFetch already retried 5xx/429; any non-OK response here is
    // a terminal client error (4xx other than 429). Capture the response
    // body so we can diagnose input-validation errors (e.g. Voyage 400 on
    // an empty or oversized text in a batch).
    let errorBody = '';
    try {
      errorBody = await resp.text();
    } catch {
      // Secondary read errors are not fatal; keep the original status-focused
      // error if the body cannot be read.
    }
    if (errorBody) {
      console.error(
        `Embedding endpoint ${resp.status} body (${safeUrl(url)}, batch ${batchIndex}): ${errorBody.slice(0, 2000)}`,
      );
    }
    const bodyHint = errorBody ? `: ${errorBody.slice(0, 500)}` : '';
    throw new Error(
      `Embedding endpoint returned ${resp.status} (${safeUrl(url)}, batch ${batchIndex})${bodyHint}`,
    );
  }

  const data = (await resp.json()) as { data: EmbeddingItem[] };
  signal.throwIfAborted();
  return data.data;
};

/**
 * Embed texts via the HTTP backend, splitting into batches.
 * Reads config from env vars on every call.
 *
 * @param texts - Array of texts to embed
 * @returns Array of Float32Array embedding vectors
 */
export const httpEmbed = async (texts: string[]): Promise<Float32Array[]> => {
  if (texts.length === 0) return [];

  const config = readConfig();
  if (!config) throw new Error('HTTP embedding not configured');

  const url = `${config.baseUrl}/embeddings`;
  const allVectors: Float32Array[] = [];

  for (let i = 0; i < texts.length; i += HTTP_BATCH_SIZE) {
    const batch = texts.slice(i, i + HTTP_BATCH_SIZE);
    const batchIndex = Math.floor(i / HTTP_BATCH_SIZE);
    const items = await httpEmbedBatch(
      url,
      batch,
      config.model,
      config.apiKey,
      batchIndex,
      config.dimensions,
      { inputType: 'document' },
    );

    if (items.length !== batch.length) {
      throw new Error(
        `Embedding endpoint returned ${items.length} vectors for ${batch.length} texts ` +
          `(${safeUrl(url)}, batch ${batchIndex})`,
      );
    }

    for (const item of items) {
      const vec = new Float32Array(item.embedding);
      // Fail fast on dimension mismatch rather than inserting bad vectors
      // into the FLOAT[N] column which would cause a cryptic Kuzu error.
      const expected = config.dimensions ?? DEFAULT_DIMS;
      if (vec.length !== expected) {
        const hint = config.dimensions
          ? 'Update GITNEXUS_EMBEDDING_DIMS to match your model output.'
          : `Set GITNEXUS_EMBEDDING_DIMS=${vec.length} to match your model output.`;
        throw new Error(
          `Embedding dimension mismatch: endpoint returned ${vec.length}d vector, ` +
            `but expected ${expected}d. ${hint}`,
        );
      }

      allVectors.push(vec);
    }
  }

  return allVectors;
};

/**
 * Embed a single query text via the HTTP backend.
 * Convenience for MCP search where only one vector is needed.
 *
 * @param text - Query text to embed
 * @returns Embedding vector as number array
 */
export interface QueryEmbeddingOptions {
  signal?: AbortSignal;
}

const abortableDelay = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });

const queryCache = new Map<string, { vector: number[]; expiresAt: number }>();
interface PendingQuery {
  controller: AbortController;
  promise: Promise<number[]>;
  waiters: number;
}
const pendingQueries = new Map<string, PendingQuery>();

// Cancellation belongs to each subscriber. Only the last departing subscriber
// cancels the transport; failures never enter the successful-vector LRU.
export const httpEmbedQuery = async (
  text: string,
  options: QueryEmbeddingOptions = {},
): Promise<number[]> => {
  options.signal?.throwIfAborted();
  const config = readConfig();
  if (!config) throw new Error('HTTP embedding not configured');
  const query = text.trim();
  const expected = config.dimensions ?? DEFAULT_DIMS;
  const key = createHash('sha256')
    .update(JSON.stringify([config.baseUrl, config.model, config.apiKey, expected, 'query', query]))
    .digest('hex');
  const cached = queryCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    queryCache.delete(key);
    queryCache.set(key, cached);
    return [...cached.vector];
  }
  queryCache.delete(key);

  let pending = pendingQueries.get(key);
  if (!pending) {
    const controller = new AbortController();
    const entry: PendingQuery = { controller, promise: undefined!, waiters: 0 };
    entry.promise = (async () => {
      const items = await httpEmbedBatch(
        `${config.baseUrl}/embeddings`,
        [query],
        config.model,
        config.apiKey,
        0,
        config.dimensions,
        { signal: controller.signal, maxAttempts: 2, inputType: 'query' },
      );
      controller.signal.throwIfAborted();
      const vector = items?.[0]?.embedding;
      if (!Array.isArray(vector) || vector.length === 0)
        throw new Error(`Embedding endpoint returned empty response (${safeUrl(config.baseUrl)})`);
      if (vector.length !== expected)
        throw new Error(
          `Embedding dimension mismatch: endpoint returned ${vector.length}d vector, but expected ${expected}d. Set GITNEXUS_EMBEDDING_DIMS to match your model output.`,
        );
      if (!vector.every((value) => typeof value === 'number' && Number.isFinite(value)))
        throw new Error('Embedding endpoint returned a non-finite vector');
      queryCache.set(key, { vector: [...vector], expiresAt: Date.now() + 300_000 });
      while (queryCache.size > 256) queryCache.delete(queryCache.keys().next().value!);
      return vector;
    })().finally(() => {
      if (pendingQueries.get(key) === entry) pendingQueries.delete(key);
    });
    pending = entry;
    pendingQueries.set(key, entry);
  }

  const shared = pending;
  shared.waiters++;
  return new Promise<number[]>((resolve, reject) => {
    let settled = false;
    const release = () => {
      options.signal?.removeEventListener('abort', abort);
      shared.waiters--;
      if (shared.waiters === 0 && pendingQueries.get(key) === shared) {
        pendingQueries.delete(key);
        shared.controller.abort(new DOMException('No query subscribers remain', 'AbortError'));
      }
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      release();
      reject(options.signal!.reason);
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    shared.promise.then(
      (vector) => {
        if (settled) return;
        settled = true;
        release();
        resolve([...vector]);
      },
      (error) => {
        if (settled) return;
        settled = true;
        release();
        reject(error);
      },
    );
    if (options.signal?.aborted) abort();
  });
};
