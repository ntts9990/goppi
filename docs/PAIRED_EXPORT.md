# Export a paired run for another AI agent

Use this after a terminal native comparison when another person, AI agent or analysis tool needs
case-level baseline and candidate outcomes. The export reads the stored run; it does not execute
an agent, call a model, regrade answers or grant merge authority. The [v4 format](#v4-exchange-format) also calculates
the answer to the sealed comparison question.

For a comparison with measurement policy v3, such as the one that `goppi try` makes, use the v4 format:

```sh
goppi run export-paired --run own-change-1 --output /absolute/path/own-change-1-exchange \
  --exchange-format v4 --assignment-salt-output /absolute/path/own-change-1-assignment-salt --json
```

The two paths must be different new directories. Do not share the assignment salt directory. Without
`--exchange-format`, Goppi writes v1. It refuses a policy v3 comparison in v1, v2 and v3, with
`PAIRED_EXPORT_UNSUPPORTED_SOURCE`. v4 refuses a run with policy v2.

The destination must be a **new absolute directory outside the source project**, under an existing
parent. Share that one directory: it contains `paired/` for outcomes and `trajectory/` for execution
record coverage. Goppi chooses the supported layout automatically; no capture flag is needed. The
default is the first public v1 format. Goppi 0.0.5 also accepts
`claude_code_2_1_341_native` beside the existing deterministic and Pi profiles. Each runtime
identity remains in `execution.json`. Unknown runner profiles are refused. This profile name is a run
protocol name, not the Claude Code version. The v1 exchange does not carry the CLI version. Read the
version in the stored run: `goppi run show --run <alias> --human`. The
[v2 format](#v2-exchange-format) is written only when you select it
with `--exchange-format v2` and a private `--assignment-salt-output`. The
[v3 format](#v3-exchange-format) adds the sealed analysis plan and uses the same options with
`--exchange-format v3`. `--exchange-format v1` selects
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

In v1 through v3, `execution.source.cycle_status` preserves the real run status. Export `status: "complete"` means the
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
contains exactly `paired/` and `trajectory/` for v1 through v3. For v4 it must also contain the
outer `manifest.json`. Verification refuses a missing or incomplete child or a missing v4 manifest.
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
preserving why the stage has no paired result. Sessions of a closed stage that had finished are
graded and kept in the local result (`stopped_stage_grades`, shown by `goppi report --run`). They
are not a comparison and this export does not carry them.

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
matching exact v1, v2, v3 or v4 schema IDs and `schema.json` has the current bytes of that format. The v2
and v3 formats have a [base and an extended schema](#base-and-extended-schema). The verifier accepts
only the one that fits the content. For v1 it also accepts one earlier schema of 12,306 bytes, whose
SHA-256 starts with `0e765956`. No public release wrote that schema.

The verifier refuses a v1 exchange that goppi 0.0.2, 0.0.3 or 0.0.4 exported. If you still have the
source project, export the stored run again with goppi 0.0.6. Later versions do not read these runs.
This was checked with the `goppi try` run of each of those releases. It was not checked with a run that called a model.

The verifier does not trust validation rules supplied by `schema.json`. It checks canonical bytes,
the exact versioned schema document, hashes, row
identities, repeat derivation, stage shape and count relationships. It cannot replay the source
lifecycle: the portable exchange does not contain the full source state chain or classification. A
successful `data.status: "valid"` reports `data.format` (`"v1"`, `"v2"`, `"v3"` or `"v4"`) and means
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
inconsistent or unsupported content. For the first code, `data.remediation` tells what to do. Preserve refused files for investigation; verification does not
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
accepts only the current schema bytes. It refuses the earlier fixed v2 fixture. eosa 0.0.5
and later read exports with these schema bytes and accept the Claude runner profile. The eosa
tests check that profile with synthetic records, not with an export of a real Claude run.

```sh
goppi run export-paired --run own-change-1 --output /absolute/path/own-change-1-exchange \
  --exchange-format v2 --assignment-salt-output /absolute/path/own-change-1-assignment-salt --json
```

`--exchange-format v2`, `v3` and `v4` require `--assignment-salt-output`, and `--exchange-format v1` refuses
it. Any other value, or a salt output without `v2`, `v3` or `v4`, is a usage error.

v2 keeps the v1 layout, row fields, limits, verification checks and refusal codes, and the manifest
(`goppi.paired_run_exchange.manifest.v1`, same digest domain); export adds only
`PAIRED_EXPORT_SALT_OUTPUT_INVALID`, whose human output names the next action. Rows use
`goppi.paired_run_exchange.row.v2` and the execution document
`goppi.paired_run_exchange.execution.v2`. The companion document is
`goppi.paired_trajectory_exchange.document.v2`, and its `schema.json` is labelled
`goppi.paired_trajectory_exchange.schema.v2`. A v2 paired closure with a v1 companion, or the
reverse, is refused.

### Base and extended schema

`trajectory/schema.json` has one version. `paired/schema.json` has two versions:

| Schema | SHA-256 | Use |
| --- | --- | --- |
| Base | `4deb9e768f2e31e198955597a78a10dada2da9acbbe712a5c498af198ebc553e` | Every exchange without a value from the next row |
| Extended | `97cdae9b91f245ad6562d4fcb816fbfd480c073f1d37d1b7db067a364e74ce54` | An exchange with `thinking_level_source: "not_sent"` |

The content selects the schema, so equal content always has equal bytes. Export and verification
refuse the other schema in both directions. The published 0.0.5 has only the base schema. It refuses
an exchange with the extended schema.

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
One sealed plan sets the runner for the two arms, so the exchange has one declaration for both.
A current Pi plan explicitly declares its provider. The deterministic conformance runner calls no
model and declares `null` provider, model, thinking level and thinking-level source.

| `thinking_level_source` | `thinking_level` | Meaning |
| --- | --- | --- |
| `"plan"` | The level in the plan | goppi sent the level of the plan |
| `"runner_default"` | `"max"` | An old run at a built-in provider. The plan has no level. goppi asked Pi for `max`, and Pi can lower it for the model |
| `"not_sent"` | `null` | goppi did not put a thinking level in the request |
| `null` | `null` | The runner is not Pi, and the exchange does not say more |

`not_sent` does not mean that the model did no reasoning. A Pi extension in the harness can put a
level in the request, or replace the level of the plan. goppi does not know that level. The two fields always change together:
verification refuses `null` with `"plan"`, and a level with `"not_sent"`.

For an `openai_compatible` provider, goppi sends the level of the plan if the plan declares the
request field in `declared_model.reasoning_request_field`, or selects the Responses API in
`declared_model.request_api`. It refuses a plan that has a level without one of these fields. A plan without a level sends none, and its export has `not_sent`.

The exchange does not show which API the requests used, or whether the plan declares `input_types`.
`goppi report` in the project that ran the comparison shows them.

The exchange does not show which answers the provider cut. Read
[`cut_answers`](REPORT_SCHEMA.md#cut-answers) in the project that ran the comparison. It also does not
show which images the model did not get. Read
[`image_delivery`](REPORT_SCHEMA.md#images-not-sent-to-the-model) there.

goppi 0.0.5 and earlier versions wrote `"plan"` or `"runner_default"` for `openai_compatible` runs.
That record is wrong: they sent no level. To correct it, export the stored run again with goppi 0.0.6.
`export_build.package_version` shows the version that wrote an exchange. goppi writes this value
itself, so it is not proof. A source checkout also reports the version of the last release until the
next version number is set.

`provider`, `model` and `thinking_level` are bounded safe identifiers (1 to 128 ASCII characters: a
letter or digit, then letters, digits and `._:/+-`, never secret-shaped), deliberately not closed
enums, so a new provider, model or level does not change the exchange format. The producer currently
writes the provider and model the plan names, such as `example-provider` and `example-model-1`, and a thinking
level from `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`. Treat them as declared labels.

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

Goppi measures its installed package when a cycle or an export starts. `goppi mcp` and the Pi
extension do this once, when they start. Goppi measures again before it seals a stage or writes the
export. If the second digest is different, the reason is `package_changed_during_run`.

A new or removed hard link changes only a file's change time, as when pnpm installs the same Goppi
package in another project. Goppi then reads the file again, and the digest stays if the content is
the same. A measurement ends when no file has changed since Goppi last read it, so the digest
describes the package at one moment. The reason is `package_unverifiable` if something else changes
after Goppi has read a file or listed a directory: the content, type, mode, owner, path or
modification time of the file, or the files in the directory. The initial measurement and each
confirmation scan have their own five-second limit from package discovery through the final
digest, and at most 300 verification passes each. If a limit is reached or cancellation interrupts
the measurement, the digest is null and the reason is `package_unverifiable`. Expiry and
cancellation stop retry delays. Once a cycle stage stops early, its build measurement continues
under the same time limit so the stage can be sealed even if cancellation comes in. File
operations already in progress and handle cleanup can finish after the limit.
If the initial measurement times out, MCP and the Pi extension report the digest as unavailable until restart.

Some other changes also leave only a new change time. Goppi cannot separate them from a hard link, so
the digest stays if the content is the same. It covers only file names and content.

- A changed access control list, extended attribute or file flag.
- A mode or an owner that was changed and set back.
- Content that was changed and restored between two readings, with the modification time set back.

Goppi reads the files of Pi with the same rule. [Local native evaluation](LOCAL_NATIVE_EVALUATION.md)
also describes its limit on systems that count file times in steps.

### Installed code number

Different code can have the same version. In versions after 0.0.6, `goppi --version` also prints a
number for the installed code. The published 0.0.6 prints only its version. For example,
0.0.7 prints one of these lines:

```text
@ntts9990/goppi 0.0.7 (code 7172dc1addd1)
@ntts9990/goppi 0.0.7 (code unknown)
```

The number is the first 12 digits of the `build_digest.dirHash` that this Goppi writes into its
records. To see if a result came from the same code, compare the number with the start of
`export_build.build_digest.dirHash` and of each `stage_build.build_digest.dirHash` in `execution.json`.
Records of 0.0.6 already have this digest.

- **What it covers:** the name and content of every file in the Goppi package, including its documents
  and `package.json`. The place of the installation, file modes and file times do not change it.
- **What it does not cover:** Node.js, Pi and the npm packages that Goppi uses.
- **Files changed after the installation:** Goppi reads the installed files each time. If a file is
  edited, added or deleted, the number is different, or `unknown` if Goppi cannot accept the change,
  such as a symbolic link. The folder `node_modules` in the package does not count. The macOS Finder
  can add a `.DS_Store` file to a folder that you open. eosa prints `unknown` for an added file,
  because Python installers keep a list of the installed files. npm keeps no such list, and the
  number must agree with the records.
- **When it is `unknown`:** Goppi runs from a source checkout, or it cannot read and check all files of
  the package. A record then has no digest, and gives the reason.

To find the commit that belongs to a number, run this in an up-to-date clone with the Node.js and pnpm
versions of that clone. It builds the package of each of the last five commits of the current branch in
a new temporary folder, and prints the commit and its number. For older commits, use more than `-5`:

```sh
for commit in $(git log --first-parent -5 --format=%H); do
  work=$(mktemp -d) || break
  (mkdir "$work/pack" && git clone -q . "$work/goppi" && cd "$work/goppi" &&
    git checkout -q "$commit" &&
    pnpm install --frozen-lockfile --ignore-scripts &&
    node scripts/pack-release.mjs --pack-destination "$work/pack" &&
    tar -xzf "$work"/pack/*.tgz -C "$work") > "$work/log" 2>&1
  echo "$commit $(cd "$work/package" && find . -type f | cut -c3- | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -c1-12)"
  rm -rf "$work/goppi"
done
```

Commits that change no file of the package have the same number. If a build fails, the line has no
number; the cause is in the `log` file of that folder. For a version on npm, run
`npm pack @ntts9990/goppi@0.0.7` in an empty folder, unpack the file, and use the last command in its
`package` folder.

### Split salt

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

## v4 exchange format

Use `--exchange-format v4` with a private `--assignment-salt-output` only for a sealed
native comparison with measurement policy v3. Seal and execute without the self-improvement gate
flag. Docker runs do not supply the native executable identities required by v4. Keep the private
salt directory separate from the exchange, outside the project.
Existing gate runs keep their v2 export path. To verify a supplied v4 exchange, use
the whole directory and the SHA-256 of its outer manifest from a trusted source.

```sh
goppi run export-paired --run comparison-1 --output /absolute/path/comparison \
  --exchange-format v4 --assignment-salt-output /absolute/path/private-salt --json
goppi run verify-paired --input /absolute/path/comparison --json
eosa check-result --exchange /absolute/path/comparison --expected-manifest-sha256 "$HEX" --json
```

Use the 64 hexadecimal digits of `data.manifest_digest` without the `sha256:` prefix for
`HEX`. The outer `manifest.json` is written last and binds five paired files and three
trajectory files. Verification checks the exact schema and recalculates `paired/result.json`
from the sealed question in `paired/execution.json` and the outcomes in `paired/rows.jsonl`.
Missing or inconsistent files prevent verification. The slot's run identity comes from
`evidence_digest`. Only repeat zero contributes to the comparison. The execution records
why a later stage did not run and omits the earlier gate classifications and cycle status.

Goppi checks the first session starts in the sealed order across evaluated held-in and
held-out cases. A reversal gives `mixed_order_kept: false`. Equal times, no evaluated stage,
or an unknown start for a nonblank slot leave the order unknown. A blank without a start
is skipped. Eosa reads this field from Goppi because the exchange omits session times.

## v3 exchange format

v3 sends the [analysis plan](LOCAL_NATIVE_EVALUATION.md#seal-an-analysis-plan) that the source
native plan sealed. Select v3 only for a consumer that reads it. v1 stays the default. The v1 and
v2 bytes do not change.

v3 is a preview. Eosa does not read v3 yet, and the exchange contract between goppi and Eosa does
not contain it. The v3 bytes can change until another tool that reads v3 is available.

```sh
goppi run export-paired --run own-change-1 --output /absolute/path/own-change-1-exchange \
  --exchange-format v3 --assignment-salt-output /absolute/path/own-change-1-assignment-salt --json
```

v3 uses the same salt rules as v2. `--exchange-format v3` requires `--assignment-salt-output`.

v3 is v2 with one change in `execution.json`:

- The execution document is `goppi.paired_run_exchange.execution.v3`.
- `execution.source` adds `analysis_plan` and `analysis_plan_digest`.

Every other part stays as in v2. The rows use `goppi.paired_run_exchange.row.v2`. The manifest
uses `goppi.paired_run_exchange.manifest.v1`. The trajectory companion is the v2 companion, so
`data.trajectory.format` is `"v2"`. `paired/schema.json` has its own exact v3 bytes. v3 selects the
[base or the extended schema](#base-and-extended-schema) as v2 does. The source repository keeps the
two files in `fixtures/conformance/paired-exchange-v3/`:

| File | SHA-256 | Bytes |
| --- | --- | --- |
| `schema.json` | `5e6ff45a7d6b095c5248bb558852f7874ddb9f8a3a6a7fd6adf0d4d553ae4cfa` | 25,086 |
| `schema.extended.json` | `946e5229875320a66b652454b8717b0e748a57a6a38a33f5302b1c705c9bdb40` | 25,606 |

`analysis_plan` is a copy of the sealed analysis plan. `analysis_plan.selection_input` is an
Eosa `statistics_selection_input.v1` declaration. Sealing applies the field ranges and the
cross-field checks of that Eosa contract, so Eosa accepts the declaration as input. Eosa can still
select no method for it. Test families, the primary specification and robustness options are
Goppi fields beside it. No key in the analysis plan is an Eosa result-value key.

The counts in `selection_input` are planned values, not observed counts. A consumer must count
`complete_cases` and `unavailable_slots` again from the exchange rows after the run. Eosa does
not do this recount yet.
`analysis_plan_digest` is the SHA-256 of two length-prefixed parts: the UTF-8 domain
`goppi:analysis-plan:v1` and the canonical JSON of `analysis_plan`. The source plan digest
(`execution.source.plan_digest`) covers both fields.

Export refuses v3 with `PAIRED_EXPORT_UNSUPPORTED_SOURCE` when the source plan has no analysis
plan. It writes no salt and no exchange in that case. Use v2 for such a run.

`goppi run verify-paired` recalculates `analysis_plan_digest` and refuses a mismatch. The verifier
cannot recalculate the plan digest, because the exchange does not contain the full plan. A fully
fabricated canonical closure can also pass this check. The analysis plan is a declaration. It is
not a result and it gives no approval.

The v3 export command result adds `analysis_plan_digest`. With `--human` it prints an
`Analysis plan:` line. For v3 input, `verify-paired` reports `data.format: "v3"`.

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

To see these codes, run the command with `--json` and read `data.storage_code`. For most of them, the
`--human` output shows only `COMMAND_FAILED`.

| Refusal | Next action |
| --- | --- |
| `PAIRED_EXPORT_UNSUPPORTED_SOURCE` | Inspect the run state and supported source scope. Export does not complete or resume a run for you. |
| `PAIRED_EXPORT_SOURCE_INVALID` | Preserve the original records and investigate the failed binding. Do not edit sealed records or reinitialize an integrity key to make validation pass. |
| `PAIRED_EXPORT_LIMIT_EXCEEDED` | Preserve the source; this version cannot export it within its bounds. No rows are silently omitted. |
| `PAIRED_EXPORT_OUTPUT_INVALID` | Check the requested parent/destination and choose a new directory outside the project. Treat any manifest-less prefix as incomplete. |
| `PAIRED_EXPORT_RESPONSE_MODELS_DIFFER` | The provider reported different model names for the two arms, or more than one name in an arm. See [different model names](#different-model-names). |
| `PAIRED_EXPORT_SELECTED_MODEL_CHANGED` | A harness extension selected another model or provider than the plan declares (including when both arms changed). See [different model names](#different-model-names). |
| `PAIRED_EXPORT_SALT_OUTPUT_INVALID` | v2, v3 and v4 only. Use a fresh normalized absolute `--assignment-salt-output` outside the project, under an existing writable parent and different from `--output`. Preserve any salt directory an interrupted export left and choose fresh paths for both. |

No refusal or successful export starts fresh runner attempts, consumes a grant, changes the harness
or writes into the source project's evidence store.

## Different model names

A provider can answer with different models in one run. The exchange has no field for the
[model names](REPORT_SCHEMA.md#response-model-names) that the provider reported, so its reader could
take a difference between the models for an effect of the change. Export therefore refuses a run in
two cases, before it writes a file or a salt:

- The two arms certainly had different names.
- An arm certainly had more than one name. "No other name" counts as one. This also applies when the
  two arms had the same names, because the names can still differ in each pair.

The result gives the names in `data.response_model`. Select a model name that the provider does not
replace, for example a name with a date, then make a new run with a new alias. You can still read the
first run with `goppi report --run <alias> --human`.

The export goes on in the other cases:

- No other name came in either arm. Goppi cannot tell if the provider reported the requested name or
  no name.
- Both arms had the same one other name.
- Both arms had only names that Goppi does not show (`redacted`). Goppi cannot tell if they were the
  same name, and `--human` shows a note.
- Goppi did not check the names of an arm, and the other arm did not have more than one name. If
  `data.response_model` is absent, Goppi did not check the names of either arm. A Claude Code run is
  different: it does not have this field, but it stops with `CLAUDE_MODEL_CHANGED` when an answer has
  another name than the plan.

The exchange files do not have the names, so tell the person who reads the files.

An extension in the harness can also select another model or provider than the one in the plan. The
exported files name only the model of the plan and have no field for another selected model. Export
(v1, v2 and v3) therefore refuses any Pi run with a confirmed selected-model change
(`selected_model.status: "other_model"`) with `PAIRED_EXPORT_SELECTED_MODEL_CHANGED` (exit code 3)
before it writes a file or a salt — **even when both arms selected the same other model**. The
refusal includes `data.selected_model`, and you can still read the run with
`goppi report --run <alias> --human`. Make both versions use the model of the plan, then make a new
run with a new alias.

If Goppi cannot confirm which models the harness selected (`selected_model.status: "cannot_tell"`,
for example because an attempt reached the time limit before its first model message), export
proceeds and prints a `Warning: Selected models: cannot tell...` line
(and includes `data.selected_model` in `--json`). Tell the person who reads the files.

Detection is limited to what Pi records: an extension that rewrites the request in
`before_provider_request`, rewrites the finished message in `message_end`, re-registers the same
provider name with another address, or calls a model outside Pi is not detected by Goppi, so export
cannot refuse it. See [selected models](REPORT_SCHEMA.md#selected-models).

## Optional paired statistics

Use a verified v2 or v3 exchange for the optional common paired method.
Select one evaluated stage and its split. Supply the versioned policy file.
The command reads evidence. It does not run an agent or change the stored run.

```sh
goppi run statistics-paired --exchange /absolute/path/exchange \
  --stage held_out --split confirm --policy /absolute/path/common-policy.json --json
```

Make the policy before you see the results. Eosa 0.0.6 or later can make one. The policy must be made
for the number of planned cases in the selected stage. Eosa reads only this number from the input
file, so write a file with placeholder cases: one entry with a unique `case_id` for each planned case.
Use this file only to make the policy. This example is for two cases:

```json
{
  "schema": "goppi_eosa.paired_binary_common_input.v1",
  "stage": "held_out",
  "split": "confirm",
  "primary_repeat_index": 0,
  "additional_repeat_slots_excluded": 0,
  "cases": [
    {
      "case_id": "placeholder-1",
      "baseline": { "status": "observed", "value": 0 },
      "candidate": { "status": "observed", "value": 0 }
    },
    {
      "case_id": "placeholder-2",
      "baseline": { "status": "observed", "value": 0 },
      "candidate": { "status": "observed", "value": 0 }
    }
  ]
}
```

`openssl rand -hex 32` prints 64 hex digits for the seed. Then run:

```sh
eosa statistics-paired --make-policy --input /absolute/path/placeholder-input.json \
  --seed-hex YOUR_64_HEX_DIGITS --json > common-policy.json
```

Add `--independent-units`, `--sign-flip-invariance`, `--fixed-sample` and
`--pre-outcome-uniform-sampling` only if each statement is true. The last one is not true if you
already saw the results. Without all four, the result is `not_measured`, and it names each missing
statement. For more than 100 cases, also add smaller values, such as
`--replicates 200 --sign-iterations 200`. Without them, eosa stops with `COMPUTATION_LIMIT_EXCEEDED`.

If the policy is for another number of cases, Goppi refuses it with exit code 3 and
`COMMON_PAIRED_INPUT_INVALID` in `data.storage_code`.

The command also accepts an explicit common input file.
This path does not authenticate the supplied cases.

```sh
goppi run statistics-paired --input /absolute/path/common-input.json \
  --policy /absolute/path/common-policy.json --json
```

The JSON `data` is a `goppi_eosa.paired_binary_common_report.v1` report. If two or more reasons block
the result, it is a `goppi_eosa.paired_binary_common_report.v3` report. A program that reads the
report must accept both versions. The published 0.0.6 releases wrote only v1. In this checkout,
Goppi refuses common input v2 containing `agent_build` or `unplanned_image` because neither
report schema can express those reasons. Use an `eosa statistics-paired` build that supports
input v2 and writes report v4. These report versions are separate from the sealed v4 exchange.
For v3 reports, upgrade the released eosa 0.0.6 ledger reader if it reports
`UNSUPPORTED_RESULT_SCHEMA`.
The report identifies the source, policy bytes, selected stage, and method.
Its `result` carries planned and complete counts, transitions, effect,
interval, and sign-flip test when measurement is available.
Observed binary `0` stays observed. A missing result or endpoint failure makes
the primary result `not_measured`. The old Goppi gate retains its own
endpoint scoring and Tango rule.

`reason` is the first reason that blocks the result. In v3, `reasons` names each one in a fixed
order. The `--human` text also names each one. This example has a missing result and a policy without
`--fixed-sample`:

```text
Optional paired statistics: not_measured (primary_unavailable, fixed_sample_unasserted)
```

A result of Goppi 0.0.6 names only the first reason. Run the command again to see the others.

Read the [common method and limits](STATISTICS_COMMON_POLICY_V1.md) and
[result version 3](STATISTICS_COMMON_REASONS_V3.md) before interpreting the optional result.
Human review remains required.
This statistic does not authorize merge or execution.
