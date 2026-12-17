import { executeParameterized } from '../lbug/pool-adapter.js';
import { normalizeFtsText } from '../lbug/csv-generator.js';
import { FTS_INDEXES } from './fts-schema.js';
import { getPoolFtsIndexes } from './fts-capabilities.js';
import {
  applyCjkSegmentationIfEnabled,
  MAX_CJK_SEGMENTATION_QUERY_LENGTH,
} from './cjk-segmentation.js';
import { candidateTie, type QueryCandidate } from './query-ranking.js';

/** Raw node candidates before any file top-three aggregation. MCP pool only. */
export async function searchSymbolFTS(
  query: string,
  limit: number,
  repoId: string,
): Promise<{ results: QueryCandidate[]; ftsUsed: boolean }> {
  const text = normalizeFtsText(
    query.length <= MAX_CJK_SEGMENTATION_QUERY_LENGTH
      ? applyCjkSegmentationIfEnabled(query)
      : query,
  );
  const indexes = await getPoolFtsIndexes(repoId);
  const candidates = new Map<string, QueryCandidate>();
  let succeeded = false;
  for (const { table, indexName } of FTS_INDEXES) {
    if (indexes && !indexes.has(indexName)) continue;
    try {
      // Names originate only from FTS_INDEXES; user text remains bound.
      const rows = await executeParameterized(
        repoId,
        `CALL QUERY_FTS_INDEX('${table}', '${indexName}', $query, conjunctive := false) RETURN node, score ORDER BY score DESC LIMIT ${limit}`,
        { query: text },
      );
      succeeded = true;
      for (const row of rows) {
        const node = row.node ?? row[0];
        const nodeId = node?.nodeId || node?.id;
        const score = Number(row.score ?? row[1]);
        if (!nodeId || !Number.isFinite(score)) continue;
        const item: QueryCandidate = {
          nodeId,
          name: node.name,
          type: table,
          filePath: node.filePath ?? '',
          startLine: node.startLine,
          endLine: node.endLine,
          score,
          source: 'bm25',
        };
        const previous = candidates.get(nodeId);
        if (!previous || score > Number(previous.score)) candidates.set(nodeId, item);
      }
    } catch {
      /* Match legacy per-index availability semantics. */
    }
  }
  return {
    results: [...candidates.values()]
      .sort((a, b) => Number(b.score) - Number(a.score) || candidateTie(a, b))
      .slice(0, limit),
    ftsUsed: succeeded,
  };
}
