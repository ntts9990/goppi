# Development verification records

Goppi's development checks write a private result file and output log per run in
`qa-evidence/verification-runs/<run_id>/`. The directory is Git-ignored. This
history is for engineering verification; it is **not** an agent-performance
observation, an authenticated source attestation, or an approval. The existing
full/acceptance receipt remains the authority for exact-checkout reuse.

`pnpm run quality:quick`, `quality:full`, and `quality:acceptance` record their
result automatically. For a focused check, wrap the existing command:

```sh
node scripts/record-verification.mjs focused -- pnpm exec vitest run tests/application/run-query.test.ts
```

The wrapper forwards output to the terminal and writes `output.log` with private
permissions. `result.json` records the label, command, start/end time, duration,
exit status, Git commit, source/toolchain/dependency digests, and log hash. A nonzero check
retains its failed record; a command the wrapper refuses before it starts, as below, leaves
none. If source or environment changes while it runs, the
record says `verification_changed` and the wrapper exits nonzero. `running` left by a
hard kill is **incomplete**, never a pass. `test_counts: null` means that the
runner did not provide structured counts; it does not mean zero tests. Gate
details remain in the log.

`quality:quick`, `quality:full` and `quality:acceptance` are the gates' own labels, and a
`quality:` label on a `scripts/quality.mjs` command must name its gate. The wrapper reads the
runner's arguments, past any node flags, with the runner's own parser. List-only gate
commands (`--list`, `--ci-stages`) run without a record. The wrapper refuses, without a
record, arguments the runner rejects, a gate other than the label's, a gate label on a
command that does not run `scripts/quality.mjs`, and `--ci-stage`: one CI stage is not a
gate, so run `node scripts/quality.mjs acceptance --ci-stage=<stage>` directly or under a
focused label. These checks read the command line; a record is still no attestation that
the gate ran.

The same wrapper can time a bounded review command using a label such as
`review:local`; process completion does not validate the review's conclusions.

The [JSON Schema](schemas/development-verification-result.v1.schema.json) is a
flat import contract. A future SQLite store needs one table, keyed by `run_id`:

```sql
CREATE TABLE development_verification_runs (
  run_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  command_json TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  exit_code INTEGER,
  signal TEXT,
  git_head TEXT,
  source_start_digest TEXT,
  source_end_digest TEXT,
  toolchain_digest TEXT,
  dependencies_digest TEXT,
  test_passed INTEGER,
  test_failed INTEGER,
  test_skipped INTEGER,
  log_sha256 TEXT,
  log_bytes INTEGER,
  log_path TEXT
);
```

Keep the JSON and log as original local artifacts if importing into SQLite.
Neither a digest nor a stored command proves that the asserted tests actually
ran; interpret the record together with the log and the existing gate receipt.
Do not put credentials in command arguments or commit the private logs.
