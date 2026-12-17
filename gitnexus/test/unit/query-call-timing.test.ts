import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const clock = vi.hoisted(() => ({ ms: 0 }));
vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/repo-manager.js')>();
  return {
    ...actual,
    loadMeta: vi.fn(async () => {
      clock.ms += 200;
      return null;
    }),
  };
});

import { LocalBackend } from '../../src/mcp/local/local-backend.js';

function makeBackend() {
  const backend = new LocalBackend();
  const repo = { lbugPath: '/tmp/query-timing/lbug' };
  const internal = backend as any;
  internal.resolveRepo = vi.fn(async () => {
    clock.ms += 50;
    return repo;
  });
  internal.ensureInitialized = vi.fn(async () => {
    clock.ms += 100;
  });
  internal.bm25Search = vi.fn(async () => {
    clock.ms += 10;
    return { results: [], ftsUsed: true };
  });
  internal.semanticSearch = vi.fn(async () => {
    clock.ms += 5;
    return { results: [], status: 'disabled' };
  });
  return { backend, repo, internal };
}

describe('query complete call timing', () => {
  beforeEach(() => {
    clock.ms = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock.ms);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(['query', 'search'])(
    '%s includes resolution, initialization and final diagnostics',
    async (method) => {
      const { backend } = makeBackend();
      const result = await backend.callTool(method, { search_query: 'authentication' });

      expect(result.timing).toMatchObject({
        repo_resolve: 50,
        initialization: 100,
        diagnostics: 200,
        wall: 15,
        total: 365,
      });
      expect(result.processes).toEqual([]);
      expect(result.definitions).toEqual([]);
      expect(result.warning).toBeUndefined();
    },
  );

  it('keeps direct query calls usable without dispatcher timing', async () => {
    const { internal, repo } = makeBackend();
    const result = await internal.query(repo, { query: 'authentication' });
    expect(result.timing.total).toBe(315);
    expect(result.timing.wall).toBe(15);
    expect(result.timing).not.toHaveProperty('repo_resolve');
  });

  it('does not inject timing into validation errors', async () => {
    const { backend, internal } = makeBackend();
    const result = await backend.callTool('query', { search_query: ' ' });
    expect(result.error).toContain('required');
    expect(result).not.toHaveProperty('timing');
    expect(internal.ensureInitialized).not.toHaveBeenCalled();
  });

  it('does not alter other tools or group response contracts', async () => {
    const { backend, internal } = makeBackend();
    const contextResult = { symbol: { name: 'authentication' } };
    internal.context = vi.fn().mockResolvedValue(contextResult);
    expect(await backend.callTool('context', {})).toBe(contextResult);
    const groupResult = { group: 'services', results: [], per_repo: [] };
    internal.callToolAtGroupRepo = vi.fn().mockResolvedValue(groupResult);
    expect(await backend.callTool('query', { repo: '@services', search_query: 'auth' })).toBe(
      groupResult,
    );
    expect(groupResult).not.toHaveProperty('timing');
  });
});
