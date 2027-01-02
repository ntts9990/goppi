# A/A rate study: file formats, checks and analysis

시범과 본 측정은 각각 첫 세션 전에 값을 고정했어요. 2026년 12월 28일에 끝난 본 측정에서
사전 등록한 규칙으로 판정한 150묶음 중 11묶음(7.33%, 95% CI 3.72%–12.74%)에서 거짓 개선 신호가 나왔어요.
그래서 기본 예산을 정하지 않았어요(`gate_budget.status`는 `not_set`, `reason`은 `rate_above_theory`예요).
압축한 본 측정 결과 파일과 사전 등록 규칙 보고서는
[`../aa-campaign-runner/studies/main/`](../aa-campaign-runner/studies/main/)에 함께 들어 있으며,
아래 [Main measurement result (2026-12-28)](#main-measurement-result-2026-12-28)의 명령으로 같은 숫자를 다시 계산하고 검증할 수 있어요.

An A/A comparison compares one configuration with a second copy of itself. No change exists, so
an improvement signal is a false improvement. This study measures how often the pass rule of
goppi gives an improvement signal in A/A comparisons. This folder holds the pre-registration
document, the file formats of the study, the commands that check the files and the analysis.
It holds no runner. These commands start no agent session and call no model provider.

[PREREGISTRATION.md](PREREGISTRATION.md) gives the method, the rules and the analysis of the
study. This file gives the formats and the commands.

## Main measurement result (2026-12-28)

### Pre-registered frozen-rule result

The main measurement (`aa-rate-main`) completed on 2026-12-28 KST (`runs[0]` UTC
`2026-12-27T16:42:08.665Z`–`2026-12-27T22:17:00.718Z`) with all 150 planned bundles (3,600
sessions, 0 `not_available` bundles, 0 clock mismatches, stop reason `completed`) against the
frozen local model configuration (`qwen4-35b-a3b:q4_k_xl`, Ollama 0.40.21, Pi 1.8.0, goppi
`094ed76671572b7fe4731565d7b9a37ba8a3fc37`).

- **False improvement:** `11/150` (`0.073333`, `7.33%`), exact 95% Clopper–Pearson CI
  `0.037175`–`0.127424` (`3.72%–12.74%`), exact one-sided binomial test against the theoretical
  maximum `0.035485` (`3.5485%`): `p = 0.018527` (`critical_signals = 10`, `excess: true`).
- **False worsening:** `4/150` (`0.026667`, `2.67%`), exact 95% Clopper–Pearson CI
  `0.007313`–`0.066868` (`p = 0.782525`, `excess: false`).
- **Gate budget decision:** `gate_budget.status = "not_set"`, `gate_budget.reason = "rate_above_theory"`
  (`per_call_charge = "0.0587"`).

Stored compressed files (deterministic `gzip -9n`, ~0.12 MB combined):

| File | Compressed size | Decompressed size | Decompressed SHA-256 |
| --- | ---: | ---: | --- |
| [`../aa-campaign-runner/studies/main/result.json.gz`](../aa-campaign-runner/studies/main/result.json.gz) | 115,605 B | 6,246,008 B | `36e0e45ca6cd9d464d74d2a6387358333aa33d4d0e4227c688e0e0cb647cef78` |
| [`../aa-campaign-runner/studies/main/report.json.gz`](../aa-campaign-runner/studies/main/report.json.gz) | 6,828 B | 208,333 B | `dfcba7a741e7204e769f63da5c8bef102322ab98cfc3da23741d9a187cf36242` |

- Canonical `result_digest`: `sha256:70a6d3f7d1c3c71bf690f9eb0ca8ba1ffe97ab4df9ad0de7aad11f668ab92305`
- Compressed SHA-256: `result.json.gz` `1334418e69b17be7b42f7c5ba75620cbd1762bc5c58cf2f73bce821051115762`,
  `report.json.gz` `4881a2d33dcc9e46beb841d3accf85ac7eaa7e8b35bcfea8cb08683bc0a9bfdc`

### Calculated again with the release rule

Per [section 12 of the pre-registration](PREREGISTRATION.md#12-use-of-the-rate-for-a-release),
`src/measurement` changed after the freeze (from the frozen 32 files,
`sha256:d525e9a1eba766bd589f9bb5152a2afdafd7d4f785e5c7f44583bc4c1131736d`, to 44 files on the
0.0.7 branch when this archive was added; inspect the current checkout with
`node experiments/aa-rate/freeze.mjs --rule-sources`) for later measurement features
(cost-frontier reports, comparison questions, sealed v3 plans, and v4 exchange contracts). That
change did not come from the result of this A/A study, and the 12-pair pass rule did not change.

Running `analyze.mjs` on this checkout without `--release-rule` refuses the changed
`src/measurement` digest as required. Calculated again with the release rule (`--release-rule`),
the analysis code stays `frozen` and every bundle judgement and summary figure matches the frozen
report (`11/150`, `0.073333`, 95% CI `0.037175`–`0.127424`, `p = 0.018527`, `excess: true`,
`false_worsening = 4/150`, same `result_digest`), differing only in `judgement.rule` (`checkout`),
`judgement.sources`, and `gate_budget.reason` (`not_the_frozen_rule`).

### Reproduce and verify (Linux and macOS)

`validate.mjs` uses Node.js alone. `analyze.mjs` loads `src/measurement` through `tsx`, so on a
fresh checkout install dependencies first with Node.js from `.nvmrc`
(`pnpm install --frozen-lockfile --ignore-scripts`).

Run this subshell block from the repository root to decompress both files, verify their
decompressed SHA-256 hashes, validate `result_digest`, recalculate the analysis report with
`--release-rule`, and compare it against the stored frozen-rule report (any corruption, hash
mismatch, or validation failure stops immediately and exits non-zero):

```sh
(
  set -eu
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  STUDY="experiments/aa-campaign-runner/studies/main"
  gzip -dc "$STUDY/result.json.gz" > "$WORK/result.json"
  gzip -dc "$STUDY/report.json.gz" > "$WORK/report.json"
  node -e '
  const crypto = require("node:crypto"), fs = require("node:fs");
  const check = (p, expected) => {
    const actual = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    if (actual !== expected) { console.error(p, actual, "!=", expected); process.exit(1); }
    console.log("ok", p, actual);
  };
  check(process.argv[1], "36e0e45ca6cd9d464d74d2a6387358333aa33d4d0e4227c688e0e0cb647cef78");
  check(process.argv[2], "dfcba7a741e7204e769f63da5c8bef102322ab98cfc3da23741d9a187cf36242");
  ' "$WORK/result.json" "$WORK/report.json"
  node experiments/aa-rate/validate.mjs result "$WORK/result.json" --assignment "$STUDY/assignment.json"
  node experiments/aa-rate/analyze.mjs \
    --preregistration "$STUDY/preregistration.json" \
    --assignment "$STUDY/assignment.json" \
    --result "$WORK/result.json" \
    --release-rule > "$WORK/release-report.json"
  node -e '
  const fs = require("node:fs");
  const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
  const summary = (r) => ({
    result_digest: r.result_digest,
    judgement_rule: r.judgement.rule,
    analysis_code: r.analysis.code,
    judged: r.bundle_counts.judged,
    not_available: r.bundle_counts.not_available,
    false_improvement: {
      signals: r.false_improvement.signals,
      rate: r.false_improvement.rate,
      ci95: [r.false_improvement.interval.low, r.false_improvement.interval.high],
      p_value: r.false_improvement.excess_test.p_value,
      excess: r.false_improvement.excess_test.excess,
    },
    false_worsening_signals: r.false_worsening.signals,
    gate_budget: r.gate_budget,
  });
  console.log(JSON.stringify({
    frozen_report: summary(read(process.argv[1])),
    release_rule_report: summary(read(process.argv[2])),
  }, null, 2));
  ' "$WORK/report.json" "$WORK/release-report.json"
  diff_status=0
  diff -u "$WORK/report.json" "$WORK/release-report.json" || diff_status=$?
  [ "$diff_status" -le 1 ]
)
```

## Method

- A bundle is one A/A comparison. The runner does two baseline runs of goppi with the same
  harness. The bytes of the harness are the same in the two runs.
- An arm run is one of those two baseline runs. The arms are `a` and `b`. In the comparison,
  arm `a` has the baseline role and arm `b` has the candidate role.
- A session is one task in one arm run. A bundle with 12 tasks has 24 sessions.
- A pair is the two sessions of one task in a bundle. A bundle with 12 tasks has 12 pairs.
- The runner makes no comparison and no judgement. It records the outcome of each session. The
  analysis gives the pairs of a bundle to the measurement code of goppi, and that code gives the
  interval and the `target_improvement` read. The analysis does this in the two directions, so
  that a bundle is `better`, `unchanged`, `worse` or `not_available`.
- A pilot has one arm and no comparison. It measures the pass rate of each candidate task. A
  pilot and a main measurement are two studies. Each has its own table, values and result.
- A campaign is all runs of the runner for one study. A run is one time that the runner process
  ran, for example one night.

## Files

| Path | Content |
| --- | --- |
| `PREREGISTRATION.md` | The method, the rules and the analysis, written before the first session. |
| `schemas/assignment.v1.schema.json` | The format of the assignment table. |
| `schemas/result.v1.schema.json` | The format of the result file. |
| `schemas/preregistration.v1.schema.json` | The format of the pre-registration values. |
| `schemas/analysis.v1.schema.json` | The format of the analysis report. |
| `examples/assignment.json`, `preregistration.json`, `result.json` | A main study with six tasks and three bundles. The result shows each session state. No session ran. |
| `examples/pilot-assignment.json`, `pilot-preregistration.json`, `pilot-result.json` | A pilot with four candidate tasks and three bundles. No session ran. |
| `assign.mjs` | Prints the assignment table that five values give. |
| `validate.mjs` | Checks an assignment table, or a result file against its table. |
| `freeze.mjs` | Checks the pre-registration values against the table and prints their digest. For a main measurement, it also checks the values against the three files of the pilot. |
| `analyze.mjs` | Makes the analysis report of a pilot or of a main measurement. |
| `select-tasks.mjs` | Prints the tasks that the frozen rule selects from a pilot. |
| `lib/` | The schema reader, the digest, the rules that a schema cannot express, the call of the measurement code of goppi and the counts of the analysis. |

The example files name no real task, evaluator or model, and their digests are example digests.

The schema files use a small part of JSON Schema 2020-12. The commands read the same schema
files, and stop at a keyword that they do not support. Each command exits with 0 for a valid
input, with 1 for an input that is not valid and with 2 when it cannot read a file.
`select-tasks.mjs` exits with 3 when the rule selects no task list.

## Assignment table

The assignment table lists each bundle and each session before the first session starts.

```sh
node experiments/aa-rate/assign.mjs --study-id aa-rate-example --purpose main \
  --tasks task-01,task-02,task-03,task-04,task-05,task-06 --bundles 3 \
  --seed example-seed > assignment.json
node experiments/aa-rate/validate.mjs assignment assignment.json
```

- `purpose` is `main` or `pilot`. A `main` table has the arms `["a", "b"]`. A `pilot` table has
  the arm `["a"]`, and each bundle is one baseline run.
- `bundles[].first_arm` is the arm whose run is first. The runner finishes all tasks of that arm
  before it starts the other arm, because one arm run is one baseline run.
- `sequence` gives the order in which the sessions start.
- `order.seed` sets the first arm of each bundle. The rule is `sha256_balanced_first_arm.v1`: for
  each bundle number, take the SHA-256 of the JSON text of `[seed, study_id, number]` with no
  white space, as lower-case hexadecimal text. Put the bundle numbers in the order of that text.
  Arm `a` is first in the first half of that order, and arm `b` is first in the remainder. With
  an odd count, the half with `a` first has one bundle more.
- A bundle identifier is `b` and the bundle number, for example `b0001`. A session identifier is
  the bundle identifier, the arm and the task name with `+` between them, for example
  `b0001+a+task-01`.
- The table is valid only if it is the table that `study_id`, `purpose`, `tasks`,
  `bundle_count` and `order` give. Do not edit `bundles` or `sessions`.
- `validate.mjs` prints `assignment_digest`. The digest is the SHA-256 of the canonical JSON of
  the table: object keys in code unit order and no white space.

## Result file

The runner writes one result file for one assignment table. The file holds integers and
strings. A decimal value is a string, so that the digest of the file is the same in each
language.

```sh
node experiments/aa-rate/validate.mjs result result.json --assignment assignment.json
```

### Kind of evidence

| `evidence` | Meaning |
| --- | --- |
| `synthetic` | A person or a generator wrote the file. No session ran. |
| `fake_provider` | Sessions ran against a provider that is not a model. |
| `local_model` | Sessions ran against a model on hardware of the operator. No provider charges for a request. |
| `paid_provider` | Sessions ran against a provider account that charges for requests. |

### Campaign

- `limits` is a copy of `limits` in the pre-registration values. `limits.campaign` holds the four
  limits of the campaign: `sessions`, `turns`, `duration_ms` and `cost`. It also holds
  `bundle_reserve_ms`: the time that one bundle needs in the worst case. The runner starts a
  bundle only when that time fits in the remainder of the time limit. `limits.session` holds
  the limits of one session: `turns`, `duration_ms`, `cost`, the worst-case cost of one session
  and `worst_case`, which is `verified` or `not_verified`.
- `totals` holds the value that the runner counted against each campaign limit. `sessions` is the
  number of sessions that started. `duration_ms` is the time by the system clock from
  `started_at` of the first run to `ended_at` of the last run. So the time that the runner waited
  and the time between two runs count. When the sum of `duration_ms` of the runs is larger, the
  total is that sum. `turns` and `cost.amount` are the sums of the sessions. If a session has an
  unknown value, the total is `unknown` or a value that is not less than the sum of the known
  values. A known total must not be more than its campaign limit.
- `stop.reason` tells why the runner started no more sessions.

| `stop.reason` | Meaning |
| --- | --- |
| `completed` | The campaign reached the end of the table. Each session started, or did not start only because its arm run ended early. |
| `paused` | The runner stopped and will continue in a later run. The campaign is not finished. |
| `session_cap`, `turn_cap`, `time_cap`, `cost_cap` | The worst case of the next bundle did not fit in the remainder of that limit. The result is valid only if the totals show that: fewer sessions remain than one bundle has, less time remains than `bundle_reserve_ms`, or fewer turns or less cost remain than the session limits give for one bundle. A session that did not start for one of these reasons must have the stop reason of the campaign. |
| `operator_stop` | A person stopped the campaign. A paused campaign that does not continue also ends with this reason. |
| `runner_error` | The runner failed. |
| `worst_case_unverified` | `limits.session.worst_case` is `not_verified`, so no session can start. |
| `preparation_failed` | The runner could not prepare an arm run. The sessions of that arm run did not start. A later run of the runner continues with the next arm run. |
| `amount_above_worst_case` | A session cost more than the worst-case cost of one session. |

- `runs` holds one entry for each time that the runner process ran, in time order: `goppi`,
  `started_at`, `ended_at`, `duration_ms` and `stop_reason`. The last run has the reason of
  `stop`. Each session that started has its `started_at` in the time of a run.
  - A run before the last run has the reason `paused`, `preparation_failed` or `runner_error`.
    No run follows a campaign that ended for a different reason.
  - When a person ends a paused campaign, the last run keeps the reason `paused` and
    `stop.reason` is `operator_stop`.
  - `goppi` holds the version and the revision of the goppi build that the run used. The
    revision is the full commit identifier.
  - `duration_ms` is the time from the start to the end of the run, and the time that the runner
    waited for its turn or for memory counts. It comes from a timer that a change of the system
    clock does not move. When the runner ended without a timer value, it is the time from
    `started_at` to `ended_at`. It is not less than the sum of the times of the sessions of the
    run.
- `pins_digest` is the SHA-256 of the bytes of the file that lists the pinned evaluator, data
  and images.

### Sessions

Each session of the table is in `sessions` one time. A session has one of five states.

| State | `status` | `end_state` | Counted as |
| --- | --- | --- | --- |
| Ended with an outcome | `finished` | `completed` | `outcome` is `passed` or `failed` |
| Infrastructure failed | `finished` | `infra` | No outcome |
| Ended, and no outcome can be given | `finished` | `unknown` | No outcome |
| Started, and no end is recorded | `started_not_finished` | | No outcome |
| Not started | `not_started` | | No outcome |

- The runner resumes after a stop. It does not run a started session again. A session that
  started before a stop and has no recorded end stays `started_not_finished`.
- The runner does the sessions one at a time, in the order of `sequence`. So each `started_at`
  is after `started_at` of the session before it in that order, and not before its `ended_at`.
  No session starts after a session that did not start because the campaign stopped. The
  reason `preparation_failed` is the exception: the next arm run can start.
- The sessions of one arm run are in one run of the runner. If the runner stopped in an arm run
  and could not read the record of goppi, each session of that arm run is
  `started_not_finished` and has the same `started_at`. In no other record do two sessions have
  the same `started_at`.
- A `not_started` session has a `reason`. When the campaign stopped, it is one of the stop
  reasons other than `completed`. When the arm run of the session ended early, it is one of two
  more reasons:
  - `session_time_cap`: a session before it in the same arm run reached the time limit of one
    session, and goppi ended the baseline run.
  - `arm_run_ended`: the baseline run ended early for a different cause. `detail` gives the
    cause.
- After an arm run ends early, the campaign continues with the next arm run. The other arm of
  the bundle runs as planned.
- `end_reason` tells how a finished session ended: `finished`, `session_output_cap`,
  `session_turn_cap`, `session_time_cap`, `session_cost_cap` or `error`. `session_output_cap`
  is an answer that the limit of output tokens cut. The session keeps the outcome of the cut
  answer.
- A session with the end reason `session_time_cap` has a `duration_ms` of at least the time
  limit of one session. No later session of its arm run starts, because goppi ends the baseline
  run. goppi grades such a session as failed, so it cannot have the outcome `passed`.
- A session with an outcome that lasted more than 5 seconds longer than the time limit of one
  session must have the end reason `session_time_cap`.
- `duration_ms` of a session comes from a timer, and the two times come from the system clock.
  `duration_ms` can be from 1 second less to 5 seconds more than the time from `started_at` to
  `ended_at`. A larger difference shows that the system clock changed or that the computer slept.
- **If the computer sleeps one time, or the system clock goes back one time, while the campaign
  runs, the study refuses the whole result and ends with no conclusion.** The check refuses the
  result when the record of the sessions shows it: a session with an outcome whose two clock
  times are more than 125 seconds apart and whose end reason is not `session_time_cap`, an end
  before a start, or a start before the end of the session before it. The check accepts the
  other cases. The report counts each session and each run whose two values do not agree
  (`campaign.clock_mismatch`), and the review finds the cause.
- A clock that goes forward also gives a larger difference. The check accepts a difference for at
  most 1% of the sessions of the table. The cause does not matter for this check.
- The time of a session in a sum or in a comparison with a limit is the larger of `duration_ms`
  and the time between its two clock times. When `duration_ms` is `unknown`, it is the time
  between the two clock times. So a session with no timer value cannot hide the time that its
  clock times show. One comparison uses the timer only: the `duration_ms` of a session with the
  end reason `session_time_cap`.
- A session with neither `duration_ms` nor `ended_at` shows no time, so no limit of one session
  and no sum can see it. The report counts the sessions of this kind that started
  (`campaign.sessions_without_time`).
- `turns` is not more than the turn limit of one session.
- `classified_by` tells who gave `end_state` and `outcome`.
  - `goppi`: the two values are a copy of the classification that goppi gave the session.
    `goppi_file` names the goppi file that holds it, with the SHA-256 of the file bytes. One
    baseline run writes one file, so the sessions of an arm run name the same file. Each arm
    run has its own goppi file, so two arm runs never have the same SHA-256.
  - `runner`: goppi gave no classification. Then a session that reached the limit of output
    tokens, turns or cost is `completed` with the outcome `failed`. A session that reached the
    time limit is `unknown`, so it has no outcome. A session that ended with `error` is
    `infra`. A session that ended by itself is `unknown`.
- A session that did not start or did not finish has no outcome.
- `ended_at`, `duration_ms`, `turns`, `internal_requests`, `cost.amount`, `cost.currency` and
  `cli.executable_sha256` can be `unknown`. Zero means that the runner observed zero.
- `preparations` is 1, or 2 when the first preparation failed. `first_preparation_failure` gives
  the cause of the first failure. It is there when, and only when, a preparation failed.
- `cli` holds the name, the version and the SHA-256 of the executable file of the agent CLI.
  `model` names the model. `sampling` lists the sampling settings, for example `temperature` and
  `seed`. A setting that the request does not carry has the value `not_set`. The model server
  then uses its own value, and a setting with the prefix `server_` records that value.
- `harness_digest` is the digest of the harness of the session. Each session that started has
  it. For a session with no recorded end, it is the value that goppi gave when it prepared the
  run.
- `image_digest` and `report_sha256` are optional. They hold the digest of the image and the
  SHA-256 of the report file that the harness or the image wrote for the session.

### Cost

`cost` holds `amount`, `currency` and `source`.

| `source` | Meaning |
| --- | --- |
| `cli_reported` | The agent CLI reported the amount. |
| `provider_reported` | A usage or billing record of the provider gave the amount. |
| `estimated` | Calculated from observed usage and a price list. |
| `no_charge` | No provider charges for the requests of the session, for example a local model. |
| `none` | There is no source. The amount is `unknown`. |

- An amount that is not known is `unknown` with the source `none`. It is never zero.
- A zero amount needs the source `cli_reported`, `provider_reported` or `no_charge`.
- A known amount has the currency of the cost limit.
- In a `paid_provider` result, `no_charge` is valid only when `internal_requests` is 0. So a
  request to a provider that charges cannot be written as free.

## Pre-registration values

The pre-registration values are frozen before the first session of the study starts. The digest
of the values names them, and the result file carries that digest.

```sh
node experiments/aa-rate/freeze.mjs preregistration.json --assignment assignment.json
node experiments/aa-rate/freeze.mjs preregistration.json --assignment assignment.json \
  --pilot-preregistration pilot-preregistration.json \
  --pilot-assignment pilot-assignment.json --pilot-result pilot-result.json
node experiments/aa-rate/freeze.mjs --rule-sources
node experiments/aa-rate/freeze.mjs --analysis-sources
```

Both kinds of study hold these values.

| Value | Content |
| --- | --- |
| `assignment_digest` | The digest of the assignment table. |
| `pins_digest` | The SHA-256 of the file that lists the pinned evaluator, data and images. |
| `execution` | The kind of evidence, and the approval of the limits with its reference. |
| `configuration` | The goppi version and revision, the harness digest, the agent CLI with the SHA-256 of its executable file, the model, the sampling settings, the evaluator and the execution path. `harness.request_extension` holds the path and the SHA-256 of the harness file that puts sampling values into the request. A measurement must have it. |
| `tasks` | Each task with its source and the digest of its content. |
| `limits` | The campaign limits with `bundle_reserve_ms`, and the session limits. The result file carries a copy. The table must not have more sessions than `limits.campaign.sessions`. |
| `analysis` | The analysis code and the pre-registration document that the values are frozen with. `sources` names the folder `experiments/aa-rate`, the number of its code files and one digest of them. `document` names `PREREGISTRATION.md` and the SHA-256 of its bytes. |

A pilot adds these values.

| Value | Content |
| --- | --- |
| `task_selection` | The rule that selects tasks: the number of `bundles`, `minimum_complete_bundles`, the pass rate ranges `first_range` and `fallback_range`, the `order` and `tasks_needed`. |
| `main_size` | The rule that sets the bundle count of the main measurement from the session time of the pilot: `sessions_per_bundle`, the time limit `duration_ms`, the time `run_overhead_ms` that goppi uses for one baseline run, the time `review_session_duration_ms` and the `bundle_counts`, the largest first. |

A main measurement adds these values.

| Value | Content |
| --- | --- |
| `pilot` | The digests of the values and the result of the pilot that selected the tasks, and the SHA-256 of the record of its paired comparison. |
| `judgement` | The values of the measurement policy that the analysis gives to goppi: `alpha`, `minimum_meaningful_improvement`, `non_inferiority_margin` and `minimum_pairs`. `minimum_pairs` is the number of tasks and is 6 or more. `sources` names the judgement source files of goppi: the folder `src/measurement` of the commit that freezes the values, the number of its files and one digest of them. |
| `counting` | The interval method and confidence, and the largest share of the planned bundles that can be `not_available`. A bundle in which a pair has no two outcomes is `not_available`. It is not in the denominator of a rate. Above that share, the analysis gives no conclusion about the rate. |
| `theory` | The probability of a signal for one bundle with equal arms and independent tasks: the maximum over all task pass rates, the value that set the bundle count, and the level of the test against the maximum. |
| `gate_budget` | The values of the procedure that sets the default significance budget of the improvement gate. |

`freeze.mjs --rule-sources` prints the judgement source files of this checkout: each file of
`src/measurement` with the SHA-256 of its bytes, and the digest of that list.
`freeze.mjs --analysis-sources` prints the same for the analysis code, and the SHA-256 of the
pre-registration document. The analysis code is each command file of this folder and each file
of `lib` and `schemas`.

A `local_model` or `paid_provider` study is a measurement. For a measurement, `freeze.mjs`
refuses these values:

- Values without an approval of the limits, and main values that name no pilot.
- Values whose `judgement.sources` or `analysis` are not the files of this checkout.
- Values that do not have the numbers of the pre-registration document: the goppi revision,
  the version of the agent CLI, the sampling settings, the judgement values, the limits of one
  session, `bundle_reserve_ms`, the 40 tasks of the pilot, the selection rule, the size rule,
  the bundle count of a main measurement (150 or 91), the 5% rule, the interval and the test
  level. Campaign limits above the approved limits are also refused.
- Values with a sampling setting that the document does not name, unless its name starts with
  `server_`, and values without `harness.request_extension`. `analyze.mjs` makes this check and
  the check of the numbers too, so they also apply when nobody ran `freeze.mjs`.
- Main values without the three pilot files. With the files, the command analyses the pilot
  again. It refuses main values whose pilot digests, tasks, bundle count, `configuration`,
  `pins_digest`, kind of evidence, session limits or task entries are not those of the pilot.
  It also refuses pilot values that do not have the numbers of the document.

With the three pilot files, the command prints a third line: `pilot_analysis same` when the
`analysis` values of the pilot and of the main measurement are equal, and
`pilot_analysis different` when they are not.

For each main study, `freeze.mjs` and `analyze.mjs` calculate the largest signal probability
from the judgement values and refuse a different `theory.maximum_signal_probability`.

## Analysis report

```sh
node experiments/aa-rate/analyze.mjs --preregistration preregistration.json \
  --assignment assignment.json --result result.json
node experiments/aa-rate/select-tasks.mjs --preregistration pilot-preregistration.json \
  --assignment pilot-assignment.json --result pilot-result.json
```

`analyze.mjs` prints the report as JSON. The report has `measurement` true only for a
`local_model` or `paid_provider` result. A report with `measurement` false tests the commands
and gives no rate of goppi.

`analyze.mjs` refuses a measurement when the judgement source files, the analysis code or the
pre-registration document of the checkout are not the frozen files. With `--release-rule` as
the last argument, it judges the stored result with the files of the checkout. The report then
tells which files are not the frozen files (`judgement.rule` and `analysis.code` are `checkout`)
and sets no default budget. The pre-registration document tells when to use this.

- `analysis` names the analysis code and the document of the checkout that made the report.
  `code` is `frozen` when they are the frozen files, and `checkout` when they are not.
- `campaign.clock_duration_ms` is the time by the system clock from the start of the first run to
  the end of the last run. `campaign.totals.duration_ms` is the time that the time limit counts:
  this time, or the sum of the timers of the runs when that is larger.
- `campaign.clock_mismatch` counts the sessions and the runs whose `duration_ms` does not agree
  with their two clock times.
- `campaign.sessions_without_time` counts the sessions that started and have neither a
  `duration_ms` nor an `ended_at`. No limit of one session and no sum can see their time.
- A session has an outcome when the result file holds one and the session ran the frozen goppi
  build, agent CLI, model, sampling settings and harness. The goppi build of a session is the
  build of the run in which the session started. The analysis changes no classification.
- `sessions.without_outcome` and `bundles[].sessions_without_outcome` count the sessions with
  no outcome by state: `session_time_cap`, `arm_run_ended`, `infra`, `unknown`,
  `started_not_finished`, `not_started` and `configuration_mismatch`. The states are counted
  apart.

The report of a main measurement adds these values.

| Value | Content |
| --- | --- |
| `judgement` | The judgement source files of the checkout that made the report, and `rule`: `frozen` when they are the frozen files, `checkout` when they are not. |
| `bundles[].comparison` | `computed_by` is `analysis`: the runner did not judge. `comparison_result` is `better`, `unchanged`, `worse` or `not_available`. `improvement` and `worsening` hold what goppi gave for each direction: `target_improvement`, the estimate, the interval and the transition table. The numbers of goppi are decimal strings. |
| `bundle_counts` | The planned, judged and `not_available` bundles, and the bundles with each state (`not_available_with`). A bundle with sessions in two states is in the two counts, so the counts can add up to more than `not_available`. |
| `conclusion` | `no_conclusion` when the share of `not_available` bundles is above the frozen maximum. |
| `false_improvement` | The primary result: the `better` bundles, the rate over the judged bundles, its exact interval, the two rates over the planned bundles and two tests against the theoretical maximum. `excess_test` reads the judged bundles. `excess_test_if_not_available_are_signals` reads the planned bundles with each `not_available` bundle as a signal. |
| `false_worsening` | The same values for the `worse` bundles. |
| `order` | The signals by the arm that ran first, with the sign test. |
| `estimate_sign`, `label_exchange` | The judged bundles by the sign of the estimate, and the number of signals that an exchange of the arm names inside the pairs gives on average. |
| `tasks` | The outcomes and the passed sessions of each task in each arm, and the sessions that reached a session limit. |
| `gate_budget` | The default significance budget of the improvement gate that the frozen procedure gives, or the reason for no default: `not_a_measurement`, `not_the_frozen_rule`, `not_the_frozen_analysis`, `no_conclusion`, `rate_above_theory`, `rate_above_theory_if_not_available_are_signals` or `no_budget_holds_the_minimum_calls`. |

The report of a pilot adds these values.

| Value | Content |
| --- | --- |
| `bundles` | Each bundle with `complete`. The selection rule reads the complete bundles only. |
| `tasks` | The counts of each task, the range of the rule that holds it and `selected`. |
| `task_selection` | `selected` with the task list, or `too_few_complete_bundles` or `too_few_tasks`. `select-tasks.mjs` prints this value. |
| `main_size` | The bundle count that the frozen rule gives, or the reason for no count: `no_task_selection`, `session_time_unknown` (no session has a `duration_ms` or an `ended_at`), `session_time_above_review_limit` or `time_limit_too_small`. A session that started and has neither of the two values counts as the time limit of one session plus 5 seconds in the mean, and `sessions_with_assumed_duration` gives the number of these sessions. |

## What the checks refuse

`validate.mjs`, `freeze.mjs` and `analyze.mjs` refuse these faults. The tests in
`tests/quality/aa-rate-formats.node.mjs` and `tests/quality/aa-rate-analysis.node.mjs` show
each one.

- A table, values or result that does not match its schema.
- A table that is not the table that its five values give.
- A result that names a different table, or that does not hold each session one time.
- A cost that breaks a rule of the Cost section.
- An outcome without `end_state` `completed`, or a `completed` session without an outcome.
- A copy of a goppi classification without `goppi_file`.
- A runner classification that breaks the rule for a session without a goppi classification.
- A failed preparation without its cause.
- A time that is not real, an end before a start, a session outside the time of each run, and
  runs that are not in time order.
- A run after a run that ended the campaign: a run before the last run with a reason other than
  `paused`, `preparation_failed` or `runner_error`.
- Start times that do not follow the order of the table: a second run of a bundle that is out of
  order, two arm runs in the opposite order, or sessions with one time.
- A session that started after a session that did not start because the campaign stopped.
- An arm run in two runs of the runner, and a finished session after a session of its arm run
  that has no recorded end.
- A run time that is less than the sum of the times of its sessions, and a result in which
  more than 1% of the sessions have a `duration_ms` that does not agree with their two clock
  times.
- A total above its campaign limit, and a session with more turns than the turn limit.
- A stop reason that the sessions or the limits contradict. A limit as the stop reason needs
  totals that are that near to the limit.
- A session with the reason `session_time_cap` when no session before it in its arm run reached
  the time limit, a session with the reason `arm_run_ended` and no `detail`, and a session that
  started after a session of its arm run that did not start.
- A session with the end reason `session_time_cap` that did not last as long as the time limit,
  and a session that started after that session in its arm run.
- A session with an outcome that lasted more than 5 seconds longer than the time limit and has
  a different end reason, and a session at the time limit with the outcome `passed`.
- A started session without `harness_digest`, and a run without `goppi`.
- Two arm runs whose goppi files have the same SHA-256, and one arm run with two goppi files.
- A total that is not the value that the file gives: the time that the time limit counts, the
  number of the sessions that started, or the sum of the sessions.
- Limits with more than one currency.
- Values that name a different table, purpose or task list, and a table with more sessions
  than the session limit.
- Values of a main measurement in which `minimum_pairs` is not the number of tasks, or in which
  the largest signal probability is not the value that the judgement values give.
- Values of a measurement without an approval of the limits, and main values of a measurement
  that name no pilot.
- Values of a measurement that do not have the numbers and the configuration of the
  pre-registration document, also a main measurement with a bundle count other than 150 or 91.
- Main values of a measurement that do not follow the three pilot files, and pilot files whose
  values do not have the numbers of the document.
- A result whose digest of the values, kind of evidence, `pins_digest` or `limits` is not that
  of the frozen values, and a result of a paused campaign.
- A measurement when the judgement source files, the analysis code or the pre-registration
  document of the checkout do not have the frozen digests, unless the command has
  `--release-rule`.

## What the checks cannot find

The commands compare the files with each other and with the rules. They do not see the runs,
and they read no goppi file and no task file. These faults pass each command:

- An outcome in the result that is not the outcome in the goppi file.
- A bundle or an arm run that ran again in its place: immediately after its first run, and with
  only the second run in the result. The start times then follow the order of the table. Such a
  run can take a signal out of the count and make a default budget possible.
- A sleep of the computer or a step back of the system clock that the times of the sessions do not
  show, for example between two sessions.
- The time of a session with neither `duration_ms` nor `ended_at`. The report gives the number of
  these sessions.
- The outcomes of the two arms of a bundle in exchanged places.
- A session with an outcome that is written as `infra`, or as not started with the reason
  `arm_run_ended`. The bundle then leaves the judged bundles. The analysis limits the effect:
  above 5% of the planned bundles it gives no conclusion, and it sets no default budget when
  the bundles that are not judged could change that decision.
- A `goppi_file` digest that is not the SHA-256 of the real file.
- A task whose content is not the content that its digest names.
- A set of files in which a person changed a value and calculated each digest again. The
  digests show a change only against a commit that was pushed before the first session.
- More output tokens than the limit. The result records the `max_tokens` setting of the request
  (`sampling`). It has no field for the tokens that the model wrote.
- A session that made more than one request. The result records `turns` and
  `internal_requests` as the runner counted them, and the commands examine the turn limit only.
- A judgement code that is not the code of the goppi revision that ran the sessions. The
  commands compare the frozen digest with the folder `src/measurement` of the checkout only.
  The tests compare the judgement of the checkout with the tables of the document.
- Values of `gate_budget` that a person selected after the result of the pilot. The document
  gives no number for them, so no command can refuse a value.
- A model server that is not the version of the document. The values have no field for it.
- An analysis of a result with the stop reason `runner_error` or `preparation_failed` before a
  later run continued the campaign. The analysis refuses only a result with the reason `paused`.

The pre-registration document gives the review steps that cover these faults: the comparison of
the goppi files with the result, the number of the baseline runs in the project folders, the
cause of each long gap between two arm runs, and the pushed commits with the digests.
