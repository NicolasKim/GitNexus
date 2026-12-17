import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  close: undefined as ((repo: string) => void) | undefined,
}));
vi.mock('../../src/core/lbug/pool-adapter.js', () => ({
  executeParameterized: mocks.execute,
  addPoolCloseListener: (listener: (repo: string) => void) => {
    mocks.close = listener;
    return () => {};
  },
}));
import { getPoolFtsIndexes } from '../../src/core/search/fts-capabilities.js';
import { searchFTSFromLbug } from '../../src/core/search/bm25-index.js';
beforeEach(() => {
  mocks.execute.mockReset();
});
describe('FTS pool capability catalog', () => {
  it('queries only existing FTS indexes and preserves empty-match availability', async () => {
    mocks.execute.mockImplementation(async (_repo, cypher) =>
      cypher.includes('SHOW_INDEXES') ? [{ index_name: 'file_fts' }] : [],
    );
    expect(await searchFTSFromLbug('missing', 10, 'wiring')).toEqual({
      results: [],
      ftsAvailable: true,
    });
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    expect(mocks.execute.mock.calls[1][1]).toContain("QUERY_FTS_INDEX('File'");
    await searchFTSFromLbug('missing', 10, 'wiring');
    expect(mocks.execute).toHaveBeenCalledTimes(3);
  });

  it('coalesces catalog reads and invalidates on pool close', async () => {
    mocks.execute.mockResolvedValue([{ index_name: 'file_fts' }]);
    const [a, b] = await Promise.all([getPoolFtsIndexes('a'), getPoolFtsIndexes('a')]);
    expect(a).toEqual(new Set(['file_fts']));
    expect(b).toBe(a);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    mocks.close?.('a');
    mocks.execute.mockResolvedValue([{ index_name: 'function_fts' }]);
    expect(await getPoolFtsIndexes('a')).toEqual(new Set(['function_fts']));
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });
  it('does not share catalogs across database paths', async () => {
    mocks.execute.mockImplementation(async (repo) => [{ index_name: repo }]);
    expect(await getPoolFtsIndexes('branch1')).toEqual(new Set(['branch1']));
    expect(await getPoolFtsIndexes('branch2')).toEqual(new Set(['branch2']));
  });
  it('retries after failure or unknown catalog shape, and handles empty catalogs', async () => {
    mocks.execute
      .mockRejectedValueOnce(new Error('unsupported catalog'))
      .mockResolvedValueOnce([{ unknown: 'shape' }])
      .mockResolvedValueOnce([]);
    expect(await getPoolFtsIndexes('failed')).toBeNull();
    expect(await getPoolFtsIndexes('failed')).toBeNull();
    expect(await getPoolFtsIndexes('failed')).toEqual(new Set());
    expect(mocks.execute).toHaveBeenCalledTimes(3);
  });
  it('discards catalogs when a pool closes while discovery is running', async () => {
    let resolve!: (rows: any[]) => void;
    mocks.execute.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const pending = getPoolFtsIndexes('closing');
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledTimes(1));
    mocks.close?.('closing');
    resolve([{ index_name: 'stale' }]);
    expect(await pending).toBeNull();
    mocks.execute.mockResolvedValue([{ index_name: 'fresh' }]);
    expect(await getPoolFtsIndexes('closing')).toEqual(new Set(['fresh']));
  });
});
