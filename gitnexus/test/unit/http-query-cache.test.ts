import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const response = (vector = [0.1, 0.2]) => ({
  ok: true,
  status: 200,
  json: async () => ({ data: [{ embedding: vector }] }),
});

describe('HTTP query embeddings', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('GITNEXUS_EMBEDDING_URL', 'https://api.voyageai.com/v1');
    vi.stubEnv('GITNEXUS_EMBEDDING_MODEL', 'voyage-code-3');
    vi.stubEnv('GITNEXUS_EMBEDDING_DIMS', '2');
    vi.stubEnv('GITNEXUS_EMBEDDING_API_KEY', 'fixture');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('distinguishes Voyage query/document and generic compatibility payloads', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => response());
    vi.stubGlobal('fetch', fetchMock);
    const { httpEmbedQuery, httpEmbed } = await import('../../src/core/embeddings/http-client.js');
    await httpEmbedQuery('search');
    await httpEmbed(['document']);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      input_type: 'query',
      output_dimension: 2,
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
      input_type: 'document',
      output_dimension: 2,
    });
    vi.stubEnv('GITNEXUS_EMBEDDING_URL', 'https://voyageai.com.example.test/v1');
    await httpEmbedQuery('search');
    const generic = JSON.parse(fetchMock.mock.calls[2][1].body);
    expect(generic).toMatchObject({ dimensions: 2 });
    expect(generic).not.toHaveProperty('input_type');
    expect(generic).not.toHaveProperty('output_dimension');
  });

  it('shares concurrent work, isolates cancellation and returns defensive copies', async () => {
    let finish!: (value: any) => void;
    let transportSignal!: AbortSignal;
    const fetchMock = vi.fn((_url, options) => {
      transportSignal = options.signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { httpEmbedQuery } = await import('../../src/core/embeddings/http-client.js');
    const firstController = new AbortController();
    const first = httpEmbedQuery(' search ', { signal: firstController.signal });
    const failed = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const second = httpEmbedQuery('search');
    firstController.abort();
    await failed;
    expect(transportSignal.aborted).toBe(false);
    finish(response());
    const vector = await second;
    vector[0] = 99;
    expect(await httpEmbedQuery('search')).toEqual([0.1, 0.2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cancels transport when all subscribers leave and does not cache the result', async () => {
    const fetchMock = vi.fn(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), {
            once: true,
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { httpEmbedQuery } = await import('../../src/core/embeddings/http-client.js');
    const controller = new AbortController();
    const pending = httpEmbedQuery('search', { signal: controller.signal });
    const failed = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await failed;
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    fetchMock.mockImplementation(async () => response() as any);
    expect(await httpEmbedQuery('search')).toEqual([0.1, 0.2]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('interrupts Retry-After waits without a second request', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: () => '30' },
    });
    vi.stubGlobal('fetch', fetchMock);
    const { httpEmbedQuery } = await import('../../src/core/embeddings/http-client.js');
    const controller = new AbortController();
    const pending = httpEmbedQuery('search', { signal: controller.signal });
    const failed = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await failed;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never caches invalid vectors or failed responses', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response([NaN, 0]))
      .mockResolvedValueOnce(response([0]))
      .mockResolvedValueOnce(response());
    vi.stubGlobal('fetch', fetchMock);
    const { httpEmbedQuery } = await import('../../src/core/embeddings/http-client.js');
    await expect(httpEmbedQuery('search')).rejects.toThrow('non-finite');
    await expect(httpEmbedQuery('search')).rejects.toThrow('dimension mismatch');
    await expect(httpEmbedQuery('search')).resolves.toEqual([0.1, 0.2]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('expires entries and isolates model and credential configurations', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(async () => response());
    vi.stubGlobal('fetch', fetchMock);
    const { httpEmbedQuery } = await import('../../src/core/embeddings/http-client.js');
    await httpEmbedQuery('search');
    await httpEmbedQuery('search');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300_001);
    await httpEmbedQuery('search');
    vi.stubEnv('GITNEXUS_EMBEDDING_MODEL', 'other-model');
    await httpEmbedQuery('search');
    vi.stubEnv('GITNEXUS_EMBEDDING_API_KEY', 'other-fixture');
    await httpEmbedQuery('search');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('evicts least recently used entries at 256 and refreshes on hits', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => response());
    vi.stubGlobal('fetch', fetchMock);
    const { httpEmbedQuery } = await import('../../src/core/embeddings/http-client.js');
    for (let i = 0; i < 256; i++) await httpEmbedQuery(String(i));
    await httpEmbedQuery('0');
    await httpEmbedQuery('256');
    await httpEmbedQuery('0');
    expect(fetchMock).toHaveBeenCalledTimes(257);
    await httpEmbedQuery('1');
    expect(fetchMock).toHaveBeenCalledTimes(258);
  });

  it('limits query retries to two attempts while batch keeps three', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    vi.stubGlobal('fetch', fetchMock);
    const { httpEmbedQuery, httpEmbed } = await import('../../src/core/embeddings/http-client.js');
    const failed = expect(httpEmbedQuery('search')).rejects.toThrow('503');
    await vi.runAllTimersAsync();
    await failed;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const batchFailed = expect(httpEmbed(['document'])).rejects.toThrow('503');
    await vi.runAllTimersAsync();
    await batchFailed;
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('uses the HTTP fallback dimension consistently in MCP', async () => {
    vi.stubEnv('GITNEXUS_EMBEDDING_DIMS', '');
    delete process.env.GITNEXUS_EMBEDDING_DIMS;
    const { getEmbeddingDims } = await import('../../src/mcp/core/embedder.js');
    expect(getEmbeddingDims()).toBe(1024);
    vi.stubEnv('GITNEXUS_EMBEDDING_URL', '');
    expect(getEmbeddingDims()).toBe(384);
  });
});
