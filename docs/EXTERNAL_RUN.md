# External run import

`goppi external` records results from a runner that Goppi did not start. It uses a separate private store at `.goppi/external/<alias>/`. The existing `assessment paired-*` commands keep their own records and behavior.

The commands for one stage are `list`, `declare`, `review`, `reserve`, `attach`, `grade`, `show`, `export-common`, and `export-paired`. They export the existing common paired input and a separate external paired exchange. The commands that start with `staged-` handle three gated stages. No command runs an external runner.

## Prepare the declaration

Create a private project-relative JSON file. Set its mode to `0600`. Set the mode of the folder that directly holds the file to `0700`. If the file is directly in the project folder, this is the project folder. Use the schema ID `goppi.external_run_spec.v1`. For example, these commands make the folder and set the two modes:

```sh
mkdir -p external-specs
chmod 700 external-specs
touch external-specs/run-1.json
chmod 600 external-specs/run-1.json
```

A new folder usually has mode `0755`. Then `goppi external declare` refuses a correct declaration with `EXTERNAL_SPEC_INVALID`. If you see this error, also check the modes of the file and its folder. The same rule applies to the review file, which gives `EXTERNAL_REVIEW_INVALID`, and to the files that you give to `goppi external staged-declare` and `goppi external staged-review`.

| Field | Required value |
| --- | --- |
| `import_alias` | A portable local name. A different declaration cannot reuse it. |
| `plan` | `shape: "single_stage"`. Use `same_batch` with `explore`, or `held_out` with `confirm`. |
| `runner` | `profile: "external_declared_v1"`, `runner_name`, `model_route`, `human_in_loop`, and `identity_assurance: "declared"`. |
| `arms` | `baseline` and `candidate` objects. Each has `kind` and `value`. The two values must differ. One `git_commit` value must not be the start of the other. |
| `cases` | One to 40 cases in bytewise ID order. Each case has `case_id`, `instruction`, `private_material`, `verifier_source`, `control_pass`, and `control_fail`. Each text has at most 1 MiB in UTF-8. The `instruction` must not be blank. |
| `repeats` | One to 10. The total number of slots cannot exceed 80. Each case has two arms. |
| `policy` | `attempt_policy`, `max_infra_retries`, `invariant_mismatch`, `nonce_pointer`, `answer_pointer`, `treatment_pointer`, `invariant_pointer`, `invariant_expected`, and `forbidden_pointers`. |

The default verifier is trusted CommonJS code. Goppi runs it with local host access during `grade`. Review the source before you submit the declaration. Goppi does not provide a sandbox for it. Do not put credentials in the spec or attached files. The spec file and the review file must name each object key once. The spec file has a maximum size of 8 MiB.

An omitted `verifier_profile` uses `operator_json_stdio_v1`. Its verdict origin is `external_judgment_transcribed`. Control checks do not prove that arbitrary verifier code recomputed the result. For a Goppi-owned exact string comparison, set `verifier_profile` to `goppi_exact_match_v1`. Set every case `verifier_source` to `goppi:exact-match:v1`. Goppi checks the two controls and compares the answer with the sealed private material. Only this path uses `goppi_verifier_recomputed`.

Run `goppi external declare --spec <project-relative-private.json> --json`. Save `data.spec_digest` from the result. A second call with the same spec returns `existing`. A different spec with the same alias is refused.

## Review and attach

Inspect the private spec outside the agent transcript. Write a private review JSON file with the same file and folder modes. Use the schema ID `goppi.external_review_declaration.v1`. Include `import_alias`, the returned `spec_digest`, `reviewer_id`, and an ISO `reviewed_at` value. Set `reviewed_private_material`, `acknowledged_unverified_runner_identity`, and `acknowledged_trusted_verifier` to `true`. These fields record an operator declaration. Goppi does not authenticate the reviewer.

Run `goppi external review --import <alias> --declaration <project-relative-private.json> --json`. A review is required before a reservation, attachment, or grade.

Run `goppi external reserve --import <alias> --case <id> --arm <baseline|candidate> --repeat <zero-based-index> --json` for each slot. Save the returned `nonce` outside the result file until your runner writes it. A retry needs `--retry-reason runner_crashed` or `--retry-reason environment_unavailable`. The policy limits retries.

The first reservation must omit `--retry-reason`. A retry reason is an operator declaration. It does not prove that the external runner started or failed.

Write each result as a private UTF-8 JSON file. Set mode `0600`. The file must be regular, single-link, owned by the current user, and at most 1 MiB. Put the returned nonce at `policy.nonce_pointer`. Put the answer and arm identity at their declared pointers. Put the fixed condition at `policy.invariant_pointer` when that pointer is present. The fixed condition is text of 1 byte to 1 KiB. For a longer condition, declare and attach its digest. Do not include any declared forbidden pointer.

Each pointer follows RFC 6901, so it can go through an array. An array index is `0` or a decimal number without a leading zero. For example, `/choices/0/message/content` reads the first item of `choices`. Write `~1` for `/` and `~0` for `~` in a key. An index outside the array means that the field is absent. A forbidden pointer checks only the item that it names, so declare one pointer for each item that can hold the field. If a forbidden pointer meets an array at a part that is not an index, such as `-` or `gold`, Goppi refuses the file with `EXTERNAL_FORBIDDEN_POINTER_UNREADABLE`.

The file must hold one JSON value without repeated object keys. The arm identity must be the full declared value. For a `git_commit` arm, it can also be a lowercase abbreviation of seven or more characters that matches one arm only. Goppi refuses a file that contains a known issued-token format. This check does not find every credential.

Run `goppi external attach --import <alias> --case <id> --arm <baseline|candidate> --repeat <index> --external-run-id <label> --file result=<absolute-private.json> --json`. Goppi checks the nonce, arm identity, forbidden pointers, size, link count, owner, mode, and read stability. It stores the exact UTF-8 text in a locally authenticated event. A second attachment with the same bytes returns `existing`. Different bytes are refused.

## Grade and use the common input

Run `goppi external grade --import <alias> --json`. Goppi runs the declared verifier against a positive control, a negative control, and each attached answer. An unfilled slot gives `setup_incomplete` and exit code 2. Use `--close-unattached` to close unfilled slots as missing. A closed import cannot accept another attachment.

Run `goppi external list --json` to see the stored aliases. Run `goppi external show --import <alias> --json` to inspect counts and fixed-condition findings. A finding becomes `mismatch: true` when an attached arm has another value than the expected one, even if the other arm is not attached. Add `--include-slots` to see event sequence numbers. In the `grade` result, `verifier_missing_slots` counts the slots without a verifier decision. Run `goppi external export-common --import <alias> --output <new-absolute-directory> --json` after closure. The output directory must be new and outside the project. Its parent must exist. It contains `common-input.json`.

The export also contains `slot-history.json` and `common-manifest.json`. The history distinguishes an unreserved slot, a reserved slot without attachment, and a slot whose declared retry limit was used. The manifest binds the exact bytes of the common input and history. A reserved slot without a graded result becomes `missing/unknown` in the common input. An unreserved slot becomes `missing/not_started`. Neither value proves that no hidden external run occurred.

`export-common` writes one 0 or 1 for each case and arm, from repeat 0. A slot without a score has a reason instead. The export does not have a comparison result (`better`, `unchanged`, or `worse`), an effect, or an interval. Declaration v1 has no result values.

Give that file and a separately reviewed common policy to `goppi run statistics-paired --input <absolute-common-input.json> --policy <absolute-policy.json> --json`. That command treats the input as operator supplied. Exit code 0 does not mean a statistical measurement exists. Read `data.result.state` and `data.result.reason`. One case and an unasserted `independent_units` flag produce `not_measured`.

Goppi proves that the stored declaration precedes its stored attachment. It does not prove that the declaration preceded the external execution. The runner identity and human review remain declarations. A matching fixed condition in both arms can still be wrong. Declare its expected value and inspect `condition_findings`. With `invariant_mismatch: "exclude"`, each attached arm of a wrong primary pair becomes `missing/unknown` in the common input. An arm without a result keeps its own reason. `export-paired` uses the same rule. Its rows do not have the reason `not_started`: an unreserved slot has the reason `unknown` and `slot_history.terminal_state: "not_started"`.

## Verify the external exchange

Run `goppi external export-paired --import <alias> --output <new-absolute-directory> --json` after closure. The output contains `paired/` and `trajectory/`. The paired directory has rows, execution, schema, and manifest files. The trajectory directory has a document, schema, and manifest. The format scope is `external_declared_paired_run`. The runner profile is `external_declared_v1`. Every trajectory unit is `unsupported`.

This exchange has one pass or fail value for each scored slot, and digests. A slot without a score has a reason instead. The exchange also has the fixed-condition text of the repeat 0 attachments. It does not have the attached files or the answers. It does not have a comparison result (`better`, `unchanged`, or `worse`), an effect, or an interval.

Run `goppi run verify-paired --input <absolute-exchange-directory> --json`. Read `data.verified`, `data.file_sha256`, `data.outcome_origin`, and `data.claims`. Verification checks the seven files, row order, slot keys, attachment and grade digest joins, counts, and external-only claims. It refuses native runner profiles, native capture claims, changed bytes, and mixed formats. It also refuses a fixed-condition finding whose `attached` value does not agree with the slot history of repeat 0.

Each external row records reservation status, reservation count, retry limit, terminal state, and outcome origin. The paired manifest binds the exact row bytes. The verification result returns the same slot history and origin in `data.slots`. An unjudged slot has `not_evaluated`. A graded row from the operator JSON verifier keeps the transcribed limitation.

`execution.verifier.profile` and `execution.verifier.outcome_origin` describe the configured verifier path. They do not count judgments. The actual counts are in `execution.counts.origin_counts` and the verification result `data.origin_counts`. Let N be planned slots, T transcribed slots, R directly recomputed slots, and U unjudged slots. Verification requires `T + R + U = N` and one row for each planned slot. `execution.claims.external_judgment_transcribed` is true only when `T > 0`. `transcription_coverage` is `none` for `T = 0`, `partial` for `0 < T < N`, and `all` for `T = N`. Goppi counts these values again from the rows. It refuses a conflicting execution summary.

For four unattached slots under the operator JSON profile, the configured origin is `external_judgment_transcribed`. The actual counts are `T = 0`, `R = 0`, `U = 4`. The claim is false and coverage is `none`. Four Goppi exact-match judgments give `T = 0`, `R = 4`, `U = 0`. The claim is still false. `execution_observed_by_goppi` stays false in both examples.

The verification result establishes a self-consistent content closure. It does not independently authenticate the project key or the external runner. It does not prove that the declaration preceded external execution. The trajectory has no observed native trace. The common input remains available through `export-common`. The Goppi `statistics-paired --exchange` path still accepts native exchanges only. eosa 0.0.7 reads this exchange with `eosa statistics-paired --external --exchange`. eosa 0.0.6 refuses it with `UNSUPPORTED_FORMAT`. For eosa `statistics-paired --input`, use the common input from `export-common`.

The repository test fixture is `tests/fixtures/external-paired-v1/`. Its seven file hashes are in `tests/fixtures/external-paired-v1.sha256`. A second fixture at `tests/fixtures/external-paired-v1-missing/` holds reserved, unreserved, retry-limited, and graded slots. Its hashes are in `tests/fixtures/external-paired-v1-missing.sha256`. A third fixture at `tests/fixtures/external-paired-v1-unjudged/` has four unjudged slots. Its hashes are in `tests/fixtures/external-paired-v1-unjudged.sha256`. All fixtures use synthetic pipe inspection answers. They contain no private case material or verifier source.

## Read through MCP or Pi

The read-only MCP tools are `goppi_list_external` and `goppi_get_external`. They list aliases and show the state. For an import with one stage, they also show counts and the number of fixed-condition mismatches. For a staged import, they show the state, the classification, the `reason_codes`, the `not_run_reason`, and the planned slots of each stage, and no number of mismatches. They omit private answers, verifier source, attached bytes, and the values of the fixed conditions. Use `/goppi-external` in Pi to list imports. Use `/goppi-external show --import <alias>` to read one. Pi gets the same: the number of mismatches for one stage, and the stage results for a staged import. To see the expected and observed values, use `goppi external show` in a terminal. The Pi command refuses declaration, attachment, and grading writes.

## Staged external gate

Use a separate staged declaration. Set `schema` to `goppi.external_staged_spec.v1`. Set `plan.shape` to `staged`. List the stages in this order: `same_batch`, `held_in`, `held_out`. Give each stage its cases, split, repeats, verifier profile, fixed-condition policy, statistics policy, and minimum meaningful improvement. Supply a sealed `gate_claim_policy` for all three stages. The held-out policy needs a nonce pointer. Keep case material and verifier source private.

Run `goppi external staged-declare --spec <project-relative-private.json> --json`. Review it with `staged-review --import <alias> --declaration <project-relative-private.json>`. For each stage, use `staged-reserve`, `staged-attach`, and `staged-grade` with `--stage <stage>`. Add `--close-unattached` to grade when you intend to close missing slots. Run `staged-gate --import <alias> --stage <stage> --json` after closure. Run `staged-show --import <alias> --json` to read the state. `available` means that no earlier gate blocks the stage. The first reservation also needs the stored review. `not_run` without a `not_run_reason` means that the stage before it has no gate yet. Add `--include-slots` to see which slots were reserved, attached, and graded. The `show` command also reads a staged import. The attachment rules above apply to each stage.

Goppi checks the stored declaration, attachments, grades, and stage evidence before it records a gate. It computes the three evidence signals from those records. Each stage evidence record counts transcribed, recomputed, and unjudged slots in `origin_counts`. The configured `outcome_origin` describes the verifier path. It does not count actual judgments. The next stage opens only when the prior gate is `screened`. A missing or unknown control blocks the next reservation. An arbitrary operator JSON verifier cannot establish the effect signal for screening. External held-out records never establish `confirmed`.

The gate uses the sealed `gate_claim_policy` for all three stages, also for `held_out`. If a `disqualifying` claim fails, the gate is `rejected`. If another claim fails, or a signal is `not_measured`, the gate is `indeterminate`. If all signals are `pass`, `same_batch` and `held_in` are `screened`. `held_out` is then `indeterminate` with the reason `external_origin_unverified`, because Goppi did not observe the execution. `staged-gate` and `staged-show` give the `reason_codes`. Always read them with the classification: they tell a last stage that became worse from one that Goppi only cannot confirm.

### How the signals are computed

Each signal is `pass`, `fail`, or `not_measured`. You can compute them again from `stages.json`.

| Signal | `pass` | `fail` | `not_measured` |
| --- | --- | --- | --- |
| `external_conditions` | Both arms of each case are attached in repeat 0, and no arm breaks the fixed condition. | At least one attached arm of repeat 0 breaks the fixed condition, even if the other arm is not attached. | All other results. |
| `external_controls` | Each slot of all repeats has a verifier decision (0 or 1). | Never. | At least one slot has no verifier decision. |
| `external_paired_effect` | All three conditions below are true. | The effect was measured, the plan can reach `alpha`, and at least one condition is false. | The effect was not measured, or the plan cannot reach `alpha`. |

The effect signal uses repeat 0 only. The effect, the interval, and the p-value come from the [common statistics policy](STATISTICS_COMMON_POLICY_V1.md#exact-calculation). The signal is `pass` when all of these conditions are true:

1. The effect is equal to or larger than `minimum_meaningful_improvement`.
2. The lower end of the interval is larger than 0.
3. The p-value is equal to or smaller than `alpha`.

The effect is not measured when one of these is true: the verifier profile is `operator_json_stdio_v1`, the stage has one case, a result of repeat 0 is missing, or one of `independent_units`, `sign_flip_invariance`, `fixed_sample`, and `pre_outcome_uniform_sampling` is `false`. If the policy for a broken condition is `exclude`, both arms of that case are missing in repeat 0.

Goppi does not use a fixed condition that breaks in repeat 1 or later. It does not change a signal, a result, or the gate. The value is in the row of the exchange, in `invariant_value`. But a missing verifier decision in a later repeat makes `external_controls` `not_measured`.

If the verifier gives no decision for a slot, the result of that slot is `missing/verifier`. If no `disqualifying` claim failed, the gate is `indeterminate`.

### Plan enough cases

Too few cases cannot reach `alpha`, even if every case improves. A stage with one case is always `not_measured`. For 2 to 12 cases, the smallest possible p-value is `2 / 2^n`, where `n` is the number of planned cases in the stage. Repeats do not count as cases.

| `alpha` | Smallest number of cases |
| ---: | ---: |
| 0.1 | 5 |
| 0.05 | 6 |
| 0.01 | 8 |
| 0.001 | 11 |

With 13 or more cases, the policy supplies the sign vectors. The smallest possible p-value is then `(e + 1) / (m + 1)`. Here `m` is the number of sign vectors, and `e` is the number of vectors in which all signs are equal. For example, `alpha` 0.05 with 64 vectors permits at most two such vectors.

Goppi does not refuse a plan that cannot reach `alpha`. The effect signal of its stage is `not_measured`, not `fail`. The gate is then `indeterminate` with the reason `claim_not_measured`, unless another claim failed. The output of `staged-gate` has `unreachable_effect` with the number of planned cases, the smallest possible p-value, and `alpha`. It does not have `unreachable_effect` in two cases, because the effect cannot be measured with any number of cases: the verifier profile is `operator_json_stdio_v1`, or one of the four statements of the statistics policy (for example `independent_units`) is `false`. A stage with one case also has none. The effect signal is `not_measured` in these cases too. `run verify-paired` applies the same rule. To measure the effect, declare a new import with more cases.

Run `goppi external staged-export --import <alias> --output <new-absolute-directory> --assignment-salt-output <new-absolute-directory> --json` after the last reached gate. The exchange has `stages.json`, `schema.json`, and `manifest.json`. The separate salt file is `assignment-salt.json`. Keep the salt private and separate from the exchange. The exchange binds a salted assignment commitment and records every planned stage. A blocked later stage has no rows and has a `not_run_reason`. `staged-show` gives the same reason for each stage that cannot run. A stage with a gate has no `not_run_reason` there. Every exported row has `unsupported` trajectory availability.

`stages.json` has the case IDs of all three stages in plain text, also for a stage that did not run. The salted commitment does not hide them from a person who has the exchange. Do not put private information in a case ID. If the held-out cases must stay unknown, do not share the exchange. Each attached row also has the SHA-256 of its file and the fixed-condition text.

Run `goppi run verify-paired --input <absolute-staged-exchange-directory> --json` to check the staged exchange. The verifier checks exact file bytes, stage order, slot rows, missing and reserved states, evidence digests, statistics, signals, and gate decisions. The event numbers must be unique, fit within the staged journal limit and the exact event range for the recorded review, reservation, attachment, grade, close, evidence, and gate events, and those of a later stage must be larger. It reports a self-consistent content closure. It does not independently authenticate the local journal or the external runner. It does not verify the separate assignment salt. It does not prove that the declaration preceded external execution. No released eosa version reads this staged format. eosa 0.0.6 cannot use it.

Fixed synthetic exchanges are in `tests/fixtures/external-staged-v1-normal/`, `tests/fixtures/external-staged-v1-blocked/`, and `tests/fixtures/external-staged-v1-verifier-missing/`. Their SHA-256 lists are beside them. The normal assignment salt is a separate synthetic fixture. The normal exchange has 18 unsupported rows and gates `screened`, `screened`, `indeterminate`. The blocked exchange has six rows and two `not_run` stages. The third exchange also has two `not_run` stages. The verifier gave no decision for two of its six slots.

## Read a refusal

A refused command returns a fixed `failure_code` and a `remediation`. They contain no path and no stored text. If two commands write to one import at the same time, one of them can get `EXTERNAL_IMPORT_CHANGED`. Goppi stored nothing for that command. The exit code is 2 when a review, a slot, or an earlier gate is missing. It is 3 for other refusals. Use `--human` for a short text form. The text form of `reserve` includes the nonce.

`EXTERNAL_JOURNAL_TEMPORARY_FILE` means that a command is writing now, or that a command stopped before its end. A stopped command can leave a file in `.goppi/external/<alias>/events/` whose name starts with a dot and ends in `.tmp`. Goppi does not delete this file. Wait until no other `goppi external` command runs. Then delete only that file, and run `goppi external show --import <alias> --include-slots --json` to see if the stopped command stored its result.

`run verify-paired` returns its code in `data.storage_code`. For `PAIRED_VERIFY_INPUT_INVALID`, `EXTERNAL_PAIRED_EXCHANGE_INVALID`, and `EXTERNAL_STAGED_EXCHANGE_INVALID`, it also returns a `remediation`.

## Limits of this record

Goppi compares case IDs, not case content. It does not notice if two case IDs have the same content, or if a `held_out` case repeats a `held_in` case under another ID. The person who writes the declaration must check this. The statistics policy also comes from that person. With 13 or more cases, favorable sign vectors or bootstrap rows can make the effect signal `pass`. Goppi cannot prove that they were sampled uniformly. The staged exchange does not show the identity of the two arms or the `attempt_policy`.

A person who can change the project files can delete the last event files. Goppi does not notice, and the import continues from the event before them. This applies to a single-stage and to a staged import.

The read-only MCP tools and Pi command show staged state and gate outcomes. They do not reserve, attach, grade, or gate. Existing native paired and trajectory v1 and v2 schema bytes remain unchanged.
