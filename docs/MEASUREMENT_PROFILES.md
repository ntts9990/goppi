# Measurement profiles

The source repository also contains theoretical policy-v1 directional and policy-v2 Tango design
diagnostics. They require development-checkout scripts and are not included in the installed
package. Their modeled rejection probabilities are not empirical A/A or full-gate evidence.

## Comparison policy v3

Native plan v2 and Docker plan v5 accept this policy for a comparison. Keep the repeat count
on the plan. Give decimal values as shortest decimal strings, with at most six fractional digits.

```json
{
  "measurement_policy": {
    "schema": "goppi.measurement_policy.v3",
    "one_means": "pass",
    "question": "improvement",
    "improvement_threshold": "0.05"
  },
  "gate_policy": {
    "schema": "goppi.gate_claim_policy.v1",
    "required_claims": { "same_batch": [], "held_in": [], "held_out": [] }
  }
}
```

Seal with `goppi config plan seal --spec <file> --json` or `config docker-plan seal`.
The defaults are `error_per_direction: "0.05"`, `missing_outcomes: "count_against_candidate"`
and, for improvement only, `minimum_pairs: 1`. Only improvement can require a held-in claim.
Use the usual claim objects with `claim_id` of `target_improvement` or `data_completeness`.
The latter requires `maximum_case_drop_rate` in the policy. Leave held-out claims empty.
Goppi derives `screen_requires` from held-in claims. For v3, set `independence_declared` on
the plan alongside `measurement_policy`. Both `true` and `false` are sealed as written. Omission
or `null` seals as `null` (no declaration).

For `non_regression`, supply `margin` from `"0"` through `"0.2"` and a threshold no higher than
`"0.05"`. The lock refuses an unreachable decline. A stage over 200 cases uses the group rule.
The 10,000-row limit counts both arms and all repeats of all three stages.

If you declared independence, seal also tells you when the plan has too few cases. For
`improvement`, it checks if the held-in cases can give `better` when every case improves. For
`non_regression`, it checks if the held-out cases can give `not_worse` when no case changes. The
`explore` cases of the evaluation set are the held-in cases, and the `confirm` cases are the
held-out cases. Seal does not refuse such a plan. This is the line for `improvement` with three
held-in cases:

```text
Limitation: This plan has 3 held_in cases. This number cannot give better, even if every case improves. That needs at least 5 held_in cases. This is a minimum, not a recommended number. More repeats do not replace cases.
```

This is the line for `non_regression` with margin `"0.016"` and 12 held-out cases:

```text
Limitation: This plan has 12 held_out cases. If no case changes, this number cannot give not_worse. With no change, not_worse needs 196 to 200 held_out cases, or 230 or more. This is a minimum, not a recommended number. More repeats do not replace cases.
```

Here 201 to 229 cases are not enough, because the group rule applies above 200 cases and needs more
of them. The line gives no number if no number within the row limit is enough. With margin `"0"`, the
line says that only improved cases can give `not_worse`. No line means only that the result is
possible. It does not say how probable the result is. JSON output has the same text in
`limitations`, and `notices` does not change.

Run the sealed plan with `goppi cycle --plan <alias> --run <run> --human` (Docker uses
`--docker-plan`). Omit the gate flag. Only a passed held-in screen opens held-out.
Use `goppi run show --run <run> --human` or `goppi report --run <run> --human` to read
the result and reason, failed requirements, stops, blanks, locked rules and notices. Only repeat
zero counts. The view shows how many other outcomes it excluded. Unknown or reversed mixed
order gives `order_not_kept`. A small sample or `unchanged` cannot establish equivalence.
If a comparison ends `unchanged` or `inconclusive` because an improvement or margin was not met,
the `Next:` line and `next_action` say that too few cases can be the cause. They first name missing
outcomes and stops of the new version. They name stops of the old version if a `blocked_by_stopped`
notice applies. They do not calculate the cause. A critical failure or a margin of 0 has its own text,
without advice to use more cases. To
test again, seal a new plan. Do not add cases to a test after its result, because that breaks the
locked error limit. `goppi gate` and `goppi try` give the same advice as `goppi report`, if the
Eosa check agrees or did not run.
A missing independence declaration prevents a comparison. Preserve the original evidence and
integrity key. Missing or invalid evidence blocks the read. Removed versions give
`VERSION_NOT_READ`. Use the original reader or start a new reviewed plan.

For an independent check, [export a completed native comparison](PAIRED_EXPORT.md#v4-exchange-format).
The local gate refuses a comparison without an Eosa check. A favorable answer alone never authorizes
a change. A true `other_claims_passed` only means the stage has no recorded critical failure.

Use policy v2 only for the self-improvement gate. State `--for-self-improvement-gate` on
both seal and cycle, including resume. Seal writes a separate `<digest hex>.gate.json`
beside the plan. Preserve both files. The run reservation also records the statement at
start. Resealing cannot add a missing statement to either record. Completed results of this
version remain readable without either statement. This version refuses each comparison run of
`0.0.6` or earlier, finished or not, with `VERSION_NOT_READ`. Read such a run with the version
that made it. For an unfinished v2 test without these records, finish
it with the version that started it or start a new test with a new plan ID. A missing
statement gives `VERSION_ONLY_FOR_THE_GATE`.

## Project-declared criteria

Policy v2 is an explicit stable-only declaration for independent-verifier paired binary task success.
It preserves the v1 stable fields and adds `primary_metric` plus
`fixed_horizon.minimum_meaningful_improvement`. Both effect margins are explicit positive absolute
rate differences, not relative percentages. Confirmation is disabled in this profile.

For v2 held-in target improvement, the nominal Tango score interval uses two-sided level
`1 - 2 * alpha`; its lower bound must strictly exceed the declared meaningful improvement.
Equality fails. Alpha must be in `(0, 0.5)` with representable confidence tails. Minimum pairs remain
an information floor, not a power guarantee. Held-out NI keeps its distinct lower-bound comparison
against negative NI margin. Unsupported cost/scalar/time estimands are rejected rather than relabeled.
Policy v2 remains executable only for the self-improvement gate. Removed policy v1 and earlier fixed-order plan versions
(native v1, Docker v1–v4) are refused with `VERSION_NOT_READ`. The local run view discloses the
declaration. Empirical A/A and broader finite-sample calibration remain pending.

### Worst-case pass probability

Alpha is a nominal value in policy v2. The Tango interval is an approximation, so a criterion can
pass more often than alpha although the true difference does not meet it. The effect is largest
when there are few pairs. A pair is the two results of one case: one result of the baseline and one
result of the candidate. A complete pair has the two results.

Goppi calculates the worst case for one pair count, one alpha and one criterion. The worst case is
the highest pass probability when the true difference does not meet the criterion. The calculation
uses the interval of the verdict. It does not change a verdict, a gate or an exit code.

The calculation assumes that the cases are a random sample from one large population. Then all pairs
are independent and have the same outcome probabilities. Within this assumption, the worst case
covers every rate at which the two arms disagree.

The value is right only when the number of pairs does not depend on the results. If a person stops a
run or removes cases because of their results, the pass probability can be higher.

**For a fixed set of cases, the pass probability can be higher than the worst case.** When you run
the same cases again, each case has its own probabilities. Some cases change from run to run, and
other cases always give the same result. This is possible although the pairs are independent. This
example uses alpha 0.05 and improvement 0.05:

- There are 23 independent pairs. The two arms run separately.
- In 8 pairs, the success probability is 0.428125 for the baseline and 0.571875 for the candidate.
- In the other 15 pairs, the two arms always give the same result.
- The average improvement is exactly 0.05, so it does not meet the criterion.
- The criterion passes in 8.11% of evaluations. The calculated worst case for 23 pairs is 7.12%.

This is an example and not the maximum. Goppi does not calculate the maximum for a fixed set of
cases.

This table gives the worst case for a random sample of cases at alpha 0.05, rounded to two decimals:

| Pairs | Improvement 0.05 | Improvement 0.10 | NI margin 0.10 | NI margin 0.15 | NI margin 0.20 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 0.00% | 0.00% | 0.00% | 0.00% | 0.00% |
| 2 | 0.00% | 0.00% | 0.00% | 18.06% | 16.00% |
| 3 | 14.47% | 0.00% | 9.11% | 9.83% | 8.19% |
| 4 | 7.60% | 9.15% | 5.16% | 7.19% | 5.64% |
| 5 | 4.98% | 6.28% | 7.56% | 10.77% | 8.70% |
| 6 | 4.35% | 5.75% | 6.92% | 6.60% | 7.17% |
| 8 | 5.78% | 6.32% | 8.85% | 6.71% | 6.03% |
| 12 | 5.86% | 5.07% | 6.18% | 8.13% | 6.87% |
| 20 | 6.26% | 7.46% | 5.80% | 5.71% | 6.92% |
| 30 | 6.08% | 8.70% | 7.14% | 5.50% | 5.50% |
| 80 | 6.26% | 5.69% | 5.19% | 5.34% | 5.65% |

- In this table, the highest values occur with 2 to 5 pairs. The value rises and falls between the
  rows. For example, it is 10.06% for improvement 0.05 and 63 pairs.
- More pairs do not always decrease the value to 5% or less, because alpha is nominal.
- A value of 0% means that no result can pass with that pair count. The design cannot show success.
- If cases are related, for example in one task family, the pairs are not independent. The actual
  probability can then be higher.

Goppi shows one line when a worst case is above alpha:

- `goppi config plan seal` and `goppi config docker-plan seal` do not know how many pairs will be
  complete. For improvement, they check each number from `minimum_pairs` to the approved held-in
  cases, with a maximum of 200. The line names the number with the highest worst case. If the two
  stages have enough approved cases for a higher `minimum_pairs`, the line gives this range. A higher
  minimum lowers the risk, but the risk can stay above alpha.
- `goppi cycle`, `goppi measure`, `goppi gate` and `goppi report` use the complete held-in pairs of
  the run that ended.
- For non-inferiority, all these commands use the approved held-out cases. There, a missing outcome
  counts against the candidate. A run that passes with missing outcomes also passes with all
  outcomes. Thus, missing outcomes do not increase the pass probability.

This is the line for a plan with `minimum_pairs` 2 and 12 approved cases in each stage:

```text
Limitation: A criterion can pass by chance more often than the 5% that this plan allows (alpha). For improvement, the risk is highest if the run ends with 3 complete pairs from its 12 held-in cases. If the true improvement is 5 percentage points or less, this criterion passes by chance in up to 14.5% of runs with 3 pairs. If a held-in outcome is missing, a run that is not paused answers incomplete or rejected, also when this criterion passes. In a new plan, a minimum_pairs above 3 and up to 12 lowers this risk, but not necessarily to 5% or less. If the true decrease is 10 percentage points or more, non-inferiority passes by chance in up to 6.18% of runs with 12 held-out cases. These values assume that the cases are a random sample. With a fixed set of cases, they can be higher.
```

The line rounds each probability up to three significant digits, and the calculation adds one part in
10^9. Thus, an exact value shows one step larger. For 2 pairs and NI margin 0.20, the exact worst case
is 16%, and the line shows 16.1%.

The line is about the criteria only, and not about the answer of the run. If an outcome is missing in the
first repeat, a run that is not paused answers `incomplete` or `rejected`, also when its improvement
criterion passes. For a plan with more than one repeat, the line names the first repeat, because outcomes
that are missing only in later repeats do not change the answer, unless they stop the run. For example,
if connection failures reach a limit of the plan before the last runner attempt, goppi starts no more
attempts. Then the answer is `incomplete`. A run that pauses with `--pause-after held_in` can answer
`screened`, also with missing outcomes and an improvement that passed by chance. A gate policy can also
have more conditions, for example `data_completeness`.

JSON output has the same text in `limitations`. The run view schema does not change. In the seal
output, `limitations` is an optional field of `goppi.local_command_output.v1`.

Goppi does not calculate the worst case above 200 pairs. There, it can be higher than each value that
the line names. The line then says that goppi does not calculate this part. With more than 200 approved
held-in cases, the line does not advise a higher `minimum_pairs`.

No line appears when the worst case for a random sample is at most alpha. This does not show that the
pass probability of a fixed set of cases is at most alpha.

Goppi does this calculation only for policy v2. Thus, no line about it appears with policy v3, and
this does not show that the pass probability is at most alpha. The default `goppi try` example uses
policy v3.

To choose a pair count:

1. Declare alpha and the two margins before you see a result.
2. Approve enough held-out cases for the NI margin. [Too few approved cases](#too-few-approved-cases)
   gives the numbers.
3. Find the lowest pair count that you accept. Declare it as `minimum_pairs`.
4. Seal the plan and read its lines. For other counts and margins, use the design diagnostics in a
   development checkout. `docs/TANGO_DESIGN_DIAGNOSTICS.md` in the source repository describes them.
5. If the worst case is too high for your decision, approve more cases and increase `minimum_pairs`.
   Then do step 4 again with a new plan, because the value does not decrease at each count.
6. Check separately that the design can find a real improvement. The worst case does not show power.

These steps use the assumption of a random sample. For a fixed set of cases, the worst case is a
guide and not a limit.

Policy v2 still accepts each positive `minimum_pairs`. The worst case informs a person. It does not
refuse a plan.

### Too few approved cases

The two seal commands also say when a plan has too few approved cases. This section is about policy v2.
[Policy v3](#comparison-policy-v3) has its own line. For policy v2, the commands look at the two
criteria, also when the gate policy does not require them. They do not refuse the plan, and the exit
code stays 0. A seal shows at most two lines: one from this section, and
one with the worst case.

**A criterion can never pass.** A criterion needs `minimum_pairs` complete pairs. The interval also
needs some pairs: for improvement 0.05, two pairs are too few even with the best result. If a stage has
fewer approved cases than a criterion needs, no result can pass. The line also says what a run with
perfect results cannot show. This is the line for `minimum_pairs` 12 and 6 approved cases in each stage:

```text
Limitation: The improvement criterion can never pass: minimum_pairs is 12, but only 6 held-in cases are approved. The non-inferiority criterion can never pass: minimum_pairs is 12, but only 6 held-out cases are approved. With equal results, goppi's rule needs at least 25 held-out cases for non-inferiority. Even with perfect results, a run of this plan cannot show that the candidate is better, so the run answers indeterminate. Approve more cases and seal a new plan. A new plan with minimum_pairs 6 or lower can also pass, but its evidence is weaker.
```

If the gate policy requires improvement, and improvement can never pass, the line also names the answer
of the run. The answer is `indeterminate` or `rejected`. With `indeterminate`, the evidence is not
sufficient. With `rejected`, the gate refuses the candidate, also when all its results are perfect. The
[report schema](REPORT_SCHEMA.md#exit-code-mapping-and-renderer-versions) describes each answer. Such a
run ends before the held-out cases, so the seal does not show the worst case of non-inferiority.

In some plans, a run with perfect results gives the same answer with more cases. Then the line does not
name the answer. Two examples:

- Only the held-out cases are too few. The run can still answer `improvement_observed`, but it does not
  measure non-inferiority.
- The gate policy requires a claim that a local run never measures, for example `evaluation_reliability`.
  The answer stays `indeterminate`.

**No pair changes.** The two results of each held-out pair can be equal. Then Goppi still cannot exclude
a small drop. With `n` pairs, it can only say that the drop is not more than `z^2 / (n + z^2)`. Here,
`z` is the one-sided critical value of alpha, for example 1.645 for alpha 0.05. The NI criterion passes
only if this value is below the margin. The line appears when the approved held-out cases are too few.
If a criterion can never pass, the line above gives the necessary number of cases, and this line does not
appear.

```text
Limitation: If no held-out pair changes and no outcome is missing, goppi can say at most: not worse by more than 18.4 percentage points. This plan allows a drop of 10 percentage points (non_inferiority_margin), so 12 held-out cases with equal results cannot pass the non-inferiority criterion. For this margin, goppi's rule needs at least 25 such cases. With better results, 12 cases can be enough.
```

This table gives the smallest number of pairs with equal results for alpha 0.05:

| NI margin | Pairs |
| ---: | ---: |
| 0.05 | 52 |
| 0.10 | 25 |
| 0.20 | 11 |

- If a pair changes from pass to fail, the same margin needs more pairs. If the candidate is better in
  some pairs, fewer pairs can be enough.
- No number of pairs is enough for a margin of 0. A plan cannot declare it.
- These numbers come from the rule of Goppi. Eosa uses a different rule and needs other numbers for the
  same margin. This does not show that one of the two is wrong.

## Repeated local execution

A sealed native plan binds 1–100 repeats to the existing measurement policy. With two or more
repeats, the v2 measurement receipt binds an ordered repeat registry; each arm references an unchanged verifier
bundle v1 whose source run ID is derived from the outer run, stage, stage input and repeat index.
Legacy single-repeat plan/artifact bytes and digest domains are preserved.

The sealed adapter feeds every indexed repeat to the existing provider. Only repeat 0 supplies
fixed-horizon paired inference and primary missingness sensitivity. Later repeats affect all-repeat
accounting; they neither replace a missing primary result nor enlarge the inferential sample. The
local path does not generate A/A evidence, so repeat agreement alone cannot produce a passing
evaluation-reliability or confirmation claim. Existing mid-p screening and Tango NI semantics remain
unchanged. See [native setup and budgets](LOCAL_NATIVE_EVALUATION.md); the explicit
[Docker repeat path](LOCAL_DOCKER_EVALUATION.md#같은-과제를-반복-실행하기) remains supported.

This document describes the implemented v1 measurement contract. The contract is method-neutral:
it describes observations, policies, claim reads, and limitations, but no method name grants gate
authority. Measurement providers emit evidence only; existing gates retain classification authority
and human review remains mandatory.

## Boundary contract

`goppi.measurement_input.v1` compares exactly two declared configurations. Every observation is
addressed by `(variant, case_id, repeat_index)`, carries its declared configuration digest and a
condition digest, and contains a bounded outcome or an explicit planned-unit disposition. Pairing is
by key, never array position. Duplicate keys, undeclared configuration digests, condition mismatches,
and observations outside the declared inventory are contract errors before inference. A planned unit
may be represented explicitly as missing, or an absent raw observation may be reconciled as missing
for fail-closed accounting; either way it is never silently treated as success or failure.

The primary inferential unit is one paired result per task at `repeat_index = 0`. `expected_repeats`
may be greater than one, but additional repeats are used only for reliability and accounting. They are
not added to the Tango or McNemar primary sample, so repeated runs do not inflate the effective task
count. Receipts therefore distinguish `planned_primary_pairs`, `primary_complete_pairs`,
`all_complete_pairs`, unique tasks, and total variant attempts.

Both measurement receipt wire versions validate the deterministic relationships inside their
missingness-sensitivity record. The complete-case table must total the declared complete primary
cases; each extreme-imputation table must total the planned primary cases; arm missing counts,
rates, their signed and absolute differences, complete-cell containment, and the two arm-success
deltas must agree. The candidate-worst table cannot invent a favorable `fail_pass`, the
candidate-best table cannot invent an unfavorable `pass_fail`, and the recorded worst-case estimate
must equal the paired difference of the candidate-worst table. These are structural producer
invariants, not a new interval, policy, claim read, or gate rule.

This validation tightens the existing v1 and v2 parsers without changing coherent wire bytes or
digests. Previously accepted internally contradictory receipts are refused rather than normalized.
Historical files remain unchanged; this statement does not claim that every historical store was
scanned.

Each planned unit has one of these dispositions:

- `observed`: a binary outcome supplied by the external verifier.
- `endpoint_failure`: `agent_timeout`, `agent_budget` or `agent_answer`; it is an observed binary
  failure (`false`), not a missing value.
- `missing`: `infra`, `verifier_infra`, `exhausted_retries`, or `not_started`; it remains missing
  after its declared retry policy and is reported by arm and reason.

`agent_answer` is an answer the agent produced that fails the answer contract, or no answer at all.
The unit keeps which one as its `detail`. On goppi's local evaluation path it has six sources:

- The verifier or the isolated producer's deterministic input admission refused the answer before
  judging it (`answer_not_json`,
  `answer_malformed`, `answer_byte_limit`, `answer_case_mismatch`, `answer_duplicate_path`,
  `answer_path_not_allowed`). The first two are separate because a reply that never parses and
  one that parses into the wrong shape are different failures with different fixes.
- A runner that settled on its own, with a stream that read cleanly, finished a model turn with no
  text (`no_answer`). The final message must end with `stop` or `length` and report output tokens
  (Pi counts reasoning inside them), because an empty message with zero output is no evidence that a
  model turn happened.
- goppi found the answer too large before any verifier ran (`answer_byte_limit`): the settled final
  text is over the answer limit (1,048,576 bytes, the same value the companion-test script seals),
  or the escaped answer would push the verifier request over its 1,048,576-byte input limit while
  the same request with an empty answer fits. The request is sized with both arms' variant ids and
  the longer one decides, so the threshold is the same byte for both arms. No verifier runs for such
  a unit.
- A conformance runner settled on its own, but its answer bytes are not UTF-8, so they are no
  text a verifier could read (`answer_not_utf8`; WHATWG Encoding, RFC 8259 section 8.1).
- The version 3 conformance runner opens the harness runner before writing its stderr marker. A
  later failure after that marker (`candidate_code_failed`, decision 판-14) is attributed to code
  that chose or raised the end. Natively that is only a non-zero exit: the runner runs as the same user as
  goppi and the other arm, so any signal, a fault's included, may have been sent from outside, and a
  process a signal ended stays `infra`; a genuine crash, such as V8's abort when its heap is
  exhausted, is then missing too. In a container the runner is PID 1, which the kernel shields from
  every signal but SIGKILL it has no handler for, so a fault status, the exit status 128 + n of
  SIGILL, SIGTRAP, SIGABRT, SIGBUS, SIGFPE, SIGSEGV or SIGSYS, comes only from a fault of its own
  code and counts as well; any other status from 129 to 192 may be a signal's and stays `infra`, 137
  for SIGKILL above all, as does Docker's 137 without an OOM report (`killed_cause_unknown`). An end
  before the marker stays `infra`, and so does one whose stderr does not begin with it: anything
  that wrote to the stream first, such as Node itself, a native supervisor or a warning of the
  Docker CLI, whose own stderr goppi captures with the container's, turns the attribution off for
  that attempt, and goppi reports no diagnostic for it. Docker's OOM report after the marker is the
  code going over the plan's memory limit, `agent_budget`. goppi judges this when the runner first
  runs: a resumed unit that only its receipt rebuilds, and the local A/A projection, which reads
  receipts only, keep `infra`, the resume with `resume_replays`.
  Historical version 2 wrote that marker before importing the harness runner, so a non-zero exit
  cannot prove the runner loaded. Its saved `candidate_code_failed` detail is unavailable on replay:
  `goppi cycle` refuses it with `LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED`, and local source
  inspection marks it unverified. Missing or unreadable version evidence is also unverified; stored
  result bytes are never changed.
- The isolated JSON producer completed, but its raw stdout independently failed the declared
  contract (`candidate_output_invalid`): within the 64 KiB candidate output cap, bytes that are not
  UTF-8, not JSON or hold a duplicate key; or more bytes than the cap, which are the candidate's
  too, since the fixed producer writes only the JSON of its return value, and nothing for a value
  JSON cannot write. The request's output limit adds the 27 bytes of the producer's stderr marker,
  so the plan's limit still bounds what the candidate's code writes. Goppi first seals the evidence
  and binds it to the producer receipt. Within the cap it keeps the private raw bytes, which must
  hash to the receipt's stdout digest. Empty output, as when the candidate's code ends the producer
  with status 0 before it writes, is no JSON either; its observation then keeps no record of raw
  stdout, which holds at least one byte, and the receipt's digest of the empty bytes binds it. Past
  the cap it keeps no bytes, only their size and SHA-256 as goppi observed them: a receipt keeps no
  byte count, and its stdout digest is a domain-separated digest of the bytes, so neither value can
  be checked against it. A missing checkpoint or a raw/decoded mismatch stays missing infrastructure
  evidence; a completed receipt alone cannot prove this agent failure.

All six are the agent's result, so they are scored `false` against the arm that produced them, by
the same rule for both arms, exactly as a timeout is. An empty final message without that evidence,
a stream goppi could not read, or a local process that did not end on its own keeps its existing
disposition (timeout → `agent_timeout`, output limit or step abort → `agent_budget`, as is Docker's
OOM report after a fixed program's marker, otherwise `infra`). When goppi's reader refused a Pi
stream, the runner attempt's trace span says why, while
its disposition stays `infra`: `goppi.observation.output_rejection` (`not_utf8`, `not_json`,
`event_schema`, `event_sequence`, or, found once the stream ended, `stream_unfinished` when its
lifecycle never settled and `empty_trace` when it settled with no assistant or tool lifecycle),
`goppi.observation.output_rejection_line` (the 1-based line of stdout; for a reason found at the
end, the number of lines read) and, only for a field the event schema refused,
`goppi.observation.output_rejection_field` (its path). Of the stream's own text only that path's
identifiers can be kept: a key that is not an identifier of at most 64 characters, or that starts
like a secret's value (such as `ghp_` or `sk_`), becomes `*`, and no value is kept. A line whose
event the schema and its lifecycle accept but goppi's canonical JSON cannot hold, a number past a
double's range or values nested more than 256 deep (goppi digests events inside further containers),
is refused as `event_schema` on its line, without a field; the event schema's own refusal, with its
field, comes first. A refusal no reader rule names, which only a goppi defect causes, keeps no
reason. The span's termination reason says whether Pi ended on its own, since a process that was
killed also leaves its stream unfinished. A resume rebuilds such an attempt from its receipt, which
keeps no reason, so the resumed span has the same disposition without one; only a Docker attempt
outside a final evaluation whose isolated JSON prepared checkpoint was sealed resumes with its
prepared span, reason included. The isolated JSON producer that exits non-zero is still `infra`
whoever caused it. Fixed-program version 3 reads the deterministic conformance runner before its
marker, so a missing or unreadable runner stays `infra`; a non-zero end after the marker is a
candidate code failure. Versions 1 and 2 retain their historical bytes. A Pi stream goppi's reader
refused because of a line the candidate harness wrote is `infra` too. A line written on purpose
is an inherent limit, not a gap: the harness runs in Pi's own process, so it can write, rewrite or
forge Pi's events (its
answer, usage and steps) through any channel Pi uses, and no reader can tell its lines from Pi's. A
native run does not yet stop an accidental one: it runs Pi without the stdout guard Pi's own CLI
installs (in Docker, a guard that covers only `process.stdout.write`), so even a stray `console.log`
in the harness makes the stream unreadable; harness diagnostics belong on stderr. The same position
lets the harness rewrite the usage and turns Pi reports, which the paired path's cost and step
limits read, so the evaluator attack suite records forged usage and turns as accepted attacks of the
same inherent limit. The task run live path is unaffected: its gateway, outside the candidate's
container, counts and caps the provider requests, the candidate holds only a placeholder key and
runs Pi with no extensions, and none of its limits reads Pi's usage or turns. A case whose verifier
request does not fit even with an empty answer can never be verified; the stage stops with
`VERIFIER_CASE_INPUT_LIMIT` rather than scoring or dropping the unit.

Any other `unknown` or `indeterminate` reason from the verifier stays `verifier_infra`. The reason goes
into `detail`: verbatim when goppi documents it (`companion_test_indeterminate`), and as the fixed
token `unrecognized_verifier_reason` otherwise, because the verifier's free text may carry private
material. On this path the verifier's string is never the routing reason, so a verifier cannot move a
unit into another category. Callers that bind their own `goppi.verifier_outcome.v1` values with
`bindVerifierOutcomes` choose the routing reason themselves, as they already could for
`agent_timeout`. The evidence schema accepts a `detail` only under `agent_answer` or `verifier_infra`,
and only from that reason's closed set. `agent_answer` appears in `endpoint_failures.by_reason` only
once it is non-zero, so receipts sealed before it existed keep their bytes. Scoring a refused answer
against its arm does not make the verifier independent of the patch.

A transport failure (`agent_transport`: the provider request failed before any assistant message
completed) is a `missing` unit counted under `infra`, never an endpoint failure. Timeouts and step
budgets are the agent under test being too slow or too costly, so scoring them `false` against its
arm is the point. A dropped link is the environment, and arms run one after the other, so the
moment of an outage is correlated with the arm that was running; scoring it would let the network
vote in the comparison. As a missing unit it is excluded from complete-case inference, covered by
the worst/best missingness sensitivity and by `maximum_case_drop_rate`, and never scored against
either arm. Its cost is unknown with a lower bound of zero, never a measured zero: a transport
failure costs wall time and a unit, not a silent zero.

This rule covers transport failures only. A timeout that a slow provider causes stays a `false`
for the arm that was running. Every supported paired plan seals a
[per-case arm order](LOCAL_NATIVE_EVALUATION.md#seal-the-order-of-the-two-arms), which spreads
prolonged slowdowns across both arms, though a failed baseline unit still makes the candidate look
better. The steps for checking a baseline failure are in
[Run order and its limit](LOCAL_NATIVE_EVALUATION.md#run-order-and-its-limit).

The stable profile accepts only `{ kind: "binary", value: boolean }`. Scalar observations are rejected,
not coerced, thresholded, or counted as failures. Experimental bounded outcomes may use scalar values
in `[0, 1]`, but their evidence stays advisory and cannot return a stable `pass`.

`goppi.measurement_output.v1` carries claim reads and structurally typed evidence (interval,
reliability, counts, or e-value). It intentionally omits production method names. E-values must be
finite and strictly positive, bind a nonempty null identifier, and remain advisory. A p-value or raw
probability is not relabeled as an e-value.

## Stable profile

The stable profile is fixed-horizon and binary-only. The values below are policy fields, not hidden
defaults: `alpha`, `non_inferiority_margin`, `minimum_pairs`, `maximum_case_drop_rate`,
`expected_repeats`, `primary_inference_repeat_index = 0`, confirmation mode, and the A/A thresholds
must be serialized and digest-bound before the run.

| Claim | Estimand | Null | Margin | Alpha | Minimum information | Missingness | Stop rule | Permitted gate effect | Limitation |
|---|---|---|---|---|---|---|---|---|---|
| `catastrophe_absence` (not measured) | Predeclared hard failures in the candidate condition | At least one candidate hard failure occurs | Zero tolerated hard failures | Not used; this is an exact screen | Condition audit and declared candidate execution | Missing units are reported and may block other validity reads, but do not become hard failures | Fixed horizon after the declared run | Disqualifying only; it may fail a candidate, never establish improvement | Absence in a finite evaluation is not proof that a catastrophe cannot occur |
| `target_improvement` | Primary-repeat paired candidate-minus-baseline binary success difference | Improvement is at most zero | Zero unless a versioned policy later declares a positive target | Serialized fixed-horizon alpha | `minimum_pairs` complete, condition-matched **primary** pairs and the minimum discordance required by the directional screen | Complete-case primary inference; missing units are separately counted and can fail completeness | Fixed horizon; no early success | Validity evidence at `held_in` only; never merge authority | Same-batch screening is descriptive, and observed delta alone cannot confirm improvement |
| `non_regression` | Primary-repeat paired candidate-minus-baseline binary success difference | Difference is less than or equal to negative `non_inferiority_margin` | Serialized positive non-inferiority margin | Serialized fixed-horizon alpha | `minimum_pairs` complete primary pairs, a lower interval endpoint above `-margin`, and active missingness sensitivity | Complete-case primary inference plus worst/best-case sensitivity; endpoint failures remain observed false | Fixed horizon; no early success | Validity evidence at `held_out`; a passing interval supplies evidence only | A finite evaluation does not establish universal generalization; confirmation is separately gated |
| `evaluation_reliability` | Repeat agreement plus actual true A/A and pseudo-A/A decision behavior | Agreement is below `minimum_agreement`, a true A/A tolerance is exceeded, or reliability input is incomplete | `minimum_agreement`, predeclared split count, and exact-binomial false-positive tolerance | Serialized A/A alpha | At least two repeats, a passing condition audit, and the declared true A/A split inventory | Incomplete repeat groups or A/A splits yield `not_measured`; no synthetic agreement value is inserted | Fixed repeat and A/A budgets | Validity: failure or insufficiency blocks stable confirmation | Agreement can miss shared verifier bias and does not establish task representativeness |
| `data_completeness` | Complete primary pairs divided by planned primary pairs | Case-drop rate exceeds `maximum_case_drop_rate` | Serialized maximum case-drop rate | Not used; this is an audited count | One primary pair per declared task | Only declared missing dispositions count as missing; endpoint failures remain observed failures | Fixed horizon after reconciliation by pair key | Validity: excess drop prevents an all-clear result | Completeness does not show that included cases are representative or conditions are valid |
| `selection_validity` (not measured) | Whether the reported candidate belongs to the predeclared selection set and correction family | Selection was adaptive without a declared correction family | Single-candidate selection or a serialized maximum family size | Family alpha when multiple selection is experimental; otherwise not used | One predeclared candidate, or complete family membership and stopped-family provenance | Missing candidate/family membership produces `not_measured` | Fixed selection declaration before outcome access | Conditional validity only; never positive acceptance evidence on its own | Multiple selection remains experimental and cannot satisfy stable confirmation |

For `evaluation_reliability`, the serialized A/A policy binds `alpha` as the nominal true-A/A
false-positive rate and, when supplied, `max_false_fail_probability` as the allowed false-fail
probability. Every true-A/A replay must match both values. Its permitted false-positive count must
be the **smallest** integer whose exact binomial upper tail is at most that bound; a replay cannot
make passing easier by declaring a larger count or a smaller false-fail budget. Older policies
without the new bound remain readable but yield `not_measured` for reliability. This check limits
false rejection under the declared nominal rate; it does not establish the population false-positive
rate, independent provenance, or confirmation authority. The confirmation-readiness `1.5 × alpha`
and `2 × alpha` limits refer to different evidence and are not substituted for this bound.
At a floating-point boundary where the binomial tail cannot be distinguished from the declared
bound, reliability remains `not_measured` rather than certifying the inequality. The 10,000-split
calculation uses mode-centered weights and compensated summation; this numerical guard is not a
claim of exact arithmetic or a power guarantee.

Stable reads fail closed. Unsupported scalar data, failed condition audit, no complete primary pair,
unavailable A/A calibration, or missing confirmation prerequisites produces `not_measured` or an
indeterminate downstream result; none is silently converted to pass or fail. A complete-case result
does not hide missingness: the receipt always includes complete, candidate-worst/baseline-best, and
candidate-best/baseline-worst paired counts, arm-specific missing rates, and the worst-case Tango
interval. Confirmation cannot proceed when its declared missingness sensitivity condition fails.

## Confirmation mode and readiness

Confirmation is **disabled by default**. A held-out interval can be measured while disabled, but the
`confirmation_readiness` claim is `not_measured` with `confirmation_disabled`; no supplied
confirmation-looking data overrides that policy.

An enabled policy binds its gate-policy digest, baseline-pilot digest, calibration references,
human-approved margin, and active missingness policy. It can read `pass` only when all of the
following are evidenced:

- primary-repeat inference, at least **40 planned** and **40 observed** unique held-out tasks;
- a human-approved margin in **[0.15, 0.20]**, no larger than half the estimated discordance;
- a bound baseline-pilot artifact, calibration maximum Type-I error at most **1.5 × alpha**, and
  pseudo-A/A upper false-positive rate at most **2 × alpha**;
- at least **two independent** true A/A cycles with a `pass` read; and
- active missingness sensitivity.

These readiness thresholds are guards, not a power guarantee. The pure readiness calculation remains
advisory and explicitly records `power_guaranteed: false`.

`goppi.confirmation_evidence.v1` is a producer-authored summary. Its content digest proves only the
integrity of the serialized v1 content; it does not prove the content's provenance, that the cited
receipts existed independently, or that a human approved the asserted margin. Therefore, even an
enabled policy with threshold-satisfying, policy-matching v1 content returns `not_measured` with
`confirmation_evidence_untrusted` (and also records invalid or policy-mismatch reasons when
applicable). This also fail-closes any calibration-alpha mismatch: a caller cannot make the result
authoritative by choosing either the serialized policy or the v1 bundle.

Enabled confirmation remains unavailable for authority-bearing classification until a future v2
contract binds sealed raw receipts and resolves them through independent authentication, including
the required human approval. Until then, a held-out gate receives `not_measured` and cannot produce
`confirmed` from v1 confirmation content.

## Experimental profile

The experimental profile includes the complete stable policy plus explicit sequential and family
budgets. Sequential enablement requires `max_observations`, `max_cost_usd`, and `timeout_ms`; a budget
stop is not a success. Each e-process binds its null identifier, alpha, observation count, cost, and
stop reason. Family enablement requires the declared global-filtration precondition.

Experimental evidence may enrich `target_improvement` or conditional `selection_validity` (not measured by the local gate), but its
permitted gate effect is advisory and its stable read remains `not_measured`. Calibration must be
demonstrated before a future version can widen that authority.

An experimental-profile output may also carry interval, count, or reliability evidence produced by
the stable fixed-horizon core. Those evidence kinds retain their stable gate effects. The quarantine
is evidence-specific: e-value evidence cannot appear in a stable-profile output and can never emit a
stable `pass`.

## Reference vectors and tolerances

Reference vectors live under `tests/measurement/golden/`. A test-only reference module independently
counts the four paired binary cells, computes the descriptive paired difference, and applies the
literal e-BH step-up boundary. Production measurement code is not imported. The vectors cover all
four paired cells, zero discordance, strong regression, two e-BH rejections, and a set of
probabilities that yields no e-BH rejection.

The fixed-horizon binary provider implements a Tango score interval and a directional exact/mid-p
McNemar screen. The McNemar p-values are **one-sided upper-tail** values in the predeclared
improvement direction (`fail_pass` exceeds `pass_fail`) and apply only to complete primary-repeat
pairs; they are not a two-sided test relabeled as a screen. The mid-p version is intentionally only a
screen: at sparse, fixed discordance counts it can be anti-conservative. Exact enumeration at
one-sided alpha 0.05 gives conditional Type-I rates of
0.0625 at `m=4`, 0.0625 at `m=7`, 0.072998046875 at `m=12`, and 0.04936857335269451 at `m=30`.

For non-inferiority, one-sided alpha 0.05 is represented by a **two-sided 90% Tango confidence
interval**. The operational statement is therefore: the lower endpoint of the 90% interval must be
strictly greater than `-non_inferiority_margin`. The expert-reviewed 12-task vector with discordant
counts 3:1 has estimate 0.16666666666666666 and a 90% interval approximately
[-0.12466732575174105, 0.43592894535660352]; it does not establish a 0.10 non-inferiority margin.

The regression suite uses deterministic exact enumeration for the fixed-horizon Type-I checks; Monte
Carlo is not an authority for those claims. For rough, pre-registration planning only, with discordance
probability assumed to be 0.3, approximately 189, 86, and 48 tasks are associated with 80% power for
margins 0.10, 0.15, and 0.20 respectively. These are assumptions, not product defaults, and they do
not override the declared policy, observed task heterogeneity, missingness policy, or readiness gate.

Primary method references:

- Toshiro Tango (1998), “Equivalence test and confidence interval for the difference in proportions
  for the paired-sample design,” *Statistics in Medicine*, DOI
  `10.1002/(SICI)1097-0258(19980430)17:8<891::AID-SIM780>3.0.CO;2-B`.
- Ian Waudby-Smith and Aaditya Ramdas (2023), “Estimating means of bounded random variables by
  betting,” *JRSS Series B*, DOI `10.1093/jrsssb/qkad009`.
- Ruodu Wang and Aaditya Ramdas (2022), “False Discovery Rate Control with E-values,” *JRSS Series
  B*, DOI `10.1111/rssb.12489`.
- Hongjian Wang, Sanjit Dandapanthula, and Aaditya Ramdas (2025), “Anytime-valid FDR control with the
  stopped e-BH procedure,” *Statistics & Probability Letters*, DOI `10.1016/j.spl.2025.110512`.

These papers motivate later independent implementations. Their algorithms, constants, code, and
fixtures are not copied into this contract layer.
