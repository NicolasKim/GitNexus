import { describe, it, expect, vi } from 'vitest';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/repo-manager.js')>()),
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
}));
const seed: string[] = [];
const addFunction = (id: string, name: string, content: string) =>
  seed.push(
    `CREATE (n:Function {id:'${id}',name:'${name}',filePath:'src/${id}.ts',startLine:1,endLine:4,isExported:true,content:'${content}',description:''})`,
  );
const addProcess = (id: string, count: number) =>
  seed.push(
    `CREATE (p:Process {id:'${id}',label:'${id}',heuristicLabel:'${id}',processType:'intra_community',stepCount:${count},communities:[],entryPointId:'',terminalId:''})`,
  );
const step = (node: string, process: string, index: number) =>
  seed.push(
    `MATCH (n:Function {id:'${node}'}),(p:Process {id:'${process}'}) CREATE (n)-[:CodeRelation {type:'STEP_IN_PROCESS',confidence:1.0,reason:'fixture',step:${index}}]->(p)`,
  );
const member = (node: string, community: string) =>
  seed.push(
    `MATCH (n:Function {id:'${node}'}),(c:Community {id:'${community}'}) CREATE (n)-[:CodeRelation {type:'MEMBER_OF',confidence:1.0,reason:'fixture',step:0}]->(c)`,
  );
seed.push(
  "CREATE (c:Community {id:'low',label:'low',heuristicLabel:'low',cohesion:0.0,symbolCount:4})",
);
seed.push(
  "CREATE (c:Community {id:'high',label:'high',heuristicLabel:'high',cohesion:1.0,symbolCount:13})",
);
addFunction('strong', 'quasarField', 'quasar field');
addProcess('short-relevant', 1);
step('strong', 'short-relevant', 7);
member('strong', 'low');
addProcess('long-weak', 12);
for (let i = 0; i < 12; i++) {
  const id = `weak${i}`;
  addFunction(id, `utility${i}`, 'quasar ' + Array(30).fill('irrelevant').join(' '));
  step(id, 'long-weak', i);
  member(id, 'high');
}
// Identical top three members mean identical relevance. A fourth, weaker node
// contributes only cohesion: it must break a tie without inflating relevance.
addProcess('a-low-cohesion', 3);
addProcess('z-high-cohesion', 4);
for (const [i, suffix] of ['a', 'b', 'c', 'd'].entries()) {
  const id = `tie_${suffix}`;
  addFunction(id, `handle${suffix.toUpperCase()}`, 'tieprobe');
  step(id, 'z-high-cohesion', [9, 1, 6, 2][i]);
  if (i < 3) step(id, 'a-low-cohesion', [9, 1, 6][i]);
  member(id, i === 3 ? 'high' : 'low');
}
let backend: LocalBackend;
withTestLbugDB(
  'query-ranking-processes',
  () => {
    describe('v2 public query ranking with real processes and communities', () => {
      it('puts a short relevant flow above twelve weak matches despite maximum weak-flow cohesion', async () => {
        vi.stubEnv('GITNEXUS_SEARCH_RANKING', 'v2');
        try {
          const result = await backend.callTool('query', { query: 'quasar field' });
          expect(result.error).toBeUndefined();
          expect(result.processes.map((p: any) => p.id)).toEqual(['short-relevant', 'long-weak']);
          expect(result.processes[0].priority).toBeGreaterThan(result.processes[1].priority);
          expect(result.process_symbols.find((s: any) => s.id === 'strong')).toMatchObject({
            process_id: 'short-relevant',
            step_index: 7,
          });
        } finally {
          vi.unstubAllEnvs();
        }
      });
      it('uses cohesion only to break equal top-three relevance and preserves execution step indexes', async () => {
        vi.stubEnv('GITNEXUS_SEARCH_RANKING', 'v2');
        try {
          const result = await backend.callTool('query', { query: 'tieprobe' });
          expect(result.error).toBeUndefined();
          expect(result.processes.map((p: any) => p.id)).toEqual([
            'z-high-cohesion',
            'a-low-cohesion',
          ]);
          expect(result.processes[0].priority).toBe(result.processes[1].priority);
          expect(result.process_symbols.map((s: any) => [s.id, s.step_index])).toEqual([
            ['tie_a', 9],
            ['tie_b', 1],
            ['tie_c', 6],
            ['tie_d', 2],
          ]);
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
          name: 'process-test',
          path: '/test/process',
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: 'now',
          lastCommit: 'fixture',
          stats: {},
        },
      ]);
      backend = new LocalBackend();
      await backend.init();
    },
  },
);
