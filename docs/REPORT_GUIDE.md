# Measurement report guide

Use sections 0–12 for a Goppi or Eosa measurement report. Keep the section numbers when a section has no data. Write `not measured` and the reason. The canonical JSON remains the source for machine reads. A report does not approve a release or a merge.

This guide applies to paired version comparisons and rare-violation measurements. Name each goal and its own preconditions. A minimum number of cases for reliability does not become a minimum for a version comparison. For rare violations, name `max_violations` as an allowed count and define its planned population. Do not present that count as a version-comparison margin.

For a local synthetic first run, read the stored Goppi report with `goppi report --run try-1 --human`. Compare its flow table with the canonical JSON and the sealed stage artifacts. Fill the remaining sections with verified analysis inputs and clearly labeled manual facts. Do not use synthetic results as evidence of agent quality.

## 0. Report identity [reference]

State the audience, question, as-of time, report version, tool versions, and compared revision digests. Record the declaration digest and each input digest. Name the event that will require a new report. Keep a local label map outside a shared report. A shared report uses safe digests and generic labels.

## 1. Conclusion [conclusion]

Write one decision sentence. Give at most three supporting facts. State one important limit. Use rule 1. If the evidence or analysis inputs disagree, write `review pending` and request human inspection. Never translate `needs_human_review` into approval.

## 2. Question and design [reference]

Name each goal, unit of pairing, planned scenarios, runs per scenario, order, seed, and declared threshold. Give the pre-run declaration digest. Record changes after sealing with their reasons. For a version comparison, name the paired difference and harm margin. For rare violations, name the allowed violation count and its denominator. Keep the two decision rules separate.

## 3. Pair flow [reference]

Show the counts from planned slots to analysis pairs. Use a table or Markdown flow diagram. Mark unavailable counts as `not measured`.

```mermaid
flowchart LR
  P[Planned slots and pairs] --> S[Started slots]
  S --> E[Ended slots]
  S --> M[Missing slots by reason]
  E --> R[Retried slots]
  E --> C[Complete primary pairs]
  R --> C
  C --> A[Analysis pairs]
```

Count a primary pair as complete only when both arms belong to the same planned scenario and primary repeat. Both outcomes must be usable. Check that both arms have the same run and pair identity before counting them. Record repeat completeness separately. Record analysis pairs separately from complete pairs. For six planned pairs, two missing arms in one pair can leave five complete pairs. The same two missing arms in different pairs can leave four. Do not subtract missing slots from planned pairs to infer complete pairs. State when a planned slot did not start, when a process ended, and why a slot is missing. Count retries as attempts, not new planned pairs. A process end does not prove a usable result.

## 4. Primary result [reference]

For a version comparison, show the paired effect, interval, confidence level, and declared harm margin together. State whether missingness bounds or analysis choices can reverse the finding. If a required interval or input is absent, mark that result `not measured`. A descriptive range is not a confidence interval. For rare violations, show the observed count, missing count, `max_violations`, and planned population. Apply the count rule in rule 1. Do not require a paired interval for a count-rule finding.

The following cases are synthetic. Each case plans six units and allows at most one violation. The worst count assumes that every missing unit violates the rule.

| Observed violations | Missing units | Worst count | Finding | Reason |
| ---: | ---: | ---: | --- | --- |
| 2 | 0 | 2 | `limit_exceeded` | Observed count exceeds the limit. |
| 1 | 1 | 2 | `undetermined` | Observed count meets the limit, but the worst count exceeds it. |
| 1 | 0 | 1 | `limit_not_exceeded` | Observed count equals the limit, with no missing units. |
| 0 | 1 | 1 | `limit_not_exceeded` | The worst count equals the limit. |

## 5. Criterion transitions [reference]

List pass-to-fail and fail-to-pass counts for each criterion. Mark these counts descriptive unless the declared decision rule reads them. Keep them separate from the primary outcome transitions.

## 6. Cost, time, and human input [reference]

Goppi's sealed stage execution time measures a local monotonic interval in microseconds. It starts when Goppi calls the stage executor. It ends when that call settles. Native receipt duration is a different measure in milliseconds. It starts at caller entry to `runNativeProcess` and ends at its `finish` callback. A completed call includes supervisor startup, workload execution, supervisor cleanup and exit, and terminal-result delivery. Do not calculate it from child spawn and caller finish timestamps. A call can fail before the workload starts and still have a duration. An early stop or fallback can finish before cleanup is complete. A recovered unknown receipt can have a null duration. Preparation, later receipt storage, and working-directory cleanup are outside this interval. New Docker receipt duration uses Docker-reported container-state start and finish. If Docker omits the finish time, mark the duration not measured. Record `docker_finish_time_missing` as the reason. Do not substitute a local clock reading for that missing Docker event. An older receipt can contain a local-clock fallback under a non-null finish. The receipt has no source marker, so do not infer its origin from the timestamp or digest. State this limit in a shared report. Keep Docker and native boundaries separate. Sum retries, but exclude gaps between attempts.

Name the source and unit of each value. Separate directly observed process events from values read in a document. A direct document read proves what the document says. It does not directly observe the event described in that document. Label external usage or judgments as externally reported. Label facts entered by a person as manual input. State which event starts and ends a time measure. A sum of process durations does not include gaps between processes. An attachment-to-grading interval is not agent execution time. Distinguish confirmation requests from replies by a person, a script, or a simulated reviewer. If a source or boundary is absent, write `not measured`; do not infer cost, elapsed time, interventions, or retries from adjacent events.

## 7. Execution health [reference]

List early stops, infrastructure faults, missing judgment files, script faults, retries, and restarted batches when measured. Mark any unavailable item `not measured`. Distinguish a task outcome from a measurement-system fault.

## 8. Refused and unmeasured goals [explanation]

For each refused goal, show the goal, reason code and plain meaning, current value, required value, next action, and other goals that remain evaluable. A refusal for one goal does not refuse every goal. Record an unselected method separately from a failed method.

## 9. Scope and limits [explanation]

State which scenarios and implementations the result covers. State which failures the judge cannot detect. Repeated runs of one scenario are not independent new scenarios. Do not claim user or market success from a synthetic check.

## 10. Tool roles [explanation]

Goppi records sealed execution and stage evidence. Eosa selects declared statistical methods and derives statistical findings from supplied evidence. Neither tool grants human approval. Name any manual or external contribution separately.

## 11. Human next actions [procedure]

1. Verify that each input digest matches the file used for this run.
2. Reject an input if its run, declaration, pair inventory, or analysis identity differs from the other inputs. Request human review of the mismatch.
3. If valid inputs produce conflicting findings, hold the conclusion for human review.
4. Review sealed evidence, limitations, and declared thresholds before deciding.
5. Inspect the final shared body, metadata, and error output for private names before release.

## 12. Methods, sources, and checklist [reference]

Give the numerator, denominator, unit, and calculation for each reported number. Record safe file references and digests. Give a term list. Map each checklist item to its section number. Record which identifiers were compared across the declaration, inventory, run, and analysis. If any identifier differs, record the refusal without copying private values. Keep private names, paths, raw outputs, secrets, and error text out of shared report bodies, metadata, and diagnostics. Check the final rendered artifact, not only the source template.

Use this reason-code table when the input reports a listed code. Keep goal-specific conditions separate.

| Code | Plain meaning |
| --- | --- |
| `HARM_PAIRED_DIFFERENCE_BELOW_MARGIN` | The entire paired decision interval falls below the negative of the registered harm margin. |
| `VIOLATIONS_ABOVE_LIMIT` | The candidate's observed violations exceed the registered count limit. |
| `VIOLATIONS_AND_BLANKS_ABOVE_LIMIT` | Counting blank candidate outcomes as violations under the registered policy takes the count above the limit. For this code, keep the input finding `limit_exceeded`. This instruction takes precedence over the `undetermined` example in section 4. |
| `COST_TIME_ABOVE_LIMIT` | A decision interval for the candidate's median elapsed time or median number of human touches lies entirely above its registered limit. |
| `LIMIT_CANNOT_BE_EXCEEDED` | The allowed count is at least as large as the number of planned opportunities for a violation, so no result can exceed it. |
| `NO_METHOD_SELECTED` | No eligible method was selected for this goal. |
| `PRECONDITION_FAILED` | The method was refused or the evidence fails to establish a required condition for the decision. |
| `VIOLATION_ARM_NOT_CANDIDATE` | The violation result counts a version other than the candidate, so it cannot decide the candidate's count limit. |
| `COST_ARM_NOT_CANDIDATE` | The registered cost or time criterion applies to a version other than the candidate. |
| `GROUP_OUTCOMES_NOT_RECORDED` | The grouped comparison lacks the change for each group needed to decide against the harm margin. |
| `METHOD_NOT_MEASURED` | The required method result is absent or not measured. |
| `INSUFFICIENT_INDEPENDENT_UNITS` | The version comparison is undecided. With so few independent cases, at least one finding is out of reach even with the strongest possible outcomes for it. |
| `INTERVAL_LEVEL_BELOW_DECISION_LEVEL` | The interval's confidence level is too low for the cost or time decision. One registered limit requires 95% coverage and two require 97.5% for each. |
| `INTERVAL_CROSSES_MARGIN` | The paired decision interval extends from below the negative of the registered harm margin to that value or higher, leaving the comparison undecided. |
| `INTERVAL_CROSSES_LIMIT` | A decision interval for median elapsed time or median human touches reaches above its registered limit and includes values within it. |
| `MISSINGNESS_CAN_FLIP` | For a version comparison, the range allowed by missing outcomes includes paired results below the negative of the registered harm margin and at or above it. For a violation count, missing outcomes could take the candidate above its limit. |
| `BLANKS_WOULD_EXCEED_LIMIT` | The candidate's observed violations are within the limit. Counting its blank outcomes as violations would put the count above the limit. |
| `MULTIVERSE_UNSTABLE` | The finding changes across declared analysis choices. |
| `NO_CRITERION_REGISTERED` | No criterion was registered for this goal. |
| `CRITERION_WITHOUT_GOAL` | The policy registers a criterion for a goal the declaration does not include. |
| `HUMAN_DECISION_REQUIRED` | The tool does not approve a change; a person must decide. |
| `INSUFFICIENT_PAIRS`, `INSUFFICIENT_RUNS`, `INSUFFICIENT_CASES` | The method needs more complete pairs, runs, or planned cases, respectively. |
| `NOT_INDEPENDENT_UNITS` | The declaration does not establish the independence required for the comparison units. |
| `UNIT_OF_ANALYSIS_MISMATCH`, `DESIGN_MISMATCH`, `MEASUREMENT_TYPE_MISMATCH` | The unit, design, or measurement type does not match the method. |
| `NO_PLANNED_INVENTORY` | The declaration has no planned case inventory. |

## Reporting rules

- **Rule 1 — Fixed conclusion words.** For a version comparison, `harm_established` means the paired evidence breaches the declared harm margin. For that goal, `no_harm_found` requires the interval and missingness check to support the declared no-harm finding. It does not mean improvement. For a rare-violation goal, `limit_exceeded` means observed violations exceed `max_violations`. If the observed count stays within the limit but its missing-unit worst count exceeds the limit, use `undetermined`. If the worst count also stays within the limit, use `limit_not_exceeded`. It does not mean that the violation rate is low. Equality with the limit is within the limit. If `max_violations` is equal to or larger than the number of planned cases, use `undetermined`. Do not use the word harm for a count limit. For either goal, `undetermined` means the evidence cannot decide. `no_method_selected` means no eligible method was selected. `no_criterion` means no criterion was registered. `needs_human_review` still requires a person. Use `review pending` when valid inputs or analyses disagree.
- **Rule 2 — Show denominators.** Give each numerator with its denominator. Point to section 3 when the denominator shrinks.
- **Rule 3 — Show calculations.** Name each time boundary, unit, sum, mean, or median. Put the calculation in section 12.
- **Rule 4 — Identify the responder.** Count confirmation requests and replies separately. Label human, script, or simulated replies.
- **Rule 5 — Pair before comparing.** For a version comparison, give the paired effect and interval before separate arm rates. Do not treat repeats of one scenario as independent scenarios.
- **Rule 6 — Explain refusals by goal.** Show the blocked condition, current and required values, next action, and unaffected goals.
- **Rule 7 — Keep names local.** Use digests in shared output. If a local name map is used, protect that report as private. Do not copy private names into errors or metadata.
- **Rule 8 — Mark section type.** Use conclusion, reference, explanation, or procedure. Keep interpretation out of a reference table.
- **Rule 9 — Preserve the as-of record.** Issue a new report when inputs change. Record changes after sealing.
- **Rule 10 — Explain reason codes.** Put plain meaning first. Use the section 12 table for known codes. Keep machine codes in parentheses or section 12. An unknown code has no approved explanation. Show `reason not explained; human review required` and the safe code. Do not claim success from an unknown code.

## Source agreement and release check

Compare the report with the input JSON and its digest. Confirm that the run ID, declaration, case inventory, stage artifacts, and analysis selection agree. Reject mismatched identities before rendering a conclusion. If valid analyses disagree, hold the conclusion for human review. Inspect the final shared Markdown, HTML, JSON metadata, and error output for private labels. Use synthetic inputs for publication examples. A deterministic renderer must produce identical bytes for the same verified inputs.
