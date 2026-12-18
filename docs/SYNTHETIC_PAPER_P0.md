# Synthetic P0 exchange

This example contains new synthetic data. It does not use customer files or a model call.
The two `connection` cases check the case and evidence ID path.
Seven cases exercise direct evidence, multiple links, a broken link, a distractor, a permission boundary, Korean wording, and a changed policy.
One more case has an observed response but no evaluation label.

Run the exporter with Node 26.14.0 and the locked pnpm version:

```sh
fnm exec --using=26.14.0 pnpm exec tsx scripts/export-synthetic-paper-p0.ts --out-dir qa-evidence/synthetic-paper-p0
```

Use an empty output directory. The exporter refuses a nonempty directory.
Read `exchange/manifest.json` after the command succeeds.
The exporter writes `exchange/cases.jsonl`, `exchange/runs.jsonl`, and `holdout/expectations.jsonl`.
The `runPlan` function does not import the expectations module.
The exporter imports the expectations module at startup and calls `runPlan` before `validatePlan`.
This module boundary does not prove a separate file read order or isolate the holdout from the exporter process.
Keep the holdout file away from any candidate execution input.

Each run row identifies a case, arm, and repeat.
It retains the status, selected evidence IDs, response, reason, execution time, score status, score reason, and score.
The arms are `baseline` and `candidate`.
There are three repeats per case and arm.
The 10 cases make 60 planned rows and 30 planned pairs.
The sample contains 56 observed rows, 2 missing rows, 1 error row, and 1 row that did not run.
The two missing rows have separate `no_response` and `evidence_missing` reasons.
Six observed rows have `label_missing` as the score reason.
There are 26 observed pairs and 23 scored complete pairs.
The no response and error denominator is 2.
The evidence missing denominator is 1.
The label missing denominator is 6 rows.
The score of each unscored row is `null`.
A wrong observed answer has score `0` and score status `scored`.
The validator refuses a missing plan row and an observed row with no evidence ID.
The holdout file represents a missing label with an explicit `missing` status and `label_missing` reason.

The manifest records execution, validation, benchmark, and export time separately.
Export time excludes the final manifest write.
Five baseline batches each replay 20,000 iterations of the 10 cases and three repeats.
Each batch has 600,000 planned row operations.
One start read and one end read of `performance.now()` measure each batch.
`raw_elapsed_ms` includes script dispatch, a checksum, loop work, and the two timer reads.
The manifest retains all five raw batch times in milliseconds.
`timer_probe.raw_elapsed_ms` measures 20,000 timer reads separately.
The exporter does not subtract this probe time from any batch.
`baseline_benchmark_ms` includes the probe, five batches, and summary calculation.

Aggregate throughput is total planned row operations × 1,000 ÷ total raw batch milliseconds.
Its unit is planned row operations per second.
`p95_batch_ms` is the nearest-rank 95th percentile of the five raw batch times.
Sort the times and select index `ceil(0.95 × 5) - 1`.
Its unit is milliseconds per 600,000-row batch.
It is not an individual row latency percentile.
Very small individual times can approach timer resolution.
The earlier row p95 near 0.000042 ms was at that scale and cannot support a row-tail claim.
The batch values measure local scripted replay and its loop cost.
They do not measure model speed, product throughput, user success, or a service target.
