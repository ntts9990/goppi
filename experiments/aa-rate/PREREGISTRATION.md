# A/A rate study: pre-registration

Status: draft. The values of sections 4 to 6 are not frozen. No session ran, and no measurement
exists.

This document gives the method, the rules and the analysis of the study before the first
session. The frozen values are in two JSON files, one for the pilot and one for the main
measurement. [README.md](README.md) gives their format. A rule of this document changes only by
a new version of this document before the values are frozen.

## 1. Question

An A/A comparison compares one configuration with a second copy of itself. No change exists, so
an improvement signal is a false improvement.

- Primary question: how often does the pass rule of goppi give an improvement signal in A/A
  comparisons?
- Secondary question: how often does the same rule give a signal in the opposite direction, a
  false worsening?

The study compares the measured rate with the theoretical probability of section 7.

## 2. Method

### Terms

- A bundle is one A/A comparison. The runner does two baseline runs of goppi (`goppi baseline`)
  with the same harness. The bytes of the harness are the same in the two runs.
- An arm run is one of those two baseline runs. The arms are `a` and `b`. Arm `a` has the
  baseline role and arm `b` has the candidate role.
- A session is one task in one arm run. A pair is the two sessions of one task in a bundle.
- The main measurement has 12 tasks. A bundle has 12 pairs and 24 sessions.

### Judgement

- The runner makes no judgement. It records the outcome of each session.
- The analysis gives the 12 pairs of a bundle to the measurement code of goppi: the folder
  `src/measurement` of the commit that freezes the main values (section 4). That code calculates the score interval of the paired difference
  (`tangoScoreInterval`, Tango 1998) and reads the claim `target_improvement`. The analysis
  holds no interval code and no pass rule.
- The pass rule of goppi gives a signal when the lower limit of the interval is more than the
  minimum meaningful improvement. The frozen values of the rule are: one-sided `alpha` 0.05,
  which gives a 90% interval, minimum meaningful improvement 0.05 and 12 pairs.
- The analysis calls the rule two times for each bundle. In the improvement direction, arm `b`
  is the candidate. In the worsening direction, arm `a` is the candidate.
- `comparison_result` of a bundle is `better` for a signal in the improvement direction, `worse`
  for a signal in the worsening direction, `unchanged` for no signal and `not_available` for a
  bundle that is not judged (section 8).

### Order

- One arm run does all 12 tasks. Then the other arm run starts.
- The assignment table sets the arm that runs first in each bundle before the first session.
  Arm `a` is first in one half of the bundles and arm `b` in the other half. With an odd count,
  the half with `a` first has one bundle more.

### Why the study uses this method

Study design rule, set on 2026-12-22 before the pilot.

- The paired comparison of goppi (`goppi cycle`) refuses two sides that are the same. It also
  needs four sessions for each task before it judges `target_improvement`: two in the stage
  `same_batch` and two in the stage `held_in`. This method needs two sessions for each task, so
  the same number of sessions gives two times the bundles.
- The two sides are the same to the byte.
- The order of the arms can change from bundle to bundle.

### Limits of the method

- The study does not measure the execution path of the paired comparison of goppi. That path
  runs the baseline arm first in each comparison (`LOCAL_PAIRED_ARM_ORDER` in
  `src/application/live-execution/stage.ts`). If the state of a model changes with time, that
  fixed order can help one arm. This study cannot see that effect in that path. The fixed order
  is an open item of the product.
- All tools of the agent CLI are off, and a session is one request. The study gives no
  statement about long tasks that use tools. It cannot see an effect that changes with time in
  such tasks, or an effect of one session on the next session.
- The tasks are short synthetic tasks. They are not the work of a user.
- The rate applies to the frozen configuration, tasks and model. A different agent CLI, model,
  harness, evaluator or task set has no measured rate.
- The system text of a request holds the path of the work folder, and that path has an
  identifier that is different for each session (section 4). This is one more source of
  difference between sessions. It goes into the two arms in the same way.
- A result with the evidence `synthetic` or `fake_provider` is not a measurement.

## 3. Check that the analysis and the product give the same judgement

This check comes before the pilot. It uses a provider that is not a model.

1. Run the paired comparison of goppi (`goppi cycle`) to the stage `held_in` with 12 pairs, one
   time for each table below.
2. Read `target_improvement` and the lower limit of the interval that goppi gave.
3. Compare them with the values of this table. The test
   `tests/quality/aa-rate-analysis.node.mjs` calculates each value of the table with the
   measurement code of goppi and fails when the table is different.

`fail_pass` counts the pairs that only the candidate passed. `pass_fail` counts the pairs that
only the baseline passed.

| `fail_pass` | `pass_fail` | Lower limit | `target_improvement` |
| ---: | ---: | ---: | --- |
| 0 | 0 | -0.18398119474747487 | `fail` |
| 3 | 0 | 0.02002350656565638 | `fail` |
| 4 | 0 | 0.08802507367003348 | `pass` |
| 5 | 1 | -0.002724697619864232 | `fail` |
| 6 | 1 | 0.06033862069673561 | `pass` |
| 7 | 2 | 0.005676231159428094 | `fail` |
| 8 | 2 | 0.06944254382223411 | `pass` |
| 9 | 3 | 0.025323936393504762 | `fail` |
| 12 | 0 | 0.6320376105050503 | `pass` |
| 0 | 4 | -0.5685083866566503 | `fail` |

The table has the two sides of each boundary. With 12 pairs, the rule gives a signal for these
tables and for no other table:

- `pass_fail` 0 and `fail_pass` 4 or more.
- `pass_fail` 1 and `fail_pass` 6 or more.
- `pass_fail` 2 and `fail_pass` 8 or more.

The main measurement starts only if each value is the same. The record of the check goes with
the frozen values.

Result (2026-12-22): the check ran at the frozen revision of section 4 with a provider that is
not a model. For each of the ten tables, goppi gave the lower limit and the read of the table.
The record is the file `judgement-check.json` of the pilot records, with the SHA-256
`692d82bb4d54bc475007dfb9decfd3409a87f818becb09f1a894a2c4c7027e64`.

The pilot also runs one bundle as a paired comparison of goppi against the model (section 5).
That bundle shows that the path works with the model. It gives no rate.

## 4. Configuration to freeze

The two value files hold these values. The digest of each file names the frozen values.

| Item | Value |
| --- | --- |
| goppi | Revision `094ed76671572b7fe4731565d7b9a37ba8a3fc37` for the pilot and for the main measurement. The revision does not move when a later revision corrects a fault. Each run of the runner records the goppi version and revision that it used (`runs[].goppi` in the result file). |
| Judgement code | The folder `src/measurement` of the commit that freezes the main values. The main values hold the number of its files and its digest (`judgement.sources`). |
| Analysis code and this document | The commands of this folder, its `lib` and its `schemas`, and the bytes of this document. The values file holds one digest of the code and the SHA-256 of the document (`analysis`). |
| Model | One local model on hardware of the operator. No provider charges for a request. `configuration.model` names it. |
| Model server | Ollama 0.40.21. |
| Agent CLI | Pi 1.8.0. The values file holds the SHA-256 of its executable file. Retries and conversation compaction are off in the settings that goppi writes for the agent CLI (`buildPiControlContents` in `src/application/live-execution/pi-profile.ts`). |
| Harness | One harness. The values file holds its digest and the path and SHA-256 of its request extension file (`configuration.harness`). The name and the SHA-256 of the extension file are not known yet. They are filled before the pilot starts. |
| Requests | One session is one request with no tools. The turn limit of a session is 1, and the runner refuses a second request. |
| Session limits | 512 output tokens and 120 seconds. |
| Tasks | 40 short synthetic tasks for the pilot. A task needs one direct answer, and a deterministic check gives the outcome. Each task has a source and a digest. |
| Evaluator, data and images | One pinned list file. `pins_digest` is the SHA-256 of its bytes. |

These values are not known yet. The pilot values must hold each one before they are frozen:

- The name of the model.
- The SHA-256 of the executable file of Pi 1.8.0.
- The digest of the harness, and the path and the SHA-256 of its request extension file.
- The evaluator, and the digest of the pinned list.
- The 40 tasks, with the source and the digest of each task.
- The context length that the model server reports (`server_context_length`).
- The turn limit and the cost limit of the campaign.
- The study identifier and the seed of each assignment table.

The values of `gate_budget` are also not known. Section 11 tells when they are decided. Thus
this document and the two example files do not make a set of frozen values.

### Judgement code

Study design rule, set on 2026-12-22 before the pilot: the judgement code is the folder
`src/measurement` of the commit that freezes the main values. It is not the folder of the goppi
revision that runs the sessions. The first plan of the study named the code of that revision,
and the rule changed because a later commit gave the folder a different digest and the same
judgement.

- Reason: the files that the judgement reads are the same in the two commits. At the goppi
  revision of the table, the folder has 31 files and the digest
  `sha256:86d04c0a481ce450e6df54876a1c9ae88790d613b7b802097d823a72e386f615`. A later commit of
  the repository changed the file `tango-design.ts` and added the file `tango-worst-case.ts`.
  No other file of the folder reads these two files. So the folder then has 32 files and a
  different digest, and the judgement of a bundle is the same.
- The digest names each file of the folder. A later change of a file of the folder changes the
  digest again, also when the judgement does not read that file.
- The files of the folder also read files of other folders of goppi, such as `src/contracts` and
  `src/content-addressing`, and the digest does not hold those files: after a change of one of
  them, the report still gives `judgement.rule` as `frozen`.
- The main values are frozen before the first session of the main measurement (section 10).
  The pass rule and the table of section 3 do not change.
- For a measurement, `analyze.mjs` refuses the result when the folder of the checkout does not
  have the frozen digest. The test "a measurement is judged with the frozen code, or the report
  tells the difference" in `tests/quality/aa-rate-analysis.node.mjs` keeps this rule. The one
  exception is the release step of section 12: with `--release-rule`, the report tells that
  the code is not the frozen code, and it sets no default budget.
- The judgement of each commit agrees with the table of section 3: the test "the boundary
  tables of the pre-registration document have the values of goppi" calculates the ten tables
  with the code of the checkout. `freeze.mjs` and `analyze.mjs` also calculate the largest
  signal probability of section 7 from that code.
- The pilot values hold no judgement code.

### Sampling

The request that arrives at the model server has these values.

| Setting | Value | Set by |
| --- | --- | --- |
| `max_tokens` | 512 | The model definition (`maxTokens`) that the request extension of the harness registers. The agent CLI writes the value into the request. |
| `temperature` | 1 | The `before_provider_request` handler of the same extension adds the value to the request. |
| `top_p` | 1 | The same handler. |
| `presence_penalty` | 0 | The same handler. |
| `frequency_penalty` | 0 | The same handler. |
| `reasoning_effort` | `none` | The same handler. |
| `seed` | `not_set` | No component. With no seed, the server uses a new seed for each request. |

- No value comes from the plan of goppi. The reasoning level of the plan does not go into the
  request.
- The extension is a harness file, so the harness digest includes it.
- The runner reads each request and changes no part of it. If a value of the table is absent
  or different, or if the request has a seed, tools or a setting that is not in this section,
  the runner refuses the request and stops the measurement.
- The model has its own values on the server: `temperature` 0.7, `top_p` 0.8,
  `presence_penalty` 1.5 and `top_k` 20. The request values replace the first three. The
  request has no field for `top_k`, so `top_k` stays 20. The values file records it as the
  setting `server_top_k`. It records the context length that the server reports after the first
  load as `server_context_length`.
- With no `reasoning_effort` in the request, this model thinks at the level `high`. The value
  `none` turns the thinking off. The path check of section 5 examines a real answer. If an
  answer holds thinking text, the pilot does not start.
- General rule: a sampling setting that the request does not carry has the value `not_set`,
  and a setting with the prefix `server_` records the value of the server. Record the value
  that the request and the server used, not the value of a plan.

### Request

A person who makes the same request needs these facts.

- The other fields of the request are `model`, `messages`, `stream` with the value true and
  `stream_options` with `include_usage` true.
- The system text is the default text of Pi 1.8.0 with the instruction of the harness after it:
  "Answer the question. Give only the final answer." The task is the user text.
- The system text has two paths. The install path is always `/goppi`. The path of the work
  folder has an identifier of 64 hexadecimal characters that is different for each session. In
  a record of requests with a provider that is not a model, two requests of the same task were
  different only in this identifier.
- goppi calculates the identifier as a SHA-256 of a fixed text, the identifier of the run, the
  task and the word `runner` (`baselineAttemptId` in
  `src/application/baseline-discovery/service.ts`). So the identifier shows no word, and no arm
  and no role go into it. The identifiers of the two arms are different because the two runs
  have different run identifiers. The default text of Pi 1.8.0 has no date and no time.
- On the native execution path, the work folder is in the project folder, and the runner
  selects the project folder. Thus the path of the project folder must not tell the arm, the
  order of the arms or a role.

Check before the pilot: record the requests of the two arm runs of one bundle with a provider
that is not a model. For each task, the two requests must be the same except for the
identifier. If the system text or a path tells the arm, the order or a role, the two arms do
not have the same condition, and the pilot does not start. The record of this check goes with
the frozen values.

### Limits that stop a run

- An answer that the limit of output tokens cut gets the outcome of the cut answer. The session
  has the end reason `session_output_cap`.
- The cost limit in the permit of goppi is 0.01 USD, because goppi starts no session with a
  limit of 0. The local model has no charge, and the recorded cost of a session is 0.
- The cost limit stops no run on this execution path. The limits that stop the campaign are the
  number of sessions and the time, and the runner keeps them.

## 5. Pilot

The pilot selects the tasks and measures the session time. Its data are not part of the main
measurement.

### Size and limits

- The pilot table has 40 tasks and 10 bundles. A pilot bundle is one baseline run of the 40
  tasks, so the table has 400 sessions and one arm.
- The approved limit of the pilot is 480 sessions or 8 hours (maintainer decision, 2026-12-22).
  The limits of the pilot table are 400 sessions and 6 hours. The other 80 sessions and 2 hours
  are for two checks:
  - A path check before the pilot, with at most 8 sessions against the model. It makes sure
    that the request has no tools, that the address is correct, that the first answer is not
    late, that a second request gives a different answer and that the answer has the correct
    shape.
  - One bundle of the paired comparison of goppi (`goppi cycle`) against the model, with at most
    48 sessions: 24 in the stage `same_batch` and 24 in the stage `held_in`.
- The two time limits count the system clock in the same way as the time limit of section 6. The
  commands check the 6 hours of the pilot table. No file of the study holds the 8 hours of the
  full pilot, so the runner keeps them with a deadline.
- The two checks select no task. Their sessions are not in the pilot result file. The record of
  the paired comparison is a separate file, and the main values hold its SHA-256
  (`pilot.cycle_record_sha256`).
- The runner starts a pilot bundle only when the time that one bundle needs in the worst case
  fits in the remaining time (`limits.campaign.bundle_reserve_ms`). The reserve of the pilot is
  5,290 seconds: 40 sessions at 120 seconds, two times 240 seconds for goppi, and 10 seconds to
  end. The 240 seconds are a generous value. No record of a run with 40 sessions gives them.

### Task selection rule

The rule is frozen in `task_selection` before the pilot starts.

1. A pilot bundle is complete when each of its 40 sessions has an outcome. A bundle that ended
   early is not complete, and the rule uses none of its sessions.
2. `n` is the number of complete bundles. If `n` is less than 8, the rule stops and the pilot
   reports that.
3. `k` is the number of complete bundles in which the task passed.
4. The first range is a pass rate from 30% through 70%: `3n <= 10k <= 7n`.
5. If the first range gives fewer than 12 tasks, the wider range from 20% through 80% fills the
   remainder: `2n <= 10k <= 8n`.
6. In each range, the task with the smallest `|2k - n|` is first. For equal values, the order
   of the task list decides.
7. If the two ranges give fewer than 12 tasks, the rule stops and the pilot reports that.

The rule compares whole numbers only. With 10 complete bundles, the first range is 3 to 7
passed sessions, and the wider range adds 2 and 8.

```sh
node experiments/aa-rate/select-tasks.mjs --preregistration pilot-preregistration.json \
  --assignment pilot-assignment.json --result pilot-result.json
```

The command prints the selected tasks. It exits with 3 when the rule stops. The analysis report
of the pilot holds the same selection, because the two use one calculation.

### After the pilot

- The tasks do not change after the pilot. If the rule stops, the main measurement does not
  start, and the rule does not change to fit the pilot data. A new pilot needs new frozen values
  and a new approval.
- The main values hold the selected task list, the digest of the pilot values and the digest of
  the pilot result. They are frozen before the first session of the main measurement.
- The main measurement reports the pass rate of each task.
- If the longest pilot session is longer than 30 seconds, the size rule of section 6 sets no
  bundle count. A maintainer then decides the session time limit again before the main values
  are frozen.
- When the timer of a pilot session gave no value, the size rule uses the time between its two
  clock times (section 8).
- A pilot session that started can have neither a timer value nor an end time, for example when
  the computer stops in a baseline run. The size rule counts such a session as 125 seconds: the
  time limit of one session and the 5 seconds of the timer tolerance. That is the longest time
  that the check accepts for a session with an outcome. So the mean can only be too long. The
  report gives the number of these sessions (`main_size.sessions_with_assumed_duration`). This
  is a study design rule, set on 2026-12-22 before the pilot. It does not come from a result.
- The 30 seconds of the rule above apply to each session with a timer value or an end time. If
  no session of the pilot has one of them, the size rule sets no bundle count
  (`session_time_unknown`).

### Effect of the wider range

The comparison value of the study is the maximum of section 7, and that maximum applies to each
set of pass rates. A task from the wider range decreases the smallest theoretical probability,
so the study expects fewer signals.

| Tasks at a pass rate of 20%, the other tasks at 30% | Signal probability of one bundle |
| ---: | ---: |
| 0 | 3.2449% |
| 1 | 3.2019% |
| 2 | 3.1557% |
| 4 | 3.0533% |
| 12 | 2.4896% |

## 6. Size of the main measurement

- A bundle has 12 pairs and 24 sessions.
- The approved limit is 3,600 sessions or 48 hours (maintainer decision, 2026-12-22).
- The time limit counts the system clock, from the start of the first run of the runner to the
  end of the last run. So the time that the runner waited for its turn or for memory counts, and
  the time between two runs also counts. If the sum of the timers of the runs is larger, the
  limit counts that sum. The report gives the time by the clock (`campaign.clock_duration_ms`).
- The bundle count is 150, or 91 when 150 bundles do not fit in the time limit. The rule in
  `main_size` decides, with the session time that the pilot measured:
  - The time of one baseline run is `run_overhead_ms` plus 12 times the mean session time of
    the selected tasks in the pilot. The mean reads each session of these tasks that has an
    outcome, and each session of these tasks that started and has neither a timer value nor an
    end time (section 5).
  - The planned time of the campaign is two baseline runs for each bundle, plus two baseline
    runs at the session time limit. The two more runs are there because the runner starts a
    bundle only when its two arm runs fit in the remaining time at the session time limit.
  - The bundle count is the first of 150 and 91 whose planned time is not more than 48 hours.
    If neither count fits, the rule sets no count and the main measurement does not start.
  - The rule does not include the time that the runner waits: if a wait makes the campaign reach
    the time limit, the remaining bundles do not run, and the 5% rule of section 8 applies to
    them.
- With `run_overhead_ms` at 75 seconds, 150 bundles fit up to a mean session time of 40.9
  seconds, and 91 bundles fit up to 71.4 seconds.
- The runner keeps the two campaign limits for the worst case. It starts a bundle only when
  the remaining sessions hold the 24 sessions of the bundle, and when the remaining time holds
  the time that one bundle needs in the worst case (`limits.campaign.bundle_reserve_ms`).
- For one arm run, the runner counts 120 seconds for each session, two times the time that
  goppi uses for one run, and 10 seconds to end. The factor two is a margin for the time of
  goppi. With 12 sessions and 75 seconds for goppi, one arm run needs 1,600 seconds. The reserve
  is 3,200 seconds for the two arm runs of a bundle.
- The size rule and the runner agree when the runner does not wait. Before the last bundle, the
  planned time of the size rule leaves the time of two planned baseline runs and 3,030 seconds.
  That is more than the reserve when the mean session time is 1 second or more.
- When the runner stops at a limit, the stop reason is `session_cap` or `time_cap`. The result
  is valid only if the remainder of that limit is less than one bundle needs. The remaining time
  is the time limit minus the same time by the clock.
- A stop request takes effect after the current baseline run ends: after 12 sessions in the
  main measurement and after 40 sessions in the pilot. A forced stop loses the results of that
  run.
- goppi refuses a project folder with 4,096 entries. So the runner divides the main measurement
  between copies of one project. The copies have the same bytes.

## 7. Theoretical signal probability

The values of this section come from the pass rule of goppi. The test
`tests/quality/aa-rate-analysis.node.mjs` calculates each value with the measurement code of
goppi and fails when a table is different.

Assumptions: the two arms are equal, the tasks are independent, and the two sessions of a task
are independent. A task with the pass rate `p` then has two different outcomes with the
probability `2p(1 - p)`, and each direction has the same probability.

| Pairs in a bundle | Each task at 50% | 40% or 60% | 30% or 70% | 20% or 80% |
| ---: | ---: | ---: | ---: | ---: |
| 8 | 2.7725% | 2.6323% | 2.1379% | 1.1993% |
| 11 | 3.4383% | 3.3644% | 3.0640% | 2.2194% |
| 12 | 3.5485% | 3.4906% | 3.2449% | 2.4896% |

- The signal probability is linear in the value `2p(1 - p)` of each task. So its maximum over
  all sets of pass rates is at a corner, and the largest corner has each task at 50%. For 12
  pairs, the maximum is 3.5485% (`theory.maximum_signal_probability`).
- With each task from 30% through 70%, the probability is from 3.2449% through 3.5485%. The
  bundle count uses 3.2449% (`theory.planning_signal_probability`).
- The two directions have the same theoretical probability, because the arms are equal.
- The largest false pass probability of the rule when the true difference is equal to the
  threshold is a different value. It is a reference only. It is not the comparison value of
  this study.

The test of section 9 compares the signal count with the maximum of 3.5485%.

| Bundles | Sessions | Signals that reject | Probability with the true rate at the maximum | With 2 times the maximum | With 3 times the maximum | One signal or more at 3.2449% |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 150 | 3,600 | 10 | 4.2% | 62.7% | 96.4% | 99.3% |
| 91 | 2,184 | 7 | 4.3% | 47.0% | 86.3% | 95.0% |

The study can find a rate that is 3 times the theoretical maximum with a probability of 96.4%
(150 bundles) or 86.3% (91 bundles). It cannot show that the rate is equal to the theoretical
value.

## 8. Counting rules

### Sessions

- The outcome of a session is a copy of the classification that goppi gave. The result file
  names the goppi file that holds it.
- When goppi gave no classification, the runner uses these rules. A session that reached the
  limit of turns, cost or output tokens is `completed` with the outcome `failed`. A session that
  reached the time limit of 120 seconds has no outcome. A session that ended with an error is
  `infra`. A session that ended by itself is `unknown`.
- goppi grades a session that reached the time limit of 120 seconds as failed, with the reason
  `unknown:agent_timeout`. A record with a provider that is not a model at the frozen revision
  shows two cases:
  - The late session is the last session of its baseline run. goppi grades all 12 tasks, and
    the bundle can be judged.
  - The late session is not the last session of its baseline run (position 5 in the record).
    goppi ends the run. The late session has an outcome. The sessions before it ran, but they
    get no outcome and are `unknown`. The later sessions do not start, and they have the reason
    `session_time_cap`.
- If a baseline run ends early for a different cause, its later sessions have the reason
  `arm_run_ended` with the cause. In each case, the campaign continues with the next baseline
  run, and the other arm runs as planned.
- The analysis changes no classification. If goppi gave an outcome to a session, the analysis
  uses that outcome.
- A session that did not run the frozen goppi revision, agent CLI, model, sampling settings or
  harness has no outcome in the analysis. The report counts it as `configuration_mismatch`.
- A session that started records the digest of its harness. If the runner stops in an arm run
  and cannot read the record of goppi, each session of that arm run has a start, no end and the
  same start time.
- One baseline run writes one goppi file. The sessions of an arm run name that one file, and
  no second arm run names a file with the same SHA-256.
- A session with an outcome that lasted more than 125 seconds must have the end reason
  `session_time_cap`. The 5 seconds above the limit are the tolerance of the timer. A session
  with that end reason cannot have the outcome `passed`.

### Timer and system clock

goppi takes the start time and the end time of a session from the system clock. It takes
`duration_ms` from a timer. A change of the system clock does not move the timer. On Linux, the
timer stops while the computer sleeps. The two values agree when `duration_ms` is from 1 second
less to 5 seconds more than the time between the two clock times. The runner cannot correct a
value that goppi wrote.

**If the computer sleeps one time, or the system clock goes back one time, while the campaign
runs, the study refuses the whole result and ends with no conclusion.** No session runs again,
and no part of the result is used. This rule can lose a long campaign, but it gives no false
conclusion. It is decided before the pilot starts.

- The runner prevents this. It keeps the computer awake while it runs, and it records the state
  of the clock synchronization before the first session. The runner is separate work.
- The check refuses the result when the record of the sessions shows the event:
  - The two clock times of a session with an outcome are more than 125 seconds apart, and its
    end reason is not `session_time_cap`. A sleep of 10 minutes in a session gives this record.
  - The end time of a session is before its start time. A clock that goes back 30 seconds in a
    session of 20 seconds gives this record.
  - The start time of a session is before the end time of the session before it. A clock that
    goes back 5 seconds between two sessions with less than 5 seconds between them gives this
    record.
- The check accepts the other cases: for example a shorter sleep, a sleep in a session with no
  outcome, a sleep between two sessions or a smaller step back of the clock. The report then
  counts the session or the run whose two values do not agree (`campaign.clock_mismatch`). The
  review finds the cause of each of them (section 13). If the cause is a sleep or a clock that
  went back, the rule above applies.

These rules apply to the times in the record:

- A clock that goes forward, for example by 60 seconds, also makes the two values of a session
  different. That session keeps its outcome when its two clock times are not more than 125
  seconds apart. If the two values do not agree in more than 1% of the sessions of the table, the
  check refuses the result. The cause does not matter for this check.
- A sum of session times and a comparison with a limit use the larger of the two values. When
  the timer gave no value, they use the time between the two clock times. So a session with no
  timer value cannot hide the time that its clock times show.
- A session with neither a timer value nor an end time shows no time. No limit of one session
  and no sum can see its time. The report counts the sessions of this kind that started
  (`campaign.sessions_without_time`). The time limit of the campaign does not use the session
  times.
- One comparison uses the timer only: a session with the end reason `session_time_cap` needs
  a `duration_ms` of at least 120 seconds. A clock time cannot show the time limit, because
  the system clock can change.
- The timer of a run of the runner counts from the start to the end of the run, with the time
  that the runner waited. The check accepts a run whose timer does not agree with its two clock
  times, and the report counts it. The time limit of the campaign counts the larger value
  (section 6).

### Bundles

1. The analysis judges a bundle only when each of its 24 sessions has an outcome. A bundle in
   which one session has no outcome is `not_available`. It is not in the denominator of a rate.
2. The runner does not run an interrupted baseline run again, and it adds no bundle in the place
   of a lost bundle.
3. The report gives the number of `not_available` bundles and counts each state of a session
   without an outcome apart (`not_available_with`): time limit, baseline run ended early,
   `infra`, `unknown`, started and not finished, not started, and configuration that is not the
   frozen configuration. A bundle with sessions in two states is in the two counts. One late
   session that ends its run gives `unknown` for the sessions before it and `session_time_cap`
   for the sessions after it. That bundle has one cause, and it is in the two counts.
4. The report gives two more rates over the planned bundles: one with each `not_available`
   bundle as a signal, and one with each `not_available` bundle as no signal.
5. If more than 5% of the planned bundles are `not_available`, the study gives no conclusion
   about a rate (`counting.maximum_not_available_share`).

Reason for rule 1: a bundle with fewer pairs has a different signal probability. With pass rates
from 30% through 70%, the probability is 3.24% to 3.55% for 12 pairs, 3.06% to 3.44% for 11
pairs and 2.14% to 2.77% for 8 pairs (section 7). A rate that mixes these bundles cannot be
compared with the value for 12 pairs. The pass rule of goppi also judges no bundle with fewer
pairs than the frozen 12.

Effect of the time limit: a late session makes its bundle `not_available` unless it is the last
session of its baseline run. A bundle has 22 sessions that are not the last session of a run.
If about one session in 430 reaches the time limit, 5% of the bundles are `not_available`:
`1 - (1 - 1/429)^22` is 0.05.

### Bias from late sessions

With equal arms and independent sessions, the time limit has the same effect in the two arms.
It then moves the rate to no side. Two conditions change this:

- Late sessions that are more frequent in one arm. A late session that goppi grades is a failed
  session of its arm, so the two directions get different rates. The report gives the sessions
  at the time limit for each task and arm (`tasks[].a.limit_reached` and
  `tasks[].b.limit_reached`) and the signals by the arm that ran first. Examine them before a
  conclusion.
- Late sessions that come when the model server is slow. The bundles of that time are not
  judged, so the measured rate is the rate of the time when the server is not slow. The analysis
  cannot correct this. If the `not_available` bundles are near each other in the order of the
  table, the report of the study tells that.

### Pause after lost sessions

- A baseline run loses a session when a session of the run gets no outcome.
- If two baseline runs in sequence lose sessions, the runner stops the campaign with the stop
  reason `paused`. The rule prevents the use of all bundles when the model server is down.
- The same command continues the campaign from the next position of the assignment table. The
  order and the number of the sessions do not change.
- The rule examines only if sessions were lost. It does not examine pass or fail, and it does
  not examine a difference between the arms.
- The time of the pause counts in the time limit (section 6). If the time limit ends in the
  pause, the campaign cannot continue. It ends with the stop reason `operator_stop`.

While the campaign is paused, these rules apply to the operator:

1. Do not open the result file to read outcomes, and do not run the analysis.
2. Change no value, no setting and no file of the harness, the model server or the runner.
3. Record the cause of the pause and the time of the new start. The result file holds each run
   with its times (`runs`). The cause goes into the report of the study.
4. If the campaign does not continue, end it with the stop reason `operator_stop`, and publish
   the study with that reason. A paused result must not stay without a report. In the result
   file, the last run keeps the reason `paused`, and `stop.reason` becomes `operator_stop`.

A campaign continues only after a run with the reason `paused`, `preparation_failed` or
`runner_error`. The check refuses a result in which a run follows a run with a different
reason, for example `completed`, `operator_stop` or a limit.

### No part result

The analysis reads a campaign only after its last run. It refuses a result with the stop reason
`paused`. There is no look at the data before the end, and no early stop for a result.

A campaign that stopped with the reason `runner_error` or `preparation_failed` can also
continue in a later run. The four rules for the operator apply to it until it continues or
ends. The analysis does not refuse such a result, because the campaign can end with that
reason.

## 9. Analysis

`analyze.mjs` makes the report from the frozen values, the assignment table and the result file.

Primary result:

- The false improvement rate: the bundles with `better` divided by the judged bundles.
- The exact two-sided interval of that rate (Clopper and Pearson 1934) at the confidence 0.95.
- The exact one-sided binomial test of the signal count against the theoretical maximum of
  3.5485%, at the level 0.05.
- The same test with each `not_available` bundle as a signal, over the planned bundles
  (`excess_test_if_not_available_are_signals`). The report gives the two tests apart.

Secondary results. They are descriptions, and they decide nothing:

- The false worsening rate: the bundles with `worse` divided by the judged bundles, with the
  same interval and test. With no difference between the arms, the two directions have the
  same theoretical probability. If the two rates are much different in the bundles with the
  same first arm, suspect an effect of the arm that runs first.
- The signals by the arm that ran first, and the exact sign test of the signals for the first
  arm against the signals for the second arm.
- The judged bundles by the sign of the estimate.
- The label exchange value: the number of signals that the judged bundles give on average when
  the arm names are exchanged at random inside each pair. It needs no assumption about the pass
  rates.
- The pass rate of each task in each arm, and the sessions of each task that reached a session
  limit.

If the measured rate is more than the theoretical value, do not change the pass rule first.
First examine the independence of the tasks and of the sessions, and the execution: the model
server, the order of the arms, the time of the runs and the sessions without an outcome.

## 10. Freeze procedure

1. The owner approves the limits. Done for the limits of sections 5 and 6 (maintainer decision,
   2026-12-22). A run above these limits or against a paid model needs a new approval.
2. Do the check of section 3 and the request check of section 4. They use a provider that is
   not a model.
3. Do the path check of section 5. Record the values of the server that the pilot values need.
4. Make the pilot table and write the pilot values. The values hold the digests that
   `--analysis-sources` prints (`analysis`). Then freeze the values.

   ```sh
   node experiments/aa-rate/assign.mjs --study-id <name> --purpose pilot \
     --tasks <name,name,...> --bundles 10 --seed <text> > pilot-assignment.json
   node experiments/aa-rate/freeze.mjs --analysis-sources
   node experiments/aa-rate/freeze.mjs pilot-preregistration.json \
     --assignment pilot-assignment.json
   ```

5. Record the printed `preregistration_digest` in a commit, and push the commit before the
   first pilot session. The commit also holds this document. The time of the push shows that
   the values are older than the first session.
6. Run the pilot and the one bundle of the paired comparison. Make the pilot report with
   `analyze.mjs`, and select the tasks with `select-tasks.mjs`.
7. Make the main table with the selected tasks and the bundle count of the size rule. Write the
   main values with the three pilot digests, with the digests that `--analysis-sources` prints
   (`analysis`), and with the number of files and the digest that `--rule-sources` prints
   (`judgement.sources`). Freeze them with the three pilot files:

   ```sh
   node experiments/aa-rate/freeze.mjs --rule-sources
   node experiments/aa-rate/freeze.mjs preregistration.json --assignment assignment.json \
     --pilot-preregistration pilot-preregistration.json \
     --pilot-assignment pilot-assignment.json --pilot-result pilot-result.json
   ```

   The command analyses the pilot again. It refuses main values whose pilot digests, tasks,
   bundle count, configuration, pinned list, kind of evidence or session limits are not those
   that the pilot gives.
8. Record the printed digest in a commit, and push the commit before the first session of the
   main measurement.
9. One person who did not write the values examines the frozen files and this document.
10. Run the main measurement. Make its report with `analyze.mjs` at the commit that froze the
    main values. At that commit, the analysis code, this document and the folder
    `src/measurement` have the frozen digests.

For a measurement, `freeze.mjs` and `analyze.mjs` also compare the values with the numbers of
this document:

- The judgement values and the pair count of section 2.
- The goppi revision, the version of the agent CLI, the sampling settings, the turn limit and
  the time limit of one session of section 4. A sampling setting that section 4 does not name
  must have the prefix `server_`. The values must name the request extension file.
- The 40 tasks, the selection rule and the limits of section 5.
- The size rule, the reserve and the approved limits of section 6, and the bundle count of a main
  measurement: 150 or 91.
- The 5% rule of section 8, and the interval and the test level of section 9.
- The largest signal probability of section 7. The commands calculate it from the rule.

The commands compare `judgement.sources` with the folder `src/measurement` of the checkout
(section 4). They do not compare that folder with the folder of the goppi revision that runs
the sessions.

If the analysis code or this document changes after the pilot values are frozen, the main
values hold different digests than the pilot values. The report of the study gives that
change and its cause as a deviation. In step 7, `freeze.mjs` prints `pilot_analysis same` or
`pilot_analysis different`. It compares the pilot values with the numbers of this document in
the two cases, so pilot values with a different rule cannot give the task list.

Hash method:

- The digest of a JSON file of the study is the SHA-256 of its canonical JSON: object keys in
  code unit order and no white space. The files hold integers and strings only.
- The digest of a different file, such as a source file or the pinned list, is the SHA-256 of
  its bytes.
- The digest of the judgement code is the digest of a list. The list holds each file of the
  folder `src/measurement` with its path and the SHA-256 of its bytes, in the order of the
  paths.
- The digest of the analysis code is the digest of a list of the same kind. The list holds
  each command file of `experiments/aa-rate`, and each file of its folders `lib` and `schemas`.
  The digest of this document is the SHA-256 of its bytes.
- The result file holds the digest of the frozen values and of the table. The analysis refuses
  a result with a different digest. It refuses a measurement when the judgement code, the
  analysis code or this document does not have the frozen digest in the checkout.

## 11. Default significance budget of the improvement gate

The improvement gate asks for a human review only when goppi reports an improvement. One loop
calls the gate one time for each candidate change. Each call uses a part of the significance
budget of the loop.

- The charge of one gate call is the largest probability of a false pass that the pass rule has
  for the pair count of the gate. The contract of the gate gives this theoretical value. It is
  frozen as `gate_budget.per_call_charge`.
- The loop budget is the largest accepted sum of the charges of one loop. The frozen list
  `gate_budget.loop_budgets` holds the budgets that can be the default.

The values of `gate_budget` are not decided yet: the charge, the list of budgets, and the
minimum and the maximum of calls. They are decided before the first session of the main
measurement, and the decision does not use the result of the pilot.

Limit: the values are in the main values only, and this document gives no number for them. So
no command can refuse a charge or a list of budgets. The commit that freezes the main values is
the record of the decision, and its push before the first session of the main measurement shows
that the decision is older than the result of the main measurement.

This study does not measure the charge. It examines if the measured false improvement rate
gives a cause to doubt the theory. The procedure:

1. If the result is not a measurement against a model, set no default.
2. If the judgement code or the analysis code is not the frozen code, set no default.
3. If the study gives no conclusion about a rate (section 8), set no default.
4. If the test of section 9 finds the rate above the theoretical maximum, set no default. Then
   examine the independence and the execution first (section 9).
5. If the same test with each `not_available` bundle as a signal finds the rate above the
   theoretical maximum, set no default (study design rule, set on 2026-12-22 before the pilot).
6. In the other case, the default loop budget is the smallest budget of the list that holds
   `gate_budget.minimum_calls` gate calls. A budget holds the whole number of calls that the
   budget divided by the charge gives.
7. The default maximum of gate calls is that number, and not more than
   `gate_budget.maximum_calls`.
8. If no budget of the list holds the minimum of calls, set no default.

Reason for step 5: with 150 bundles, 10 signals reject, and the 5% rule permits 7 bundles that
are not judged. So the bundles that are not judged could change the decision. With step 5, a
bundle that leaves the count cannot make a default possible.

Example: with a charge of 0.06, the budget 0.10 holds 1 call and the budget 0.20 holds 3 calls.
With a minimum of 2 calls, the default budget is 0.20 with 3 calls.

Conditions for the default:

- One gate call compares the same number of pairs as one bundle of the study.
- The default applies to the frozen configuration, tasks and model.
- A study with 150 bundles does not show that the rate is equal to the theoretical value
  (section 7). The default stands on the theory, and the study is a check of the theory.

## 12. Use of the rate for a release

Release 0.0.6 is the first release that uses the rate. Do this step when a release uses it.

1. Compare the folder `src/measurement` of the release commit with the frozen digest
   `judgement.sources`. `node experiments/aa-rate/freeze.mjs --rule-sources` prints the digest
   of a checkout.
2. If the digest is the same, the rate of the study is the value for the release.
3. If the digest is different, run no session again. Calculate the judgement again from the
   stored result file at the release commit:

   ```sh
   node experiments/aa-rate/analyze.mjs --preregistration preregistration.json \
     --assignment assignment.json --result result.json --release-rule
   ```

   The report then has `judgement.rule` `checkout`, and it sets no default budget. If the
   analysis code or this document is also different at the release commit, the report has
   `analysis.code` `checkout`.
4. Report the result of the pre-registered rule first. Report the second result apart, with the
   words "calculated again with the release rule".
5. Tell if the cause of the rule change came from the result of this study or not.

## 13. Report and review

The report of the study gives these items:

- The two frozen value files with their digests, the two assignment tables and the two result
  files.
- The two reports of `analyze.mjs`.
- The records of the checks of sections 3 and 4, and the record of the paired comparison of
  the pilot.
- Each deviation from this document.

One person who did not write the report examines it before publication. That person also does
these steps:

1. Calculate the SHA-256 of each goppi file that the result names (`goppi_file`), and compare
   it with the value in the result.
2. For each bundle with a signal and for a random sample of the other bundles, compare the
   outcome of each session with the goppi file.
3. Make sure that the two commits with the digests of the values were pushed before the first
   session of the pilot and of the main measurement.
4. Compare the `analysis` digests of the two value files, and examine each deviation.
5. At the commit that froze the main values, make sure that `freeze.mjs --rule-sources` prints
   the digest that `judgement.sources` of the main values holds.
6. Make sure that the values of `gate_budget` were in the commit that froze the main values.
7. At the commit that froze the main values, run the `freeze.mjs` command of step 7 of section
   10 again with the three pilot files. It must print the digest that was pushed.
8. Count the baseline runs in the project folders of goppi, and compare the number with the
   number of different goppi files that the result names. The pilot has 10 baseline runs. The
   main measurement has 300 with 150 bundles, or 182 with 91 bundles. The runner divides the main
   measurement between copies of one project, so this is the sum of all the copies. The two
   numbers can be different, for example after an arm run that did not end. Match each difference
   with a reason in the result file. A baseline run with no reason is a run that the result
   hides.
9. Examine each gap between two arm runs that follow each other. When the time of one more arm
   run fits in the gap, find its cause in the records of the runner, for each gap: for example a
   wait or a pause.
10. Find the cause of each session and each run that `campaign.clock_mismatch` counts. For a
    sleep of the computer or a clock that went back, the rule of section 8 applies: the study
    refuses the whole result.

### What the checks cannot find

The commands check the files against each other and against the rules of this document. They
do not see the runs. These faults pass the commands, and only the review steps can find them:

- An outcome in the result that is not the outcome in the goppi file. No command reads a goppi
  file.
- A bundle or an arm run that ran again in its place: immediately after its first run, and with
  only the second run in the result. The start times then follow the order of the table. The
  check refuses a second run only when it is out of order. Such a run can take a signal out of
  the count and make a default budget possible. Steps 8 and 9 can find it.
- A sleep of the computer or a step back of the system clock that the times of the sessions do
  not show (section 8). Step 10 can find it when `campaign.clock_mismatch` counts it.
- The time of a session with neither a timer value nor an end time (section 8). The report gives
  the number of these sessions.
- The outcomes of the two arms of a bundle in exchanged places.
- A session with an outcome that is written as `infra`, or as not started with the reason
  `arm_run_ended`. Inside the 5% rule, the bundle then leaves the judged bundles. It does not
  leave the second test of section 9, so it cannot make a default budget possible.
- A set of files in which a person changed a value and calculated each digest again. The
  digests show a change only against the pushed commits.
- A task whose content is not the content that its digest names. No command reads a task file.
- A judgement code that is not the code of the goppi revision that ran the sessions. The
  commands compare the frozen digest with the checkout only. The tests compare the judgement of
  the checkout with the table of section 3 (section 4).
- Values of `gate_budget` that a person selected after the result of the pilot (section 11).
- A session that made more than one request. The result records `turns` and
  `internal_requests` as the runner counted them, and the commands examine the turn limit only.
- A model server that is not the version of section 4. The values have no field for it.
- An analysis of a result with the stop reason `runner_error` or `preparation_failed` before a
  later run continued the campaign (section 8). The result file does not show that look.
- A study that is not published. Each study that started is published with its stop reason.

## References

- Tango, T. (1998). Equivalence test and confidence interval for the difference in proportions
  for the paired-sample design. Statistics in Medicine 17(8), 891-908. DOI
  `10.1002/(SICI)1097-0258(19980430)17:8<891::AID-SIM780>3.0.CO;2-B`.
- Clopper, C. J. and Pearson, E. S. (1934). The use of confidence or fiducial limits illustrated
  in the case of the binomial. Biometrika 26(4), 404-413. <https://doi.org/10.1093/biomet/26.4.404>
