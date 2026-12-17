import { describe, it, expect, vi } from 'vitest';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/repo-manager.js')>()),
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
}));
const seed = Array.from(
  { length: 5 },
  (_, i) =>
    `CREATE (n:Function {id:'Function:f${i}',name:'symbol${i}',filePath:'src/same.ts',startLine:${i + 1},endLine:${i + 1},isExported:true,content:'quasar',description:'quasar'})`,
);
seed.push(
  "CREATE (n:Function {id:'Function:needle',name:'needle',filePath:'src/needle.ts',startLine:1,endLine:1,isExported:true,content:'other',description:''})",
);
seed.push(
  "CREATE (n:Function {id:'Function:needle#2',name:'needle',filePath:'src/needle.ts',startLine:5,endLine:6,isExported:true,content:'other',description:''})",
);
seed.push(
  "CREATE (n:Function {id:'Function:billing',name:'invoice',filePath:'src/billing.ts',startLine:1,endLine:2,isExported:true,content:'quasar',description:''})",
);
let backend: LocalBackend;
withTestLbugDB(
  'query-ranking-v2',
  () => {
    describe('public opt-in query with real FTS', () => {
      it('retains more than three symbols from one file before file aggregation', async () => {
        vi.stubEnv('GITNEXUS_SEARCH_RANKING', 'v2');
        try {
          const result = await backend.callTool('query', { query: 'quasar' });
          expect(result.error).toBeUndefined();
          expect(result.definitions.filter((s: any) => s.filePath === 'src/same.ts')).toHaveLength(
            5,
          );
        } finally {
          vi.unstubAllEnvs();
        }
      });
      it('resolves an exact definition and preserves source positions', async () => {
        vi.stubEnv('GITNEXUS_SEARCH_RANKING', 'v2');
        try {
          const result = await backend.callTool('query', { query: 'needle' });
          expect(result.definitions[0]).toMatchObject({
            id: 'Function:needle',
            name: 'needle',
            filePath: 'src/needle.ts',
            startLine: 1,
          });
        } finally {
          vi.unstubAllEnvs();
        }
      });
      it('retains same-name overload candidates with distinct node IDs', async () => {
        vi.stubEnv('GITNEXUS_SEARCH_RANKING', 'v2');
        try {
          const result = await backend.callTool('query', { query: 'needle' });
          expect(result.definitions.map((s: any) => s.id)).toEqual([
            'Function:needle',
            'Function:needle#2',
          ]);
        } finally {
          vi.unstubAllEnvs();
        }
      });
      it('uses task context to rerank actual keyword candidates', async () => {
        vi.stubEnv('GITNEXUS_SEARCH_RANKING', 'v2');
        try {
          const result = await backend.callTool('query', {
            query: 'quasar',
            task_context: 'billing',
          });
          expect(result.definitions[0].id).toBe('Function:billing');
        } finally {
          vi.unstubAllEnvs();
        }
      });
      it('keeps legacy file top-three behavior by default', async () => {
        vi.stubEnv('GITNEXUS_SEARCH_RANKING', 'legacy');
        try {
          const result = await backend.callTool('query', { query: 'quasar' });
          expect(result.definitions.filter((s: any) => s.filePath === 'src/same.ts')).toHaveLength(
            3,
          );
        } finally {
          vi.unstubAllEnvs();
        }
      });
    });
  },
  {
    seed,
    ftsIndexes: [
      { table: 'Function', indexName: 'function_fts', columns: ['name', 'content', 'description'] },
    ],
    poolAdapter: true,
    afterSetup: async (handle) => {
      vi.mocked(listRegisteredRepos).mockResolvedValue([
        {
          name: 'v2-test',
          path: '/test/v2',
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: 'now',
          lastCommit: 'test',
          stats: {},
        },
      ]);
      backend = new LocalBackend();
      await backend.init();
    },
  },
);
