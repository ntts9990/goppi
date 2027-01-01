# Local-first quality checks

Use Node 26.15.1 (`.nvmrc`; later 26.x and Node 24.11.0 or newer also build) and pnpm 9.15.9. Install with
`pnpm install --frozen-lockfile --ignore-scripts`. No Docker, model credentials,
web service or GitHub runner is needed for the normal gates. The runner fails early
if execution uses an unsupported Node major. For an existing fnm installation, use
`fnm use` before Git operations, or `fnm exec --using=26.15.1 pnpm run quality:quick`
for a one-off check. The pre-push hook inherits your shell PATH.

Standard quality gates now save each run, including failures, under the ignored
`qa-evidence/verification-runs/` directory. Wrap focused manual checks with
`node scripts/record-verification.mjs focused -- <command>`. The
[record contract](TEST_RESULT_RECORDS.md) defines the private JSON/log files and
their future SQLite mapping. These development records do not replace exact-tree
full/acceptance receipts or product evaluation evidence.

| Command | When | Coverage |
| --- | --- | --- |
| Prose/link review | Documentation wording, comments, formatting with no behavioral change | Review changed text, links and examples; no product test suite |
| Selected test files plus relevant lint/type/build checks | A bounded behavior fix or local refactor with identified callers | Changed behavior, adjacent consumers and failure paths; use existing Vitest or Node test commands |
| `pnpm run quality:quick` | Push hook; automatic pull request check; optional fast development check | Formatting/lint, types; in `architecture:check` the target-module kind matrix and frozen file edges, every semantic boundary rule, the external packages that `src` imports (each must be in `dependencies`), and the static shrinking ledgers and owner rules over source and test text; in `quality:test` the quality runner regression tests, the host temporary root owner, the agent surface ledger, the packages that an install of Goppi adds (each at an exact version and with no AI provider SDK among them) and the links in the documents of the npm package; in `test:exchange-contract` the [formats that goppi and eosa exchange](EXCHANGE_CONTRACT.md); no other product test coverage |
| `pnpm run quality:full` | Completed changes with broad or uncertain propagation across shared contracts or dependencies; automatic pull request check in the public repository | Product tests, build and packed package checks, once after the related edits settle |
| `pnpm run quality:acceptance` | Broad runtime/installation integration changes and release candidates | Full plus native acceptance and installed integration checks |

The manual acceptance stages include an installed paired statistics exchange.
It builds the exact checkout with `scripts/pack-release.mjs`, runs the synthetic native example, exports v2,
and checks the optional common result without changing the seven exchange files.
It does not install Eosa or establish a cross-repository pass by itself.
Another manual acceptance stage builds Eosa from a pinned commit.
It checks the exact wheel hashes and compares the two installed CLIs.
Both stages keep the exchange files unchanged and human review required.
[Manual runs](#manual-full-acceptance-and-docker-runs-on-github) names the tools that the cross stage needs.
The stage fails if setup, the pinned Eosa source, or wheel checks fail.
If a Linux wheel hash differs from the macOS reference, record the Linux
wheel hash and investigate its contents before adding a platform-specific pin.
Do not treat a hash mismatch as a passing cross check.

`architecture:check` compares its walk of `src` and `tests` with Git's file list, so it needs a
Git work tree: measure a copy made with `git worktree add` or `git clone --shared`, not a copied
directory, where it fails with `tree_walk_incomplete` withheld.

## Select the smallest sufficient verification scope

Before editing, identify the changed behavior, its semantic owner, direct callers,
and important failure paths. Select existing tests that exercise those paths and
record the commands and scope in the handoff. A small line count does not make a
change low-risk; a CLI file path does not automatically make a wording fix an
installation change.

`tests/integration/` is excluded from the ordinary product Vitest stage, including
`quality:full`; `test:native` also does not select this directory. Select the affected
integration file explicitly when a change touches its execution boundary. The directory
contains native and Docker-opt-in test files, a separate host-egress pilot,
and a stress-opt-in file. For example, a native Pi
transport/recovery change can run
`pnpm exec vitest run tests/integration/native-pi-cycle-retry.test.ts --maxWorkers=1`;
a Docker source-binding change can run
`GOPPI_DOCKER_TESTS=1 pnpm exec vitest run tests/integration/local-evidence-scope-docker.test.ts --maxWorkers=1`.
The separate egress pilot needs its own firewall/image setup; setting
`GOPPI_DOCKER_TESTS=1` does not establish that precondition. Do not describe a full or
acceptance pass as covering these files unless the selected integration commands also ran.
`pnpm run test:docker` builds the package and then runs the whole directory with the Docker
flag, locally and in the manual Docker CI job. `native-pi-launcher.test.ts` reads the built
`dist/index.mjs`, so run `pnpm run build` before selecting that file on its own.
The evaluator attack suite's task cases (`task-world-evaluator-attack.test.ts`) also need
`GOPPI_EVALUATOR_ATTACK_TESTS=1`, which `pnpm run test:evaluator-attack:docker` sets. Each case
calibrates a task, which runs each control as an exercise and a judge, and runs one fixture
attempt; 20 cases took 33 minutes on the development host. That alone would bring an integration
shard within two minutes of its 35-minute limit, so `test:docker` skips it. Run it when a change
touches task acceptance, and update `TASK_CASES_LAST_RUN` in the suite's ledger
(`tests/evaluator-attack/suite-v1.ts`) with the commit, time, host and result of the run.

- Prose-only changes need review of the changed links/examples, not quick/full by default.
- A local calculation, error label or bounded module refactor normally needs its
  regression tests, direct-consumer tests and applicable lint/type checks.
- A change to CLI parsing or adapter wiring adds the affected entry-point smoke test.
  It does not automatically require every installed scenario.
- Shared serialization/digests, authentication/spending boundaries, filesystem or
  process lifecycle, dependency/build changes, and broad refactors require an
  explicit impact assessment. Use full when propagation is broad or uncertain;
  use acceptance when installation or multiple runtime entry points are affected.
- Release candidates retain the complete acceptance and exact-tarball requirements
  in [Releasing](RELEASING.md).

Batch related edits and run a justified full/acceptance gate once at the checkpoint.
A commit, push, handoff, changed receipt, or request to continue is not by itself a
reason to launch a full suite. During iteration rerun the failing/affected checks.
Do not add tests that only restate prose or implementation layout.

For example, this quality-policy/hook change is verified by the quality runner/hook
Node tests and lint/type checks; unrelated agent execution scenarios add no evidence
about its behavior. Test selection is a reviewed engineering decision, not an
implemented automatic impact classifier. Record limited coverage honestly. A narrow
follow-up does not turn an earlier full run into an exact-current-tree full pass.

The general Vitest suite uses two workers on every host. This changes scheduling,
not test coverage. Native and Docker lanes keep their explicit single-worker
limits. A four-worker rule on a high-capacity Mac shortened one clean run, but
later full runs timed out in different filesystem/process-heavy tests while the same tests
passed alone. A complete retry cost far more than the measured single-run saving.
Keep the bounded two-worker policy until comparable full-run timing and timeout
evidence supports changing it; do not run competing suites on a busy machine.

The general suite uses a finite 30-second default per-test deadline. The first
5-second default timed out different Git, cancellation, and sandboxed verifier tests
across otherwise passing full runs on a shared host; each failed file passed in
isolation. The next 10-second default timed out tests on a GitHub-hosted runner with
2 vCPUs that take about 2 seconds on a fast workstation. Tests with a reviewed longer operation keep their explicit deadlines.
This avoids repeating a full suite for ordinary scheduling delay; it is not a
substitute for investigating a reproducible slow or hung test.

Each Vitest run has its own temporary directory, and `TMPDIR` names it for the tests
(`tests/support/native-temporary-root.ts`). A run fails with `TEST_TEMPORARY_FILES_LEFT` and the
names when its tests leave something there, also when every test passed. Then it removes that one
directory. A run also fails when it cannot read or remove that directory. It does not count or remove
what other programs write at the same time. It does not count these names, or what a test leaves in
them: `tsx-*`, `node-compile-cache`, `jiti`, and `goppi-<user ID>-executables`. It does not see a
test that writes to a fixed `/tmp` or changes `TMPDIR` to another place, a child process that writes
after the check, the Node tests of `quality:test`, or the installed checks in `tests/e2e`. A run that
stops early, for example after Ctrl-C, SIGTERM, or SIGKILL, has no check, and its `g-*` directory
stays. `scripts/test-storage-linux.mjs` uses the directory of the caller and has no such check.

Acceptance also installs the packed package in a fresh project and checks repository-scoped Codex
skill setup, one-case assessment authoring, private review material, declaration review, execution,
exact replay, and read-only show without model credentials. The same installed check reads and
exports/verifies/compares historical v1 assessment fixtures. This runs locally and in explicitly
selected manual acceptance jobs. Automatic pull request and main-push checks run the quick gate in
the development repository and the quick and full gates in the public repository. The development
repository also runs the quick gate on every push to an `integration/**` branch.

`package.json#prepack` builds the package only. It does not run a quality gate, retain the generated
tarball or establish its provenance. A release candidate requires the separate manual process in
[Release process](RELEASING.md), including acceptance of the checkout and checks against the exact
retained tarball.

The full gate also packs the same checkout five times with `scripts/pack-release.mjs`, the
release's pack, and requires identical tarball SHA-256s. Every packaged test installs a tarball
from that script (or the one named by `GOPPI_ACCEPTANCE_TARBALL`), never a `pnpm pack` tarball.
`tsconfig.json` currently enables [TypeScript 6's `stableTypeOrdering`](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-6-0.html#the---stabletypeordering-flag) so inferred declaration
members have stable output order. This is a transitional compiler option: when changing the
declaration generator or compiler, keep the repeat-pack check and remove the option only after
the replacement produces identical package bytes. Quick checks do not run the
repeat-pack gate; full checks do (automatic in the public repository, manual in the development
repository).

Append `--list` to inspect the actual ordered commands. Gates stop on the first
failure and time out individual commands. They run sequentially, reusing existing
test worker limits. The local full prefix runs static checks and the build first,
then twelve sequential product-file shards with a 27-minute limit each, merges their
blob reports, and applies the once-only coverage check before the packed-package
checks. A shard, merge, coverage, or later-stage failure leaves no full receipt.
Full verification can take several minutes as the suite grows.
Use targeted tests while editing. Run a full gate only when the impact assessment
above requires one, after the related changes are ready.

The direct `test:vitest:timed` command writes local file timings to
`qa-evidence/vitest-timing/product-files.json`. It records relative test paths,
states, and timing diagnostics without test titles or failure details. The file is
ignored by Git and written with private permissions. `test_span_ms` excludes
collection, environment setup, preparation, and setup modules. File spans overlap
across parallel workers, so their sum is not the gate's wall time.

The sharded full and acceptance gates do not currently produce that timing file.
Vitest 4.1.11 constructs a reporter loaded by CLI path with an options object, while
the existing timing reporter accepts an output-path string; loading it during blob
merge therefore fails. The gate clears the old timing file before its shards, so a
previous direct run cannot be mistaken for current full-gate evidence. The merged
JSON and twelve blobs remain private diagnostics under
`qa-evidence/local-vitest-shards/`. Preparation refuses symbolic-link ancestors and
clears only these dedicated reports. Recheck reporter compatibility when upgrading
Vitest instead of treating a missing or stale timing report as a gate result.

A successful `quality:full` or `quality:acceptance` writes an atomic, mode-0600
receipt inside the current worktree's Git directory. The receipt covers the exact
tracked and nonignored untracked source entries, including raw paths, file types,
modes, contents and symlink targets. It also covers the full-gate definition,
Node/pnpm/Git and platform details, installed pnpm metadata, and selected
behavior-affecting environment values. The runner compares these values before and after the
gate and refuses to write a receipt if they changed. A failed or interrupted gate
removes any earlier receipt. `quality:quick` never creates or satisfies one.
An already missing tracked path is not a source entry: committing its deletion
without changing the physical working tree leaves the receipt reusable. Deleting
or adding a source entry during the gate still invalidates the run.

Full/acceptance receipts remain exact-tree records for explicit acceptance reuse.
The push hook runs quick checks, regardless of whether an older full receipt exists;
it does not promote a receipt mismatch into an automatic full run. Required product
verification is selected and recorded by the author and reviewer. Receipts are local
convenience records, not signed attestations, and are isolated between worktrees.
Ordinary manual full/acceptance commands still run every stage.

If a full gate has already passed on the exact unchanged checkout, explicitly run
`pnpm run quality:acceptance --reuse-full` to verify the full receipt and execute
every acceptance-only stage. A missing or mismatched receipt falls back to the
complete acceptance gate. The verified full snapshot is also the acceptance
start snapshot; the final snapshot must match it before an acceptance receipt is
written. This option does not save time when acceptance is known to be required
up front: run ordinary acceptance directly. The ordered preview stage rebuilds
the package before later installed checks; ignored `dist/` bytes are not covered
by the receipt. Do not run two gates concurrently in one worktree.

When an operator interrupts a gate, an ordinary `Ctrl-C` exits 130 and `SIGTERM`
exits 143 after the runner signals its owned stage. If an owned-stage cleanup signal
fails, the runner reports the stage, cleanup phase and original cause, sets exit 1,
and never reports a pass. It may remain running when an owned child cannot terminate;
inspect any unresolved owned process before rerunning the gate. This reporting does
not establish that every descendant was terminated.

For parallel worktrees, record each gate's worktree and terminal session identifier.
Interrupt only the owned terminal session. If a remaining process must be signaled by
PID, first confirm its actual working directory (for example with `lsof -a -p PID -d cwd`)
and match it to the recorded worktree. A generic `ps` command-string match is not
ownership evidence and can stop another worktree's gate. Treat every interrupted gate
as incomplete and rerun it on the final unchanged checkout.

Before a full or acceptance gate, stop other writers to that worktree and record
the source commit plus tracked diff and untracked-file state. Keep source and docs
unchanged until the gate exits, then compare that state again. Any edit during the
gate invalidates it as final evidence even when stages pass; rerun after freezing
the final tree. Build output in ignored `dist/` is not a source edit.

The receipt does not fingerprint ignored files or every installed package byte.
Its start/end comparison cannot detect a source that changes from A to B and back
to A during the gate. The writer-freeze rule therefore still applies even when
the runner records a matching receipt.

On a shared host, do not run another Vitest suite alongside a full or acceptance
gate unless capacity has been measured for that workload. Concurrent suites can
push fixed-timeout filesystem tests past their limits and waste the whole gate.
If a timeout occurs under host contention, record the failure and host load,
rerun the affected tests in isolation. If the impact assessment still requires a
full pass, rerun that unchanged-tree gate alone; otherwise report the focused result
and the incomplete broader run separately.
Do not treat the focused rerun as a replacement for the failed or interrupted full gate.

Normal acceptance refuses a defined `GOPPI_ACCEPTANCE_TARBALL`,
`GOPPI_ACCEPTANCE_SCENARIOS`, or `GOPPI_ACCEPTANCE_REPEATS` before starting any
stage, including an empty value. Run it without those environment variables to
verify the current checkout with all eight native scenarios and two repeats for the
repeated holdout-receipt fixture. Direct native acceptance checks retain the
selectors for deliberate partial validation of a supplied tarball, an exact
comma-separated subset of native scenarios, and either one or two repeats. The
scenario selector is limited to 512 characters and rejects empty items, whitespace,
unknown names, and duplicates. The repeat selector accepts only the exact strings
`1` and `2`. Partial results describe only that requested scope and do not replace
the current-checkout gate. `quick`, `full`, and `--list` behavior is unchanged.

## Structure metrics at integration checkpoints

Run `pnpm run --silent architecture:metrics > metrics.json` once per integration
checkpoint; append `--markdown` for a column that a structure-metric table can record,
with the same row numbers. The command reports only: no measured value fails it, and
quick, full and CI do not run it; `architecture:check` and later ratchets enforce. It
needs the full Git history and Git 2.31 or later. In a shallow clone `git.shallow` is
true and the history values (rows 12, 16 and 17) are null: not observable, not zero.
One run takes 5–6 s and 1.4–2.0 GB of resident memory.

The JSON (`schema: goppi.architecture_metrics.v2`) keeps every field of the earlier
unnamed output and adds a flat `summary`, the sections behind it, the thresholds,
`tools.typescript` and `definitions`: every name the report looks up in the tree (the
orchestration module, the designated functions as `path#name`, the hub files and their
earlier paths, the row 18 folders, the build entries and the public entry). When one of
them no longer names the source tree, the command fails with
`ARCHITECTURE_METRICS_DEFINITION_DRIFT` and lists each definition to fix, instead of
turning its row into a silent zero. When a hub file moves, add `{ from, to, since }` to
`hub_renames` so that its history stays one series. `architecture:check`, part of quick
and full, enforces two parts of this report: the same drift, as
`architecture_metrics_definition_drift`, and a verdict for every row 22 file in the
reachability ledger `tests/architecture/source-reachability.json`.

Lists are sorted and every timestamp is a Git commit time, so two runs on one tree print
the same bytes. The files read are those that `git ls-files -co --exclude-standard`
lists under `src`, `tests`, `scripts` and `experiments`, and `git.worktree_clean` is
false when `git status` sees a change there or in `package.json`. Git output is read
NUL-separated, with rename detection and `diff.renameLimit` pinned.
`--source-root ABSOLUTE_PATH` measures another source tree: sections that need the
repository (export users, build entries, Git history) are null, and `definition_drift`
lists the definitions that tree does not satisfy, whose values are null. Token-clone
ratios, test time and effect records stay outside the command (rows 25, 26, 19 and 20).

`--friction BASE..HEAD` prints the `Friction:` trailer of the change between two
revisions, measured on that change alone:

```text
Friction: source_files_changed=6; product_modules_changed=2; hub_files_changed=0; files_read_at_least=not_measured; effect_record=not_measured
```

`source_files_changed` counts the changed files under `src`, `product_modules_changed`
their folder modules (the grouping of row 17) and `hub_files_changed` the row 16 hubs
among them; tests, documents and scripts do not count. Replace `not_measured` with the
number of files you read and the effect record when you have them. Checkpoint totals go
only in the execution-status table, never in a trailer.

| # | `summary` keys | Definition |
| ---: | --- | --- |
| 1 | `source_files`, `source_lines` | `src` TypeScript files and their newline characters |
| 2 | `unmapped_files` | Files the placement table does not assign |
| 3 | `target_runtime_sccs` | Target-module SCCs over runtime imports, dynamic included |
| 4 | `cross_module_runtime_edges`, `cross_module_dynamic_edges` | Runtime import statements between target modules; the dynamic ones |
| 5 | `kind_violations`, `stale_frozen_edges` | The `architecture:check` kind result |
| 6 | `frozen_edges` | Matched frozen store entries; `frozen_edges_by_kind` splits them |
| 7 | `feature_to_feature_edges` | Import statements of any form between feature modules |
| 8 | `orchestration_to_feature_edges` | Import statements of any form from `application/orchestration` into features |
| 9 | `capability_exposed_files`, `capability_files` | Capability files another module imports in any form; all capability files (`module_exposure` lists every module) |
| 10 | `folder_scc_modules`, `feature_to_feature_runtime_imports` | The earlier folder-grouping diagnostics |
| 11 | `large_files`, `large_file_lines` | Files of 800 lines or more; their lines |
| 12 | `hotspot_files` | Large files changed by 10 or more non-merge commits over the whole history (`git log --follow`, root commits excluded, no time window) |
| 13 | `long_functions`, `complex_functions` | Function bodies, each measured alone, spanning 200 lines or more from the first to the closing token; McCabe complexity 50 or more: one plus `if`, `?:`, `&&`, `\|\|`, `??`, `&&=`, `\|\|=`, `??=`, non-default `case`, `catch` and loops; optional chaining and default values do not count |
| 14 | `designated_function_lines`, `designated_function_complexity` | Sums over the six designated functions, each named by `path#name` such as `cli/task.ts#runTaskCli` |
| 15 | `process_kill_sites`, `goppi_path_files` | `process.kill(...)` calls; files whose string or template literals contain `.goppi/` (comments excluded) |
| 16 | `hub_commit_source_files`, `hub_commits`, `other_commit_source_files`, `other_commits` | Changed `src` files summed over the non-merge commits with and without one of the five command hubs, and those commit counts; the `*_mean` keys are the rounded quotients |
| 17 | `change_window_changes`, `modules_per_change_median`, `modules_per_change_p90`, `changes_with_3_or_more_modules` | The newest 25 first-parent changes to `src`, counted in folder modules; quantiles take the observed value at or below the linear position |
| 18 | `runtime_lines`, `live_execution_lines` | Lines under `src/runtime/` and `src/application/live-execution/` |
| 21 | `type_inclusive_target_sccs` | Target-module SCCs once type-only imports and import types count |
| 22 | `unreachable_files`, `unreachable_lines` | `src` files that no import of any form reaches from the `package.json` build entries |
| 23 | `unused_exports`, `dead_exports`, `test_only_exports`, `test_only_public_sdk_exports` | Original `src` exports in one TypeScript program over `src`, `tests`, `scripts` and `experiments`: imported by none of the first three and not public, experiment-only or loaded by path; of those, unused in their own file too; imported only by tests; of those, exported from the public entry |
| 24 | `multi_version_schema_families`, `older_schema_versions`, `older_schema_versions_written` | `goppi.<family>.v<N>` string literals in `src`, constants followed through the checker: families with two or more versions, their older versions, and those a function still writes |

Rows 16 and 17 and the `Friction:` keys pin Git's default rename detection: a move is
one changed file, in the folder modules of both of its paths. A file that a child
process starts by path is not an import and stays unreachable.

## Linux validation inside a container

When using a local container to validate the Linux checkout, start it with `docker run --init`
and run the gates as an unprivileged user. Record the init setting, Node/pnpm versions and exact
source tree before the heavy gate. Native parent-loss tests need ordinary OS child reaping:
a container whose PID 1 is only a shell or `runuser` can leave exited descendants as zombies,
which keeps process-existence and cleanup checks pending. Check this setup rather than weakening
cleanup assertions or increasing timeouts to hide the missing reaper. This is a developer
validation setup; Docker remains optional for normal native product use.

## Optional Codespaces x64 alternative

For a separate interactive Linux x64 validation session, use the
[Codespaces guide](CODESPACES_X64_VALIDATION.md). It checks the actual architecture,
records source and resource evidence, and reuses these same gates. Preparing or
following setup instructions is not a passing platform result.

## Agent and Git integration

`AGENTS.md` requires `.agents/skills/goppi-preflight/SKILL.md` for this repository.
The skill selects the appropriate depth and requires fresh evidence before reporting
completion. Install the additional Git hook once per clone:

```sh
sh scripts/install-quality-hook.sh
```

The installer preserves existing hook configurations by refusing to overwrite them.
`git push` runs the quick gate and aborts on a nonzero result. It does not certify
that affected product tests, full verification, or acceptance passed. The author
and reviewer must record the verification required by the change's impact. Git hooks can be bypassed and do
not protect changes made directly on GitHub. They validate the current working
tree, so keep it aligned with the commit you intend to push; this is not a
cryptographic attestation of the outgoing commits. A fresh clone needs its own
hook installation. Never use `--no-verify` to conceal a failing gate.

The hook removes Git's hook-only helper prefix from `PATH` and clears Git's
repository-local environment before starting the gate. This keeps the manual
gate's tool search path and prevents nested Git fixtures from operating on the
pushing repository by mistake.

Record command, exit code, test counts and skipped checks in the PR evidence section.
Add affected installed checks when entry-point behavior changes; use complete
acceptance for broad runtime integration or release checkpoints. Docker adapter
changes require relevant explicit Docker tests and the pinned runtime
setup already documented in `LOCAL_DOCKER_EVALUATION.md`.

## Optional installed AI client check

After building, run `pnpm run test:e2e:agent-clients` on a machine with Codex and
Claude Code installed. This checks local MCP connection and tool discovery using
temporary client settings, without starting a model turn. It is intentionally
outside the default gates because contributor machines and GitHub runners need
not install these clients. Exit 2 means a required client binary is missing; it
is not a passing compatibility check. See [MCP usage](MCP.md) for the exact
verified boundary and options to record a JSON report.

## GitHub cost policy

The public repository runs the snapshot's own `ci.yml`: every pull request and push to main runs
`Quality / Linux` (the quick gate on `.nvmrc`'s Node 26 and the check of the exchange contract in eosa), `Quality / Linux / Node 24`, the full
gate as `Full / Linux / checks` plus twelve `Full / Linux / product tests (i/12)` shards, which the
`Full / Linux` job merges and passes only when every full job passed, and `Packed runtime / macOS`,
which builds the package on the pinned `macos-26` arm64 image and runs `test:e2e` and
`test:native:runtime` on Node 26, then both again on Node 24.20.0. The required checks
are `Quality / Linux`, `Full / Linux` and `Packed runtime / macOS` (maintainer decision
(2026-12-09)). The ruleset of the public repository's `main` requires them (see
[Releasing](RELEASING.md#one-time-setup)), so every merge there is checked on Linux and on
macOS. GitHub-hosted runners are free
for public repositories, while a private repository's macOS minutes count ten times its Linux
minutes ([minute multipliers](https://docs.github.com/en/billing/reference/actions-minute-multipliers)),
so macOS stays manual in the development repository. Acceptance and Docker stay manual in both.
The rest of this section describes the development repository.

Automatic PR and main-push runs have one Linux job: quick verification and the check of the
exchange contract in eosa, with one install and no Actions cache. They have no automatic OS matrix,
Docker setup or full test suite. A scheduled job is added only when a task requires it. A push
to an `integration/**` branch, such as a merge, runs the same job. A newer run of a pull request
cancels its older one. Pushes do not cancel one another, so each pushed branch head gets its own
result.
Automatic jobs have a 12-minute ceiling including setup. Manual jobs have ceilings
derived from measured run times (next section) and do not cancel one another.
The stable check name is `Quality / Linux`. The development repository's branch rules for
`main` and the current integration branch require it and `Review verdict`. `Review verdict` shows that an approval
was recorded for the commit; it does not show who recorded it.
A green quick check is deliberately weaker than a local full or acceptance pass.

The CI workflow has manual inputs for `quick`, `full` or `acceptance` on Linux, plus
optional Docker jobs. The macOS packed-runtime check is a separate manual workflow of the
development repository, `macos-runtime.yml`, which no pull request, push or CI run starts. All
expensive options are off by default. Run these for explicit cross-platform/release validation, not
every edit. Manual execution is available after the workflow reaches the default
branch. The CI workflow does not publish packages, push commits, or require write permission.
Only the public snapshot includes the [release workflow](RELEASING.md) that publishes packages.
Repository branch protection and account spending settings are not changed by these
files. This policy reduces runner usage; it does not guarantee a zero Actions bill.

The automatic remote check covers the quick gate for the pushed commit; inspect its exact run
before citing it. Local macOS verification does not establish Linux-specific behavior.

## Commands in CI steps

A check must fail whenever its command fails. CI run steps use the runner's default `bash -e` shell.
`tests/quality/ci-workflow.mjs` rejects `continue-on-error`, custom shells, shell startup variables,
constant or `always()` conditions, and commands that can hide failure.
The steps for the temporary directory of the development workflow have narrow exceptions: the link
test, byte arithmetic, the `printf` that sets `TMPDIR`, `TMP`, and `TEMP`, and `always()` on the
step `Remove job temporary directory`, which checks nothing.
It does not see a failure that an `if` or `while` condition hides, so never put a check in one.
It still rejects other pipes, `||`, `;`, `!`, `&`,
backticks, nested command substitutions, `exit`, `eval`, here-documents, inner shells, `set +`,
backslashes, and multi-line `&&`.
Put other complex logic in a tested Node script that exits non-zero on failure.
`scripts/check-vitest-shards.mjs` is one example. `tests/quality/ci-workflow.node.mjs` lists the
refused forms.

The check reads block-style YAML text without a full YAML parser: it does not resolve YAML tags,
or anchors outside a command (the public snapshot's workflow check refuses anchors). It does not
read the scripts a step runs, which are reviewed as code, and it does not judge what an expression
means: a job that runs after failed dependencies, such as `Full / Linux` under `!cancelled()`,
must check their results in a step.

## Manual full, acceptance and Docker runs on GitHub

This section uses the job names of the development workflow, where all these runs are manual. The
public `ci.yml` also runs the full gate on every pull request and push to main, under other names:
`Full / Linux / checks` runs the steps other than the product tests, `Full / Linux / product tests
(i/12)` runs one shard, and `Full / Linux` merges the shards. There `Quality / Linux` runs the
quick gate and the check of the exchange contract in eosa, never the full gate. No public job uploads
file times, so the record of file times is refreshed in the development repository.

A standard GitHub-hosted Linux runner for a private repository has 2 vCPUs and 8 GB
of RAM ([GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners),
checked 2026-11-15). There the product Vitest suite needs about an hour in one two-worker job
(its 547 files' test times sum to about 6,980 s at the Azure speed of run 45153434535), so the
manual `full` profile runs the full gate in parts instead of one `quality:full` job:

- `Quality / Linux` runs `quality:test`, then every `check` step except the product tests.
- `Product tests / Linux (i/12)` builds the package, as `check` does before its product tests,
  runs `pnpm run test:vitest --shard=i/12` and uploads a Vitest blob report and the shard's file
  times (a Vitest JSON report).
- `Product tests / Linux` merges the twelve reports with `vitest --merge-reports`, so every
  failure appears in one run, and `scripts/check-vitest-shards.mjs` fails unless the reports
  are shards 1 to N of one N and each file that `test:vitest` lists ran exactly once.

In `full`, a green `Quality / Linux` does not mean the product tests passed; the merged
`Product tests / Linux` job decides that. Vitest splits test files, not test cases, into N
shards ([Vitest 4 guide](https://v4.vitest.dev/guide/improving-performance#sharding);
vitest.dev now documents v5.1.0). Vitest 4.1.11's own `BaseSequencer` sorts the files by the SHA-1
of their path and cuts that order into contiguous ranges ([source at v4.1.11](https://github.com/vitest-dev/vitest/blob/v4.1.11/packages/vitest/src/node/sequencers/BaseSequencer.ts)),
so heavy files share a shard by chance. Since 2026-11-24 `vitest.config.ts` names this
repository's sequencer instead, through Vitest's `sequence.sequencer` option: it plans the shards
from recorded file times (see the derivation below). The once-only check can see a file that two
shards ran only because Vitest 4.1.11 merges blob reports without removing repeated files
([blob reporter at v4.1.11](https://github.com/vitest-dev/vitest/blob/v4.1.11/packages/vitest/src/node/reporters/blob.ts));
recheck that behavior and the sequencer interface when upgrading Vitest.

The local gate uses the same twelve `test:vitest --shard=i/12` selections sequentially, then
merges and checks them once. CI uses the same selections in parallel;
`tests/quality-runner.mjs` fails if either path drifts from `quality:test` plus the non-product
steps of `check`, or if a shard is missing or repeats a product file. Local `quality:full`
remains the only source of a full receipt. The macOS job also runs `test:native:runtime`, the
`tests/runtime/native-*.test.ts` files on one worker, including darwin-only cases that Linux
runners skip. Docker has three job definitions: the integration directory (`test:docker`) expands
into five Vitest file shards, the packaged evaluation (`test:e2e:docker`) expands its five default
scenarios into five manual matrix jobs, and the installed task run (`test:e2e:task-run:docker`) is
one job. Every job gets its own daemon from
`.github/actions/docker-host-setup`.

The five integration jobs run `test:docker --shard=i/5` with one Vitest worker per job and upload
the shard's file times. The sequencer assigns every selected integration file to exactly one
shard; GitHub requires every matrix job to pass, and `fail-fast: false` preserves all results when
one fails. The local `test:docker` command remains unsharded and still runs the complete
integration directory. Exact-head commit `b0c783f` reached the 35-minute limit twice without an
assertion failure, after 21 of 25 files on attempt 1 and 16 of 25 on attempt 2, which led to two
shards. Cut by path hash, those two put every file that calibrates a task into one shard, which
took 30.5 and 31.7 minutes against 17.3 and 17.8 for the other (runs 45172002941 and 45161293865;
1267.5 s of tests in the 22.5-minute shard 1 of run 45153434535). Isolated-judge calibration
(IV1) runs eleven containers where three ran before, so the directory was split three ways; in run
45219931392 those three hash-cut shards spent 948.0, 1,830.3 and 437.1 s in tests (17.3-, 31.9-
and 8.7-minute jobs). Five shards planned by recorded time replace that cut. Splitting bounds
hosted wall time without increasing that deadline or removing an integration file.

The packaged matrix selects `better`, `worse`, `unchanged`, `incomplete`, and
`holdout-receipt` exactly once through `GOPPI_ACCEPTANCE_SCENARIOS`. The local package script still
runs those five sequentially when no selector is supplied. Splitting only the manual workflow keeps
all scenario assertions while avoiding a combined wall-clock limit; it does not add an automatic
Docker job or weaken the runtime checks inside a scenario.

The manual `Docker installed task run / Node 26 / Linux` job builds the pinned Pi runtime with
`docker/pi-1.8.0/build-and-inspect.sh` and runs `pnpm run test:e2e:task-run:docker`: the packed
tarball, installed in a fresh project, creates a task, seals and calibrates its acceptance test on
the real daemon, and prepares a live policy and a grant. Then `task run` refuses before any claim,
first with no credential and then with an unusable one. No provider is contacted and no grant is
consumed. It is the only check of the installed task path through Docker on Linux; the installed
`task` commands that need no Docker are also covered by `test:e2e` in the full profile. It runs
beside the integration shards rather than inside one, so their sharding does not change it.

The installed Pi-host Docker smoke uses a bounded deterministic case subset to check the
extension, command/replay path, holdout stages, and cancellation. At a release checkpoint,
run `pnpm run test:e2e:docker:full-matrix` while other Docker suites on the host are idle. This
manual packaged Docker lane retains the 36 paired comparisons, 72 complete repeated
pairs, and 144 runner plus 144 verifier attempts asserted by
`tests/e2e/local-docker-cycle-smoke.mjs`. It is not part of the automatic CI jobs.

The manual `acceptance` profile starts the same full jobs and, beside them, one job for each
stage that local `quality:acceptance` runs after `check`. One runner cannot run the whole gate:
the product tests alone take about an hour there, so a single acceptance job always stopped
at the 30-minute limit of its `check` stage.

- `Acceptance stages / Linux` runs `node scripts/quality.mjs acceptance --ci-stages`, which
  prints those stages as a JSON list, from the local gate definition, for the job matrix.
- `Acceptance / Linux (<stage>)` builds the package, as `check` does before these stages
  locally, and runs `node scripts/quality.mjs acceptance --ci-stage=<stage>`: that one stage
  under its local stage limit, without writing or removing a receipt.
- `test:e2e:native` runs as eight such jobs, `test:e2e:native/<scenario>`, each selecting one
  native scenario, with the default two repeats for `holdout-receipt`. All eight scenarios in
  one job outlasted the stage's 10-minute limit on this runner (run 43719701623). So CI does
  not check the stage's own limit: each scenario job gets the whole 10 minutes, with its own
  packed install and sentinel process, while local `quality:acceptance` runs all eight within
  one 10-minute stage that shares one install and one sentinel. Only the local gate checks
  that limit and that sharing.

The workflow does not list the stages, so a stage added to local acceptance gets its own job.
`tests/quality-runner.mjs` fails if the workflow lists stages itself, stops starting the full
jobs for `acceptance`, or runs a stage before its build, and if the jobs no longer cover every
stage after `check` and every native scenario exactly once. It also fails on any
`continue-on-error` or constant condition in the workflow, which would let a job or step
skip or fail its check and still leave the run green, and the native smoke fails if a
selected scenario did not run. As in `full`, the merged `Product tests / Linux` job decides the
product tests; an acceptance run passes only when every job passes. Local
`pnpm run quality:acceptance` is unchanged and remains the only source of an acceptance
receipt.

Every stage but `test:native` packs the checkout and installs the tarball into a temporary
project with `npm install --ignore-scripts`, which downloads its dependencies from the public npm
registry. Goppi's package has no Pi, so `test:e2e:pi-install` and `test:e2e:pi-host` also install the
pinned Pi 1.8.0 packages, as a user does. No stage calls a model provider:
`test:e2e:pi-install` runs Pi against a loopback fixture provider behind a guard that refuses
other hosts, and `test:e2e:pi-host` fails if the Pi host reaches its provider authentication.
No stage needs Docker (the checks that mention it use a missing Docker executable), zsh, a
secret or a model credential, and the workflow keeps `permissions: contents: read` without
secrets.

`test:e2e:statistics-cross` is the one stage that needs more tools. It fetches a pinned Eosa
commit from GitHub, builds the two Eosa wheels with `uv 0.13.13`, and checks their SHA-256.
Eosa pins Python 3.12 for this build. The stage then creates a virtual environment with
`uv venv --python '>=3.12'`, because Eosa requires Python 3.12 or newer. If `uv` does not find
a suitable Python on the computer, it downloads one. The stage installs the two local wheels
into that environment and gets their dependencies from PyPI. The stage fails if `uv` is missing
or has another version.
Before that stage, the acceptance job and the release verify job set up Python 3.12, which
puts it first on `PATH`, and install `uv 0.13.13`.

The Linux jobs of `ci.yml` run on `ubuntu-26.04`, image version 20261111.196.1 in run 43687717291, not on
`ubuntu-latest`. That label moved from Ubuntu 24.04 (image 20261012.334.1 in the 2026-10-18
runs) to 26.04 between measurements, and on 26.04 the protected `/bin/echo` case of
`tests/runtime/native-executor.test.ts` fails (exit code 1) where it passed on 24.04. The
label is set in each Linux job of `.github/workflows/ci.yml`. To move to a
newer image, change those lines, dispatch `acceptance` (which includes the full jobs) and
`docker`, and recompute the numbers below from that run.

Derivation (2026-11-24). Vitest 4.1.11 runs a shard's files on the two workers
`vitest.config.ts` allows, or the one `test:docker` allows. The sequencer
(`scripts/vitest-duration-sequencer.ts`, planning in `scripts/vitest-shard-plan.mjs`) reads
`tests/vitest-file-durations.json`, each test file's time at the speed of Azure runners (image
20261116.202.1), and plans by longest processing time first: each file, heaviest first, joins the
shard with the least recorded time, each file counting its time and the 0.17 s of worker start
that file times leave out (`FILE_START_SECONDS`, so files recorded at 0 s spread over the shards),
and a shard starts its heaviest files first. A file without a
recorded time weighs the mean, and without the record every file weighs the same, so tests always
run; the shards only balance worse until the times are refreshed.

The planning target, since 2026-11-24, is that the modelled job duration stays within two thirds of
its timeout after scaling file weights by 1.6 for a slower runner. This reflects runners that took
up to 1.62 times the recorded speed in runs
45161293865 and 45172002941; under the earlier target, a largest product shard under 15 minutes
at the recorded speed, such a runner could take 24 of a shard's 27 minutes.
`tests/quality/vitest-shard-plan.node.mjs`, part of `quality:test`, checks that forecast using the
duration weights, including marked split-file estimates and the mean for a file with no entry, so
the host running the test cannot change its verdict. Its output is a planning estimate; actual
runner duration remains unmeasured. The v2 duration record marks estimated split-file weights; the reader still accepts
legacy v1 records as measured. It plans today's test files
into each job's shard count from ci.yml, takes each shard's busiest worker, and adds module import
(25 s for two product workers, 12 s for one Docker worker), 0.17 s of worker start per file and
setup, checkout through build: job time less Vitest's duration was 0.6 to 0.8 minutes for product
shards and 1.4 to 1.8 for Docker shards on Azure runners in those runs, so it adds 0.8 and 1.8.
The historical forecast below used the 2026-11-24 refresh from runs 45234630439,
45235668768 and 45244812298, then 564 product and 34 integration test files. On
2026-11-25 the inventory was 575 product and 34 integration files. The duration record then covered
563 product files, including estimated shares for the two `execution-run` split files; the following
12 product files used the mean:

- `tests/agent-surface/failure-meanings.test.ts`
- `tests/application/legacy-terminal-closure-salt-canary.test.ts`
- `tests/application/live-execution/evalset-approve-split-salt.test.ts`
- `tests/application/live-execution/evalset-draft-split-salt.test.ts`
- `tests/application/live-execution/references.test.ts`
- `tests/contracts/base64-salt.test.ts`
- `tests/evalset/split-salt-record-race.test.ts`
- `tests/evalset/split-salt-record-retry.test.ts`
- `tests/evalset/split-salt.test.ts`
- `tests/mcp/output-schema.test.ts`
- `tests/project/project-file-refusal.test.ts`
- `tests/runtime/task-world-pi-live-gateway-inspection.test.ts`

The values below are the historical forecast; recompute them for the current inventory before using
them as an exact-head forecast:

| Product shards (27-minute limit, 18 at two thirds) | 6 | 7 | 8 |
| --- | ---: | ---: | ---: |
| Planned by duration weights | 20.3 | 17.7 | 15.7 |
| Cut by path hash | 32.1 | 27.6 | 30.8 |

| Docker integration shards (35-minute limit, 23.3 at two thirds) | 3 | 4 | 5 |
| --- | ---: | ---: | ---: |
| Planned by duration weights | 32.3 | 25.0 | 20.7 |
| Cut by path hash | 40.9 | 36.0 | 27.6 |

The product planner forecast of 2026-11-25 for 575 files, including 12 mean-fallback weights, is 20.701,
18.023 and 16.013 minutes for 6, 7 and 8 shards. Seven shards miss the 18-minute target by 0.023
minutes (about 1.4 seconds); the eight shards configured then forecast at 16.013 minutes. The Docker
forecast of that day for 34 recorded integration files is 32.301, 25.026 and 20.672 minutes for 3, 4 and
5 shards; the configured five shards are 2.661 minutes under the 23.333-minute target. These are
read-only deterministic forecasts, not measured test-run durations. The historical table above stays
as evidence for its earlier inventory. The split-file estimates still need a measured run before any
forecast becomes evidence of actual runner duration. More shards cannot go below the heaviest file, which one
worker runs whole:
`tests/task-world/attempt-evaluation-acceptance-runs.test.ts`, recorded at 500.5 s, keeps a
product shard at 15.3 minutes, and `tests/integration/task-world-calibration.test.ts`, at
595.1 s, a Docker shard at 19.1.

On 2026-12-22 the product suite moved to nine shards. For the test files planned for goppi 0.0.6 (668
files, 105 of them at the mean), the forecast was 18.288 minutes for eight shards and 16.473 for nine.

The development product suite moved to eleven shards after timing 751 files in run 52310513156
at `088e001c`. The run recorded a known failure in `aa-campaign-cli.test.ts:802`.
For 160 files already on the integration branch without a ledger time, we used the Vitest JSON
file span (`endTime - startTime`), divided it by 0.3943368856, and rounded to 0.1 s as an
`estimated` value. The divisor is the median runner-to-ledger duration ratio for the 78 files with
measured times greater than 5 s on both sides. The model adds 0.17 s of worker start even
when a file's estimate rounds to zero. Existing times stay in the ledger. With these
estimates the development branch's 738 product files forecast 17.269 minutes at eleven shards
under the 1.6× model. The product target is 18 minutes and each job has a 27-minute limit.

On 2026-12-30 the product suite moved to twelve shards without changing the duration ledger. As
additional product tests landed on the development branch (769 product files, 20 of them at the
mean), the eleven-shard forecast rose to 17.756 minutes, leaving less than 15 seconds below the
18-minute target. At twelve shards the forecast is 17.269 minutes (bound by the heaviest file's
single-worker floor), the public tree's 710 product files also forecast 17.269 minutes, and
`release.yml`'s `verify` forecasts 226.8 minutes under its 300-minute limit. The product target
stays 18 minutes and each job keeps its 27-minute limit.

Refresh the record now and then, not with each change, so that pull requests seldom touch it.
Download the `product-durations-*` and `docker-durations-*` artifacts of a manual `full` run with
`docker` and run `node scripts/update-vitest-durations.mjs` on their reports, of one run or several.
It divides each report's times by its runner's factor, the median, over its files that took more
than 5 s and have a measured recorded time, of the measured time over the recorded one, so the
record keeps its reference speed; a file several reports ran takes the median of its scaled times,
and files that no longer exist drop out. A split file's parts go in the record's `estimated` list,
each at its tests' share of the file's time, until a report times them: an estimate is left out of
a runner's factor, since in a Docker shard of a few files one estimate moves the median, and a part
leaves the list once a report times it. Then rerun `quality:test`. If the check
fails, add shards (in ci.yml, and for product shards also in `scripts/quality.mjs`) or make the
heaviest tests cheaper; the limits stay.

Runner speed varies within one run. In run 45161293865, whose shards 5 and 6 ran on AWS, the
median file of a shard took 0.62 and 0.66 times its time in run 45153434535 on AWS and 0.79 to
1.62 times on Azure, and in run 45172002941, all on Azure, 0.77 to 1.43 times (the median over
the shard's files that took more than 5 s in run 45153434535 and ran in both runs, the split
pi-flow file excepted). On the runner 1.62 times slower, product shard 4/6 took 18.6 minutes (a
19.3-minute job).

On 2026-11-24 the product tests went from six shards to eight, an interim balance until shards
are assigned by measured time. IV1's isolated-judge calibration runs eleven fake containers where
the retired profile ran three (thirteen and four with a valid alternative), and every task view
verifies each run's journal. In run 45204716475 the fake-Docker task-world files that ran in both
runs took 1.4 to 4.1 times their time in run 45203992795 (`calibration-service.test.ts` 170 to
700 s, while it also went from 18 to 28 tests; `execution-run.test.ts` 467 to 1,144 s;
`task-evaluate-cli.test.ts` 196 to 344 s), while the other files took 0.96 times theirs in total
(shard medians 0.84 to 1.42, by runner). Shard 4/6 reached its 27-minute limit and one
`execution-run.test.ts` test its 180-second limit. Eight shards do not split that shard's heaviest
files: by the hash-order cut, shard 5/8 is a subset of the old shard 4/6 and keeps
`calibration-service`, `live-policy`, `attempt-evaluation` and `task-evaluate-cli`, so only a
measured run of the final tree shows whether the limit holds. In run 45219931392 it did: the
eight shards took 5.8 to 21.9 minutes, shard 5/8 spent 1,267.5 s in tests with those four files
at 529, 148, 766 and 264 s, and the 180-second test took 127.9 s. In the same change the
verification reads each run's journal once rather than twice (`readCalibrationOutput` takes the
snapshot `inspect` just returned), which halved its time per run locally (28 to 14.5 ms). The
limits stay as they are.

On the same day the record took IV1's times, from the logs of run 45219931392 and then the
reports of run 45225113469, whose seven product and four Docker shards, planned by the earlier
record, took 9.5 to 13.5 and 11.1 to 16.7 minutes. Run 45226810968 of IV1's final tree, still cut
by hash, took 24.6 minutes in product shard 5/8 and reached the 35-minute limit in Docker shard
2/3. With IV1's times no shard count met the target, because each of three files held its shard
above it on the slower runner: `tests/task-world/attempt-evaluation.test.ts` at 745.4 s,
`tests/task-world/calibration-service.test.ts` at 647.2 s and
`tests/integration/task-world-pi-evaluation.test.ts` at 782.6 s. Each is now split by topic, its
tests moved unchanged: `attempt-evaluation` into itself, `attempt-evaluation-refusals` and
`attempt-evaluation-unreadable`; `calibration-service` into itself, `calibration-service-journal`
and `calibration-service-output`, with the helpers they share in `calibration-service-fixture.ts`;
and `task-world-pi-evaluation` into itself and `task-world-pi-evaluation-recovery`, with
`task-world-pi-evaluation-fixture.ts`. Until a run records them, each part's time is its tests'
share of the whole file's, and the second real-daemon part adds the 65 s of its own calibration.

In runs 45234630439, 45235668768 and 45244812298, which ran these shards,
`tests/task-world/execution-run.test.ts` took 575, 608 and 592 s at the recorded speed, 1.2 to
1.3 times its record. At 608 s it alone would keep a product shard at 18.2 minutes on the slower
runner, above the target. The record was refreshed from those three runs, whose reports timed
every part of the earlier splits, and the file is split by topic into `execution-run` and
`execution-run-recovery`, its tests moved unchanged and the helper both use, `recordedAttempt`,
moved to `execution-run-fixture.ts`; until a run times them, the parts are estimated at 311.4 and
280.9 s, their tests' shares of the median 592.3 s.

The previous derivation (run 43687717291, 2026-11-15) put the heaviest file,
`tests/task-world/attempt-evaluation.test.ts`, at 650.3 s. By 2026-11-23 it took 1,092 to
1,475 s: since the bound daemon session (5c77e54) the owners read the Engine ID before and after
every Docker command, the fake Docker CLI answered each read with a new Node process, and ten
tests were added. Its shard then took 20.3 minutes (a 21.0-minute job) in run 45125633850 and was
cancelled at its 27-minute limit on slower runners (runs 45134541850 and 45139913986). The fake
CLI now answers those reads in the shell (`tests/runtime/fake-docker-pi.ts`), and that file is
split by its describe blocks into `attempt-evaluation`, `attempt-evaluation-acceptance-runs` and
`attempt-evaluation-candidate-output`. On runners where files without the fake CLI took 0.84 of
their time in run 45125633850, the 14 other files that use it took 0.71 on average, among them
`task-world-pi-flow.test.ts` 0.51 (1,083 to 552 s), and the three parts of the split file
together 0.61 (1,092 to 671 s).

In run 45153434535, whose file times summed to 1.14 times those of run 45149288275,
`tests/runtime/task-world-pi-flow.test.ts` took 796 s and its shard 16.2 minutes (a 16.9-minute
job). That file is now split by its describe blocks into `task-world-pi-flow`,
`task-world-pi-flow-conclusion` and `task-world-pi-flow-candidate-output`, with the helpers they
share in `task-world-pi-flow-fixture.ts`. Its 551.6 and 796.1 s in runs 45149288275 and
45153434535 were 92.7, 364.5 and 94.2 s and 150.7, 499.0 and 146.2 s of the parts' tests. At the
Azure speed of the second run the split lowers the modeled largest shard from 15.9 to 11.2
minutes.

Acceptance stage times, from runs 43721611971 and 43728384719 (2026-11-15; one and two stage
jobs ran on image 20261111.82.6, the rest on 20261111.196.1). Each stage job spends about half
a minute on checkout, setup, install and build, then runs its stage:

| Stage | Stage limit (min) | Stage (s), first run | Stage (s), second run | Longest job (min) |
| --- | ---: | ---: | ---: | ---: |
| `test:native` | 5 | 145.6 | 175.8 | 3.4 |
| `test:e2e:preview` | 10 | 258.9 | 281.5 | 5.2 |
| `test:e2e:native/better` | 10 | 132.9 | 90.3 | 2.7 |
| `test:e2e:native/worse` | 10 | 108.4 | 92.5 | 2.3 |
| `test:e2e:native/unchanged` | 10 | 77.1 | 82.6 | 1.8 |
| `test:e2e:native/incomplete` | 10 | 59.1 | 56.9 | 1.4 |
| `test:e2e:native/holdout-receipt` | 10 | 216.9 | 244.0 | 4.6 |
| `test:e2e:native/signal-int-human` | 10 | 61.7 | 54.0 | 1.5 |
| `test:e2e:native/signal-term-json` | 10 | 64.1 | 65.7 | 1.6 |
| `test:e2e:native/controller-kill` | 10 | 47.3 | 45.5 | 1.2 |
| `test:e2e:pi-install` | 10 | 36.0 | 45.7 | 1.3 |
| `test:e2e:aa-install` | 10 | 54.5 | 61.4 | 1.5 |
| `test:e2e:answers` | 5 | 31.5 | 29.2 | 1.0 |
| `test:e2e:pi-host` | 10 | 205.1 | 163.2 | 3.9 |

Since 2026-12-22 the limit of `test:native` is 15 minutes, not 5, because the stage grew from 33
test files in goppi 0.0.5 to 41: that day it took 404 s on two Linux CPUs and 422 s on a Mac. The
limit of its job rose from 11 to 17 minutes, which leaves room for about 74 s of preparation. The
table and the next paragraph describe the runs of November.

`tests/quality/vitest-shard-plan.node.mjs` also forecasts the `test:native` stage, from the files
its package script selects. The development repository forecasts the `verify` job of the public
`release.yml` too, which runs every product shard and every acceptance stage one after another.
Both use the recorded file times, 0.17 s of worker start per file, module import and the 1.6 times
slower runner, as the shard forecast does. They must stay below the whole limit, not two thirds of
it, because these limits are twice the longest measured time. The `verify` forecast adds 29 minutes
for the setup and the stages without recorded file times, as measured in the goppi 0.0.6 release;
measure that part again when such a stage is added or grows. A forecast is only as good as the
record: a file without a recorded time counts as the mean, and `native-cycle.test.ts` is recorded at
106 s but took 295 s in the 0.0.6 rehearsal. When a forecast fails, measure the stage or job and set
its limit to twice the longest time.

Every stage passed inside its local stage limit. All but `test:native` also took less than half
of it, a 2x margin; `test:native` took 145.6 and 175.8 s of
its 5 minutes, more than half in the second run, so it is the stage nearest its limit. The native
scenarios take 731.5 to 767.5 s together, each part with its own pack and install. In one job,
as in run 43719701623, the stage reached its 10-minute limit before it finished. The first run
took 13.9 minutes. Its 23 jobs ran for 92 minutes together, 31.5 of them in the 15 acceptance
jobs; GitHub rounds each job up to a whole minute
([minute multipliers](https://docs.github.com/en/billing/reference/actions-minute-multipliers),
checked 2026-11-15), so the run counts as 103 runner minutes, 38 of them for the acceptance
jobs.

Each job limit is normally twice the job's longest measured time, rounded up to a minute. The
sharded product and Docker integration jobs keep their limits, 27 and 35 minutes, and since
2026-11-24 their shard counts are set instead. The product inventory of 2026-11-25 forecasts 16.013
minutes at the eight shards configured then, within the 18-minute target; seven shards forecast at 18.023 and miss
it by about 1.4 seconds. The Docker inventory of that day forecasts 20.672 minutes at the configured five
shards, within its 23.333-minute target. These are deterministic plans, not measured run times. Times
on slower runners and times of earlier file sets are recorded beside them and set no limit; should
the present files need more, the shards are rebalanced or the heaviest tests made cheaper rather than a
limit raised.
`Quality / Linux`, the merged report and the acceptance stage list keep conservative values set
before measurement. The packaged Docker scenario jobs temporarily retain
the existing 22-minute bound while the first exact-head sharded run measures `incomplete` and
`holdout-receipt`; this repairs the confirmed aggregate timeout without raising a deadline.

| Job | Measured | Limit (min) |
| --- | --- | --- |
| `Quality / Linux`, full | 3.0 min in run 43687717291 | 12, set before measurement; 20 for the public `Full / Linux / checks` |
| Each product test shard | Historical eight-shard runs and earlier inventories are recorded above. On the 575-file inventory of 2026-11-25 the deterministic 1.6x forecast is 20.701, 18.023 and 16.013 min for 6, 7 and 8 shards, respectively; 7 exceeds the 18-minute target by about 1.4 s, while the forecast for the eight shards configured then is 16.013 min. The forecasts for the nine, eleven and twelve shards configured since 2026-12-22 are recorded above. This remains a planning estimate, not a measured run. Eight cut by path hash with IV1's files: 5.8 to 21.9 min in run 45219931392 (shard 5/8: 1,267.5 s of tests; 3/8 18.3 and 6/8 16.7 min), and 24.6 min for shard 5/8 in run 45226810968. Six shards before IV1: about 12.2 min at Azure speed (shard 4/6 of run 45161293865: 11.5 min of tests scaled by its runner factor, plus 0.7 min of setup); 13.4 min (shard 4/6, run 43687717291) and, before the pi-flow split, 16.9 min (shard 1/6, run 45153434535); on slower runners 19.3 min (shard 4/6, run 45161293865, 1.62 times slower) | 27, kept |
| Public release `verify` | 145 min in the goppi 0.0.6 rehearsal and 123 min in its release; on the 2026-12-30 twelve-shard inventory the forecast on a slow runner is 226.8 min | 300 |
| Merged product report | 0.4 min in run 43687717291 | 12, set before measurement |
| Acceptance stage list | 0.3 min at most, runs 43721611971 and 43728384719 | 5, set before measurement |
| Each acceptance stage | 5.2 min at most in November (`test:e2e:preview`), run 43728384719. On 2026-12-22 the `test:native` stage took 7.0 min without the preparation of its job | 17 |
| Each Docker integration shard | Historical five-shard runs with the split files are recorded above. On the 34-file integration inventory of 2026-11-25 the deterministic 1.6x forecast is 32.301, 25.026 and 20.672 min for 3, 4 and 5 shards, respectively; the configured five-shard forecast is 2.661 min under the 23.333-minute target. This remains a planning estimate, not a measured run. Four planned by recorded time in run 45225113469: 11.1 to 16.7 min. Full directory: 17.5 min in run 43687717291; exact `b0c783f` later timed out twice at 35 min before completing 25 files. Two shards cut by path hash: 31.7 and 30.5 min for the heavier (runs 45161293865 and 45172002941). Three cut by path hash: 17.3, 31.9 and 8.7 min in run 45219931392 (948.0, 1,830.3 and 437.1 s of tests), 29.5, 26.5 and 8.3 min in run 45204716475, and shard 2/3 reached the limit in run 45226810968 | 35 |
| Each Docker packaged evaluation scenario | 12.9 min at most among the three scenarios completed in run 43859654882; the combined job timed out before the last two completed | 22, retained pending the first sharded measurement |
| Docker installed task run | 2.2 min in run 45185308880 (Pi runtime build 0.7 min, the e2e 0.7 min) | 5 |
| macOS packed runtime | 3.4 min on `macos-26-arm64` in run 48183774711 (Node 26 only: `test:e2e` 1.95 min, `test:native:runtime` 0.5 min). The public job repeats both on Node 24, which took as long as Node 26 on one local Apple silicon Mac (55 and 54 s), and the public job took 7.9 min in the goppi 0.0.5 release (run 50314890218) | 20 public (Node 26 and 24), because the native runtime tests have grown since that release; 10 development (Node 26 only), because the same growth would bring that job to about 5.5 min |

Recompute N and the limits from a new run's blob reports and job times when the Vitest
version, the runner image or the heaviest test files change, and the acceptance stage limits
when an acceptance stage or native scenario changes.
