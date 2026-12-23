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
| `cost` / `time` | Cost sums sealed sequential provider units. Time sums direct local monotonic observations from entry to settlement of each evaluated stage execution call. Its unit is microseconds. If a stage has no valid timing, time is `not_measured`. |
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
the stage bytes, but reads do not recreate the missing copy. Historical
v1–v3 results retain their established reader scope; this local availability check does not
change canonical report bytes or establish producer origin or grading validity.

## Pair outcomes in the local run view

`accounting.pair_outcomes` of the local run view has one entry for each measured stage, in execution
order. It shows why a difference is 0: the two arms passed together, failed together, or won and
lost equally often. It also shows a stage that lost when a later stage won. The human output of `goppi cycle`, `goppi measure` and `goppi gate` shows the
same numbers:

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

- The four outcomes add up to `complete_pairs`. A view in which they do not is refused, and
  `goppi gate` exits with 3. A v6 view without the field is read as before.
- The `complete_pairs` of all entries add up to `accounting.paired`, with one exception.
  `accounting.paired` also counts the pass or fail pairs of a stage that has no entry because
  another score of that stage is not pass or fail. `same_batch` and `held_in` measure the same
  tasks, so do not read the sum as a number of different tasks.
- `observed_change` reads the last entry only, and the human output marks that line. When a pair is
  missing or a stage closed as partial, `observed_change` is `incomplete` and no line has the mark.
- `comparison_result` can read another entry: a held-in decline gives `worse` also when the last
  entry is better. It reads `same_batch` only when no later stage was measured. Losses in an
  earlier `same_batch` do not change the comparison result, the classification or the exit code.
- With repeats, only repeat 0 counts, as in `observed_change`.
- A pair with a missing arm is in none of the four outcomes. An endpoint failure, such as an agent
  timeout, is a failed result and not a missing one.
- A stage that closed, has no complete pair, or has scores that are not pass or fail has no entry.
  When no stage has an entry, the field is absent. No zero stands in for a missing measurement.
- The counts come from the sealed measurement receipts, so an older stored run shows them too. A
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
| `unchanged` | `observed_better_held_in_not_evaluated` | Observed better, but held-in was not evaluated, so the improvement rule was not read. |
| `unchanged` | `observed_worse_rule_not_met` | Observed worse, but the rule was not met with the two arms exchanged. |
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
  than for one stage.
- A paused run can also be `worse`. Its classification stays `screened`, with exit code 0. The human
  output then shows a `Decision:` line, because the comparison result is not the decision.
- The observed direction in a reason is the direction of the last evaluated stage.
- The rule includes the minimum number of pairs. A stage that has fewer pairs does not meet the
  rule in either direction.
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
- When `goppi gate` cannot read the run view, for example because one of the three values is absent,
  it exits with 3. The human output shows the cause. JSON output shows it on standard error.
- A `better` comparison result can have another classification than `improvement_observed`. This
  occurs when the gate policy seals no held-in improvement claim: the classification is then
  `indeterminate`, with exit code 2. The human output shows a `Decision:` line that gives the
  classification.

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
  itself selects another model, for example with `pi.setModel` in an extension, Goppi does not see it.
  Thus `no_other_name` does not prove that the model of the plan answered.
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
- If `response_model` is absent, Goppi did not check the names. This is so for a run of Goppi 0.0.5
  and earlier, and for a Pi provider whose API does not report another name. Goppi checks the APIs
  `openai-completions`, `anthropic-messages` and `pi-messages`. An `openai_compatible` endpoint uses
  the first one.
- A Claude Code run has no such field, because Goppi accepts its answer only if it has the model
  name of the plan. An answer with another name stops the run, and the error shows that name.
- `goppi task` does not check which model name the provider reported.
- Goppi 0.0.5 and earlier cannot read a stored run that has the names. `goppi run show` gives
  `run_result_invalid` there. Read such a run with the version that made it or later.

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
- Goppi counts from the stored receipts at each reading. Thus a run that Goppi 0.0.5 stored has the field
  and the lines too.
- The field does not change the comparison result, the classification or the exit code.
- The size of the printed output is not the output limit of the model, which is a number of tokens. See
  [Read a stop at a limit of the plan](FIRST_OWN_EVALUATION.md#read-a-stop-at-a-limit-of-the-plan).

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
