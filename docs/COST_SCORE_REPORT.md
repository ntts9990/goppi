# Cost and score report

A higher score can come from more spending. This report compares the baseline and the candidate at
the same cost and at the same time. It also shows the highest final score for each cost.

```sh
goppi report --cost-records /absolute/path/records.json --human
```

The command reads one records file. It needs no project, starts no run, and writes no file. Use
`--json` to get the same data for a program.

No Goppi command writes a records file yet. Make it from your submissions and your run records, in
the format below. The report starts with what Goppi does not know about this file:

```text
The user supplied the records file. Goppi did not check who made it or if its values are correct.
```

The report describes the runs in the file. It makes no decision. It has no threshold, and no gate
reads it. The format IDs are `goppi.cost_score_records.v1` for the file and
`goppi.cost_score_report.v1` for the report. Both formats are drafts. A later release can change
them. The change log records each change.

## Example

In this synthetic file, the baseline has a score of 0.7 for 4 USD. The candidate has a score of 0.9
for 10 USD.

```json
{
  "schema": "goppi.cost_score_records.v1",
  "score": { "name": "hidden_tests_passed", "direction": "higher_is_better" },
  "runs": [
    {
      "source": "aa_run",
      "case_id": "parser",
      "arm": "baseline",
      "repeat_index": 0,
      "clock_scope": "start_to_result",
      "completion": "reached",
      "acceptance": "reached",
      "score": 0.7,
      "cost": { "currency": "USD", "amount": 4 },
      "elapsed_ms": 3600000
    },
    {
      "source": "external_submission",
      "case_id": "parser",
      "arm": "candidate",
      "repeat_index": 0,
      "clock_scope": "start_to_result",
      "completion": "reached",
      "acceptance": "reached",
      "score": 0.9,
      "checkpoints": [
        { "elapsed_ms": 3300000, "cost": { "currency": "USD", "amount": 3.9 }, "score": 0.7 }
      ],
      "execution": {
        "provenance": "operator_declared_unverified",
        "agent_count": 8,
        "agent_hours": 16,
        "cost": { "currency": "USD", "amount": 10 },
        "started_at": "2026-12-01T00:00:00Z",
        "finished_at": "2026-12-01T02:00:00Z"
      }
    }
  ]
}
```

The report shows that the candidate had the same score as the baseline at the same cost and at the
same time:

| Case | Repeat | Compared at | Baseline score | Baseline recorded at | Candidate score | Candidate recorded at | Candidate minus baseline |
| --- | ---: | --- | ---: | --- | ---: | --- | ---: |
| `parser` | 0 | The end of each run | 0.7 | 4 USD, 1 h (`runner_reported_estimate`) | 0.9 | 10 USD, 2 h (`operator_declared_unverified`) | +0.2 |
| `parser` | 0 | The same cost: at most 4 USD (`runner_reported_estimate`) | 0.7 | 4 USD, 1 h (`runner_reported_estimate`) | 0.7 | 3.9 USD, 55 min (`operator_declared_unverified`) | 0 |
| `parser` | 0 | The same time: at most 1 h (`runner_reported_estimate`) | 0.7 | 4 USD, 1 h (`runner_reported_estimate`) | 0.7 | 3.9 USD, 55 min (`operator_declared_unverified`) | 0 |
| `parser` | 0 | The same cost and time: at most 4 USD (`runner_reported_estimate`) and 1 h (`runner_reported_estimate`) | 0.7 | 4 USD, 1 h (`runner_reported_estimate`) | 0.7 | 3.9 USD, 55 min (`operator_declared_unverified`) | 0 |

Without the score at 3.9 USD, the report says that the answer is not known.

It also draws the cost frontier. The label in brackets shows who reported the cost:

```text
score
  0.9 |                                               *| candidate 0 (operator_declared_unverified)
  0.7 |                   *--------------------------- | baseline 0 (runner_reported_estimate)
      +------------------------------------------------+
       0                                              10 USD (operator_declared_unverified)
```

Both runs are on the cost frontier. The frontier always has the highest score of the runs that it
does not leave out, also when the cost there is high.

## Records file

Goppi reads only this format. If it refuses a file, it exits with 3, shows no report, and names the
reason and the next step:

| Failure code | Reason |
| --- | --- |
| `COST_SCORE_FILE_UNREADABLE` | Goppi cannot read the file: it is absent, a link, too large, not complete JSON in UTF-8, or it has no read permission. |
| `COST_SCORE_RECORDS_INVALID` | The file is in another format, or a field does not obey the rules below. `Invalid fields` names a maximum of eight fields. |
| `COST_SCORE_USAGE_INVALID` | The command does not have exactly one absolute path. |

Versions `0.0.x` do not keep compatibility. If a later version changes the format, make the file
again. Do not change only the format name in an old file.

The file is JSON in UTF-8, with a maximum of 8,388,608 bytes. `score.name` is an ID for the score.
`score.direction` is `higher_is_better`. `runs` holds 1 to 10,000 runs. Goppi accepts no unknown
field. An ID has 1 to 128 ASCII letters, digits, `.`, `_`, and `-`. It starts with a letter or a
digit.

Each run has these fields:

| Field | Value |
| --- | --- |
| `source` | `external_submission` or `aa_run`. It sets the label of the cost and the time. |
| `case_id`, `arm`, `repeat_index` | The slot, as in the [external submission format](EXTERNAL_SUBMISSION_FORMAT.md#slot). Each slot has one run. |
| `clock_scope` | An ID for what the time covers, for example `start_to_result`. The report compares times only when these IDs are equal. |
| `completion`, `acceptance` | How the run ended. See the states below. |
| `score` | The final score, which is the score at the end of the run. Use `null` if there is none. |
| `checkpoints` | Optional. The scores during the run. |

Goppi makes a pair from the two runs with the same case and repeat. Set the repeat numbers before
you see the scores, because other numbers can change the result.

The cost and the time depend on the source:

| Source | Field | Value |
| --- | --- | --- |
| `external_submission` | `execution` | The [`execution` object](EXTERNAL_SUBMISSION_FORMAT.md#declared-values) of the submission, without a change. Leave it out if the submission does not have it. |
| `aa_run` | `cost` | `currency` and `amount`, or `"unknown"`. |
| `aa_run` | `elapsed_ms` | The time in milliseconds, or `null` if it is not known. |

An `aa_run` is a run that Goppi's own runner recorded, for example in an A/A experiment. In an A/A
experiment, both arms have the same harness, to show how much the results change by chance.

The time of a submission is `finished_at` minus `started_at`. If one of the two is absent, the run
has no time.

A cost of 0 means that the run was free. For a run with an OpenAI-compatible endpoint, Goppi 0.0.5
and earlier also recorded a cost of 0 when the cost was not known. Write `"unknown"` for the cost of
such a run. If Goppi shows a cost as a lower bound (`at least`), write `"unknown"` too, because the
real cost can be higher.

### States

The states have the same names and the same meaning as in the Eosa input
`statistics_cost_time_input.v1`:

| State | `completion` | `acceptance` |
| --- | --- | --- |
| `reached` | The run finished. | The result was accepted. |
| `censored` | The run did not finish before the last observation. | The result was not accepted before the last observation. |
| `failed_before_endpoint` | The run failed and cannot finish. | The result was refused. |
| `missing` | There is no record of the end. | There is no record of the acceptance. |

If `completion` is not `reached`, `acceptance` must have the same state.

The Eosa input is stricter than this file. It has one currency and one clock scope, and it takes
only repeat 0 of each case and arm. It needs a measurement grade for each run, and a time for each
accepted result. This file has neither. This command does not write an Eosa input.

### Scores during a run

To compare a run at a lower cost or a shorter time, the report needs a score from that moment.
`checkpoints` holds a maximum of 1,000 of these scores, in time order:

| Field | Value |
| --- | --- |
| `elapsed_ms` | The time from the start of the run, in milliseconds. |
| `cost` | All cost of the run up to that time, as `currency` and `amount`, or `"unknown"`. |
| `score` | The score of the work as it was at that time. |

Goppi applies these rules to each run:

- Each checkpoint is later than the one before it, and not later than the end of the run.
- The cost has one currency and never becomes lower.
- A checkpoint at the end of a finished run has the score of that run.

If a run cost more and has no score at the lower cost, the report does not estimate one. It shows
that the difference at the same cost is not known.

The report shows the best recorded score by time only when a finished run of the case has
checkpoints. Below these tables, it names the runs with a score that is in none of them, because the
run has no time or did not finish. For each of these two reasons, it names at most three runs and
gives the number of the others.

## Definitions

| Term | Meaning |
| --- | --- |
| Pair | The baseline run and the candidate run of the same case and repeat. Goppi compares a pair only when both runs finished and have a score. If one of them is not recorded as accepted, the report says so. |
| Same cost, same time | The limit for both runs is the lower cost, or the shorter time, of the pair. At the same cost and time together, both limits apply. The score of a run at a limit is its last recorded score within that limit. It is not its best score. If the next recorded score has no cost, the score at the cost limit is not known, because that next score can also be within the limit. For both limits together, a next score after the time limit does not count. A score without a cost is within the cost limit when a later score is, because the cost never becomes lower. |
| Recorded at | The cost and the time of the run when the score was recorded. Look at the recorded cost and time, because they can be far below the limit. |
| Cost frontier | The finished runs that no other finished run of the same case and currency beats. A run beats another run when its final score is at least as high for the same or a lower cost, and one of the two is better. The cost frontier does not count attempts: an arm with more repeats has more chances, and the cost of a run that is left out is not in it. |
| Best recorded score by time | The same rule with the time in place of the cost, for one clock scope. It also uses the scores during a finished run. |

A cost or a time always has a label for who reported it:

| Label | Meaning |
| --- | --- |
| `operator_declared_unverified` | The submitter declared this value, and nobody verified it. It is not a basis for a verdict. |
| `runner_reported_estimate` | According to the records file, the runner reported this value. It is an estimate, not a provider bill. |

The report keeps these limits:

- A run without a cost shows `no cost` and is not on the cost frontier. The report gives the number
  of these runs. A missing value does not become zero, and a recorded zero stays zero.
- The report does not add, convert, or compare costs in different currencies.
- Runs that did not finish, and runs that finished but were not accepted, have separate counts.
- The report does not combine the scores of different cases, and it computes no interval or test.

## JSON report

With `--json`, `data` holds these fields. `null` means that there is no such value. For example,
there is no recorded cost, or no run has the higher score.

| Field | Value |
| --- | --- |
| `records.file_sha256` | The SHA-256 of the records file. |
| `arms` | For each arm: the number of runs, the number in each state, and the number that the cost frontier leaves out, by reason. |
| `pairs` | How many pairs were compared, how many of them have a run that is not recorded as accepted, and what the run with the higher score used. |
| `cases[].runs` | Each run with its place on the cost frontier and on the frontier of accepted runs. `same_as` names one run with the same cost and score. `covered_by` names one run that beats it. |
| `cases[].cost_frontiers`, `cases[].time_frontiers` | The steps of each frontier, for each currency and each clock scope. Each run in a step has its label and its `acceptance`. |
| `cases[].pairs` | Both scores at the end, at the same cost, at the same time, and at both limits together. `higher_score` names the run with the higher score at the end, and has one code for each of these three limits. The state `no_recorded_score` means that the records do not show the score of a run at the limit. `not_accepted` names each arm whose run is not recorded as accepted. |
| `limitations` | What the report does not establish. |
| `markdown` | The text that `--human` prints. |

`pairs.higher_score` counts the pairs where the `baseline` has the higher score at the end, and
separately the pairs where the `candidate` has it. The human report takes its numbers from these
counts. `cost` and `time` have these codes:

| Code | Meaning |
| --- | --- |
| `more_and_not_higher_at_limit` | The run used more. At the same limit its score was not higher. |
| `less_and_not_higher_at_limit` | The run used less. At the same limit its score was not higher, because the score of the other run was at least as high there and became lower later. |
| `more_and_higher_at_limit` | The run used more. At the same limit its score was also higher. |
| `more_and_no_score_at_limit` | The run used more. The records do not show its score at the same limit. |
| `same_or_less` | The run did not use more, and no other code applies. |
| `not_comparable` | A value is missing, or the currencies or the clock scopes are different. |

`cost_and_time` is for both limits together. "Used more" has no meaning there, so it has its own
codes:

| Code | Meaning |
| --- | --- |
| `higher_at_limits` | Within both limits, the score of the run was also higher. |
| `not_higher_at_limits` | Within both limits, the score of the run was not higher. This can occur when neither limit alone shows it. |
| `no_score_at_limits` | The records do not show both scores within both limits. |
| `not_comparable` | A cost or a time is missing, or the currencies or the clock scopes are different. |

These codes describe the records. They are not verdicts.
