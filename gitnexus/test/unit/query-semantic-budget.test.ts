import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  parameters: vi.fn(),
  embed: vi.fn(),
  dimension: vi.fn(),
}));
vi.mock('../../src/core/lbug/pool-adapter.js', async (original) => ({
  ...(await original<typeof import('../../src/core/lbug/pool-adapter.js')>()),
  executeQuery: (...args: any[]) =>
    String(args[1]).includes('RETURN e.embedding AS embedding LIMIT 1')
      ? mocks.dimension(...args)
      : mocks.query(...args),
  executeParameterized: mocks.parameters,
}));
vi.mock('../../src/mcp/core/embedder.js', () => ({
  embedQuery: mocks.embed,
  getEmbeddingDims: () => 2,
}));
vi.mock('../../src/core/platform/capabilities.js', async (original) => ({
  ...(await original<typeof import('../../src/core/platform/capabilities.js')>()),
  isVectorExtensionSupportedByPlatform: () => true,
}));
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
const repo = { lbugPath: '/tmp/semantic-budget/lbug' };
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubEnv('GITNEXUS_QUERY_SEMANTIC_TIMEOUT_MS', '3000');
  mocks.embed.mockResolvedValue([1, 0]);
  mocks.dimension.mockResolvedValue([{ embedding: [1, 0] }]);
  mocks.parameters.mockResolvedValue([]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
const run = () => (new LocalBackend() as any).semanticSearch(repo, 'auth', 10);
describe('semantic branch budget and states', () => {
  it('rejects index dimension mismatch before paying for query encoding', async () => {
    mocks.query.mockResolvedValueOnce([{ cnt: 1 }]);
    mocks.dimension.mockResolvedValueOnce([{ embedding: [1, 0, 0] }]);
    const result = await run();
    expect(result).toMatchObject({ status: 'error', results: [] });
    expect(result.warning).toContain('Embedding dimension mismatch');
    expect(mocks.embed).not.toHaveBeenCalled();
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.parameters).not.toHaveBeenCalled();
  });
  it('rejects query vector dimensions or invalid numeric values without ANN or metadata', async () => {
    for (const vector of [
      [1, 0, 0],
      [NaN, 0],
    ]) {
      mocks.query.mockResolvedValueOnce([{ cnt: 1 }]);
      mocks.embed.mockResolvedValueOnce(vector);
      const result = await run();
      expect(result.status).toBe('error');
      expect(result.warning).toContain('Embedding dimension mismatch');
    }
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.parameters).not.toHaveBeenCalled();
  });
  it('rejects corrupt exact-scan vectors instead of matching truncated dimensions', async () => {
    mocks.query
      .mockResolvedValueOnce([{ cnt: 1 }])
      .mockRejectedValueOnce(new Error('index missing'))
      .mockResolvedValueOnce([{ nodeId: 'Function:f', embedding: [1, 0, 0] }]);
    const result = await run();
    expect(result.status).toBe('error');
    expect(result.warning).toContain('Embedding vector invalid');
    expect(mocks.parameters).not.toHaveBeenCalled();
  });
  it('reports timeout when synchronous exact scoring crosses the monotonic deadline', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    let reads = 0;
    const vector = [1, 0];
    Object.defineProperty(vector, 0, {
      get() {
        if (++reads > 1) now = 4000;
        return 1;
      },
    });
    mocks.query
      .mockResolvedValueOnce([{ cnt: 1 }])
      .mockRejectedValueOnce(new Error('index missing'))
      .mockResolvedValueOnce([{ nodeId: 'Function:f', embedding: vector }]);
    expect(await run()).toMatchObject({ status: 'timeout', results: [] });
    expect(mocks.parameters).not.toHaveBeenCalled();
  });

  it('times out a suspended count and launches no later work after cleanup', async () => {
    let release!: (rows: any[]) => void;
    mocks.query.mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    const pending = run();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toMatchObject({ status: 'timeout', results: [] });
    release([{ cnt: 2 }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.embed).not.toHaveBeenCalled();
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });
  it('times out ANN and never starts fallback after the native operation settles', async () => {
    let release!: (rows: any[]) => void;
    mocks.query.mockResolvedValueOnce([{ cnt: 2 }]).mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    const pending = run();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toMatchObject({ status: 'timeout' });
    expect(mocks.embed.mock.calls[0][1].signal.aborted).toBe(true);
    release([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.parameters).not.toHaveBeenCalled();
  });
  it('treats successful ANN with no match as no_match, without exact scanning', async () => {
    mocks.query.mockResolvedValueOnce([{ cnt: 2 }]).mockResolvedValueOnce([]);
    expect(await run()).toMatchObject({ status: 'no_match', results: [] });
    expect(mocks.query).toHaveBeenCalledTimes(2);
  });
  it('allows bounded exact scan only after ANN failure', async () => {
    mocks.query
      .mockResolvedValueOnce([{ cnt: 2 }])
      .mockRejectedValueOnce(new Error('index missing'))
      .mockResolvedValueOnce([]);
    expect(await run()).toMatchObject({ status: 'no_match' });
    expect(mocks.query).toHaveBeenCalledTimes(3);
    expect(mocks.query.mock.calls[2][1]).toContain('e.embedding AS embedding');
  });
  it('distinguishes disabled vectors and invalid budget', async () => {
    mocks.query.mockResolvedValueOnce([{ cnt: 0 }]);
    expect(await run()).toMatchObject({ status: 'disabled' });
    expect(mocks.embed).not.toHaveBeenCalled();
    vi.stubEnv('GITNEXUS_QUERY_SEMANTIC_TIMEOUT_MS', 'bad');
    expect(await run()).toMatchObject({ status: 'error' });
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });
  it('merges a semantic failure into partial warnings, and marks both-channel failure', async () => {
    const backend = new LocalBackend() as any;
    backend.ensureInitialized = vi.fn();
    backend.semanticSearch = vi
      .fn()
      .mockResolvedValue({ results: [], status: 'timeout', warning: 'semantic timeout' });
    backend.bm25Search = vi.fn().mockResolvedValue({ results: [], ftsUsed: false });
    const result = await backend.query(repo, { search_query: 'auth' });
    expect(result.partial).toBe(true);
    expect(result.warning).toContain('semantic timeout');
    expect(result.warning).toContain('FTS indexes missing');
    expect(result.error).toContain('Search unavailable');
  });
});
