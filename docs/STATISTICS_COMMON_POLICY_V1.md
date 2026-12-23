# Optional common paired statistics, version 1

Status: joint pin proposal, 2026-12-15.
The policy schema is `goppi_eosa.paired_binary_common_policy.v1`.
The input schema is `goppi_eosa.paired_binary_common_input.v1`.
The method is `paired_case_mean_percentile_sign_flip.v1`.
The result schema is `goppi_eosa.paired_binary_common_result.v1`.
Existing Goppi gates and Eosa `paired_binary_policy.v1` keep their meanings.
This method is advisory. Human review remains required.

## Admission and case order

Both CLIs accept `--input COMMON_INPUT` or `--exchange DIR --stage STAGE
--split SPLIT`. These input modes are mutually exclusive.
The first mode is operator-supplied data. It makes no source authentication
claim. The second mode accepts one verified Goppi v2 exchange.
Goppi also accepts a verified v3 exchange. Eosa does not read v3.
Select one `evaluated` stage and require `--stage` and `--split` in that mode.
`same_batch` and `held_in` use `explore`.
`held_out` uses `confirm`. Reject a stage/split mismatch.
Goppi verifies the v2 exchange before it projects cases.
Eosa reuses the verified capture in `audit_captured_goppi_trajectory`.
Do not reconstruct rows from the existing audit JSON.
Eosa's existing `paired_binary_input.v1` and command remain unchanged.
An adapter from that input to the new common input can be added later.

The common input is a strict JSON object. It contains `schema`, `stage`,
`split`, `primary_repeat_index`, `additional_repeat_slots_excluded`, and
`cases`. The schema is `goppi_eosa.paired_binary_common_input.v1`.
The stage is `same_batch`, `held_in`, or `held_out`. The split is `explore`
or `confirm` and must match the stage. The primary index is literal `0`.
The excluded-slot count is an integer in `0..9007199254740991`.
`cases` is a nonempty
array of `{case_id, baseline, candidate}` objects.
Read at most `8,388,608` raw bytes for the common input file.
Read at most `33,554,432` raw bytes for the policy file.
Count UTF-8 bytes, including JSON whitespace, before parsing.
Limit each JSON document to 16 nested object or array containers.
The root container has depth 0. Each child container adds 1.
Classify an exceeded byte or depth limit as `invalid_input` in common CI.
Keep each CLI's existing error envelope and exit code.
The verified exchange retains its existing bounded seven-file reader.
Each arm is exactly one of these strict objects:

```json
{"status":"observed","value":0}
{"status":"missing","reason":"verifier_infra"}
{"status":"endpoint_failure","reason":"agent_timeout"}
```

The `observed` value is exactly integer `0` or `1`.
The `missing` reason is one of `infra`, `verifier_infra`,
`exhausted_retries`, `not_started`, `verifier`, `unknown`, or `abstained`.
The `endpoint_failure` reason is `agent_timeout`, `agent_budget`, or
`agent_answer`. Keep the source reason without a free-text reinterpretation.
Do not use Eosa's free-text `source_reason` as a structural status.

Require a unique planned baseline slot and candidate slot for every case.
Use primary repeat `0`. Count extra repeats separately and exclude them from
the effect and test. Sort case IDs by unsigned UTF-8 byte order. Do not
normalize Unicode or use a locale sort. Reject duplicate case IDs and slot
keys. Reject a missing expected row in an exchange. Keep an observed binary
`0` distinct from an unavailable result. Reject a scalar value.

For this method, Goppi `endpoint_failure` has no observed value.
Keep its original reason: `agent_timeout`, `agent_budget`, or `agent_answer`.
Goppi's old gate still scores that endpoint as false under its old method.
Keep Goppi `missing` reasons: `infra`, `verifier_infra`,
`exhausted_retries`, and `not_started`.
Keep Eosa `unknown` and `abstained` as unavailable source statuses.
An unavailable primary slot makes this method `not_measured`.
Do not infer an outcome from a score or aggregate count.

## Required policy fields

The policy is a strict JSON object with exactly these fields:

| Field | Type and rule |
| --- | --- |
| `schema` | Literal `goppi_eosa.paired_binary_common_policy.v1`. |
| `method` | Literal `paired_case_mean_percentile_sign_flip.v1`. |
| `alpha` | Finite number strictly between `0` and `0.5`. Binary64 must also satisfy `alpha/2>0`, `1-alpha/2<1`, and `1-alpha<1`. Otherwise the policy is `invalid_input`. The interval confidence is `1-alpha`. |
| `case_order` | Literal `utf8_bytewise_ascending`. |
| `independent_units` | Boolean declaration. It must be `true` for a measured read. |
| `sign_flip_invariance` | Boolean declaration. It must be `true` for a measured read. |
| `fixed_sample` | Boolean declaration. It must be `true` for a measured read. |
| `pre_outcome_uniform_sampling` | Boolean declaration. It states that bootstrap indices and, when used, sign vectors were selected uniformly before outcomes were read. It must be `true` for a measured read. |
| `bootstrap_replicates` | Integer `B` in `[64, 10000]`. It equals the number of `bootstrap_indices` rows. |
| `bootstrap_indices` | `B` arrays. Each array has planned case count `N` zero-based integers in `[0,N)`. Repeated indices are allowed and meaningful. Repeated rows are allowed. |
| `sign_flip_iterations` | Required only when `N>12`. Integer `M` in `[64, 10000]`. It equals the number of `sign_vectors` rows. |
| `sign_vectors` | Required only when `N>12`. Each of `M` arrays has `N` entries, each exactly `-1` or `1`. Repeated vectors are allowed. |
| `max_work` | Integer in `[1,1000000]`. Require `B*N + (N<=12 ? 2^N*N : M*N) <= max_work`. |

For `N<=12`, reject `sign_flip_iterations` and `sign_vectors`.
For `N>12`, reject either field when it is absent.
Require `N` in `[1,10000]`. Zero cases are a structural input error.
One planned case is valid input with a `not_measured` result.
Reject noninteger indices, wrong row lengths, and values outside bounds.
Validate the complete policy shape before calculating a result.
The serialized matrices are normative. A recorded RNG seed is provenance only.
The pre-outcome declaration is not independent proof of uniform sampling.
An operator can choose favorable matrices. Keep this limitation in the report.

## Exact calculation

For every complete case, set `d_i = candidate_i - baseline_i`.
Count transitions as `fail_fail`, `fail_pass`, `pass_fail`, and `pass_pass`.
The effect is `sum(d_i)/N` when all `N` primary cases are complete.
Use each bootstrap row to select `N` differences with replacement.
Compute the mean of each row. Sort the `B` means numerically.
For a quantile at probability `p`, use `h=(B-1)*p`.
Interpolate between the values at `floor(h)` and `ceil(h)`.
The lower probability is `alpha/2`. The upper is `1-alpha/2`.
This is `percentile_linear_v1`. It is not a Tango interval.

The observed test statistic is `abs(sum(d_i))`.
For `N<=12`, enumerate all `2^N` sign vectors.
For `N>12`, use the supplied `sign_vectors` in their listed order.
An extreme vector has `abs(sum(sign_i*d_i)) >= observed`.
For exact enumeration, `p=extreme/2^N`.
For supplied vectors, `p=(extreme+1)/(M+1)`.
This is a two-sided sign-flip test, not directional McNemar.
Set `test_decision` to `reject_null` when `p<=alpha`.
Set it to `retain_null` otherwise. This is not product approval.
For all-zero differences, the effect and interval are zero and `p=1`.

## Common result and errors

Emit a strict `goppi_eosa.paired_binary_common_result.v1` object with:

| Field | Meaning |
| --- | --- |
| `schema`, `method`, `state`, `reason` | Exact IDs above and `measured` or `not_measured`. `reason` is `null` when measured. |
| `stage`, `split`, `primary_repeat_index` | Selected stage, split, and literal `0`. |
| `counts` | Integers `planned_cases`, `complete_cases`, `missing_cases`, `planned_slots`, `observed_zero_slots`, `observed_one_slots`, `endpoint_failure_slots`, `missing_slots`, and `additional_repeat_slots_excluded`. |
| `transitions` | Complete-case integer counts `fail_fail`, `fail_pass`, `pass_fail`, `pass_pass`. Their sum equals `complete_cases`. |
| `unavailable_by_reason` | Array of `{source_status, reason, count}` sorted by UTF-8 bytes of status, then reason. Preserve the source reason. Use `unknown` or `abstained` as the reason for those Eosa missing statuses. |
| `effect` | Finite candidate-minus-baseline mean, or `null` when `not_measured`. |
| `direction` | `positive`, `zero`, or `negative` from the integer sign of `fail_pass-pass_fail` when measured; otherwise `null`. Do not derive it from a rounded effect. |
| `interval` | `{method:"percentile_linear_v1", level:1-alpha, low, high, replicates:B}` when measured; otherwise `null`. |
| `test` | `{method:"sign_flip_abs_sum_v1", alternative:"two_sided", mode:"exact"|"supplied_monte_carlo", extreme, total, p_value, test_decision}` when measured; otherwise `null`. |
| `human_review`, `merge_authorized`, `execution_authorized` | Literals `required`, `false`, `false`. |

`planned_slots=2*planned_cases` for the selected primary repeat.
`observed_zero_slots + observed_one_slots + endpoint_failure_slots + missing_slots`
equals `planned_slots`.
`missing_cases=planned_cases-complete_cases`.
When any case is unavailable, set `state=not_measured`.
Keep counts, transitions, and reasons. Set effect, interval, and test to `null`.
A false assumption also gives `not_measured` with those null fields.
Choose one `reason` in this priority order: `insufficient_cases` for `N=1`,
`primary_unavailable`, `independent_units_unasserted`,
`sign_flip_invariance_unasserted`, `fixed_sample_unasserted`, and
`pre_outcome_uniform_sampling_unasserted`. All are fixed enum values.
Structural policy and input errors take precedence over a result.

Structural invalidity is an input error, not `not_measured`.
Goppi keeps its CLI refusal envelope. Eosa exits `2` and writes
`evidence_error.v2` to standard error. A saved Eosa record diagnostic keeps
`evidence_error.v1`. Normalize the two CLI refusals to
`invalid_input` only in the cross-language CI comparison.
Do not add `invalid_input` to the successful common result schema.

Both CLIs return the common result inside a strict
`goppi_eosa.paired_binary_common_report.v1` wrapper.
The wrapper includes `source.kind` as `operator_supplied` or
`verified_goppi_exchange`.
For operator input, `source.identity` is `sha256:<hex>` over the exact input
file bytes and `source.identity_scope` is `input_file_bytes`.
For a verified exchange, `source.identity` is the paired manifest's
`content_digest` and `source.identity_scope` is `paired_manifest_content`.
Set `source.portable_content_verified` to `true` only for a verified exchange.
Set `source.authentication` to `not_independently_verified` in both modes.
The wrapper includes `policy.file_sha256` over the exact policy file bytes.
It includes `selection.stage`, `selection.split`, and literal
`selection.primary_repeat_index=0`.
The wrapper includes `limitations` with the fixed strings
`source_authentication_not_independently_verified`,
`independence_not_verified`,
`resampling_declaration_not_verified`, and
`statistical_result_advisory` in that order.
The wrapper's `result` is the common result above.
Compare the wrapper's source kind, identity, policy hash, and selection
exactly when both CLIs read the same files. The CLI's own envelope can differ.

## Precision and fixtures

Compare IDs, states, counts, transitions, reasons, and decisions exactly.
Compare effect, interval endpoints, and p-value within absolute `1e-12`.
Compare finite JSON numbers only. Do not round before a decision.
Equality at the p threshold rejects the null. A value below the strict
Goppi Tango lower-bound threshold does not establish non-inferiority.
Fail CI if decisions differ at a threshold, even when numbers meet tolerance.

The complete 12-case fixture supplies 64 bootstrap rows and exact signs.
The complete 13-case fixture supplies 64 bootstrap rows and 64 sign vectors.
The held-out missing fixture has 11 of 12 complete pairs.
Keep an observed `0` in that fixture. Keep both missing arm reasons.
The complete-pair read is `not_measured`; report the planned-`N` sensitivity
bound in a separate versioned result. It is not part of this common result.
Use the same seven-file verified exchange in installed CI.
The zero-difference fixture has a measured zero effect and p-value `1`.
The negative fixture checks the candidate-minus-baseline direction.
The endpoint fixture keeps one `agent_timeout` as unavailable.
The equal and one-ULP-below fixtures check the p decision boundary.
The invalid fixture table tests duplicate IDs, scalar input, matrix shape,
missing signs, work limits, and zero planned cases.
Run `python3 scripts/verify-statistics-fixture-matrices.py` from the
repository root to reproduce the committed matrices from their stated
Python seeds. The matrices in JSON, not the seeds, govern calculation.
Run `Rscript scripts/statistics-r-reference.R` in R 4.5.2 with PropCIs
0.3-0 and jsonlite 2.0.0 to verify the reference values and decisions.
