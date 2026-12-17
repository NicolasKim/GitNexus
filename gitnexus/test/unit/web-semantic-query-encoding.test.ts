import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { localEmbed } = vi.hoisted(() => ({
  localEmbed: vi.fn(async () => new Float32Array([0.2, 0.4])),
}));
vi.mock('../../src/core/embeddings/embedder.js', () => ({
  initEmbedder: vi.fn(),
  embedBatch: vi.fn(),
  embedText: localEmbed,
  embeddingToArray: (value: Float32Array) => Array.from(value),
  isEmbedderReady: () => true,
}));
vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  loadVectorExtension: vi.fn(async () => true),
  createVectorIndex: vi.fn(),
}));

describe('Web semantic query encoding', () => {
  beforeEach(() => {
    vi.resetModules();
    localEmbed.mockClear();
    vi.stubEnv('GITNEXUS_EMBEDDING_URL', '');
    vi.stubEnv('GITNEXUS_EMBEDDING_MODEL', '');
    vi.stubEnv('GITNEXUS_EMBEDDING_DIMS', '2');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('encodes Voyage retrieval as query, not document', async () => {
    vi.stubEnv('GITNEXUS_EMBEDDING_URL', 'https://api.voyageai.com/v1');
    vi.stubEnv('GITNEXUS_EMBEDDING_MODEL', 'voyage-code-3');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ embedding: [0.1, 0.2] }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { semanticSearch } = await import('../../src/core/embeddings/embedding-pipeline.js');
    const execute = vi.fn(async () => []);
    await semanticSearch(execute, 'find login');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(payload).toMatchObject({
      input: ['find login'],
      model: 'voyage-code-3',
      input_type: 'query',
    });
    expect(localEmbed).not.toHaveBeenCalled();
    expect(execute.mock.calls[0][0]).toContain('FLOAT[2]');
  });

  it('preserves local embedText and avoids HTTP when not configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { semanticSearch } = await import('../../src/core/embeddings/embedding-pipeline.js');
    const execute = vi.fn(async () => []);
    await semanticSearch(execute, 'find login');
    expect(localEmbed).toHaveBeenCalledWith('find login');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execute.mock.calls[0][0]).toContain('FLOAT[2]');
  });
});
