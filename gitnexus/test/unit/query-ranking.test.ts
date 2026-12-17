import { describe, it, expect } from 'vitest';
import {
  rankQueryCandidates,
  processRelevance,
  queryTokens,
} from '../../src/core/search/query-ranking.js';
const node = (nodeId: string, name: string, filePath = 'src/main.ts') => ({
  nodeId,
  name,
  filePath,
});
describe('opt-in symbol ranking', () => {
  it('splits identifier boundaries without claiming index subword recall', () => {
    expect(queryTokens('XMLHttpRequest snake_case')).toEqual([
      'xml',
      'http',
      'request',
      'snake',
      'case',
    ]);
  });
  it('keeps exact overloaded definitions above file mentions', () => {
    const a = node('Method:a', 'login'),
      b = node('Method:b', 'login', 'src/b.ts');
    const ranked = rankQueryCandidates(
      [node('File:a', 'misc')],
      [node('File:b', 'misc')],
      [a, b],
      'login',
      '',
      5,
    );
    expect(ranked.slice(0, 2).map(([, x]) => x.data.nodeId)).toEqual(['Method:b', 'Method:a']);
  });
  it('uses context only as a bounded rerank, with deterministic ties', () => {
    const rows = [node('b', 'check', 'src/billing.ts'), node('a', 'check', 'src/accounts.ts')];
    const both = [...rows].reverse();
    expect(rankQueryCandidates(rows, both, [], 'check', 'billing', 5)[0][1].data.nodeId).toBe('b');
  });
  it('does not boost long flows by summing unrelated matches', () => {
    expect(processRelevance([0.1, ...Array(100).fill(0.01)])).toBeCloseTo(0.088);
    expect(processRelevance([0.1, 0.1, 0.1, 0.1])).toBeCloseTo(0.1);
  });
});
