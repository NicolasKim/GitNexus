import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scoreResponse, summarize, compareRuns } from './metrics.mjs';
const args = process.argv.slice(2);
const option = (key, fallback) => {
  const i = args.indexOf(key);
  return i < 0 ? fallback : args[i + 1];
};
if (args.includes('--help')) {
  console.log(
    'node bench/query-search/measure.mjs --validate | --repo NAME [--split dev|test|all] [--out FILE] [--baseline FILE] [--backend-module FILE] [--legacy-semantic-array] [--warmup N] [--reps N] [--replay-vectors FILE] [--allow-remote-embeddings --save-vectors FILE]',
  );
  process.exit(0);
}
const corpusPath = new URL('./queries.json', import.meta.url);
const corpusText = await fs.readFile(corpusPath, 'utf8');
const corpus = JSON.parse(corpusText);
const categories = ['symbol', 'english', 'chinese', 'path', 'ambiguity', 'negative'];
const ids = new Set(),
  familySplits = new Map();
const root = fileURLToPath(new URL('../../../', import.meta.url));
for (const q of corpus.queries) {
  if (
    ids.has(q.id) ||
    !categories.includes(q.category) ||
    !['dev', 'test'].includes(q.split) ||
    (!q.query.trim() && q.expected !== 'validation_error')
  )
    throw new Error(`Invalid query ${q.id}`);
  ids.add(q.id);
  if (familySplits.has(q.family) && familySplits.get(q.family) !== q.split)
    throw new Error(`Family leaked: ${q.family}`);
  familySplits.set(q.family, q.split);
  for (const targets of Object.values(q.targets))
    for (const t of targets) {
      if (t.filePath) {
        if (!/^[\w./-]+$/.test(t.filePath) || t.filePath.includes('..'))
          throw new Error('Unsafe source target');
        const source = await fs.readFile(root + t.filePath, 'utf8');
        if (t.name && !source.includes(t.name)) throw new Error(`Missing source target ${t.name}`);
      }
    }
}
const counts = Object.fromEntries(
  categories.map((c) => [c, corpus.queries.filter((q) => q.category === c).length]),
);
if (corpus.queries.length !== 120 || Object.values(counts).some((n) => n !== 20))
  throw new Error('Expected 120 queries, 20 per category');
if (args.includes('--validate')) {
  console.log(JSON.stringify({ valid: true, counts, annotationStatus: corpus.annotationStatus }));
  process.exit(0);
}
const split = option('--split', 'test');
if (!['dev', 'test', 'all'].includes(split)) throw new Error('Invalid split');
const repo = option('--repo');
if (!repo) throw new Error('--repo is required');
const allowRemote = args.includes('--allow-remote-embeddings');
const replay = option('--replay-vectors');
if (
  (replay || allowRemote) &&
  (!process.env.GITNEXUS_EMBEDDING_URL || !process.env.GITNEXUS_EMBEDDING_MODEL)
)
  throw new Error('Replay/live embedding requires HTTP URL and model configuration');
const reps = Number(option('--reps', '1')),
  warmup = Number(option('--warmup', '0'));
if (!Number.isInteger(reps) || reps < 1 || !Number.isInteger(warmup) || warmup < 0)
  throw new Error('reps must be positive and warmup nonnegative integers');
const recordings = replay
  ? JSON.parse(await fs.readFile(replay, 'utf8'))
  : { formatVersion: 1, entries: {} };
if (recordings.formatVersion !== 1 || !recordings.entries)
  throw new Error('Invalid vector recording');
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).endsWith('/embeddings'))
    throw new Error('Benchmark blocks non-embedding network requests');
  const body = JSON.parse(init.body);
  const key = JSON.stringify({
    endpoint: String(url),
    model: body.model,
    input: body.input,
    inputType: body.input_type ?? null,
    dimensions: body.output_dimension ?? body.dimensions ?? null,
  });
  if (recordings.entries[key])
    return new Response(JSON.stringify(recordings.entries[key]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  if (!allowRemote)
    throw new Error(
      'Remote embeddings disabled: supply recordings or explicit --allow-remote-embeddings',
    );
  const response = await originalFetch(url, init);
  if (response.ok) recordings.entries[key] = await response.clone().json();
  return response;
};
const backendModule = option('--backend-module');
const { LocalBackend } = await import(
  backendModule
    ? pathToFileURL(backendModule).href
    : new URL('../../dist/mcp/local/local-backend.js', import.meta.url).href
);
const backend = new LocalBackend();
const records = [];
let index, registrySnapshot;
const { loadMeta } = await import('../../dist/storage/repo-manager.js');
const readIndexSnapshot = async (lbugPath) => {
  const meta = await loadMeta(path.dirname(lbugPath));
  if (!meta?.indexedAt || !meta?.lastCommit) throw new Error('Cannot fingerprint on-disk index');
  if (meta.incrementalInProgress) throw new Error('Index rebuild is in progress');
  return { indexedAt: meta.indexedAt, lastCommit: meta.lastCommit, stats: meta.stats };
};
try {
  await backend.init();
  const handle = await backend.resolveRepo(repo);
  registrySnapshot = {
    indexedAt: handle.indexedAt,
    lastCommit: handle.lastCommit,
    stats: handle.stats,
  };
  index = await readIndexSnapshot(handle.lbugPath);
  // Keyword-only is explicit: do not silently attempt local model downloads.
  if (!replay && !allowRemote)
    backend.semanticSearch = async () =>
      args.includes('--legacy-semantic-array') ? [] : { results: [], status: 'disabled' };
  let callIndex = 0;
  const selected = corpus.queries.filter((q) => split === 'all' || q.split === split);
  for (let iteration = -warmup; iteration < reps; iteration++)
    for (const q of selected) {
      const start = performance.now();
      let response;
      try {
        response = await backend.callTool('query', { repo, search_query: q.query, ...q.params });
      } catch (error) {
        response = { error: error instanceof Error ? error.message : String(error) };
      }
      records.push({
        id: `${q.id}@${iteration}`,
        queryId: q.id,
        iteration,
        temperature: callIndex++ === 0 ? 'cold' : iteration < 0 ? 'warmup' : 'warm',
        category: q.category,
        elapsedMs: performance.now() - start,
        timing: response.timing,
        warning: response.warning,
        partial: response.partial,
        scores: scoreResponse(response, q),
        response,
      });
    }
  const afterIndex = await readIndexSnapshot(handle.lbugPath);
  if (JSON.stringify(index) !== JSON.stringify(afterIndex))
    throw new Error('On-disk index generation changed during sampling');
} finally {
  await backend.dispose();
  globalThis.fetch = originalFetch;
}
const report = {
  formatVersion: 1,
  corpusSha256: createHash('sha256').update(corpusText).digest('hex'),
  split,
  index,
  registrySnapshot,
  sampling: { reps, warmup },
  mode: replay ? 'recorded-voyage-vectors' : allowRemote ? 'live-embeddings' : 'keyword-only',
  runtime: { node: process.version, platform: process.platform, arch: process.arch },
  summary: summarize(records.filter((r) => r.temperature === 'warm')),
  cold: records.filter((r) => r.temperature === 'cold'),
  records,
};
const baseline = option('--baseline');
if (baseline)
  report.comparison = compareRuns(JSON.parse(await fs.readFile(baseline, 'utf8')), report);
const out = option('--out');
if (out) await fs.writeFile(out, JSON.stringify(report, null, 2) + '\n');
const save = option('--save-vectors');
if (save) await fs.writeFile(save, JSON.stringify(recordings, null, 2) + '\n');
console.log(JSON.stringify(report.summary, null, 2));
