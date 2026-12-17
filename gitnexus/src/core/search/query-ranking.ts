/** Opt-in symbol ranking; never changes the legacy file-search contract. */
export interface QueryCandidate {
  nodeId?: string;
  name?: string;
  type?: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  score?: number;
  [key: string]: unknown;
}
export function queryTokens(text: string): string[] {
  return [
    ...new Set(
      text
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean),
    ),
  ];
}
function coverage(query: string[], text: string): number {
  const tokens = new Set(queryTokens(text));
  return query.length ? query.filter((t) => tokens.has(t)).length / query.length : 0;
}
export function candidateTie(a: QueryCandidate, b: QueryCandidate): number {
  return (
    a.filePath.localeCompare(b.filePath) ||
    (a.startLine ?? 0) - (b.startLine ?? 0) ||
    (a.nodeId ?? '').localeCompare(b.nodeId ?? '')
  );
}
export function rankQueryCandidates(
  keyword: QueryCandidate[],
  semantic: QueryCandidate[],
  exact: QueryCandidate[],
  query: string,
  context: string,
  limit: number,
) {
  const map = new Map<string, { score: number; data: QueryCandidate }>();
  for (const list of [keyword, semantic]) {
    const seen = new Set<string>();
    list.forEach((data, index) => {
      const key = data.nodeId || data.filePath;
      if (seen.has(key)) return;
      seen.add(key);
      const prior = map.get(key);
      if (prior) prior.score += 1 / (60 + index + 1);
      else map.set(key, { score: 1 / (60 + index + 1), data });
    });
  }
  for (const data of exact) {
    const key = data.nodeId || data.filePath;
    if (!map.has(key)) map.set(key, { score: 1 / 61, data });
  }
  const terms = queryTokens(query),
    contextual = queryTokens(context);
  const exactIds = new Set(exact.map((s) => s.nodeId || s.filePath));
  for (const [key, item] of map) {
    item.score *=
      1 +
      0.25 * coverage(terms, item.data.name ?? '') +
      0.1 * coverage(terms, item.data.filePath) +
      0.1 * coverage(contextual, `${item.data.name ?? ''} ${item.data.filePath}`);
    // Reserve a strictly higher tier for resolved exact identifiers.
    if (exactIds.has(key)) item.score += 1;
  }
  return [...map.entries()]
    .sort((a, b) => b[1].score - a[1].score || candidateTie(a[1].data, b[1].data))
    .slice(0, limit);
}
export function processRelevance(scores: number[]): number {
  const top = [...scores].sort((a, b) => b - a).slice(0, 3);
  return top.length ? 0.8 * top[0] + (0.2 * top.reduce((a, b) => a + b, 0)) / top.length : 0;
}
