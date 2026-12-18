# Export a paired run for another AI agent

Use this after a terminal native comparison when another person, AI agent or analysis tool needs
case-level baseline and candidate outcomes. The export reads the stored run; it does not execute
an agent, call a model, regrade answers, calculate a new effect or grant merge authority.

```sh
goppi run export-paired --run own-change-1 --output /absolute/path/own-change-1-exchange --json
```

The destination must be a **new absolute directory outside the source project**, under an existing
parent. Share that one directory: it contains `paired/` for outcomes and `trajectory/` for execution
record coverage. Goppi chooses the supported layout automatically; no capture flag is needed. The
default is the first public v1 format. Goppi 0.0.5 also accepts
`claude_code_2_1_341_native` beside the existing deterministic and Pi profiles. Each runtime
identity remains in `execution.json`. Unknown runner profiles are refused. The
[v2 format](#v2-exchange-format) is written only when you select it
with `--exchange-format v2` and a private `--assignment-salt-output`. `--exchange-format v1` selects
v1 explicitly and writes the same bytes as the default, so a consumer can keep v1 if the default
changes later; it takes no salt output. A paired `--format` option is not supported. A successful
JSON command result gives `data.format`, `data.output`, `data.row_count`,
`data.manifest_digest` and `data.split_salt`. Use that output location for the next consumer step.
`data.split_salt` names where the evaluation set's split salt came from (`origin`) and any
`limitations`; it is described under [what v2 still discloses](#what-v2-still-discloses). With
`--human` the result prints it as an `Evaluation-set split salt:` line.

The exchange supports native runs whose stored lifecycle is `completed` or `stopped`. Its stage
artifacts must form a valid terminal prefix of `same_batch`, `held_in`, `held_out`. An early rejected
candidate remains useful evidence and can be exported. A final closed stage carries its bounded
stop metadata and no arm rows. Paused, active, Docker, baseline-only and unsupported restored/imported
sources are refused.

`execution.source.cycle_status` preserves the real run status. Export `status: "complete"` means the
files were published completely; it does not rename a stopped run or claim a successful evaluation.

For a single baseline arm use [baseline export](BASELINE_DISCOVERY.md#다른-ai-에이전트나-분석-도구로-전달).
Do not combine baseline rows with an aggregate candidate report to invent paired observations.
The repository's existing study exporter remains a separate, non-public research format.

## What the directory contains

| File | How to use it |
| --- | --- |
| `paired/manifest.json` | Paired completion marker, source references, row count and hashes/byte counts for the other three paired files. |
| `paired/execution.json` | Sealed run/plan/tool identities, the stored stage inventory, source lifecycle, counts, checking scope and authority limits. |
| `paired/rows.jsonl` | One JSON object per planned case, arm and authenticated repeat of each evaluated stage. |
| `paired/schema.json` | Strict Draft 2020-12 definitions for the paired documents. |
| `trajectory/trajectory.json` | Recorded span metadata or explicit unavailable coverage for each paired row. |
| `trajectory/schema.json` | Installed companion contracts and bounds. |
| `trajectory/manifest.json` | Companion completion marker and exact link to the paired manifest. |

The v1 four-file contract uses `goppi.paired_run_exchange.row.v1`,
`goppi.paired_run_exchange.execution.v1` and `goppi.paired_run_exchange.manifest.v1`.
Its scope is `terminal_native_paired_run`. No timestamp or consumer-specific analysis is added.
The same supported stored source produces the same v1 document bytes. The verifier rejects
unsupported schema IDs even when file hashes and the manifest digest have been recomputed.
Unpublished experimental paired bundles made before this single-contract decision are not accepted
as the first public v1. Re-export an eligible authenticated stored run instead; an unsupported
restored or scoped source remains refused.

Both inner contracts retain their own manifest, written after their data files. The outer directory
must contain exactly `paired/` and `trajectory/`; verification refuses a missing or incomplete child.
Publication is not a two-directory transaction: interruption can leave a complete paired child and
an incomplete companion. Preserve that prefix and retry with a different destination. Export does
not overwrite it, repair evidence or resume execution. The original four paired files remain
bound to its `schema.json` bytes for each export. The 0.0.5 Claude profile changes the produced
v1 and v2 schema bytes. Earlier Pi-only hashes must not be used to identify a new Claude export.

## Execution records without another setup step

New comparisons using the selected native Pi runtime automatically retain the normalized aggregate trace actually bound
to each arm's verifier outcomes. Capture policy is part of the same immutable reservation published
before execution. No additional model call is made. The companion links case, stage, arm and repeat
to that exact evidence bundle and aggregate trace; it exposes recorded LLM/tool span IDs and tool
name/status. A verifier process observation is recorded separately from model/tool spans.
A null verifier-observation link means this companion supplies no checked process link; it does
not prove that no verifier ran. A recorded process observation also does not certify grading quality.

| Availability | Meaning |
| --- | --- |
| `retained` | The producer checked the retained source trace against the bound result. Capture is complete within this instrumentation profile. |
| `not_retained` | Source trace was not preserved, including historical runs without capture admission or receipt-derived recovery. A digest cannot reconstruct it. |
| `unsupported` | This producer profile does not retain supported Pi trajectory evidence, including deterministic preview and old Pi paths. |
| `interrupted` / `malformed` | Capture did not complete or could not be parsed; a missing completion alone does not identify a specific crash cause. |
| `storage_failure` | An authenticated failure record exists. If failure recording also failed, later absence cannot establish this cause. |

Source availability, capture completeness and export redaction are separate. The companion's
availability counts count paired rows, not independent cases. A valid no-tool execution can have
retained LLM spans; unavailable capture is never reported as a successful zero-call run. Closed
stages remain closed-stage coverage without invented outcomes.

Prompts, answers, tool arguments/results and raw streams are excluded from the companion. Call
parentage, retries and result-consumption relationships are `not_captured`. Tool error→ok alongside
verifier false→true describes co-occurrence; it does not establish a cause, correct arguments,
beneficial retries or general improvement. Calling agents and analysis tools own those investigations.

Local capture uses immutable private files under `.goppi/runs/<run-digest>/trajectory-v1/` and the
existing integrity key. Replaying a completed run does not create capture for old reservations or
run a model again. An authenticated recovery may preserve an older capture while marking the
current recovered bundle unavailable; old spans are never relabelled as current evidence. Existing
terminal archives do not promise trajectory backup or restoration. Preserve the source project
and explicit handoff when these records are needed; no new garbage-collection service is provided.

## Preserve the unit of observation

A row identifies `cycle_run_id`, `stage_run_id`, `repeat_run_id`, `stage`, `split`, `case_id`, `arm`
and `repeat_index`. Use the full stage/case/arm/repeat identity when joining rows. The same explore
case appears in both `same_batch` and `held_in`; those appearances are not independent cases.
Repeats measure within-case variation and do not increase the independent-case count.

Each evaluated stage has exactly:

```text
planned cases × 2 arms × authenticated repeats
```

A closed stage has `execution_status: "closed"`, a stop-receipt digest and bounded `stop_reason`/
`reason_code`, with zero rows and repeats. No stage records or placeholder outcomes are invented
for future stages that never ran. A first-stage closure can therefore produce zero rows while
preserving why no arm result was observed.

The execution document separates `stage_artifact_count`, `evaluated_stage_count` and
`closed_stage_count`, alongside per-stage counts and their totals. `planned_stage_case_count_total`
is a sum across stages, not a count of unique cases. `authenticated_repeat_count_total` is also a
sum across evaluated stages. Closed stages contribute their planned case count but no repeat or
row count. The manifest and command result share the actual exported row count.

The `repeat_proof` version below describes stored repeat evidence and is independent of the paired
exchange format. For a v1 execution attestation, only primary repeat zero is exported with
`repeat_proof: "v1_primary_only"`. It does not establish that other repeats ran. A v2 attestation
exports every authenticated repeat with `repeat_proof: "v2_attested_repeat"`; `primary_inference`
follows the sealed measurement policy. Extra repeats are not additional primary inference units.

A row's `evidence_digest` and `trace_digest` identify its containing arm evidence bundle and that
bundle's aggregate trace binding. They are not per-case response-trace identifiers. Tool/profile
and snapshot identities in `execution.json` describe the sealed source context, not an independent
check of the consumer's currently installed binaries or a provider's infrastructure.

`execution.claims.outcome_harness_binding` states the version-dependent checking scope:

- `v1_not_reverified`: exact attested bundles and run/arm/config/verifier identities were checked,
  but outcome agent-harness identity was not rebound to the reserved snapshots.
- `v2_verified_against_patch_manifest`: the outcome harness binding was checked against the patch
  manifest. This still does not independently authenticate a provider or its runtime.
- `not_applicable_no_evaluated_stages`: the run closed before an evaluated stage; no outcome harness
  binding is claimed.

Supported runs use one proof version and one repeat/primary policy throughout their evaluated
stages. A source-attestation v1 run uses the weaker scope; snapshot digests alone do not establish v2 attestation guarantees.
Closed stages contribute no evaluated proof or repeat.

## Read outcomes without changing their meaning

| `result.status` | Meaning |
| --- | --- |
| `observed` | A stored binary or scalar verifier observation. `value_kind` fixes the type, and verifier/scored values agree. Binary false remains observed; scalar values are not coerced to pass/fail. |
| `endpoint_failure` | A stored endpoint failure under the existing policy, such as agent timeout, budget exhaustion or inadmissible answer. Its scored value is false; its verifier value is null. |
| `missing` | An explicit stored unresolved outcome: `infra`, `verifier_infra`, `exhausted_retries` or `not_started`. Both score and verifier value are null. |

Unfamiliar valid verifier reasons follow the existing normalization to verifier-infrastructure
missingness; arbitrary reason text is not exported. Never turn null into zero, false or success.

An absent expected case record is different from an explicit stored missing outcome. A missing
bundle, missing planned case, duplicate/out-of-scope case or broken identity binding invalidates
the source export. The exporter does not fill the gap with a manufactured row.

## Check the handoff

Run the installed verifier on the received directory before passing its contents to another agent:

```sh
goppi run verify-paired --input /absolute/path/own-change-1-exchange --json
```

This works from an unrelated directory without the original project or its integrity key. It reads
the selected handoff without creating a project, importing evidence, changing files or starting
an execution. It also recognizes an old bare four-file paired directory, reporting
`trajectory.status: "not_supplied"`. Selecting the outer directory requires both children; it never
silently falls back to an incomplete child. An older consumer can explicitly read `paired/`. The input must be an existing normalized absolute directory. Symlinks, hardlinks,
special files, extra entries and incomplete exchanges are refused.

The verifier chooses its installed contract only when `manifest.json` and `execution.json` carry the
matching exact v1 or v2 schema IDs and `schema.json` has bytes that format accepts: its current
bytes, or for v1 also the pinned historical bytes. It does not trust validation rules supplied by
`schema.json`. It checks
canonical bytes, the exact versioned schema document, hashes, row
identities, repeat derivation, stage shape and count relationships. It cannot replay the source
lifecycle: the portable exchange does not contain the full source state chain or classification. A
successful `data.status: "valid"` reports `data.format` (`"v1"` or `"v2"`) and means
`integrity_scope: "self_consistent_content_closure"` and `authenticity: "content_digest_only"`.
It does **not** independently verify the source-local authentication tag or establish provenance.
A fabricated but internally consistent exchange with recomputed hashes can pass these checks. The companion's
`producer_claims` remain producer claims. Export reports source-local checks it performed;
unrelated-directory verification reports `local_checks: not_reperformed`,
`producer_projection_independently_verified: false` and
`source_local_authentication_independently_reverified: false`. Portable closure validation cannot
independently reproduce a private source-to-redacted projection.

`data.privacy_status` is separate from content integrity. On macOS and Linux, when ordinary POSIX
owner and mode semantics are available,
`private_defaults_match` means all selected directories and files belong to the effective user,
with directories using `0700` and files using `0600`. Other readable owner/mode combinations report
`private_defaults_differ`, including stricter modes; they do not invalidate otherwise consistent
content. This checks ordinary ownership and mode bits, not ACLs, extended attributes, previous copies
or external sharing. WSL2 is an unverified compatibility path; native Windows is unsupported.
Neither value certifies that the files are safe to publish.

Verification checks for ordinary replacement and in-place mutation while reading. It does not
guarantee isolation from a malicious concurrent writer with the same effective user. It shares the
exchange's byte, row and cooperative time bounds. No repair or truncation is performed.

Machine refusals use the existing command envelope: `code: "COMMAND_FAILED"`, with the specific code
in `data.storage_code`. For verification, `PAIRED_VERIFY_INPUT_INVALID` identifies an invalid path or
file topology, `PAIRED_VERIFY_LIMIT_EXCEEDED` a resource bound, and `PAIRED_VERIFY_EXCHANGE_INVALID`
inconsistent or unsupported content. Preserve refused files for investigation; verification does not
make them authoritative or authorize a new evaluation.

Keep the outer directory together. Before analysis, validate strict shapes, both exact file sets,
file byte counts and hashes, manifest content digest, source references and row-count equations.
Check unique row identities and group by stage before forming any comparison. Schema shape
validation alone does not prove authentication or all cross-field/count relationships. Check stage/split,
repeat-proof/primary, lifecycle/prefix and count consistency as well as the file hashes.

The manifest digest uses the existing Goppi length-prefixed SHA-256 convention and the canonical JSON
of its payload, excluding `content_digest`. Its domain is
`goppi:paired-run-exchange-manifest:v1`. File hashes bind the original bytes; do not reserialize
files before hashing.

`source_result_authentication_tag` names the result whose local authentication was checked.
It is not a public signature that another machine can independently verify. No integrity key is
exported. Local result authentication and subordinate content/crosslink checks are separate claims;
neither proves that a verifier's rule is correct, the cases are representative or an improvement
will generalize. The export makes no independent regrading or new statistical conclusion.

Consumers retain ownership of their analysis and supported inputs. Parsing this schema does not
establish compatibility with eosa or any other specific product. Human review remains required;
merge and revert authority remain false.

## v2 exchange format

Select v2 for a consumer that reads it. Goppi defaults to v1. The `0.0.3` package defined the
earlier Pi-only schema bytes. Maintainer decision (2026-12-17) permits new 0.0.5 schema bytes.
Goppi 0.0.5 adds the Claude profile to both schema documents. Its v2 verifier
accepts only the current schema bytes. It refuses the earlier fixed v2 fixture. Eosa must verify
the new schema bytes and Claude runner declaration against the exact 0.0.5 package.

```sh
goppi run export-paired --run own-change-1 --output /absolute/path/own-change-1-exchange \
  --exchange-format v2 --assignment-salt-output /absolute/path/own-change-1-assignment-salt --json
```

`--exchange-format v2` requires `--assignment-salt-output`, `--exchange-format v1` refuses it, and any
other value, or a salt output without `--exchange-format v2`, is a usage error.

v2 keeps the v1 layout, row fields, limits, verification checks and refusal codes, and the manifest
(`goppi.paired_run_exchange.manifest.v1`, same digest domain); export adds only
`PAIRED_EXPORT_SALT_OUTPUT_INVALID`, whose human output names the next action. Rows use
`goppi.paired_run_exchange.row.v2` and the execution document
`goppi.paired_run_exchange.execution.v2`. The companion document is
`goppi.paired_trajectory_exchange.document.v2`, and its `schema.json` is labelled
`goppi.paired_trajectory_exchange.schema.v2`. Both `schema.json` files have exact v2 bytes. A v2
paired closure with a v1 companion, or the reverse, is refused.

### Assignment commitment

In v1, `assignment_digest` is the plain digest of the evaluation set, the split policy and every
`case_id:split` pair, confirm cases included. When held_out never ran, a reader can test guesses of
short confirm case IDs against it. In v2 the field keeps its name and `sha256:<hex>` shape but holds
a salted commitment: one value in `execution.source`, every row and every trajectory case context.
`execution.source.assignment_binding` and the trajectory document's `assignment_binding` both carry
`{"commitment_profile":"salted_length_prefixed_sha256_v1"}`. Never compare the value with a plain
assignment digest from another record.

The commitment is the SHA-256 of three length-prefixed parts, each framed as its decimal byte
length, a colon and the bytes, written `sha256:<lowercase hex>`: the UTF-8 domain
`goppi:paired-assignment-commitment:v1`, 32 salt bytes that export draws from a cryptographically
secure random generator for every export, and the UTF-8 of the plain `assignment_digest` text
`sha256:<64 lowercase hex>` (71 bytes). It is the reviewed answer exchange's commitment construction
with its own domain. Two v2 exports of one run therefore carry different commitments.

`--assignment-salt-output` names a second new directory, outside the source project, under an
existing writable parent and different from `--output`. Export checks both destinations before it
writes either, writes the salt first as `assignment-salt.json` (mode `0600` in a `0700` directory),
reads it back, then writes the exchange. The salt file is canonical JSON followed by a newline; the
salt is base64 with padding (RFC 4648 §4):

```json
{"assignment_commitment":"sha256:<the exchange's commitment>","salt":"<base64 of the 32 salt bytes>","schema":"goppi.paired_run_exchange_assignment_salt.v1"}
```

The salt never enters the exchange, its manifest or the command result. With the exchange it lets
its holder test guesses about unexported case IDs again, so never send it with the exchange. Keep it
private, outside the source project and apart from the exchange, for as long as the commitment may
still need to be checked with it. If export fails after it created the salt directory, the salt
directory remains, as can exchange files without a manifest; preserve them and choose fresh paths
for both. Verification does not read the salt.

### Every planned stage

`execution.stages` always lists `same_batch`, `held_in` and `held_out`. Each stage carries
`planned: true`, `execution_status`, `not_run_reason`, `classification` and `decision_digest`;
evaluated and closed stages keep their v1 fields. V2 also carries `stage_build` for every executed
stage and `null` for a stage that was not run.

| `execution_status` | `classification` | Other fields |
| --- | --- | --- |
| `evaluated` | `screened`, `confirmed`, `indeterminate` or `rejected` | The stage decision's `decision_digest`, `not_run_reason: null`, `stage_build`, the v1 evaluated fields and rows |
| `closed` | `indeterminate` or `rejected` | `decision_digest: null`, `not_run_reason: null`, `stage_build`, the v1 closed fields and no rows |
| `not_run` | `not_evaluated` | `stage_build: null`, `not_run_reason`, `decision_digest: null`, `planned_case_count`, zero repeats and rows; no stage run, input, artifact or roster digest |

`classification` is the producer stage classification: the decision Goppi's stage gate recorded for
that stage, not a consumer's acceptance classification. `confirmed` appears only on an evaluated
held_out stage of a `completed` cycle, and every stage before the one that ended the cycle is
`screened`.

`not_run_reason` is a closed enum. It names how the earlier stage that ended the cycle stopped it, and
every later stage carries the same value:

| `not_run_reason` | The stage that ended the cycle |
| --- | --- |
| `earlier_stage_rejected` | Evaluated with a `rejected` decision |
| `earlier_stage_indeterminate` | Evaluated with an `indeterminate` decision |
| `earlier_stage_partial_stop` | Closed with stop reason `partial`, for example an instruction the runner cannot represent, a transport outage or transport-failure limit, an unavailable runner or verifier, or unknown prior paid usage |
| `earlier_stage_budget_stop` | Closed with stop reason `budget`: the rollout budget was exhausted |
| `earlier_stage_hard_failure` | Closed with stop reason `hard_failure` |

A run paused by `--pause-after` is not terminal and export refuses it, so no reason names it.
`counts.not_run_stage_count` counts not-run stages, and `planned_stage_case_count_total` includes
their planned cases.

### Runner declaration

`execution.source.runner_declaration` is
`{provider, model, thinking_level, thinking_level_source, profile, identity_assurance: "declared"}`.
For a Pi profile the model and thinking level come from the sealed plan;
`thinking_level_source` is `"plan"` when it is present, or `"runner_default"` when the plan omits
the level and the launcher applies `max`. A current Pi plan explicitly declares its provider; a
historical plan without one remains readable but cannot start a new run. The deterministic conformance runner calls no model and declares `null`
provider, model, thinking level and thinking-level source.

`provider`, `model` and `thinking_level` are bounded safe identifiers (1 to 128 ASCII characters: a
letter or digit, then letters, digits and `._:/+-`, never secret-shaped), deliberately not closed
enums, so a new provider, model or level does not change the exchange format. The producer currently
writes the provider and model the plan names, such as `example-provider` and `example-model-1`, and thinking
level `low`, `high` or `max`. Treat them as declared labels.

Export and verification refuse a declaration whose `profile` differs from `source.runner.profile`.
They also compare it with every trajectory case context: a `runner_model` or `runner_profile` that
differs is refused. That comparison happens only where a case context exists, so it checks nothing
for a deterministic run, for a Pi run whose companion has no case context (a historical run, or one
whose capture policy is unrecorded), or for a bare paired verification. Both values come from the
same sealed plan, so the comparison is a consistency check within the export, not independent
verification of the runner. The declaration is the producer's statement, not an authenticated
provider identity.

### Producer build records

The v2 execution document includes `export_build` and a `stage_build` on each evaluated or closed
stage. A build record has `record_state`, `package_name`, `package_version`, `build_digest`,
`build_digest_unavailable_reason` and `identity_assurance`. `export_build` is always `recorded`; its
identity assurance is `self_reported`. The digest is an in-toto `dirHash` of the installed `goppi`
package tree, with lowercase 64-character hex under `build_digest.dirHash`; it is not the `.tgz`
file's SHA-256. The top-level `node_modules` directory is excluded.

`stage_build` comes from the local HMAC-authenticated stage seal. A v2 seal contributes its producer
build; a historical v1 seal contributes `record_state: "not_recorded"` with all other fields null.
A build that could not be measured has a null digest and one reason: `source_checkout`,
`package_unverifiable` or `package_changed_during_run`. Build records describe what the producer
reported. They do not prove the digest is true, establish provider identity or authenticate the
producer across machines. eosa can independently recompute only `export_build` from the
installed package used to produce the export; it cannot independently verify an earlier
`stage_build`.

`execution.source.split_salt` carries the split-salt origin and limitation: generated salts have no
limitation; a human-supplied or fixed synthetic-fixture salt carries `split_salt_guessable`. The
`verify-paired` response does not change.

### Results for v2

`goppi run verify-paired` reads either format and returns the same
`goppi.paired_run_verification_result.v2` fields. Two value sets grow: for v2 input `data.format`
is `"v2"`, and so is `data.trajectory.format` when the companion was supplied. `cycle_status`
(`completed` or `stopped`), `layout`, `integrity_scope`, `authenticity` and every other field keep
their v1 values, and v1 input produces the same output bytes as before. The v2 export command result
adds `assignment_binding` (`commitment_profile`, `assignment_commitment`) and
`assignment_salt: "written_outside_exchange"`.

### What v2 still discloses

A not-run stage discloses its `planned_case_count`. `evalset_digest` and `split_policy_digest` stay
plain, in v1 as in v2. A split policy salt that a person chose can be guessed from
`split_policy_digest`; that reveals the split a guessed case ID would get, not whether the ID is in
the set. Drafting now generates the salt of a curated evaluation set from 32 random bytes, which the
digest does not let anyone guess; the export result then reports
`split_salt: {"origin": "csprng_generated", "limitations": []}`. A salt that a curated spec supplied
before this rule (`human_supplied`) or that a synthetic fixture fixes (`synthetic_fixture_fixed`)
can still be guessed, and the result carries `"limitations": ["split_salt_guessable"]`. Trajectory `roster_digest`
is an unsalted digest of an evaluated stage's case IDs, which its rows already list; no roster digest
exists for a not-run stage.

The source repository keeps the earlier synthetic v2 fixture in
`fixtures/conformance/paired-exchange-v2/`. Its refusal vectors remain in
`fixtures/conformance/paired-exchange-v2-rejections/`. The current producer and verifier tests
generate a new synthetic exchange. The current verifier refuses the earlier fixture.

v2 is selected by its contract version rather than by a purpose name, so a consumer names the
exact contract it reads. Both writers remain for the transition only: a later release can make v2
the default, or retire the v1 writer, after a separate notice.

## Privacy and limits

The directories are private by default (`0700`, files `0600`). Paired documents exclude answer and
instruction text, verifier source/body, raw receipts, attempt IDs, environment values, provider
errors, internal storage paths and raw streams. The companion adds allowlisted span and verifier
observation references. Case/verifier identifiers, model/tool names and observation identifiers
can still reveal business or personal context. Review the export before external sharing; omission of payload fields is not a
certificate that the remaining metadata is public.

The exchange enforces these limits without truncation:

- 64 MiB for paired source reads plus 64 MiB for trajectory source reads, sharing a 30-second
  cooperative preparation deadline. V2 also reads each executed stage's authenticated local stage
  seal within the paired 64 MiB allowance.
- One to three canonical stage artifacts, at most 100 authenticated repeats per evaluated stage,
  and at most 10,000 rows.
- 64 MiB cumulative output including the manifest; execution/schema files at most 1 MiB each,
  manifest at most 64 KiB, and exactly four paired files.
- At most 64 MiB for all three companion files, including its schema (at most 1 MiB) and manifest
  (at most 64 KiB). The complete seven-file handoff is at most 128 MiB. Bare paired verification
  retains the 64 MiB bound; combined verification shares one 30-second cooperative deadline.
- Local capture allocates at most 64 MiB of trajectory-owned canonical bytes across up to 600
  planned arm slots, including a 16 KiB embedded-admission allowance. Each slot has a fixed share
  capped at 1 MiB, at most 10,000 spans and attribute nesting depth 32. The authenticated case roster
  determines resource count. Over-limit capture has explicit unavailable coverage; it does not
  change evaluation outcomes. This bounds retained payload bytes, not reserved disk space or
  temporary-publication filesystem overhead.

The deadline is checked around reads and stage/repeat work; it does not preempt an operating-system
filesystem call. This command has no limit-override or source-splitting option.

| Refusal | Next action |
| --- | --- |
| `PAIRED_EXPORT_UNSUPPORTED_SOURCE` | Inspect the run state and supported source scope. Export does not complete or resume a run for you. |
| `PAIRED_EXPORT_SOURCE_INVALID` | Preserve the original records and investigate the failed binding. Do not edit sealed records or reinitialize an integrity key to make validation pass. |
| `PAIRED_EXPORT_LIMIT_EXCEEDED` | Preserve the source; this version cannot export it within its bounds. No rows are silently omitted. |
| `PAIRED_EXPORT_OUTPUT_INVALID` | Check the requested parent/destination and choose a new directory outside the project. Treat any manifest-less prefix as incomplete. |
| `PAIRED_EXPORT_SALT_OUTPUT_INVALID` | v2 only. Use a fresh normalized absolute `--assignment-salt-output` outside the project, under an existing writable parent and different from `--output`. Preserve any salt directory an interrupted export left and choose fresh paths for both. |

No refusal or successful export starts fresh runner attempts, consumes a grant, changes the harness
or writes into the source project's evidence store.

## Optional paired statistics

Use a verified v2 exchange for the optional common paired method.
Select one evaluated stage and its split. Supply the versioned policy file.
The command reads evidence. It does not run an agent or change the stored run.

```sh
goppi run statistics-paired --exchange /absolute/path/exchange \
  --stage held_out --split confirm --policy /absolute/path/common-policy.json --json
```

The command also accepts an explicit common input file.
This path does not authenticate the supplied cases.

```sh
goppi run statistics-paired --input /absolute/path/common-input.json \
  --policy /absolute/path/common-policy.json --json
```

The JSON `data` is a `goppi_eosa.paired_binary_common_report.v1` report.
It identifies the source, policy bytes, selected stage, and method.
Its `result` carries planned and complete counts, transitions, effect,
interval, and sign-flip test when measurement is available.
Observed binary `0` stays observed. A missing result or endpoint failure makes
the primary result `not_measured`. The old Goppi gate retains its own
endpoint scoring and Tango rule.
Read the [common method and limits](STATISTICS_COMMON_POLICY_V1.md) before
interpreting the optional result. Human review remains required.
This statistic does not authorize merge or execution.
