/** Pure metrics; never joins independently ranked public result arrays. */
export const RANKED_SURFACES = ['processes', 'definitions', 'process_symbols'];
export function percentile(values, p) {
  if (!values.length) return null;
  if (!(p > 0 && p <= 1) || values.some((x) => !Number.isFinite(x) || x < 0))
    throw new Error('Invalid percentile input');
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
}
export function matchesTarget(row, target) {
  return Object.entries(target).every(([key, value]) => row[key] === value);
}
export function scoreRanking(rows, targets, hitK = 5, reciprocalK = 10) {
  if (!targets.length)
    return { hitAt5: null, mrrAt10: null, falsePositive: rows.length > 0 ? 1 : 0 };
  const rank = rows.findIndex((row) => targets.some((t) => matchesTarget(row, t))) + 1;
  return {
    hitAt5: rank > 0 && rank <= hitK ? 1 : 0,
    mrrAt10: rank > 0 && rank <= reciprocalK ? 1 / rank : 0,
    falsePositive: null,
  };
}
export function scoreResponse(response, query) {
  if (query.expected === 'validation_error') return { validationPassed: !!response.error };
  if (response.error) return { error: response.error };
  return Object.fromEntries(
    RANKED_SURFACES.map((surface) => {
      const targets = query.targets[surface];
      return [
        surface,
        targets === undefined ? null : scoreRanking(response[surface] ?? [], targets),
      ];
    }),
  );
}
export function summarize(records) {
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  return {
    queries: records.length,
    errors: records.filter((r) => r.scores.error).length,
    validationCases: records.filter((r) => typeof r.scores.validationPassed === 'boolean').length,
    validationFailures: records.filter((r) => r.scores.validationPassed === false).length,
    elapsedMs: {
      p50: percentile(
        records.map((r) => r.elapsedMs),
        0.5,
      ),
      p95: percentile(
        records.map((r) => r.elapsedMs),
        0.95,
      ),
    },
    surfaces: Object.fromEntries(
      RANKED_SURFACES.map((s) => [
        s,
        Object.fromEntries(
          ['hitAt5', 'mrrAt10', 'falsePositive'].map((m) => {
            const values = records
              .map((r) => r.scores[s]?.[m])
              .filter((x) => typeof x === 'number');
            return [m, { value: mean(values), queries: values.length }];
          }),
        ),
      ]),
    ),
  };
}
export function compareRuns(baseline, candidate) {
  if (baseline.mode !== candidate.mode) throw new Error('Search modes differ');
  if (JSON.stringify(baseline.index) !== JSON.stringify(candidate.index))
    throw new Error('Index snapshots differ');
  const old = new Map(baseline.records.map((r) => [r.id, r]));
  if (old.size !== candidate.records.length || candidate.records.some((r) => !old.has(r.id)))
    throw new Error('Query sets differ');
  if (baseline.corpusSha256 !== candidate.corpusSha256 || baseline.split !== candidate.split)
    throw new Error('Corpus/split mismatch');
  return candidate.records.map((r) => ({
    id: r.id,
    baseline: old.get(r.id).scores,
    candidate: r.scores,
    elapsedDeltaMs: r.elapsedMs - old.get(r.id).elapsedMs,
  }));
}
