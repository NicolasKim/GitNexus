# Query search evaluation

Build first (`npm run build`), then run from `gitnexus/`:

```sh
node bench/query-search/measure.mjs --validate
node bench/query-search/measure.mjs --repo GitNexus --split dev --out /tmp/query-baseline.json
node bench/query-search/measure.mjs --repo GitNexus --split dev --out /tmp/query-candidate.json --baseline /tmp/query-baseline.json
```

The default run is explicitly **keyword-only**, disabling semanticSearch in this benchmark instance. It never pays for remote embeddings or downloads a local model. The benchmark does not open `.env` files, generate document embeddings, rebuild an index or change the registry. Use a fixed matching code/index snapshot; bootstrap and database cold-start time are part of the first sample, not comparable to later warm samples. These samples are a starter report, not a repeated P95 production performance gate.

Vector replay: `--replay-vectors /path/recording.json` intercepts embedding HTTP responses. Configure the same HTTP model/dimensions as the recorded index in the process environment. Missing recordings fail the semantic request, so inspect warnings; do not count degraded results as full hybrid evaluation. Recording requires the explicit `--allow-remote-embeddings --save-vectors /path/recording.json` flags, uses existing process configuration, and incurs API usage. Replay captures query vectors only: matching document vectors must already exist. It does not create a Voyage index. The locally available index has zero vectors; neither replay nor that local index proves Voyage production quality. Recordings contain query vectors and input text; keep them local and out of Git.

`queries.json` contains 120 fixed starter annotations, six categories of 20. Source paths and symbols have been checked; process membership was queried from the fixed `ec1e347a0` graph using `STEP_IN_PROCESS`. Each positive target is annotated only on its applicable symbol surface. Fifteen query rows also carry verified process IDs and labels in their annotation evidence. The ambiguity category now uses actual same-name definitions across different source files; alternative paths are recorded. Negative cases contain unsupported domains, nonexistent exact identifiers, and two invalid inputs; validation errors are scored separately from no-answer false positives. These remain starter relevance judgments, not an independently reviewed production benchmark. Pin the supplied index snapshot when using graph IDs. All rephrasings/translations of a target family stay on the same dev/test side.

Sampling defaults to `--warmup 0 --reps 1`, which is only a starter run. For a fixed-machine performance comparison use e.g. `--warmup 5 --reps 20`. The first executed query is reported separately under `cold`; warmup rows are recorded but excluded from warm statistics, and subsequent measured samples appear under the warm summary. Every sample has a query/iteration compound ID for matching comparisons. Different sample schedules are rejected by their record identities. Cold here means first query in a new backend process, not a flushed OS disk cache.

Metrics keep definitions, process symbols, and processes separate; unannotated surfaces are null, errors are counted independently. No-answer rows measure returned-result false positives. Comparing different corpus hashes or splits is rejected. Keep baseline/candidate runtime and index versions identical; the report does not infer an index's embedding provider from vector dimensions.

To compare a preserved older backend, pass `--backend-module /absolute/path/to/backend.js`. Only an older backend whose private semantic helper returns arrays needs `--legacy-semantic-array`; the default stub uses the current disabled-result object. Both remain explicitly keyword-only. Keep the preserved backend and its original FTS helper together, and record how they were produced; copying only the backend while using a changed FTS helper is not an original baseline. These switches are benchmark plumbing, not MCP API options.

## Recorded keyword comparison

`baseline-comparison.json` records the fixed-machine legacy keyword comparison: 60 dev queries, 5 warmup rounds and 20 measured rounds (1,200 warm samples per run). P50 decreased from 46.66 to 37.66 ms (19.3%); P95 decreased from 204.45 to 64.14 ms (68.6%). Hit@5 was unchanged; definitions MRR changed by about -0.003. Native traversal ties in the original backend were nondeterministic, so this does not establish exact ranking equivalence. No Voyage vectors or production network latency were measured. The JSON separates stale registry-handle metadata in the raw reports from the subsequently checked on-disk index generation; neither is silently substituted for the other.

New reports fingerprint the on-disk metadata next to the resolved database, retain registry metadata separately as `registrySnapshot`, and fail if the index generation changes during sampling. Older raw reports that fingerprinted only the registry are not interchangeable with these reports.

Preserved `.baseline.js` modules used for the recorded A/B run were temporary test artifacts, not package contents. They are archived outside `dist` and must not be shipped. `--backend-module` remains available for an explicitly prepared comparison backend; archived module files retain their original relative imports and must be restored to a compatible isolated build layout before reuse.

## Final engineering validation (2026-11-27)

See `validation-summary.json` for exact results and denominators. Build, typecheck, whitespace and query-set checks passed. The original complete suite was **not green** (14 failed files, 77 failed tests, 7 errors); restricted port/registry cases passed targeted escalated reruns, the remaining hook case passed in isolation, and the callTool fixture compatibility failures were corrected without relaxing assertions. This is not equivalent to rerunning the whole suite green.

The frozen keyword-only holdout uses 60 requests per mode; the first cold request is separate, leaving 59 warm records. Definitions Hit@5 decreased from 27/35 to 26/35, while MRR increased from 0.5343 to 0.6714. Process and process-symbol metrics improved on 14 annotated cases, with zero execution errors or no-answer false positives. No tuning followed the holdout. `legacy` remains the default: real Voyage hybrid quality, remote latency and RSS gates remain unverified. Do not treat keyword development results as permission to enable v2.
