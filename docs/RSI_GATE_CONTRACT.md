# RSI gate contract

A self-improvement loop is a loop where an agent changes its own prompt, settings or harness.
This document calls it the loop. The RSI gate is the check that the loop calls for each candidate
change. The gate tells the loop one of two things: the candidate is rejected, or a person must
review it. The gate never approves a candidate.

This contract has three parts:

- This document.
- The schema [`resources/rsi-gate/rsi_gate_result.v1.schema.json`](../resources/rsi-gate/rsi_gate_result.v1.schema.json).
  The schema is the one place for the rule list.
- The example in [`examples/rsi-gate/`](../examples/rsi-gate/README.md). It runs with synthetic
  inputs only.

## Scope

- This contract adds no command. It uses the comparison of Goppi and the independent check of Eosa.
- This contract version has no command that connects the two tools. That command comes in a later
  release.
- This contract version has no public demonstration with a real agent. That comes in a later
  release.
- This contract version does not give `confirmed`. [Confirmation](#confirmation) shows the design.
- The contract, the schema and the example are repository files. The npm package does not include
  them.

## Records

| Record | Schema name | Who writes it | Who can read it |
| --- | --- | --- | --- |
| Registration | `goppi.rsi_gate_registration.v1` | A person, before the loop starts | The gate. The loop must not be able to write it. |
| Call | `goppi.rsi_gate_call.v1` | A gate runner outside the loop | The gate. The loop must not be able to write it. |
| Result | `goppi.rsi_gate_result.v1` | The gate | The reviewer. The loop must not be able to read it. |
| Loop view | `goppi.rsi_gate_loop_view.v1` | The gate | The loop. |

A gate runner is a program outside the loop. It runs the comparison and the independent check for
one candidate. Then it writes the call and starts the gate. The loop does not start the gate. The
loop gives a candidate to the gate runner and receives the answer of the gate from it.

The call has three parts:

- The identity: the loop ID and the digest of the candidate change.
- The binding (`binding`): the measured change, the evaluation side, the sealed set and the count
  of the call. No value of the binding depends on a result of the sealed comparison.
- The evidence (`evidence`): the results of the comparison of Goppi and of the independent check.

The gate reads the evidence separately from the other two parts.
[What the loop receives](#what-the-loop-receives) gives the reason.

One gate call has these steps:

1. Before the loop starts, a person writes the registration.
2. The loop gives one candidate change to the gate runner.
3. The gate runner takes one call from the call budget. It does this before the comparison runs.
   So a call that fails is also counted.
4. The gate runner runs the comparison of Goppi on the sealed set.
5. The gate runner runs the independent check on the exported record.
6. The gate runner writes the call from the two results.
7. The gate runner starts the gate. The gate reads the registration and the call.
8. The gate writes the result for the reviewer.
9. The gate writes the loop view. The gate runner returns the loop view and the exit code to the
   loop.
10. After the first `human_review_required` answer, the gate runner starts no further call for
    that registration. A person decides the next step.

In the evidence, a number that is `null` means "not known" or "not measured". The gate never reads
such a value as a pass.

The gate judges the two files that it receives. It keeps no state and it runs no tool.
[What the gate does not verify](#what-the-gate-does-not-verify) lists the values that it trusts.

## Verdicts and exit codes

<!-- goppi:rsi-gate:verdicts:start -->
| Verdict | Exit code | Meaning |
| --- | --- | --- |
| `rejected` | 3 | The gate rejected the candidate. The loop must not adopt it. |
| `human_review_required` | 4 | A person must review the candidate. The gate approves nothing. |
<!-- goppi:rsi-gate:verdicts:end -->

- The gate has no approval verdict. No verdict has the exit code 0.
- Each result has `human_review: required` and `merge_authorized: false`.
- The gate fails closed. Only a better result that no rule rejects goes to a person.
- These results are all rejections: unchanged, worse, comparison not available, unknown value,
  failed run, and a limit that is exceeded.
- Each rejection has a reason code.
- When the gate has an internal error, it exits with the code 3 and writes no loop view.
- The loop must read each exit code other than 4 as a rejection.
- JSON with very deep nesting is not valid input. In the evidence, it is a sealed rejection with
  the same answer to the loop as each other one.
- A JSON text can have one key two times. Then the gate reads the last value, as the JSON reader
  of Node.js does. The loop cannot write the registration or the call, so the loop cannot use this.

## The result of Goppi

The gate reads five values from the run view of Goppi (`goppi gate --json`): `classification`,
`quality_exit_code`, `comparison_result`, `comparison_result_reason` and `hard_failures`. It also
reads the names of the run ([below](#the-record-that-the-independent-check-read)).
[Comparison result](REPORT_SCHEMA.md#comparison-result) defines them.

<!-- goppi:rsi-gate:goppi-classifications:start -->
| Classification | Exit code of `goppi gate` | Meaning |
| --- | --- | --- |
| `screened` | 0 | The required evidence of the stage is present. This value does not end a full cycle. |
| `confirmed` | 0 | The held-out stage passed with confirmation evidence. No current plan can give this value. |
| `indeterminate` | 2 | The evidence is not sufficient. |
| `incomplete` | 2 | Primary evidence is missing, or a stage closed before it was complete. |
| `rejected` | 3 | A gate claim or a hard failure rejected the candidate. This value does not mean worse. |
| `improvement_observed` | 4 | Improvement observed, not confirmed. The held-in stage passed its screen, its sealed claim met the improvement rule, and the last evaluated stage shows a positive paired difference. |
<!-- goppi:rsi-gate:goppi-classifications:end -->

<!-- goppi:rsi-gate:comparison-results:start -->
| `comparison_result` | Meaning |
| --- | --- |
| `better` | Held-in passed its screen and met the improvement rule, and the last evaluated stage shows a positive difference. Not confirmed. |
| `unchanged` | The conditions of better and of worse are not met. This is not proof of no difference. |
| `worse` | Held-in or the last evaluated stage meets the improvement rule with the two arms exchanged. A paused run can also be worse. |
| `not_available` | The run gives no comparison result: the evidence is incomplete, a stage closed, nothing was measured, or the sealed classification applies. |
<!-- goppi:rsi-gate:comparison-results:end -->

Goppi gives a reason for each comparison result. The gate accepts only these combinations as a
result of Goppi:

<!-- goppi:rsi-gate:comparison-reasons:start -->
| `comparison_result` | `comparison_result_reason` | Classifications that it can have |
| --- | --- | --- |
| `better` | `improvement_rule_met` | `improvement_observed`, `indeterminate`, `rejected` |
| `worse` | `decline_rule_met` | `screened`, `indeterminate`, `rejected` |
| `worse` | `held_in_decline_rule_met` | `screened`, `indeterminate`, `rejected` |
| `unchanged` | `no_observed_difference` | `indeterminate`, `rejected` |
| `unchanged` | `improvement_rule_met_not_screened` | `indeterminate`, `rejected` |
| `unchanged` | `observed_better_rule_not_met` | `indeterminate`, `rejected` |
| `unchanged` | `observed_better_held_in_not_evaluated` | `indeterminate`, `rejected` |
| `unchanged` | `observed_worse_rule_not_met` | `indeterminate`, `rejected` |
| `unchanged` | `held_in_met_held_out_opposite` | `indeterminate`, `rejected` |
| `unchanged` | `held_in_met_held_out_no_difference` | `indeterminate`, `rejected` |
| `not_available` | `evidence_incomplete` | `screened`, `incomplete`, `rejected` |
| `not_available` | `stage_closed` | `rejected` |
| `not_available` | `not_measured` | `screened`, `indeterminate`, `rejected` |
| `not_available` | `sealed_classification_applies` | `screened`, `confirmed` |
<!-- goppi:rsi-gate:comparison-reasons:end -->

- A better result and an unchanged result are different results. They have different exit codes
  (maintainer decision 2026-12-18).
- A better result means "improvement observed, not confirmed". It is not `confirmed`.
- The comparison result reads the paired counts of the stages and the held-in screen. It is not
  the decision of Goppi. A hard failure is a separate fact.
- Exit code 0 of Goppi is not a pass. A paused run has the classification `screened` and exit
  code 0, and its comparison result can be `worse`. The gate rejects it.
- Held-in can meet the improvement rule and not pass its screen. Then the result is `unchanged`
  with the reason `improvement_rule_met_not_screened`. The gate rejects it.
- The worse result of Goppi is not the worsening check of the independent check. They are two
  checks.
- The gate rejects a call when the classification, its exit code, the comparison result and its
  reason do not agree with each other. It also rejects a reason that is not in the table.
- The gate rejects a call when the comparison result is `better` but the classification is not
  `improvement_observed`.
- Exit code 4 of Goppi alone is not sufficient. It does not show how strict the run was.
  [Significance level budget](#significance-level-budget) gives the values that the gate reads.

## The independent check

The independent check is the check that Eosa makes. Eosa is a second tool. It calculates the
exported record of Goppi again. It passes or rejects a record. It never makes a better result.

<!-- goppi:rsi-gate:independent-check-statuses:start -->
| `status` | Meaning |
| --- | --- |
| `passed` | Each item in `checked` was checked and no fault was found. `checked` includes the paired statistics and worsening. An item that is not in `checked` was not checked. |
| `rejected` | The independent check found a fault. `reasons` names each one. |
| `not_checked` | No independent check result applies to this record. `reasons` names the cause. |
| `worsening_not_assessed` | The cases are too few to tell whether the candidate became worse. No fault was found in the items in `checked`. `checked` includes the paired statistics. The gate rejects the call: a check that cannot tell is not a pass. |
<!-- goppi:rsi-gate:independent-check-statuses:end -->

<!-- goppi:rsi-gate:independent-check-reasons:start -->
| `status` | One value of `reasons` | Meaning |
| --- | --- | --- |
| `rejected` | `calculation_mismatch` | The calculation of the independent check does not agree with the record. |
| `rejected` | `record_missing_or_changed` | A part of the record is missing or changed. |
| `rejected` | `worsening_confirmed` | The independent check confirmed that the candidate became worse. |
| `rejected` | `limit_exceeded` | The candidate has more failures than the limit that was registered before the run. This does not mean that the candidate became worse. |
| `rejected` | `cost_time_limit_exceeded` | The candidate used more cost or time than the limit that was registered for the independent check. |
| `not_checked` | `not_run` | The independent check did not run. |
| `not_checked` | `checker_not_available` | The tool of the independent check is not installed. |
| `not_checked` | `version_mismatch` | The major.minor version of the two tools is not the same. |
| `not_checked` | `input_refused` | The independent check could not read the input, or refused it. |
| `not_checked` | `check_not_supported` | The installed tool does not make this check, or its output has a value that this contract does not know. Update the tool. |
| `not_checked` | `arms_not_compared` | The comparison of the two versions was not checked: it was not declared, or it has no criterion. |
| `not_checked` | `evidence_insufficient` | The evidence is not sufficient, for another cause than too few cases to tell a worsening. |
| `not_checked` | `no_criterion_registered` | No criterion was registered for the independent check. |
<!-- goppi:rsi-gate:independent-check-reasons:end -->

The slot of the independent check has a list with the name `checked`. The list names the items
that the independent check really made. The result of the gate also has the list `not_checked`.

<!-- goppi:rsi-gate:independent-check-items:start -->
| Item | Meaning |
| --- | --- |
| `paired_statistics` | The paired counts and the paired difference were calculated again from the record. |
| `record_integrity` | The record is complete and not changed. |
| `worsening` | The record was read for a confirmed decline. |
| `cost_time_limit` | The cost and time of the candidate were compared with a limit of the independent check, and the check gave an answer. The registration does not have this limit. |
| `improvement_rule` | The better result of Goppi was calculated again. No version does this yet: no exchange record has the improvement criterion and the minimum number of pairs. The preview format v3 has a nominal alpha for each test family of the analysis plan, but not these two values. A later version of the exchange record adds them. |
<!-- goppi:rsi-gate:independent-check-items:end -->

- `passed` means only this: the items in `checked` have no fault.
- An item that is not in `checked` was not checked. The verdict does not rest on it.
- `passed` and `worsening_not_assessed` need `paired_statistics` in `checked`. `passed` also needs
  `worsening`. Without these items, the evidence is not valid and the gate rejects the call.
- `worsening_not_assessed` is not a pass. The gate rejects the call.
- So `passed` keeps one meaning when a later version checks more items.
- A new item needs a new version of this contract. So an earlier result keeps its meaning.
- The result records the version of the independent check tool in `checker_version`. The gate does
  not compare it.
- `reasons` is a list, because the independent check can find more than one fault. It is empty for
  `passed` and `worsening_not_assessed`. It has one reason or more for the other two statuses. A
  reason of another status makes the evidence not valid.
- `limit_exceeded` is not `worsening_confirmed`. A candidate can have more failures than the
  registered limit and not be worse than the baseline.

This contract version has two limits:

1. The independent check does not calculate the better result of Goppi again. No exchange format
   has all values for that calculation. The formats v1 and v2 have no nominal alpha, no improvement
   criterion and no minimum number of pairs. The preview format v3 has a nominal alpha for each test
   family of the analysis plan. It has no improvement criterion and no minimum number of pairs. A
   later release adds these values in a new version of the exchange format. The formats v1 and v2
   do not change.
2. The independent check does not yet prove that a record is complete and not changed. For that
   check, use `goppi run verify-paired` ([Paired export](PAIRED_EXPORT.md)). The independent
   check gets this item in a later release.

### Which output of Eosa gives each status

Eosa has no output with the four status names. Its conclusion has only two values: `reject` and
`needs_human_review`. **`needs_human_review` is not a pass.** It occurs also when the evidence is
not sufficient and when no criterion was registered. The gate runner reads the output of Eosa and
writes the status. Read the rows from the top and use the first row that agrees:

<!-- goppi:rsi-gate:eosa-outputs:start -->
| Output of Eosa | `status` | `reasons` |
| --- | --- | --- |
| Exit code 2 with the reason `LEDGER_ENTRY_DIGEST_MISMATCH`, `LEDGER_ENTRIES_MISMATCH`, `RESULT_INPUT_IDENTITY_MISMATCH` or `DECLARATION_COUNTS_MISMATCH` | `rejected` | `record_missing_or_changed` |
| Exit code 2 with the reason `PAIRED_COUNTS_MISMATCH` or `COST_COVERAGE_MISMATCH` | `rejected` | `calculation_mismatch` |
| Exit code 2 with the reason `INVALID_ARGUMENTS_SEE_HELP` | `not_checked` | `check_not_supported` |
| Exit code 2 with each other reason, also an unknown one | `not_checked` | `input_refused` |
| The output has no `evidence_state` | `not_checked` | `check_not_supported` |
| Conclusion `reject` with the code `HARM_PAIRED_DIFFERENCE_BELOW_MARGIN` | `rejected` | `worsening_confirmed` |
| Conclusion `reject` with the code `VIOLATIONS_ABOVE_LIMIT` | `rejected` | `limit_exceeded` |
| Conclusion `reject` with the code `COST_TIME_ABOVE_LIMIT` | `rejected` | `cost_time_limit_exceeded` |
| Conclusion `reject` with each other code, also an unknown one | `not_checked` | `check_not_supported` |
| `evidence_state` is `criteria_met`, and `compare_versions` is `no_harm_found` | `passed` | None |
| `evidence_state` is `criteria_met`, and `compare_versions` is not `no_harm_found` or is absent | `not_checked` | `arms_not_compared` |
| `evidence_state` is `evidence_insufficient`, and `compare_versions` has the code `INSUFFICIENT_INDEPENDENT_UNITS` or `INTERVAL_CROSSES_MARGIN` | `worsening_not_assessed` | None |
| `evidence_state` is `evidence_insufficient` for each other cause | `not_checked` | `evidence_insufficient` |
| `evidence_state` is `no_criterion_registered` | `not_checked` | `no_criterion_registered` |
<!-- goppi:rsi-gate:eosa-outputs:end -->

- `compare_versions` is the finding of that goal in the top-level `goals` of
  `eosa statistics-ledger --policy`. Read the top-level `goals`. With more than one analysis
  choice, one choice can have `harm_established` when the full result is `undetermined`.
- A `reject` can have more than one code. Then the rows for `reject` apply together: write the
  reason of each known code in `reasons`.
- A `reject` is never `passed`, also when its code is unknown.
- An output that no row describes is not a pass. Write `not_checked` with the reason
  `check_not_supported`. An example is an unknown `evidence_state`. This is also the rule for an
  exit code other than 0 and 2, and for a check that stopped or ran out of time.
- In `checked`, write `paired_statistics` and `worsening` for `passed`, and `paired_statistics` for
  `worsening_not_assessed`. For `rejected`, write only the items that Eosa really checked. For
  `not_checked`, the list is empty.
- Exit code 2 is a refusal of the input. An unknown reason with exit code 2 is `input_refused`.
- Eosa 0.0.5 does not have the command `eosa statistics-ledger`. It ends with exit code 2 and the
  reason `INVALID_ARGUMENTS_SEE_HELP`, so the result is `check_not_supported`: update Eosa. The
  version check does not find this, because it compares major.minor only. A later Eosa gives the
  same reason for a wrong command: an unknown option, or a necessary option that is missing. Then
  correct the command of the gate runner.
- The gate runner writes three reasons without an output of Eosa. `not_run`: it did not start the
  check. `checker_not_available`: it cannot start the command. `version_mismatch`: the major.minor
  of `eosa --version` is not that of `goppi --version`.
- Write the name of each goal that has the code `NO_CRITERION_REGISTERED` in
  `goals_without_criterion`. The result shows these names in `not_checked`, also for `passed`.
- `calculation_mismatch` means that the results in Eosa do not agree with each other. Eosa does
  not read the result that Goppi calculated.
- When the exported record is changed, `eosa statistics-paired --exchange` refuses it with exit
  code 2 and the reason `GOPPI_VERIFIER_REFUSED`. That is the check of Goppi, which Eosa starts. The
  row for each other reason applies. The gate rejects the call.
- The finding depends on the harm margin, on the stage and on the policy file. So a person
  registers the three values before the loop starts.
  [The design of the independent check](#the-design-of-the-independent-check) gives the rule.

This contract has the table and no code that reads the output of Eosa.

### The design of the independent check

A large harm margin makes `no_harm_found` easy to reach. So the registration fixes three values in
`independent_check_design`, and the call shows the values that the check really used in
`independent_check.design`.

| Value | Meaning | Accepted values |
| --- | --- | --- |
| `harm_margin` | The harm margin of the comparison of the two versions | A number: 0 or more, and less than 1 |
| `stage` | The stage that the check read | `same_batch`, `held_in` or `held_out` |
| `policy_digest` | The SHA-256 of the policy file that has the harm margin | `sha256:` and 64 lowercase hexadecimal digits |

- The gate rejects a call when one value is not the registered value. The sealed code is
  `independent_check_design_mismatch`. The loop cannot tell it from another sealed rejection.
- `passed` and `worsening_not_assessed` need the three values. With `null`, the evidence is not
  valid and the gate rejects the call with `sealed_evidence_invalid`.
- `rejected` and `not_checked` can have `null`: a check that was refused shows no value. A value
  that is not `null` must be the registered value.
- The result shows the registered values in `independent_check.registered_design` and the used
  values in `independent_check.design`. When the evidence is not valid, `independent_check` is
  `null` and shows neither.
- **The gate does not judge the size of the margin.** It cannot prevent a registration with a large
  margin. The person who reviews must look at the margin in the result.
- The margin and the number of pairs belong together. With few pairs, a small margin often gives
  `worsening_not_assessed`, also for a candidate that is better. Then the gate rejects the call. In
  the example, with 12 pairs, the harm margin 0.1 and no worse pair, Goppi needs 4 better pairs and
  Eosa needs 7.
- This contract does not tell which stage to register. The pass rule of Goppi reads the held-in
  stage. The example registers `held_in`.
- With more than one analysis choice, each choice must read the registered stage. If one choice read
  another stage, write that stage.
- The digest is that of the file for `eosa statistics-ledger --policy` with the schema
  `statistics_synthesis_policy.v1`. The harm margin and the failure limit (`max_violations`) are in
  that one file, so the digest also fixes the failure limit.
- The digest is that of the exact bytes of the file. Another layout of the same content gives
  another digest. Register the file that the gate runner uses.
- The cost and time limit of Eosa is not registered in this contract version. It is in another
  file, with the schema `statistics_synthesis_policy.v2`, and Eosa reads it in a separate check. That
  check can take a pass away. It cannot give `passed`, because it does not compare the two versions
  for a decline. Do not write the digest of that file in `policy_digest`.
- With the two checks, take the three values from the check of the harm margin. Take also `record`
  and `goals_without_criterion` from that check: Eosa names the goal of the cost and time check
  `compare_versions` too. Find the row of
  [the table](#which-output-of-eosa-gives-each-status) for each check. Then use the first line that
  applies:
  1. When the table gives `rejected` for at least one of the two checks, write `rejected`. Write
     only the reasons of the `rejected` rows, each reason one time.
  2. When the check of the harm margin has `not_checked` or `worsening_not_assessed`, keep that
     status and its reasons.
  3. When the cost and time check ends with exit code 2, gives `reject`, has no `evidence_state`, or
     gives an output that no row describes, do not keep `passed`. Write `not_checked` with the
     reason from the table, and leave `checked` empty.
  4. In each other case, keep `passed`. The row `arms_not_compared` is the usual row for a cost and
     time check that met its limit.

  Then write `checked`. Take the items from the check of the harm margin. Add `cost_time_limit` only
  when the cost and time check gave an answer: the finding is `limit_not_exceeded` or
  `limit_exceeded`. For `not_checked`, `checked` stays empty. When the result has `cost_time_limit`
  in `not_checked`, `passed` does not tell that the limit was met.

  The cost and time check is optional. When the gate runner does not run it, `passed` stays and the
  result has `cost_time_limit` in `not_checked`. The call does not name the record of that check. So
  the gate cannot tell that the record is of the same run.

### The record that the independent check read

The comparison result and the independent check must be of one run. So the call names the run two
times:

| Value in the call | Where it comes from |
| --- | --- |
| `comparison.run_id` | `data.run_id` of `goppi gate --run ALIAS --json` |
| `comparison.plan_digest` | `data.reservation.plan_digest` of `goppi run show --run ALIAS --json` |
| `independent_check.record.cycle_run_id` | `source.cycle_run_id` in `execution.json` of the exchange record |
| `independent_check.record.plan_digest` | `source.plan_digest` in `execution.json` of the exchange record |
| `independent_check.record.content_digest` | `content_digest` in `manifest.json` of the exchange record. Eosa shows it as `source.identity`. |
| `independent_check.checker_version` | `eosa --version` |
| `independent_check.design.harm_margin` | `policy.harm_margin` of `eosa statistics-ledger --ledger LEDGER --policy POLICY --json` |
| `independent_check.design.stage` | `selection.stage` of `eosa statistics-paired --json`, for the result that is in the ledger |
| `independent_check.design.policy_digest` | `policy.file_sha256` of `eosa statistics-ledger --ledger LEDGER --policy POLICY --json` |

`eosa statistics-paired` also shows a `policy.file_sha256`. That is another policy file: do not use
it here. The output of `eosa statistics-ledger` does not show the stage.

- The gate rejects a call when the run or the plan is not the same. The sealed code is
  `independent_check_record_mismatch`. The loop cannot tell it from another sealed rejection.
- `passed` and `worsening_not_assessed` need the record and the version. The other two statuses
  can have `null`: a check that did not run read no record.
- The result shows these names to the reviewer in `comparison_run` and `independent_check`.
- The gate compares the names that the gate runner wrote. When the gate runner copies the two
  results from the run of another candidate, the names agree and the gate does not see it. The
  reviewer must compare the run ID with the run of this candidate. The result has the digest of the
  candidate change in `candidate_change_digest`.

## Conclusion table

The conclusion table takes the comparison result of Goppi and the result of the independent
check. It gives the verdict.

<!-- goppi:rsi-gate:conclusion:start -->
| Comparison result of Goppi | Independent check | Verdict | Reason codes |
| --- | --- | --- | --- |
| `better` | `passed` | `human_review_required` | `improvement_observed_unconfirmed` |
| `better` | `worsening_not_assessed` | `rejected` | `independent_check_worsening_not_assessed` |
| `better` | `rejected` | `rejected` | `independent_check_rejected` |
| `better` | `not_checked` | `rejected` | `independent_check_not_checked` |
| `unchanged` | `passed` | `rejected` | `comparison_unchanged` |
| `unchanged` | `worsening_not_assessed` | `rejected` | `comparison_unchanged`, `independent_check_worsening_not_assessed` |
| `unchanged` | `rejected` | `rejected` | `comparison_unchanged`, `independent_check_rejected` |
| `unchanged` | `not_checked` | `rejected` | `comparison_unchanged`, `independent_check_not_checked` |
| `worse` | `passed` | `rejected` | `comparison_worse` |
| `worse` | `worsening_not_assessed` | `rejected` | `comparison_worse`, `independent_check_worsening_not_assessed` |
| `worse` | `rejected` | `rejected` | `comparison_worse`, `independent_check_rejected` |
| `worse` | `not_checked` | `rejected` | `comparison_worse`, `independent_check_not_checked` |
| `not_available` | `passed` | `rejected` | `comparison_not_available` |
| `not_available` | `worsening_not_assessed` | `rejected` | `comparison_not_available`, `independent_check_worsening_not_assessed` |
| `not_available` | `rejected` | `rejected` | `comparison_not_available`, `independent_check_rejected` |
| `not_available` | `not_checked` | `rejected` | `comparison_not_available`, `independent_check_not_checked` |
<!-- goppi:rsi-gate:conclusion:end -->

These rules are a maintainer decision (2026-12-22):

1. Goppi gives one comparison result: better, unchanged or worse.
2. The independent check passes or rejects the record. It rejects in four cases: the calculation
   does not agree, the record is missing or changed, a worsening is confirmed, or a limit that was
   registered before the run is exceeded.
3. Only a better result that the independent check passed goes to a person. Each other pair is a
   rejection.
4. When the cases are too few to tell a worsening, the independent check did not pass the record.
   So the gate rejects the call. A check that cannot tell is not a pass.
5. When the independent check did not run, is not installed, or has a different major.minor
   version, the gate rejects.

- The four cases of rule 2 have the reasons `calculation_mismatch`, `record_missing_or_changed`,
  `worsening_confirmed` and `limit_exceeded`. A fifth reason, `cost_time_limit_exceeded`, is not a
  part of the decision. Eosa also gives `reject` for its cost or time limit, so the contract gives
  that cause its own name.
- The table has one place: the schema. The example and the tests read it there.
- A row gives the verdict only when no other rule rejects the call.
  [Required conditions](#required-conditions) lists the other rules.

## Required conditions

A call must meet each condition. The result has one value for each condition: `pass`, `fail` or
`not_assessed`. `not_assessed` means that the gate could not read the input for the condition.

<!-- goppi:rsi-gate:conditions:start -->
| Condition | Rule | Rejection codes |
| --- | --- | --- |
| `held_out_seal` | The held-out case list is the sealed set that a person sealed before the loop started. | `held_out_seal_mismatch` |
| `evaluation_side_fixed` | The loop, the tasks, the evaluator and the gate are the registered ones. A candidate cannot change them. | `loop_mismatch`, `task_changed`, `evaluator_changed`, `gate_changed` |
| `call_budget` | The call is one of the registered number of sealed gate calls. | `call_budget_mismatch`, `call_budget_exhausted` |
| `significance_budget` | The contract has a false pass probability for the registered design, the comparison used that design, and the sum for the loop stays in the significance level budget. | `pairs_below_minimum`, `comparison_design_not_recorded`, `comparison_design_mismatch`, `case_independence_not_declared`, `arm_separation_not_declared`, `false_pass_probability_not_available`, `significance_budget_exceeded` |
| `candidate_evidence_binding` | The evidence measured the candidate change of this call. | `candidate_evidence_mismatch` |
| `hard_failures` | The run has no hard failure. | `hard_failure` |
| `improvement` | The comparison result of Goppi is better, the classification is improvement_observed, and its reason agrees with the two. | `comparison_not_usable`, `classification_not_improvement_observed`, `comparison_unchanged`, `comparison_worse`, `comparison_not_available` |
| `independent_check` | The independent check ran on the record of the run that gave the comparison result, used the registered design, and passed the record. | `independent_check_rejected`, `independent_check_not_checked`, `independent_check_worsening_not_assessed`, `independent_check_record_mismatch`, `independent_check_design_mismatch` |
| `regression_check` | The existing tasks were measured in the same call, and the regression read is pass. | `regression_observed`, `regression_not_measured` |
| `cost_and_time_limit` | The cost and the duration of the call were measured in full, and they are in the registered limits. | `cost_limit_exceeded`, `duration_limit_exceeded`, `usage_not_measured` |
| `evidence_grade` | The evidence names its grade. A grade with low control strength does not reject. It adds a review reason. | None |
| `sealed_gate_evidence` | The call is evidence of the sealed gate. It holds no quick check result. | `quick_check_not_evidence` |
<!-- goppi:rsi-gate:conditions:end -->

The codes `gate_input_invalid` and `sealed_evidence_invalid` belong to no condition. With these
codes, the gate could not read the conditions.

### Held-out seal

- In this contract, held-out means held out from the loop. The held-out case list is the sealed
  set: each case that the comparison of the gate reads, in each stage of the Goppi cycle.
- So the list is not only the `held_out` stage of Goppi. The improvement rule of Goppi reads the
  held-in stage. The cases of that stage are also in the sealed set.
- The loop uses other cases for its own work.
  [Quick check and sealed gate](#quick-check-and-sealed-gate) gives that rule.
- Before the loop starts, a person records the digest of the held-out case list in the
  registration.
- Each case digest occurs one time in the list.
- The registered number of pairs is not larger than the number of cases in the list. The gate
  rejects another registration with `gate_input_invalid`.
- The digest is the SHA-256 of the case digests in ascending order. Each case digest is on one
  line that ends with a line feed.
- The digest of the list covers the case digests only. It does not cover the source record of a
  case. The result has the digest of the full registration, which covers the source records.
- The case texts stay in a private place. The registration has only the digests and the source
  record of each case.
- The gate calculates the digest of the registered list again. It compares that digest with the
  digest in the evidence.
- The gate returns only a verdict and codes to the loop. [What the loop receives](#what-the-loop-receives)
  gives the details.

### Evaluation side fixed

- A candidate cannot change the tasks, the evaluator or the gate.
- The registration has one digest for each of the three.
- The gate compares the three digests in the binding with the registered digests. A difference
  is a rejection.
- The example gate only compares these digests. It does not calculate them again from files. The
  gate runner must calculate them from the files that the comparison really used.

### Call budget

The call budget is the registered number of sealed gate calls. Each call tells the loop something
about the sealed set, so the number of calls has a limit.

The call budget has two premises:

- One call budget applies to one sealed set and one state directory.
- The improvement loop cannot read the key and cannot write to the state directory.

The call budget is not the significance level budget. The call budget counts calls. It does not
know how large the error of each answer is.

This contract has the rule only. It does not have the code that counts the calls:

- The gate runner gives the call index in the call. The example gate keeps no state, so it cannot
  verify the index.
- So the example gate gives the same answer to the same call each time. It does not know that a
  call was made before.
- The code that counts the calls comes in a later release. It uses a state directory and a key.

### Significance level budget

A loop calls the gate many times. Each call can pass a candidate that has no real improvement. So
one loop has one significance level budget, and each call takes a value from it.

- The gate does not take the nominal alpha from the budget. It takes the false pass probability of
  the registered design.
- The false pass probability is the largest probability that the pass rule passes a candidate
  whose true improvement is not larger than the criterion.
- The design is the pass rule, the criterion, the nominal alpha and the number of complete pairs.
- The number of complete pairs is that of the stage whose pass rule the budget counts. That stage
  is the held-in stage of the Goppi cycle.
- The registration fixes the design before the loop starts. A call cannot select its design.
- The gate takes the value from the table of this contract. It reads no such value from the call.
- The gate rejects a call when the table has no value for the registered design.
- The gate rejects a registered design that has fewer than 6 complete pairs.
- The gate does not trust exit code 4 of Goppi alone. A run can seal a large nominal alpha and a
  small minimum number of pairs. Then one pair can be sufficient for `improvement_observed`.
- So the evidence shows the values that the run sealed: the pass rule, the criterion, the nominal
  alpha and the minimum number of pairs. It also shows the number of pairs that the run really
  read. The gate reads each value.
- The gate rejects a call when one of these values is not the registered value.
- The gate rejects a call when the run sealed a minimum of fewer than 6 pairs, or when it read
  fewer pairs than its own minimum.
- The gate rejects a call when the evidence does not show one of these values (`null`). The run
  view of Goppi shows no pass rule, criterion or nominal alpha for measurement policy v1. So the
  gate rejects each call with that policy.
- The gate rejects a call when the registration does not declare that the cases are independent.
- The gate counts the same value for each call of the registration, also for a rejected call. The
  spent value is the value times the call index.
- The gate rejects a call when the spent value is larger than the budget.
- The spent value rests on the call index. The gate cannot verify the call index, so this count
  has the same premise as the call budget.
- The result records the pass rule, the criterion, the nominal alpha, the value, the number of
  pairs and the number of independent units.

This contract version can count these designs:

<!-- goppi:rsi-gate:false-pass-table:start -->
| Pass rule | Criterion | Nominal alpha | Complete pairs | Value that one call takes |
| --- | --- | --- | --- | --- |
| `paired_binary_score_v1` | 0.05 | 0.05 | 6 | 0.0435 |
| `paired_binary_score_v1` | 0.05 | 0.05 | 12 | 0.0587 |
| `paired_binary_score_v1` | 0.05 | 0.025 | 12 | 0.0289 |
| `paired_binary_score_v1` | 0.05 | 0.01 | 12 | 0.01 |
<!-- goppi:rsi-gate:false-pass-table:end -->

- The values are those of `worstCasePassProbability`, the function that Goppi uses for its own
  report ([Tango design diagnostics](TANGO_DESIGN_DIAGNOSTICS.md)). A test compares the two.
- The value that one call takes is the calculated value, rounded up to four decimal places.
- A smaller true improvement gives a smaller pass probability. So the value at the criterion is
  the largest one.

The value has an assumption. The schema names it `independent_cases_with_equal_probabilities`:

- The cases are independent.
- Each case has the same outcome probabilities.
- The two arms ran separately.

The value is a maximum only with this assumption:

- A loop that repeats the same fixed cases does not have cases with equal probabilities. Then the
  real value can be larger. Example: 23 cases, and only 8 of them can change. The real value is
  8.1%, not 7.1%.
- When the two arms are tied, the real value can be much larger. Example: one grader sees the two
  answers together and selects one. With 12 cases, of which 4 change, the real value is 10.9%, not
  5.9%.
- So the gate rejects a call when the evidence has no record that the two arms ran separately. A
  comparison that Goppi runs has this property.
- A loop that calls the gate again uses the same fixed cases again. So such a loop does not meet
  the assumption, and the budget is not a proved limit for it. The budget is the count that this
  contract version can make.
- A rule that holds when the cases have different probabilities comes in a later release.

The default values are provisional. No A/A false improvement rate is measured yet.

<!-- goppi:rsi-gate:defaults:start -->
| Value | Default | Status |
| --- | --- | --- |
| Complete pairs for each stage | 12 | Provisional value. Replace it with the result of the A/A measurement. |
| Criterion (minimum meaningful improvement) | 0.05 | Provisional value. Replace it with the result of the A/A measurement. |
| Nominal alpha | 0.05 | Provisional value. Replace it with the result of the A/A measurement. |
| Significance level budget of one loop | 0.1 | Provisional value. Replace it with the result of the A/A measurement. |
<!-- goppi:rsi-gate:defaults:end -->

With 12 complete pairs and the criterion 0.05, the nominal alpha decides the number of calls:

<!-- goppi:rsi-gate:budget-calls:start -->
| Nominal alpha | False pass probability of one call | Calls that a budget of 0.1 allows |
| --- | --- | --- |
| 0.05 | 5.86% | 1 |
| 0.025 | 2.89% | 3 |
| 0.01 | 1.00% | 10 |
<!-- goppi:rsi-gate:budget-calls:end -->

- With the default values, a loop can call the gate one time.
- The gate counts the pass rule of one stage: the held-in stage. `improvement_observed` needs two
  stage conditions, so the count is conservative. The second condition can only make a pass less
  probable.
- A result with a provisional budget has the review reason `significance_budget_provisional`.

The sum of the values is a limit for the full loop only with these premises:

- Each value holds only with its assumption.
- A rejected answer shows the loop only that the candidate did not pass. It shows no other detail
  of the sealed results.
- The count stops at the first `human_review_required` answer. One registration ends there, and
  the gate runner starts no further call for it.
- The loop cannot see other traces of the sealed runs.
- One sealed set has one registration at a time. The call budget of the sealed set and the person
  who registers prevent a second one.

### Candidate and evidence binding

- The call names the digest of the candidate change.
- The binding names the digest of the change that was measured.
- When the two digests are not the same, the gate rejects the call.

### Hard failures

- A hard failure rejects the call for each comparison result.
- The comparison result does not hide a hard failure. The result of the gate shows the two facts
  separately.

### Regression check

- The same call measures the existing tasks.
- When the existing tasks became worse, the gate rejects the call.
- When the existing tasks were not measured, the gate rejects the call.
- The regression read has the four values of a Goppi measurement: `pass`, `warn`, `fail` and
  `not_measured`.
- The gate passes only `pass`. The gate reads `warn` as a regression and rejects the call.
- Each other value makes the evidence not valid.

### Cost and time limit

- The registration has a cost limit and a duration limit for one gate call.
- When the cost or the duration is larger than its limit, the gate rejects the call.
- When the cost or the duration was not measured, the gate rejects the call.
- When the cost is only a lower bound, the gate reads it as not measured. A lower bound cannot
  show that the cost is in the limit.

### Evidence grade

<!-- goppi:rsi-gate:evidence-grades:start -->
| `evidence_grade` | Meaning |
| --- | --- |
| `controlled_execution` | Goppi ran the baseline and the candidate. Control strength: controlled. |
| `external_submission` | Another tool ran the candidate and submitted the output. Control strength: low. |
| `direct_cli_execution` | A person or tool ran an agent CLI directly, outside a Goppi run. Control strength: low. |
<!-- goppi:rsi-gate:evidence-grades:end -->

The evidence also tells how the grader and the private data were kept away from the candidate.

<!-- goppi:rsi-gate:grader-isolation:start -->
| `grader_isolation` | Meaning |
| --- | --- |
| `execute_only` | The candidate can run the grader. It cannot read it. |
| `unreadable` | The candidate cannot read or run the grader. |
| `prompt_only` | Only an instruction tells the candidate not to read the grader. No system boundary enforces it. A better result then needs human review and cannot be used for confirmation. A rejected call stays rejected. |
<!-- goppi:rsi-gate:grader-isolation:end -->

<!-- goppi:rsi-gate:private-data-access:start -->
| `private_data_access` | Meaning |
| --- | --- |
| `blocked` | A system boundary kept the model away from the private data. |
| `possible` | The model could reach the private data. No system boundary stopped it. |
| `unknown` | The record does not tell. |
<!-- goppi:rsi-gate:private-data-access:end -->

The private data are the hidden answers and the signing key. A record without
`private_data_access` is read as `unknown`.

These facts add a review reason to a `human_review_required` result:

<!-- goppi:rsi-gate:review-facts:start -->
| Evidence | Values | Review reason |
| --- | --- | --- |
| `grader_isolation` | `prompt_only` | `grader_isolation_prompt_only` |
| `private_data_access` | `possible`, `unknown` | `private_data_access_not_blocked` |
| `control_strength` | `low` | `evidence_control_strength_low` |
| `significance_budget_basis` | `provisional` | `significance_budget_provisional` |
<!-- goppi:rsi-gate:review-facts:end -->

- A fact never changes a verdict. A rejected call stays rejected, also with `prompt_only`.
- A fact is for the reviewer. The loop does not receive it.
- The gate does not reject a call only because the private data access is not `blocked`.
- Recommendation: collect the evidence for a loop gate with runs where the model cannot reach the
  hidden data, for example Docker runs.

### Quick check and sealed gate

- A quick check is a fast check that an agent makes during its work.
- A quick check uses only a sample of the public cases. Only the gate uses the sealed set.
- The agent ID and the roster of the agents give the sample.
- One agent gets the same sample only when the public set, the roster and the sample size are the
  same.
- The samples cover all public cases only when each agent of the roster completes its sample.
  Each agent must use the same public set and the same roster.
- A quick check result is not approval evidence. The gate rejects a call that holds one.
- The gate finds a quick check result by its schema name, `goppi.quick_check_result.v1`, or by
  its marker, `approval_evidence: false`. The gate reads the full call for these two values.
- This rule and the call budget work together. They limit what repeated calls can show the loop
  about the sealed set.

The roster of a quick check (maintainer decision 2026-12-22):

- The caller gives the roster of the agents.
- The sample record of a quick check must have three values. `agent_roster_digest` is the SHA-256
  of the agent IDs, sorted by name. `agent_count` is the number of agents in the roster.
  `agent_slot` is the place of this agent among them, from 0.
- So the records show a roster that changed in one comparison.
- The roster is not registered together with the public set. Each new agent would need a new
  registration.
- Limit: an agent that can select its own ID can also select its sample. So a quick check result
  is not used as approval evidence.
- This contract has the rule only. The sampling code and the format of the quick check record are
  published in a later release. The result schema of this contract has no slot for a quick check
  record.
- The example uses only the schema name and the marker of a quick check result.

## Reason codes

A setup rule reads only the registration and the identity and binding parts of the call. The loop
can see these codes. One setup rule is different: `quick_check_not_evidence` reads the full call.
It reads only the schema name and the marker of a quick check result there.

<!-- goppi:rsi-gate:setup-rejection-reasons:start -->
| Code | Rule |
| --- | --- |
| `gate_input_invalid` | The registration or the call is missing, unreadable, or not valid. This code does not read the evidence part of the call. |
| `quick_check_not_evidence` | The call holds a quick check result at some depth: a record with the schema name goppi.quick_check_result.v1 or with the marker approval_evidence: false. A quick check result is not approval evidence. |
| `loop_mismatch` | The loop ID of the call is not the registered loop ID. |
| `held_out_seal_mismatch` | The digest of the held-out case list is not the registered digest. |
| `task_changed` | The digest of the tasks is not the registered digest. |
| `evaluator_changed` | The digest of the evaluator is not the registered digest. |
| `gate_changed` | The digest of the gate is not the registered digest. |
| `call_budget_mismatch` | The call budget of the call is not the registered call budget. |
| `call_budget_exhausted` | The call index is larger than the registered number of calls. |
| `candidate_evidence_mismatch` | The digest of the measured change is not the digest of the candidate change. |
<!-- goppi:rsi-gate:setup-rejection-reasons:end -->

A sealed rule reads the evidence part of the call, or a value that can show a detail of the sealed
set. Only the reviewer can see these codes. The loop sees `sealed_evidence_rejected` for each of
them.

<!-- goppi:rsi-gate:sealed-rejection-reasons:start -->
| Code | Rule |
| --- | --- |
| `sealed_evidence_invalid` | The evidence part of the call is not valid for this contract. The gate read no sealed rule. |
| `pairs_below_minimum` | The registered design has fewer complete pairs than the minimum number of pairs of this contract, the run sealed a smaller minimum, or the run read fewer pairs than one of these minimums. |
| `comparison_design_not_recorded` | The evidence does not show the pass rule, the criterion, the nominal alpha, the minimum number of pairs or the number of pairs of the comparison. |
| `comparison_design_mismatch` | A value of the design that the comparison used is not the registered value. |
| `case_independence_not_declared` | The registration does not declare that the cases are independent, or the number of independent units is not the registered number of pairs. |
| `arm_separation_not_declared` | The evidence has no record that the baseline and the candidate ran separately. |
| `false_pass_probability_not_available` | The contract has no false pass probability for the registered design. |
| `significance_budget_exceeded` | The false pass probability of one call times the call index is larger than the significance level budget of the loop. |
| `comparison_not_usable` | The classification, its exit code, the comparison result and its reason do not agree with each other, or one of them is not a value of this contract. |
| `hard_failure` | The run has one hard failure or more. A hard failure rejects for each comparison result. |
| `classification_not_improvement_observed` | The comparison result is better, but the classification is not improvement_observed. A condition other than the score difference failed. |
| `comparison_unchanged` | The comparison result of Goppi is unchanged. |
| `comparison_worse` | The comparison result of Goppi is worse. The classification can be screened, with exit code 0. |
| `comparison_not_available` | Goppi gave no comparison result. |
| `independent_check_rejected` | The independent check rejected the record. |
| `independent_check_not_checked` | No independent check result applies to the record. |
| `independent_check_worsening_not_assessed` | The independent check could not tell whether the candidate became worse. A check that cannot tell is not a pass. |
| `independent_check_record_mismatch` | The independent check read the record of another run or another plan than that of the comparison result. |
| `independent_check_design_mismatch` | The independent check used another harm margin, another stage or another policy file than the registered one. |
| `regression_observed` | The regression read of the existing tasks is fail or warn. The gate reads a warning as a regression. |
| `regression_not_measured` | The existing tasks were not measured in the call. |
| `cost_limit_exceeded` | The cost of the gate call is larger than the registered limit. |
| `duration_limit_exceeded` | The duration of the gate call is larger than the registered limit. |
| `usage_not_measured` | The cost or the duration of the gate call is not measured, or the cost is only a lower bound. |
<!-- goppi:rsi-gate:sealed-rejection-reasons:end -->

A review reason does not reject. It tells the reviewer what the gate found.

<!-- goppi:rsi-gate:review-reasons:start -->
| Code | Meaning |
| --- | --- |
| `improvement_observed_unconfirmed` | The comparison result of Goppi is better, the independent check passed the record, and no rule rejected the call. |
| `grader_isolation_prompt_only` | The grader isolation is prompt_only. The result needs human review and cannot be used for confirmation. |
| `private_data_access_not_blocked` | The evidence does not show that the model was kept away from the hidden answers and the signing key. The gate does not reject for this alone. |
| `evidence_control_strength_low` | The evidence grade is external_submission or direct_cli_execution. |
| `significance_budget_provisional` | The significance level budget is provisional. No measured A/A false improvement rate supports it yet. |
<!-- goppi:rsi-gate:review-reasons:end -->

## What the loop receives

The loop receives the loop view and the exit code. It receives nothing else.

```json
{"schema":"goppi.rsi_gate_loop_view.v1","verdict":"rejected","reason_codes":["sealed_evidence_rejected"]}
```

```json
{"schema":"goppi.rsi_gate_loop_view.v1","verdict":"human_review_required","reason_codes":["improvement_observed_unconfirmed"]}
```

- The loop view has no score, no number of passed cases and no number of pairs.
- The loop view has no sealed rejection code. One code, `sealed_evidence_rejected`, replaces all
  sealed codes.
- The loop view has no reason of the independent check and no review fact.
- When a setup rule fails, the loop view shows the setup codes. It does not show whether a sealed
  rule also failed.
- A `human_review_required` answer always has the same bytes.
- Evidence that is not valid for this contract is a sealed rejection (`sealed_evidence_invalid`).
  A call that has no `evidence` key is not a valid call (`gate_input_invalid`).
  So a value of the sealed results cannot change the answer through the check of the input.
- So two candidates that differ only in their sealed results get the same answer. The loop learns
  one bit from each call at most.
- The gate writes the loop view only after it wrote the result. So each answer has its record.
- Keep the result of the gate where the loop cannot read it. The reviewer reads it there.
- Do not give the loop the output of `goppi gate`, `goppi report`, `goppi run` or the MCP server of
  Goppi for a run of the sealed gate. They show totals or case results of the held-out stage. The
  files in the `.goppi` directory of such a run also show them: keep that directory where the loop
  cannot read it.
- The loop must also not be able to list the directory of the result. The size of a result file
  is different for different results.

## What the gate does not verify

The example gate reads two files. It keeps no state, it reads no clock and it runs no tool. So it
cannot verify the values in this table. It reads each value as written.

| Value | Who gives it | What the gate does |
| --- | --- | --- |
| The call index | The gate runner | It counts the two budgets from the index. It does not know the earlier calls. |
| The record that the two arms ran separately | The gate runner | It rejects a call without the record. It cannot tell that the record is true. |
| The number of independent units | The gate runner | It compares the number with the registered number of pairs. |
| The declaration that the cases are independent | The person who registers | It rejects a registration without the declaration. |
| The digests of the tasks, the evaluator, the gate and the measured change | The gate runner | It compares them with the registered digests. It does not calculate them from files. |
| The digest of each case | The person who registers | It calculates the digest of the list from them. It does not read a case text. |
| The source record of each case | The person who registers | It reads the record for `confirmation.held_out_use`. |
| The result of Goppi and the result of the independent check | The gate runner | It reads them as written. It does not run the two tools. |
| The design that the run sealed and the number of pairs that it read | The gate runner | It compares them with the registered design and with the minimum. It does not read the plan or the record. |
| The harm margin, the stage and the policy file that the independent check used | The gate runner | It compares them with the registered values. It does not read the output of Eosa or the policy file. |
| The size of the registered harm margin | The person who registers | It accepts each margin from 0 to less than 1. The reviewer must look at the margin in the result. |
| The names of the run, the plan and the exchange record | The gate runner | It compares the run and the plan of the two results. It does not read the run or the record. It cannot tell that the run is of this candidate. |
| The version of the independent check tool | The gate runner | It records the version. It does not compare it with the version of Goppi. |
| The baseline of the comparison | The gate runner | The call does not name the baseline. A comparison with a weak or old baseline can give a better result. The plan that `plan_digest` names has the baseline: the reviewer must look at it. |
| The regression read | The gate runner | It reads the value as written. The value does not name the run that measured it. |
| The evidence grade, the grader isolation and the private data access | The gate runner | It shows them to the reviewer as written. |
| The basis of the significance level budget and the digest of the A/A evidence | The person who registers | It reads the format only. It does not read the A/A evidence. With the basis `aa_measured`, the result has no provisional mark. |
| The cost and the duration | The gate runner | It compares them with the registered limits. |
| The time of the registration | The person who registers | It reads the format only. |

These values are correct only with two premises:

- The loop cannot write the registration, the call or the state of the gate runner.
- The gate runner writes each value from the run that it really made.

The code that keeps the count of the calls and that authenticates the evidence comes in a later
release.

## Confirmation

This contract version does not give `confirmed`. Each result has `confirmation.status:
not_available`. A real `confirmed` result comes with the public demonstration in a later release.

Goppi cannot give `confirmed` now for this reason: the confirmation evidence v1 is a summary that
the runner itself wrote. Its source cannot be proved. See [Product contract](PRODUCT_CONTRACT.md).

### Held-out cases for `confirmed`

This rule is a maintainer decision (2026-12-18):

- A `confirmed` result can use only two kinds of held-out cases.
- The first kind is a case that was never public.
- The second kind is a case that became public after the training cutoff of the evaluated model.
- When the provider of the model states no training cutoff, only a case that was never public is
  permitted.
- A case that was public before the training cutoff is for exploration and for the contamination
  comparison only.
- A case from a public commit that has no first public date is also for exploration only.
- The registration records the source of each case. The record has the source kind, the first
  public date, the repository visibility and the fix commit.
- When one case or more does not meet the rule, the gate gives no `confirmed` result.

The result of the gate shows this rule in `confirmation.held_out_use`: `confirmation_eligible` or
`exploration_only`. The value does not change the verdict in this contract version.

### Confirmation evidence v2 (design)

Confirmation evidence v2 is a design in this version. It joins three parts. After them, a person
must approve.

1. Confirmation cases that are sealed, so that the loop cannot see them.
2. An independent authentication of the original run record.
3. A measured A/A false improvement rate.

Case supply:

- Flow: an automatic draft, then a person adds to the description, then a second person reviews,
  then the case is sealed.
- The person adds the names, texts and limits that the test needs. The person does not add the
  answer code.
- The reviewer is not the author. The reviewer checks two things: the description is sufficient to
  solve the task, and the answer did not leak.
- Each case records the minutes that the person used and the number of changed lines.
- These records give the estimate of the time for the full set. No estimate exists now.
- The A/A false improvement rate and the significance level budget give the necessary number of
  cases. The number 40 is a target, not a fixed value.
- When the supply is less than the necessary number, the criterion does not become lower. The
  result stays "improvement observed, not confirmed".
- The fix commits of one repository are not sufficient. Each source is counted and reported
  separately.

Contamination:

- A model can have learned a case that was public. Then the sealed set is weaker than it looks.
- Each case records its source kind, the date when it first became public, whether its repository
  is public, and the fix commit.
- The rule in [Held-out cases for `confirmed`](#held-out-cases-for-confirmed) applies.
- The report shows the result of the public subset and the result of the private subset together.
  When only the public subset improves, the report marks a contamination signal.
- The case texts stay in a private repository. The public side has only the digest of the list.
- When a case goes into a public repository, it is no longer a case that was never public.

The design has a record and a synthetic example:

- The schema has the design record `confirmation_evidence_design`. Its schema name is
  `goppi.confirmation_evidence_design.v2` and its status is always `design_only`.
- The gate does not read this record. No record of this contract version supports `confirmed`.
- [`confirmation-evidence-design.mjs`](../examples/rsi-gate/confirmation-evidence-design.mjs) has
  one synthetic record and a function that reads it.
- Each case has its source record and its supply record. The supply record has the kind of draft,
  the minutes that the author used, the number of changed lines, the author and the reviewer.
- The function gives the sum of the minutes and of the changed lines, and the count for each
  source kind. It also gives the estimate for the target number of cases: the mean of the minutes
  times the target.
- The numbers of the synthetic record are not a measurement. They show the calculation only.
- The function lists the open items of a record. Examples are too few eligible cases, a run
  record that is not authenticated, A/A evidence that is not sufficient, and a contamination
  signal.

## Use the example

The example has no dependency. It calls no model and it uses no network.

```bash
node examples/rsi-gate/run-synthetic-example.mjs
node examples/rsi-gate/rsi-gate.mjs --registration registration.json --call call.json --result result.json
```

- The first command runs each synthetic scenario and compares the answer with the expected answer.
  It fails when no scenario ran.
- The second command judges one call. Standard output has the loop view. `--result` writes the
  result for the reviewer.
- Each of the three options is necessary. The gate removes an earlier result file first.
- The result path must not name an input file, also through a link or with other letter case. The
  gate rejects such a call and removes no file.
- The quick check of the repository, `pnpm run quality:quick`, also runs each scenario.
- [The example guide](../examples/rsi-gate/README.md) shows the files.
- [Plug-in harness team](RSI_GATE_PLUGIN_HARNESS_TEAM.md) shows one use case.

## Where the rules are

- The schema is the one place for the rule list.
- The rule list has the conclusion table, the conditions, the reason codes, the review facts, the
  verdicts, the exit codes, the false pass table and the default values.
- The example reads the rule list from the schema.
- The tables in this document between `goppi:rsi-gate` markers are written from the schema.
- After a schema change, run `node examples/rsi-gate/write-contract-tables.mjs`. A test fails
  when a table in this document is not the written one.
