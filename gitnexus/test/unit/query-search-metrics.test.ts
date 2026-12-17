import { describe, expect, it } from 'vitest';
import {
  percentile,
  scoreRanking,
  scoreResponse,
  summarize,
  compareRuns,
} from '../../bench/query-search/metrics.mjs';
describe('query benchmark metric math', () => {
  it('scores first relevant rank, not repeated hits', () => {
    expect(
      scoreRanking(
        [{ name: 'wrong' }, { name: 'target' }, { name: 'target' }],
        [{ name: 'target' }],
      ),
    ).toEqual({ hitAt5: 1, mrrAt10: 0.5, falsePositive: null });
    expect(
      scoreRanking(
        Array.from({ length: 11 }, (_, i) => ({ name: String(i) })),
        [{ name: '10' }],
      ).mrrAt10,
    ).toBe(0);
  });
  it('does not give missing targets or empty results artificial credit', () => {
    expect(scoreRanking([], [{ name: 'x' }]).hitAt5).toBe(0);
    expect(scoreRanking([], [])).toEqual({ hitAt5: null, mrrAt10: null, falsePositive: 0 });
    expect(scoreRanking([{ name: 'anything' }], []).falsePositive).toBe(1);
  });
  it('keeps ranking surfaces and unannotated surfaces independent', () => {
    const result = scoreResponse(
      { definitions: [{ name: 'x', filePath: 'a' }], process_symbols: [{ name: 'x' }] },
      { targets: { definitions: [{ name: 'x', filePath: 'b' }] } },
    );
    expect(result.definitions.hitAt5).toBe(0);
    expect(result.process_symbols).toBeNull();
  });
  it('uses nearest-rank percentile without mutating samples', () => {
    const samples = [40, 10, 30, 20];
    expect(percentile(samples, 0.5)).toBe(20);
    expect(percentile(samples, 0.95)).toBe(40);
    expect(samples).toEqual([40, 10, 30, 20]);
    expect(percentile([], 0.5)).toBeNull();
    expect(() => percentile([NaN], 0.5)).toThrow();
  });
  it('excludes execution errors from success metrics and counts them separately', () => {
    const result = summarize([
      { elapsedMs: 10, scores: { error: 'unavailable' } },
      { elapsedMs: 20, scores: { definitions: { hitAt5: 0, mrrAt10: 0, falsePositive: null } } },
    ]);
    expect(result.errors).toBe(1);
    expect(result.surfaces.definitions.hitAt5).toEqual({ value: 0, queries: 1 });
  });
  it('scores invalid input as validation, not search false positives', () => {
    expect(
      scoreResponse({ error: 'required' }, { expected: 'validation_error', targets: {} }),
    ).toEqual({ validationPassed: true });
    expect(scoreResponse({}, { expected: 'validation_error', targets: {} })).toEqual({
      validationPassed: false,
    });
  });
  it('rejects comparisons of different corpus identities', () => {
    expect(() =>
      compareRuns(
        { corpusSha256: 'a', split: 'test', records: [] },
        { corpusSha256: 'b', split: 'test', records: [] },
      ),
    ).toThrow();
  });
});
