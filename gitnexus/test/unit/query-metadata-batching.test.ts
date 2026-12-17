import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ fts: vi.fn(), query: vi.fn(), parameters: vi.fn() }));
vi.mock('../../src/core/search/bm25-index.js', () => ({ searchFTSFromLbug: mocks.fts }));
vi.mock('../../src/core/lbug/pool-adapter.js', async (original) => ({
  ...(await original<typeof import('../../src/core/lbug/pool-adapter.js')>()),
  executeQuery: (...args: any[]) =>
    String(args[1]).includes('RETURN e.embedding AS embedding LIMIT 1')
      ? Promise.resolve([{ embedding: new Float32Array([1, 0]) }])
      : mocks.query(...args),
  executeParameterized: mocks.parameters,
}));
vi.mock('../../src/mcp/core/embedder.js', () => ({
  embedQuery: async () => [1, 0],
  getEmbeddingDims: () => 2,
}));
vi.mock('../../src/core/platform/capabilities.js', async (original) => ({
  ...(await original<typeof import('../../src/core/platform/capabilities.js')>()),
  isVectorExtensionSupportedByPlatform: () => true,
}));
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
const repo = { lbugPath: '/tmp/batching/lbug' };
const ids = Array.from({ length: 250 }, (_, i) => `Function:f${i.toString().padStart(3, '0')}`);
const metadata = (id: string) => ({
  id,
  name: id,
  filePath: `${id}.ts`,
  type: 'Function',
  startLine: 1,
  endLine: 2,
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.parameters.mockImplementation(async (_repo, _cypher, params) =>
    params.nodeIds.map(metadata).reverse(),
  );
});
describe('search metadata batches', () => {
  it('does not let UID spelling promote Const/File ahead of a function', async () => {
    const nodeIds = ['Const:score', 'File:search.ts', 'Function:mergeWithRRF'];
    mocks.fts.mockResolvedValue({
      ftsAvailable: true,
      results: [{ filePath: 'search.ts', score: 9, nodeIds }],
    });
    mocks.parameters.mockResolvedValue([
      metadata(nodeIds[2]),
      metadata(nodeIds[1]),
      metadata(nodeIds[0]),
    ]);
    const result = await (new LocalBackend() as any).bm25Search(repo, 'search', 10);
    expect(result.results.map((r: any) => r.nodeId)).toEqual([nodeIds[2], nodeIds[1], nodeIds[0]]);
  });

  it('reads 250 BM25 nodes in 100/100/50 and preserves file scores/order', async () => {
    mocks.fts.mockResolvedValue({
      ftsAvailable: true,
      results: ids.map((id, i) => ({ filePath: `${id}.ts`, score: 250 - i, nodeIds: [id] })),
    });
    const result = await (new LocalBackend() as any).bm25Search(repo, 'search', 250);
    expect(mocks.parameters.mock.calls.map((c) => c[2].nodeIds.length)).toEqual([100, 100, 50]);
    expect(result.results.map((r: any) => r.nodeId)).toEqual(ids);
    expect(result.results.map((r: any) => r.bm25Score)).toEqual(ids.map((_, i) => 250 - i));
  });
  it('retains bounded legacy path fallback and file-level failure results', async () => {
    mocks.fts.mockResolvedValue({
      ftsAvailable: true,
      results: [
        { filePath: 'legacy.ts', score: 1 },
        { filePath: 'failed.ts', score: 2, nodeIds: ['Function:bad'] },
      ],
    });
    mocks.parameters.mockRejectedValue(new Error('database busy'));
    const result = await (new LocalBackend() as any).bm25Search(repo, 'search', 10);
    expect(result.results.map((r: any) => r.filePath)).toEqual(['legacy.ts', 'failed.ts']);
    const fallback = mocks.parameters.mock.calls.find((c) => c[2].filePath);
    expect(fallback?.[1]).toContain('LIMIT 3');
    expect(fallback?.[1]).toContain("NOT n.id STARTS WITH 'BasicBlock:'");
    expect(mocks.parameters).toHaveBeenCalledTimes(2);
  });
  it('preserves native metadata traversal within a file and de-duplicates requests', async () => {
    mocks.fts.mockResolvedValue({
      ftsAvailable: true,
      results: [{ filePath: 'same.ts', score: 9, nodeIds: [ids[1], ids[0], ids[1]] }],
    });
    const result = await (new LocalBackend() as any).bm25Search(repo, 'search', 10);
    expect(mocks.parameters.mock.calls[0][2].nodeIds).toHaveLength(2);
    expect(result.results.map((r: any) => r.nodeId)).toEqual(ids.slice(0, 2));
  });
  it('reads 250 semantic nodes in 100/100/50 preserving vector chunk order', async () => {
    mocks.query.mockImplementation(async (_repo, cypher) =>
      cypher.includes('COUNT(*)')
        ? [{ cnt: 250 }]
        : ids.map((id, i) => ({
            nodeId: id,
            chunkIndex: 0,
            startLine: i + 1,
            endLine: i + 2,
            distance: 0.1,
          })),
    );
    const { results: result } = await (new LocalBackend() as any).semanticSearch(
      repo,
      'search',
      250,
    );
    expect(mocks.parameters.mock.calls.map((c) => c[2].nodeIds.length)).toEqual([100, 100, 50]);
    expect(result.map((r: any) => r.nodeId)).toEqual(ids);
    expect(result.map((r: any) => r.startLine)).toEqual(ids.map((_, i) => i + 1));
  });
  it('rejects unknown vector labels and retains unaffected batches after failure', async () => {
    mocks.query.mockImplementation(async (_repo, cypher) =>
      cypher.includes('COUNT(*)')
        ? [{ cnt: 251 }]
        : [...ids, 'Invalid:injection'].map((id) => ({
            nodeId: id,
            startLine: 1,
            endLine: 2,
            distance: 0.1,
          })),
    );
    mocks.parameters.mockRejectedValueOnce(new Error('timeout'));
    const { results: result } = await (new LocalBackend() as any).semanticSearch(
      repo,
      'search',
      251,
    );
    expect(result.map((r: any) => r.nodeId)).toEqual(ids.slice(100));
    expect(mocks.parameters).toHaveBeenCalledTimes(3);
  });
});
