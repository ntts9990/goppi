# Review report schema

`goppi.review_report.v1` is the canonical, machine-readable review record for one sealed manual cycle. Its canonical JSON byte stream is authoritative; Markdown is a deterministic derived view and is never read by a gate. Use the [measurement report guide](REPORT_GUIDE.md) to explain Goppi and Eosa results.

Native execution is the default; its local process evidence has no image/container identity.
See [Native execution and replay](LOCAL_NATIVE_EVALUATION.md) for its trust and recovery limits.

## Input boundary

`goppi.review_report_request.v1` accepts only:

- a digest-verified `goppi.manual_cycle_result.v1` with digest-verified stage artifacts;
- optional condition audits bound to a listed stage-artifact digest; and
- an optional proposal status/digest, never proposal text or a patch.

The renderer rejects unknown fields, invalid content digests, duplicate or unbound condition audits, and strings that resemble credentials or raw prompt boundaries. It does not retain hidden task instructions, verifier output, full prompts, environment values, or tokens.

Nested measurement receipts must also satisfy their versioned internal missingness-count
relationships. A receipt with a valid historical digest but contradictory complete, planned,
imputation, missing-rate, or worst-case-estimate fields is refused at the existing receipt parser;
the report renderer does not clamp or repair it. Existing files are preserved byte for byte, and no
historical-store completeness claim is implied.

## Canonical fields

| Field | Meaning |
| --- | --- |
| `run` | Run ID, cycle-result digest, cycle status, classification, and lifecycle state. |
| `stages` | One safe summary per sealed stage: IDs/digests, classification, and `goppi://` content-addressed artifact reference. |
| `condition_audit` | Bound audit counts/status when supplied; otherwise explicit `not_measured`. Case identifiers are never emitted. |
| `counts` | Aggregated task, pair, missing, and repeat-observation counts. |
| `missingness_sensitivity` | Per-stage sealed complete-case and extreme-imputation counts, missing rates, and confirmation eligibility. Markdown derives recorded paired binary counts from these existing fields without changing a statistical read. |
| `effects` | Only sealed interval signals, including estimate and interval. |
| `reliability` | Only sealed reliability signal scores. |
| `cost` / `time` | Cost sums sealed sequential provider units. Time sums direct local monotonic observations from entry to settlement of each evaluated stage execution call. Its unit is microseconds. If a stage has no valid timing, time is `not_measured`. In the Markdown of a local run, the cost line shows the cost that the run recorded, unless a sequential measurement has its own cost. |
| `hard_failures` / `limitations` | De-duplicated safety failures and redacted source-limitation digests; visible generic limits remain in the Markdown view. |
| `claim_reads` | Sealed claim-read summaries plus domain-separated digests of claim and provider-method identifiers. |
| `gate` | Classification, lifecycle state, reasons, and whether a failing `non_regression` read was recorded. A false flag means only that no such failure read was recorded; it is not evidence that regression was absent. |
| `proposal` | `not_requested`, `available` with only a digest, or `unavailable` with a limitation. |
| `experimental` | `stable_only` or `experimental_advisory`; experimental evidence never independently confirms a stable claim. |
| `authority` | Always `human_review: required`, `merge_authorized: false`, `revert_authorized: false`. |
| `human_actions` | Explicit review steps; never an automated mutation command. |
| `content_digest` | SHA-256 length-prefixed digest of every canonical field except itself. |

## Determinism and references

The report renderer uses canonical JSON, fixed English headings, lexical ordering, and no clock, locale, or timezone inputs. Free-text limitations, unavailable-proposal explanations, and provider method strings are hashed rather than copied into the report. The same sealed input therefore produces byte-identical JSON and Markdown across runs and timezones.

The Markdown view includes a pair-flow table. Planned and complete primary pairs come from
sealed stage receipts. Started, ended, and analyzed pairs remain `not measured`. Missing slot
reasons cover repeats and must not be subtracted from planned primary pairs. The local run
report adds receipt durations by stage. For native attempts, `duration_ms` starts at caller
entry to `runNativeProcess`. It ends at that call's `finish` callback. A completed call includes
supervisor startup, workload execution, supervisor cleanup and exit, and terminal-result delivery.
The workload's `observed_started_at` is a different event. Do not subtract it from the caller's
finish time to calculate native duration. A failure before workload start can still have a
native call duration. An early stop or fallback can finish before cleanup is complete. A
recovered unknown receipt has `duration_ms: null`. Preparation before the call, receipt storage,
and work-directory cleanup afterward are excluded. Docker receipt duration instead uses
Docker-reported container-state start and finish. If Docker omits the finish time, Goppi seals
`observed_finished_at: null` and `duration_ms: null`. The receipt records
`duration_unavailable_reason: docker_finish_time_missing`. The local report marks the duration
not measured and names that reason. Goppi does not substitute a local wall time for Docker's
missing finish time. A trace with no Docker finish uses a point observation marked
`goppi.observation.docker_finish_time: not_measured`; that point is not a Docker end event.
Older Docker receipts can hold a local-clock fallback in `observed_finished_at`. Those receipts
have no source marker. A non-null time and a valid digest cannot distinguish that fallback from
a Docker-reported finish. The local report states this general limit when a Docker receipt has
a non-null finish. Goppi preserves the old receipt bytes and digest.
Both stage sums include retries and exclude gaps between attempts. If any receipt duration is
null, the stage sum is not measured. The
canonical report's measured `time` has a different boundary: it sums sealed intervals from entry to
settlement of each stage execution call. That interval includes orchestration inside the call.
It excludes measurement, artifact storage, and gaps between stage calls. Older, external,
closed, and mixed stages without complete direct timing keep `time: not_measured`.
The sealed start and end readings are microseconds from the observing process's monotonic
clock origin. Compare readings only within one stage. A resumed process can have a new origin.

The Markdown view includes a stage-scoped **Recorded paired binary counts** section. Baseline and
candidate successes use the same complete-primary denominator, and the observed difference is the
candidate-success count minus the baseline-success count over that denominator. When no complete
primary pair exists, those rates and the observed difference are unavailable rather than zero. A
separate descriptive extreme-imputation range uses the planned-primary denominator and the sealed
candidate-worst/baseline-best and candidate-best/baseline-worst counts. That range is descriptive;
it is not a confidence interval, gate read, repeat aggregate, or interpretation of scalar or
experimental signals. Stages remain separate. When a stage has a complete primary pair, its line also
gives the four outcomes `both failed`, `both passed`, `fail to pass` and `pass to fail`, baseline
first. They add up to the complete primary pairs.

Each `goppi://runs/<run-id>/artifacts/<artifact-digest>` reference denotes the immutable artifact stored below `.goppi/runs/<run-id>/artifacts/<artifact-digest-without-prefix>.json`. The report validates that every rendered stage reference came from the sealed cycle result before rendering.
For a current authenticated local result, list, show, diagnose and report also reopen each
referenced stage copy before describing the run as reviewable. A missing, invalid or differently
bound copy makes list/show/diagnose mark that run's storage invalid with no review action; the
direct report command refuses with a typed stored-artifact failure. The sealed result still embeds
the stage bytes, but reads do not recreate the missing copy. This
version refuses each comparison run of 0.0.6 or earlier with `VERSION_NOT_READ`, also a run with a
v4 result, because it does not read the plan of that run. This local availability check does not
change canonical report bytes or establish producer origin or grading validity.

## Comparison view v7

A [policy v3](MEASUREMENT_PROFILES.md#comparison-policy-v3) comparison keeps the sealed local
result at v4. Every read checks the original plan, stage records, attestations, measurement
receipts, assignments and observations. The derived `goppi.local_run_view.v7` has a comparison
`result` (also `classification`), `reason`, `decided_stage`, `stages`, `locked` rules, `screen_claims`,
`screen_passed`, `counts`, `other_stage_counts`, `mixed_order_kept`, `other_repeats` and `notices`.
The report starts with the same answer. Only repeat 0 enters the calculation. A true
`other_claims_passed` only describes the absence of a recorded critical failure.
Read-only views (`report`, `measure`, `cycle`, `run show`) do not run or load Eosa checks: their
human output marks the Eosa check as uninspected (`Gate not checked (eosa check uninspected).` /
`Eosa check: uninspected ...`), while the separate JSON `gate` stays `refused` with `check_failed`
(`quality_exit_code: 3`) because no check was run. Run `goppi gate --run <alias>` (or
[check a native exchange](PAIRED_EXPORT.md#v4-exchange-format) separately) to check with Eosa;
`goppi gate` populates `eosa_check` and exits 3 for unavailable, failed, mismatched, or rejected
checks and 4 only when Eosa agrees on `human_review_required`.
No result is approval. Gate classifications, claim readings, `comparison_result` and the
exit-code table below describe the v6 self-improvement gate view. Its `catastrophe_absence`
and `selection_validity` entries are **not measured**. The gate reads recorded failures and
the candidate declaration.

## Private data access in the local run view

`private_data_access` of the local run view tells whether the evaluated program could read the hidden
answers and the signing key: `possible`, `unknown` or `blocked`. The run view is the JSON output of
`goppi cycle`, `goppi report`, `goppi measure`, `goppi gate` and `goppi run show`. The human output has
the same value in the line `Private data access`. The results of `goppi baseline execute`,
`goppi baseline inspect` and `goppi aa` have the field too.
`goppi report --cost-records` does not have it, because it does not read a run view.

Goppi computes the field from the stored receipts each time. It is not a field of
`goppi.review_report.v1`, and no stored record has it. Read a missing field as `unknown`. It does not
change a comparison result or an exit code. What each value means, and what `blocked` does not cover,
is in [Private data access in a result](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md#private-data-access-in-a-result).

## Pair outcomes in the local run view

`accounting.pair_outcomes` of the local run view has one entry for each measured stage, in execution
order. It shows why a difference is 0: the two arms passed together, failed together, or won and
lost equally often. It also shows a stage that lost when a later stage won. The human output of
`goppi cycle`, `goppi measure`, `goppi gate` and `goppi run show` shows the same numbers:

```text
Pairs: 6; missing: 0
Pair outcomes by stage (baseline to candidate; one pair per task):
same_batch: 3 of 3 pairs complete. Both failed: 1. Both passed: 2. Fail to pass: 0. Pass to fail: 0.
held_in: 3 of 3 pairs complete. Both failed: 1. Both passed: 2. Fail to pass: 0. Pass to fail: 0. Observed change reads this stage.
Observed change: unchanged
```

| Field | Meaning |
| --- | --- |
| `stage` | `same_batch`, `held_in` or `held_out`. |
| `planned_pairs` / `complete_pairs` | Planned pairs, and pairs in which the two arms have a result. |
| `both_failed` / `both_passed` | Complete pairs with the same result in the two arms. |
| `fail_to_pass` / `pass_to_fail` | Complete pairs in which only the candidate, or only the baseline, passed. |

- The four outcomes add up to `complete_pairs`. A view in which they do not is
  [refused](#a-run-view-that-goppi-cannot-read). A v6 view without the field is read as before.
- The `complete_pairs` of all entries add up to `accounting.paired`, with one exception.
  `accounting.paired` also counts the pass or fail pairs of a stage that has no entry because
  another score of that stage is not pass or fail. `same_batch` and `held_in` measure the same
  tasks, so do not read the sum as a number of different tasks.
- `observed_change` reads the last entry only, and the human output marks that line. When a pair is
  missing or a stage closed as partial, `observed_change` is `incomplete` and no line has the mark.
- `comparison_result` can read another entry: a held-in decline gives `worse` also when the last
  entry is better. [A decline in `same_batch`](#when-goppi-reads-a-decline-in-same_batch) tells when
  it reads `same_batch`.
- With repeats, only repeat 0 counts, as in `observed_change`.
- A pair with a missing arm is in none of the four outcomes. An endpoint failure, such as an agent
  timeout, is a failed result and not a missing one.
- A stage that closed, has no complete pair, or has scores that are not pass or fail has no entry.
  When no stage has an entry, the field is absent. No zero stands in for a missing measurement.
- The counts come from the sealed measurement receipts. A
  view that an earlier version wrote has no such field, and its human output has no such lines.
- The entry for `held_out` gives totals only. It gives no case result and no case ID.

## Exit-code mapping and renderer versions

`goppi gate` exits with the `quality_exit_code` of the local run view:

| Classification | Exit code | Meaning |
| --- | ---: | --- |
| `screened` / `confirmed` | 0 | Report rendered; human review remains required. |
| `indeterminate` / `incomplete` | 2 | Evidence is insufficient or a stage is incomplete. |
| `rejected` | 3 | A gate or hard-failure rejection was sealed. |
| `improvement_observed` | 4 | Improvement observed, not confirmed. A person must review it. |

`incomplete` and `improvement_observed` are view-level projections of a sealed `indeterminate`
cycle. The sealed cycle classification does not change. `improvement_observed` needs three facts:
the held-in stage passed its screen, its sealed claim met the improvement rule, and the last
evaluated stage shows a positive paired difference.

### A run view that Goppi cannot read

Goppi makes the local run view again each time from the stored result. It checks each view before it
shows it. The check includes the schema name, the fields that Goppi reads and their types, and
whether `quality_exit_code` is the one of the `classification` in the table above.

If the check fails, `goppi gate`, `report`, `measure`, `cycle` and `run show` exit with 3. The JSON
output is a refusal and has nothing of the view: `status` is `refused`, `exit_code` is 3, and
`data.failure_code` is `LOCAL_RUN_VIEW_UNREADABLE`. `data.causes` tells why, and `--json` also shows
it on standard error. No classification was read. Keep the stored run and report this as a defect of
Goppi, with the cause. A new run can fail in the same way and can cost money. The result stays in
`.goppi/runs/<id>/local-result.json`, and the reported cost of each attempt is there as
`pi_reported_cost_usd` or `runner_reported_cost_usd`. Below `lower_bound`, the real cost can be higher.
`<id>` is the run ID without `sha256:`, and `goppi run diagnose` shows it.

- `goppi try` also exits with 3. The same command stops in the same way, because it shows the stored
  run again.
- A `goppi cycle` that is refused for another cause, for example `RUN_MEASURED_NOTHING`, keeps that
  `failure_code`. Only the view is left out, and `data.message` says so and names
  `goppi run diagnose`.
- `goppi run state` exits with 0. It shows `Result record: invalid` and no quality decision.
- `/goppi-cancel` in Pi shows `completed` for such a run and says that there is no decision.
- `goppi run list` and `goppi run diagnose` do not use the view. They read the stored result itself, so
  they still show the run as `complete`. `goppi run diagnose` and the JSON output of `goppi run list`
  also show its classification.

A stored result that was changed or damaged is a different problem. `goppi gate`, `report`, `measure`
and `cycle` then refuse the result itself, with another cause. `goppi run show` and `run state` show
it as `invalid` and exit with 0.

### Comparison result

The local run view also gives `comparison_result` and `comparison_result_reason`. The comparison
result reads the paired counts of the stages and the held-in screen. It is not the decision.

| `comparison_result` | `comparison_result_reason` | Meaning |
| --- | --- | --- |
| `better` | `improvement_rule_met` | Held-in passed its screen and met the improvement rule, and the last evaluated stage shows a positive difference. Not confirmed. |
| `worse` | `decline_rule_met` | The last evaluated stage meets the improvement rule with the two arms exchanged. |
| `worse` | `held_in_decline_rule_met` | Held-in meets the improvement rule with the two arms exchanged. The last evaluated stage does not. |
| `unchanged` | `no_observed_difference` | No observed difference in the last evaluated stage. |
| `unchanged` | `improvement_rule_met_not_screened` | Held-in met the improvement rule, but it did not pass its screen. |
| `unchanged` | `observed_better_rule_not_met` | Observed better, but the improvement rule was not met. |
| `unchanged` | `observed_better_too_few_pairs` | Observed better, but held-in has fewer complete pairs than `minimum_pairs` of the plan. No result can meet the improvement rule there. |
| `unchanged` | `observed_better_held_in_not_evaluated` | Observed better, but held-in was not evaluated, so the improvement rule was not read. |
| `unchanged` | `observed_worse_rule_not_met` | Observed worse, but the rule was not met with the two arms exchanged. |
| `unchanged` | `observed_worse_too_few_pairs` | Observed worse, but each stage that the rule reads (held-in, if it was measured, and the last evaluated stage) has fewer complete pairs than `minimum_pairs` of the plan. No result can meet the rule with the two arms exchanged. |
| `unchanged` | `held_in_met_held_out_opposite` | Held-in met the improvement rule, but held-out was observed worse. |
| `unchanged` | `held_in_met_held_out_no_difference` | Held-in met the improvement rule, but held-out shows no observed difference. |
| `not_available` | `evidence_incomplete` | The evidence is incomplete. |
| `not_available` | `stage_closed` | A stage closed before its evaluation. |
| `not_available` | `not_measured` | No paired difference was measured. |
| `not_available` | `sealed_classification_applies` | The sealed classification is `screened` (a paused run) or `confirmed`, and no decline met the rule. |

- One improvement rule decides `better` and `worse`. The same function reads the rule in the two
  directions; only the two arms are exchanged. No second rule exists.
- The rule is read from the complete paired counts of a stage. When a run repeats each task, only
  repeat 0 counts. The rule does not need a sealed improvement claim.
- The rule is only as strict as the sealed measurement policy. A large `alpha` or a small minimum
  number of pairs makes `better`, `worse` and `improvement_observed` easier to reach. For
  measurement policy v1, the output does not show these values. Read the sealed plan.
- `better` needs three facts: held-in passed its screen, held-in met the rule, and the last
  evaluated stage shows a positive difference. The gate policy decides the screen. A held-in stage
  that met the rule but did not pass its screen gives `unchanged`.
- `worse` needs one stage, held-in or the last evaluated stage, that meets the rule with the two
  arms exchanged. A positive difference in the other stage does not change this. So
  `observed_change`, which reads the last evaluated stage, can be `better` when `comparison_result`
  is `worse`. The last evaluated stage is read first: `decline_rule_met` does not show that held-in
  had no decline. Two stages can give `worse`, so the probability of a wrong `worse` can be higher
  than for one stage. [How often `worse` occurs by chance](#how-often-worse-occurs-by-chance) gives
  the numbers.
- A paused run can also be `worse`. Its classification stays `screened`, with exit code 0. The human
  output then shows a `Decision:` line, because the comparison result is not the decision.
- The observed direction in a reason is the direction of the last evaluated stage.
- The rule includes the minimum number of pairs (`minimum_pairs`). A stage that has fewer pairs does
  not meet the rule in either direction. A reason that ends with `_too_few_pairs` shows this cause.
  For `worse`, one stage with enough pairs is sufficient. Thus, `observed_worse_too_few_pairs`
  occurs only if each stage that the rule reads has too few pairs: held-in, if it was measured, and
  the last evaluated stage.
- If a pair is missing, the reason is `evidence_incomplete` and not `_too_few_pairs`. To correct
  `_too_few_pairs`, approve more cases and seal a new plan. That is a new evaluation. Do not add cases
  again and again until the result is good, because this makes a wrong result more likely.
- `minimum_pairs` can be too small for the rule. With `goppi.measurement_policy.v2` (alpha 0.05,
  minimum improvement 0.05), no result of 2 pairs meets the rule. If `minimum_pairs` is 2 or less,
  the reason for such a run is `_rule_not_met`.
- `unchanged` is not proof of no difference. It means that the conditions of `better` and of
  `worse` are not met.
- An unchanged run and a `worse` run do not have one classification. The sealed gate policy gives
  them `indeterminate` or `rejected`. Exit code 2 does not show that no decline was found.
- A sealed `rejected` is not `worse`. A sealed `rejected` also covers an improvement claim that
  failed without a decline.
- This check is not the decline check of Eosa. Eosa makes its decline check from the exported
  record with its own method.
- `hard_failures` lists the hard failures of the run. A hard failure is a separate fact. It
  closes its stage, so the comparison result of that run is `not_available`. The comparison result
  does not change its rejection. The human output shows the hard failure in a
  `Required conditions:` line next to the comparison result.
- An empty `hard_failures` list means that the run recorded no hard failure. It does not show that
  each required condition was checked.
- For a decision, use `classification` and `quality_exit_code`. Only `improvement_observed` gives
  exit code 4.
- A view in which one of the three values is absent is [a run view that Goppi cannot
  read](#a-run-view-that-goppi-cannot-read).
- A `better` comparison result can have another classification than `improvement_observed`. This
  occurs when the gate policy seals no held-in improvement claim: the classification is then
  `indeterminate`, with exit code 2. The human output shows a `Decision:` line that gives the
  classification.

#### When Goppi reads a decline in `same_batch`

`same_batch` and held-in measure the same cases. Goppi reads the last measured stage and held-in:

- If held-in was measured, Goppi does not read `same_batch`. A decline in `same_batch` does not change
  the comparison result, the classification or the exit code. The entry of `same_batch` in
  `accounting.pair_outcomes` shows the losses.
- If the run stopped at `same_batch`, for example with `--pause-after same_batch`, that stage is the
  last measured stage. Then a decline in `same_batch` that meets the rule gives `worse`, with the
  reason `decline_rule_met`.
- If a later stage closed before its evaluation, the comparison result is `not_available`.

#### How often `worse` occurs by chance

`worse` can occur also when the change has no effect. This table gives the highest probability for
12 complete pairs in each stage and alpha 0.05:

| Measurement policy | The gate policy requires improvement in held-in (default) | The gate policy does not require it |
| --- | ---: | ---: |
| `goppi.measurement_policy.v2` (score interval, minimum improvement 0.05) | 3.67% | 6.97% |

For one stage, the probability is 3.55% with this policy. This is also the value for a
run that stopped at `same_batch`.

Goppi's own rule function gives these numbers. A test counts them again and compares them with this
document. The method is:

1. The two arms have the same pass probability `p` for a case. All results are independent. Then the
   candidate loses a pair with the probability `p * (1 - p)`, and it wins a pair with the same
   probability.
2. Read the rule with the two arms exchanged for each possible number of wins and losses in 12 pairs.
   Add the probabilities of the numbers that meet the rule. The sum is `d`, the probability for one
   stage.
3. Use the pass probability of each case that gives the highest `d`. This is 50% for each case.
4. If the gate policy requires improvement, only a run that meets the improvement rule in held-in
   continues to held-out. The probability of that is also `d`. Thus, the result is `d + d * d`.
5. If the gate policy does not require improvement, each run continues to held-out. The result is
   `1 - (1 - d) * (1 - d)`.

These numbers are for one run. If you run again and select a result, the probability is higher.

They are for this design only. With another alpha, another number of pairs or another
minimum improvement, the probability is different. If the results of the cases, or of the two arms of
a case, are not independent, it can be higher.

A newer renderer can derive different Markdown from unchanged canonical report JSON, so historical
Markdown must remain preserved and is not silently rewritten. Canonical JSON and its report digest
remain the machine-readable authority.

The local run `report` view and the CLI command result embed that derived Markdown. A renderer-only
change therefore preserves canonical report JSON and `report_digest` while changing the enclosing
local-run-view bytes and any command-result digest that covers those bytes. Golden view digests may
be refreshed only after the sealed plan, run identity, authentication tag, stored result bytes,
canonical report JSON, and report digest are independently confirmed unchanged. Record whether
gate and report views intentionally change, then pin their new bytes; unrelated changes still fail.

Current local run views use one v6 writer and include `evidence_scope.v1`. A stored-result read
marks local HMAC verification separately from stage source binding. Only a complete, read-time
recheck of a non-repeated deterministic Docker isolated JSON explore stage can mark that stage
`checked`; normal binary failure is still a checked source when its original chain is complete.
Native, Pi, repeated, held-out, historical and closed stages carry explicit unsupported or
not-captured reasons. A direct view over a caller-held result stays `not_checked`. Neither a local
HMAC nor matching source digests independently establishes producer origin, verifier correctness,
container identity separation or statistical validity. The same boundary reaches machine data and
human CLI/MCP text. Canonical report JSON and its digest do not change. Derived local gate/report
view digests intentionally change, including for historical stored runs; the unchanged stored
plan/result bytes and authentication tags remain the preservation oracle.

The Markdown labels the canonical report's policy value **sealed cycle classification**. A local
run report additionally shows **local execution evidence classification** in its accounting
section; this can be `incomplete` when the sealed cycle is `indeterminate` because primary
evidence is missing or a stage closed partially. It can be `improvement_observed` when the sealed
cycle is `indeterminate` and the three facts above apply. Storage completion is a separate fact.

When a stage stopped early, the local run view has an optional `stopped_stage` object. It names
the stage, the stop reason (`partial` or `budget`), and, when goppi recognizes the sealed stop
receipt, a `cause` with an `explanation` and a `next_step`. When sessions of that stage had
finished, `grades` gives the counts for each arm: `planned`, `observed_true`, `observed_false`,
`observed_scalar` and `missing`. When a signal, a grader error or a lost verifier process cut the
grading off, `grades.grading_ended_by` names it, and the finished sessions without a verdict are
counted as `missing`. `grades.comparison` is always `false`. The stage stopped before every planned session had a grade;
the two arms take turns under the sealed arm order (`arm_schedule`), so both arms can be unfinished
and both can have counts, and the cases with both sessions graded are only a part of the planned
cases. These counts are not a comparison. The
classification, the quality exit code, the observed change, the paired accounting and the
canonical report JSON do not read them. Grading the finished sessions runs verifier processes, so
the verifier attempt counts and the observed duration of a stopped run include them. The human
output and the report Markdown print the same facts under `Stopped stage`. A view of a run that
completed, or of a stop that goppi does not recognize and that has no grades, has no
`stopped_stage`.

### Planned arm order

The local run view of a paired cycle has `arm_order`, the planned order of the two arms. It is read
from the sealed plan, not from the run result, and it is not in the canonical report JSON.
`planned` is `sealed_first_arm_per_case` (every supported plan seals `arm_schedule`). `observed`
compares the plan with the stored start times of the runner sessions. The view has a fixed upper number of entries: at most 3 repeats of a stage, and
case IDs only for `same_batch` and `held_in` of at most 100 cases, and never for `held_out`. The
sealed plan has the whole table. See
[Seal the order of the two arms](LOCAL_NATIVE_EVALUATION.md#seal-the-order-of-the-two-arms).

### Response model names

A provider can answer with another model than the one that the plan requested. If this occurs in one
arm only, the comparison result can come from the model and not from your change. The local run view
therefore gives `response_model`:

```json
"response_model": {
  "requested": "example-model-1",
  "name_sets": "different",
  "names_mixed": false,
  "baseline": {
    "answers_checked": 24,
    "no_other_name_answers": 24,
    "other_names": [],
    "other_names_complete": true
  },
  "candidate": {
    "answers_checked": 24,
    "no_other_name_answers": 0,
    "other_names": [{ "name": "served-model-a", "answers": 24 }],
    "other_names_complete": true
  }
}
```

| Field | Meaning |
| --- | --- |
| `requested` | The model name in the plan. |
| `name_sets` | `different`: the two arms certainly had different names. `equal`: the two arms had the same other names. `no_other_name`: no other name came in either arm; Goppi cannot tell if the provider reported the requested name or no name. `not_comparable`: Goppi cannot tell. `not_checked`: an arm has no answer, or an answer that was not checked. |
| `names_mixed` | `true` if one arm certainly had more than one name. "No other name" counts as one. |
| `answers_checked` | Number of answers of this arm. An answer is one case in one repeat of one stage. |
| `no_other_name_answers` | Answers in which at least one message had no other name. |
| `other_names` | Each other name, with the number of answers that had it. The names are sorted. One answer can count for more than one name. |
| `other_names_complete` | `false` if one attempt had more than 16 other names. Goppi keeps the first 16. |

- **A name does not prove which model answered.** It is only what the provider reported.
- "No other name" has two causes that Goppi cannot tell apart: the provider reported the requested
  name, or it reported no name. A value that is not text counts as no name for `openai-completions`,
  and as `redacted` for the other two APIs below.
- Goppi records a name only if it differs from the name of the model that Pi asked for. If the harness
  itself selects another model, for example with `pi.setModel` in an extension, `response_model` does
  not show it. Read [`selected_model`](#selected-models) for this. Thus `no_other_name` does not prove
  that the model of the plan answered.
- Goppi stores `redacted` in place of a name that:
  - has more than 128 characters, does not start with a letter or a digit, or has a character other
    than the letters `A` to `Z` and `a` to `z`, digits and `. _ : / + -`;
  - contains `token`, `secret`, `password`, `credential`, `apikey` or `privatekey`, the last two also
    with `_` or `-` before `key`; or
  - starts with `sk`, `ghp`, `github_pat`, `npm` or `xox`, followed by `_` or `-`.

  Capital and small letters are the same for the last two. Goppi does not know other forms of a key:
  a part of a key that has only letters and digits is stored and shown as a name.
- Two names that are `redacted` can be different names, so `redacted` in both arms gives
  `not_comparable` if no other difference is certain.
- Only the last attempt with a completed model message counts for each case, arm and repeat. It
  also counts if it has no score.
- `goppi cycle`, `goppi run show`, `goppi gate` and `goppi report` show a line below the comparison
  result for `different`, `not_comparable` and mixed names. For one equal other name in both arms,
  only the report has a line.
- The names do not change the comparison result, the classification or the exit code. They change
  one thing: `goppi run export-paired` [refuses](PAIRED_EXPORT.md#different-model-names) a run with
  `different`, or with `names_mixed: true`.
- If `response_model` is absent, Goppi did not check the names. This is so for a baseline run of
  Goppi 0.0.5 and earlier, and for a Pi provider whose API does not report another name. Goppi checks
  the APIs `openai-completions`, `anthropic-messages` and `pi-messages`. An `openai_compatible` endpoint uses
  the first one, or `openai-responses` if the plan selects the Responses API. Goppi cannot check the
  names of a Responses run, and the screens and the report say `Response model names: not checked.`
- A Claude Code run has no such field, because Goppi accepts its answer only if it has the model
  name of the plan. An answer with another name stops the run, and the error shows that name.
- `goppi task` does not check which model name the provider reported.
- Goppi 0.0.5 and earlier cannot read a stored run that has the names. `goppi run show` gives
  `run_result_invalid` there. Read such a run with the version that made it. This version reads no
  comparison run of 0.0.6 or earlier.

### Selected models

An extension in the harness can select another model than the one in the plan, for example with
`pi.setModel`. If this occurs in one arm only, the comparison result can come from the model and not
from your change; if the plan declares token prices, the cost estimate and spending limit can also be
wrong. Goppi stores the provider and the model of each assistant message per Pi runner attempt (in
both native paired runs and `goppi baseline`, including attempts that stopped or failed after a model
message). If an attempt of a native comparison has no such record, Goppi looks in the stored
`trajectory-v1` files (see **Per-attempt recording** below). It compares the names with the
plan and gives `selected_model` in the local run view of each Pi run (and in `goppi baseline inspect` / `execute` v2 results):

```json
"selected_model": {
  "backend": "native",
  "requested": { "provider": "openai_compatible", "model": "example-model-1" },
  "status": "other_model",
  "model_sets": "different",
  "models_mixed": false,
  "cost_can_be_wrong": "yes",
  "baseline": {
    "answers": 6,
    "plan_model_answers": 6,
    "unknown_answers": 0,
    "attempts_without_answer": 0,
    "other_models": [],
    "other_models_complete": true
  },
  "candidate": {
    "answers": 6,
    "plan_model_answers": 0,
    "unknown_answers": 0,
    "attempts_without_answer": 0,
    "other_models": [
      { "provider": "openai_compatible", "model": "bigger-model", "answers": 6, "messages": 6 }
    ],
    "other_models_complete": true
  }
}
```

| Field | Meaning |
| --- | --- |
| `backend` | `native` or `docker` (paired runs only). Current Pi runs on both backends store per-attempt `selected_model`; answers of a Docker run without it are unknown. |
| `requested` | The provider and the model in the plan. |
| `status` | `plan_model`: each stored message names the model of the plan, and no started attempt is without a name. This is not a proof: see the limits below. `other_model`: at least one message certainly names another model. `cannot_tell`: neither is certain. |
| `model_sets` | Paired runs only. `different`: the names of the two arms are certainly different. `equal`: the names are the same. `not_comparable`: Goppi cannot tell. |
| `models_mixed` | Paired runs only. `true` if one arm certainly has more than one model name. |
| `cost_can_be_wrong` | `yes`: another model answered, and Goppi calculated the cost with the token prices of the plan. `cannot_tell`: this is possible. `not_seen`: Goppi saw no other model, or the plan has no token prices (for example OpenRouter). This does not prove that the cost is right. Without token prices, the cost comes from Pi or the provider, and Goppi does not check it. |
| `answers` | Number of attempts of this arm with a completed or recorded model message. |
| `plan_model_answers` | Answers in which at least one message names the model of the plan. |
| `unknown_answers` | Answers for which Goppi has no model name, or cannot compare it. |
| `attempts_without_answer` | Stored attempts that recorded no assistant model message, for example after a timeout or crash before the first message. Goppi has no model name for them. An attempt whose program did not start counts too. |
| `other_models` | Each other model, with the number of its answers and messages. The model with the most answers is first. One answer can count for more than one model. |
| `other_models_complete` | `false` if the arm used more than 16 other models. Goppi shows 16. |

`goppi cycle`, `goppi run show`, `goppi gate` and `goppi report` show this:

| `status` | Lines |
| --- | --- |
| `other_model` | `Selected models: not the model of the plan`, with the models and the answers of each arm. More lines give the effect on the comparison, on the cost, and why names are missing. Each one is there only if it applies. |
| `cannot_tell`, and the run shows an observed change (`better`, `worse` or `unchanged`) | `Selected models: cannot tell`, with the arm, the number of answers, the cause and what to do. One missing name is enough. |
| `cannot_tell`, and `observed_change` is `incomplete` or `not_measured` | The same line only if an arm has no model name at all. If only some names are missing, only the JSON output shows it. |
| `cannot_tell` in a Docker run | No line. |
| `plan_model` | No line. |

- **Stop policy when token prices are declared.** In a Pi plan that declares token prices
  (`declared_model.token_prices_usd_per_million`, excluding OpenRouter), Goppi stops execution
  immediately when an extension selects any other model or provider — including a cheaper model or a
  model whose name is `redacted`. The command exits with code 3 (`failure_code: "SELECTED_MODEL_CHANGED"`),
  records `stopped_stage.cause: "selected_model_changed"` (paired) or `stop.cause: "selected_model_changed"`
  (baseline), discards the offending attempt's answer, starts no later session, and still shows the
  detected model in `selected_model` and the human output. Re-selecting the same provider and model
  as the plan does not stop the run.
- **OpenRouter exception.** OpenRouter reports the provider's billed cost on each response, so an
  OpenRouter run does not stop when an extension selects another model. `selected_model` still
  records and displays the change, and `cost_can_be_wrong` stays `not_seen`.
- **Export refusal and missing names.** `goppi run export-paired` (v1, v2 and v3)
  [refuses](PAIRED_EXPORT.md#different-model-names) any run with `selected_model.status: "other_model"`
  (`PAIRED_EXPORT_SELECTED_MODEL_CHANGED`, exit code 3), even when both arms selected the same other
  model. If `selected_model.status` is `cannot_tell` (for example because an attempt reached the time
  limit before its first model message), export proceeds with a
  `Warning: Selected models: cannot tell...` line and includes `data.selected_model` in `--json`.
- **A missing line does not prove that no model changed.** Read `status` in the JSON output, and the limits below.
- `Selected models: cannot tell` is not an error. It is also there in a run without a model change, for
  example if an attempt ended before its first model message, or reached the step limit after messages
  that named only the model of the plan. If your harness never selects a model, ignore it.
- **Per-attempt recording.** Goppi stores `selected_model` on each completed Pi runner attempt, and
  on an interrupted or failed attempt (such as a step limit,
  stdout limit, timeout, or model-change stop) only when an out-of-plan model was already confirmed;
  an interrupted attempt that saw only the plan model before cutting off stays `cannot_tell`. For
  such an attempt of a native run, Goppi looks in `trajectory-v1`, but this has no names for an arm
  in a stage if one of its cases did not end normally.
- Docker Pi 1.8.0 runs also record per-attempt `selected_model` and enforce the same
  price-declared stop policy (with the same OpenRouter exception). For a Docker run, Goppi does not look
  in `trajectory-v1`, and `cannot_tell` shows no line.
- `goppi baseline` v2 results record `selected_model` and enforce the same price-declared stop policy
  (with the same OpenRouter exception). Older stored baseline results without `selected_model` stay
  readable and omit the field.
- **The names do not prove which model answered.** Pi writes them, and an extension can work around
  them. Goppi shows `plan_model` and no line (and cannot stop the run) if an extension:
  - changes the model name in the request itself (`before_provider_request`);
  - changes the model name in the finished message (`message_end`);
  - gives the same provider name another address (re-registering the same provider name with a different URL); or
  - calls a model without Pi (directly from an extension or tool).

  Read the extensions of a harness that you do not trust.
- The same name rules as in [Response model names](#response-model-names) apply. A hidden part is
  `redacted`. A model with a hidden name is certainly another model if the name in the plan is not hidden;
  during live execution, Goppi also compares the raw provider and model against the plan before redaction
  so a switch between two hidden names still stops a price-declared run and marks `status: "other_model"`.
- Selected models and response model names are different facts. The first is what the harness asked for.
  The second is what the provider reported. One run can show both lines.
- For runs that complete without stopping (such as OpenRouter runs), `selected_model` does not change
  the comparison result, the classification or the gate exit code; it refuses `goppi run export-paired`
  when `status` is `other_model`.
- If each answered attempt has `selected_model`, Goppi reads it from the authenticated run result and
  reads no trajectory file. If not, Goppi reads `trajectory-v1` of a native run at each reading
  (`goppi run show` reads at most 64 MiB for one command, and each command stops reading trajectories
  after 30 seconds).

### Stops at a limit of the plan

Goppi stops a runner attempt that reaches the time limit, or that prints more than the plan allows, and it
counts the attempt as failed. The agent could solve the case with a higher limit, so these stops can change a
comparison. `limit_stops` in the local run view has one object for each limit that stopped an attempt.
`goppi baseline inspect` and `goppi baseline execute` give the same field.

| Field | Meaning |
| --- | --- |
| `setting` | The limit in `resources` of the plan: `stdout_bytes`, `stderr_bytes` or `workload_timeout_ms`. A Docker plan has `output_bytes` for the two streams together |
| `limit` | The value in the plan, in bytes or in milliseconds. For the time limit, `timeout_ms` of the case applies if it is lower |
| `baseline`, `candidate` | The runner attempts of each arm that this limit stopped |
| `attempts` | The same number for a baseline run, which has one arm |

- If the field is absent, these limits stopped no runner attempt. The step limit, the cost limit and the
  attempts of the verifier are not in it.
- The human output and the report show lines that start with `Stopped by the` below the comparison result,
  also when the result is `better`.
- Goppi counts from the stored receipts at each reading. Thus a baseline run that Goppi 0.0.5 stored has
  the field and the lines too. This version refuses a comparison run of 0.0.6 or earlier.
- The field does not change the comparison result, the classification or the exit code.
- The size of the printed output is not the output limit of the model, which is a number of tokens. See
  [Read a stop at a limit of the plan](FIRST_OWN_EVALUATION.md#read-a-stop-at-a-limit-of-the-plan).

### Unknown-cost sessions counted at a calculated maximum

When a Pi run declares token prices and has no Pi extensions (`pi_resources.extension_entrypoints`
is empty), and a session reaches its time limit while its first model request is still open with
intact printed messages, Goppi calculates a maximum for that open request:
`printed message UTF-8 bytes × highest input price + max_tokens × output price`. The budget check
then continues only if `reported cost + counted maximums + next case's max_cost_usd` fits in the
approved budget (exact equality fits); otherwise the run stops with `cost_unknown`.

- The calculated maximum is stored apart from reported cost in the attempt's `unknown_cost`
  (`kind: "open_request"`, `at_most`) and is never added to `pi_reported_estimate_usd`,
  `runner_reported_cost_usd`, or exported reported costs. `lower_bound` (when `status` is
  `measured`) / `cost_is_lower_bound` stays `true`.
- When at least one session was counted at a calculated maximum, `accounting.cost.unknown_cost_budget`
  in the local run view (and `unknown_cost_budget` in `goppi baseline execute` / `inspect`) holds
  `unknown_cost_sessions`, `sessions_counted_at_maximum`, and `budget_counted_maximum_usd`, and the
  human screens and Markdown report print one `Unknown-cost sessions:` line using "at most" (never
  as a reported cost).
- Runs still stop immediately with `cost_unknown` for Claude Code (all cases), Pi without declared
  prices (OpenRouter), a harness with Pi extensions, a first request containing an image or other
  non-text content, cut or unreadable printed output, or an output size limit.
- Limits: a later session can still spend more than its own case limit (`max_cost_usd`), and Goppi
  trusts the provider to keep `max_tokens` and not add hidden input larger than the byte margin.

### Cut answers

A provider cuts an answer when it stops the model before the model has finished. Goppi scores a cut
answer as it is, so a cut in one arm only can change the comparison. `cut_answers` in the local run
view has one object for `baseline` and one for `candidate`. `goppi baseline inspect` gives one object.

| Field | Meaning |
| --- | --- |
| `checked` | Answers whose end Goppi knows |
| `not_checked` | Answers of the plan for this arm that are not in `checked` or `stopped_before_answer` |
| `stopped_before_answer` | Attempts that completed a model response and ended without an answer: after a complete tool call at the step limit, at the time limit, at the output size limit, or with a provider error or another fault |
| `output_limit` | The provider cut the answer at the output limit of the plan |
| `before_output_limit` | The provider cut it, but reported fewer output tokens than the limit. For example, the context of the model was full |
| `limit_unknown` | The provider cut it and sent no complete token usage |
| `other_cut_responses` | Model responses that the provider cut and that are not a cut answer. The agent continued after them, or the attempt ended without an answer |

- The unit is one answer: one case, run once by one arm in one stage. The last attempt with a
  completed model message counts, with or without a score. `other_cut_responses` counts responses.
- `checked`, `stopped_before_answer` and `not_checked` together are all answers that the plan has for
  this arm.
- `stopped_before_answer` is not the reason `no_answer`. That reason is for an agent that ended by itself
  without a text, and such an answer is in `checked`.
- The cut response can be a tool call. Pi does not run that tool call and asks the model again. If the
  last response before the step limit is cut in this way, it counts as a cut answer: Goppi scores the
  attempt as failed.
- An answer is in `not_checked` when Goppi 0.0.5 or earlier recorded it, when Claude Code gave it,
  when its attempt completed no model response, or when its attempt never started. The plan is
  counted for the stages that the run opened.
- The human output shows these lines below the comparison result, but only when the provider cut an
  answer or another response. The report of `goppi report` always shows the numbers.
- When a comparison has cut answers and an observed change of `better`, `worse` or `unchanged`, a
  `Caution:` line says which arm has more, or that both arms have the same number. This includes a run
  with the comparison result `not_available`, for example a `screened` run. The same number can still
  change the comparison result, because the cuts can be in different cases or stages. Goppi does not
  change the comparison result or the classification because of a cut.
- Goppi reads the end of an answer from the finish reason `length` that Pi reports. If a provider
  cuts an answer and reports another reason, Goppi cannot see the cut.
- The exchange files for analysis tools do not contain these counts.
- The screen of `goppi task` does not show which answers were cut. Its JSON gives only the
  `finish_reason` of the last response.

### Images not sent to the model

Goppi declares a model of an `openai_compatible` provider as a model that accepts only text, unless the plan
has `input_types` in `runner.declared_model`. If the agent opens an image file, Pi then leaves the image out
of the request, and the model works without it.
`image_delivery` in the local run view has one object for each arm that recorded an image. The stored
result of a baseline run has one object: `data.result.image_delivery`.

| Field | Meaning |
| --- | --- |
| `attempts_with_images` | Runner attempts with at least one image in their messages |
| `images` | Images in these messages. An image that the agent opens two times counts as two |
| `attempts_with_not_sent` | Runner attempts with at least one image in `not_sent` |
| `not_sent` | Images that Pi left out of the requests. An image that the model can have got does not count |
| `resized` | Images that Pi made smaller or compressed again. An image can be in `not_sent` too |

The plan decides how Goppi counts `not_sent`:

- Without `input_types`, each image counts, unless there is a sign that an extension changed the model.
- With `input_types`, Pi sends the images. Only an image that the `read` tool of Pi marked as unsupported
  counts. This occurs only if an extension changes to a model that accepts no images.

`input_types` is in the local run view, and in `data.runner_reading` of a baseline run. It is there only if
the plan declares it, and its value is `["text", "image"]`. It does not show that the provider accepted an
image: read `provider_errors` too. `image_counts_can_be_wrong` has the value `true` at the same two places if
the run has counted images and its plan has a Pi extension, which can change the model.

`unplanned_image_failures` in the local run view of a self-improvement gate run tells how many tests failed
after the agent opened an image, if the plan does not have `input_types`. The self-improvement gate reads this
field and rejects a run with one such test (`docs/RSI_GATE_CONTRACT.md` in the Goppi repository). Its
`status` has one of these values:

| `status` | Meaning |
| --- | --- |
| `counted` | `baseline` and `candidate` have the number for each arm. Each case counts one time for each evaluated stage and repeat |
| `not_applicable` | The plan has `input_types`, the run is synthetic and has no model, or the runner is Claude Code |
| `not_known` | The record does not show the number, for example because the run is older than the image count |

A test failed if the verifier scored the answer as `false`, or if the run counts it as a failure of the arm: a
refusal, an empty answer, a timeout or a stop at a limit. A test without a result, for example after a
connection error or a stop by a content filter, does not count. The human output has the line `Tests that failed after the model opened an
image` only if the number of one arm is more than 0.

- `image_delivery` is absent if no attempt recorded an image. Goppi 0.0.6 and earlier did not count images,
  and Claude Code runs do not count them. A missing field or arm does not say that there was no image.
- All runner attempts count, with or without a score. An attempt counts if at least one model response
  was completed. The last image of an attempt that Goppi stopped can have had no request after it.
- Pi prints an image several times in its events, so one large image can pass the `stdout_bytes` limit of
  the plan. Goppi then stops the attempt and can miss its images. The line `Stopped by the stdout limit`
  shows this, and the lines about images then say `at least`. The fields have no mark for this: read
  `limit_stops` too.
- Goppi counts the image itself and not the words of Pi. A text file with the same words does not count.
- If Pi cannot decode an image, for example because the file is broken, it gives the agent only a text.
  Goppi does not count this image: a text file can give the same message.
- A Pi extension in the harness can change to a model that accepts images. Pi then sends them. Goppi
  sees this if the `read` tool of Pi opens an image and does not mark it as unsupported, if the model name
  changes during the attempt, or if the first response is from a model with another name than in the plan.
  It then counts in `not_sent` only the images that Pi marked for the new model.
  So `not_sent` can be lower than `images`, and lower than the real number.
- An extension can select a text model only while `read` opens an image, and then select the first model
  again. The mark of Pi then names a model that did not answer next, so Goppi does not count this image.
  If the model that answered also accepts only text, `not_sent` can be lower than the real number.
  The mark has only the name of the model. If the text model has the same name, for example at another
  provider, Goppi counts the image although the model got it, and `not_sent` is too high.
- Goppi cannot see the change if the extension keeps the model name and `read` opens no image after the
  change. Without `input_types`, `not_sent` then counts images that the model got. With `input_types`, it
  does not count images that an extension added and a text model did not get.
- A Pi extension in the harness can remove an image from a request, or change the message. Goppi cannot
  see that.
- The counts and `unplanned_image_failures` do not change the score, the comparison result, the
  classification or the exit code of `goppi gate`.
- No name, content or digest of an image is in the counts. The exchange files for analysis tools do not
  contain the counts.
- `goppi task` also sends only text to the model, but it does not count or show the images.
- Goppi 0.0.6 and earlier refuse a stored run or result that has this field. A run without an image
  does not have it.

## Cost and score report

`goppi report --cost-records` gives a different report, `goppi.cost_score_report.v1`. It compares
recorded runs at the same cost and at the same time. It does not read or change a review report,
and no gate reads it. [Cost and score report](COST_SCORE_REPORT.md) defines its input and its terms.
