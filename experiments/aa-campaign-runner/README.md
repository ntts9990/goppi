# Campaign runner of the A/A rate study

시범은 2026년 12월 22일에 마쳤어요. 본 측정은 `studies/main`에 고정한 값으로
2026년 12월 28일에 150묶음(3,600세션)을 모두 마쳤어요.

지난 시범과 본 측정을 재현할 때는 실행기 `8c486fc0`과 goppi `094ed766`을 함께 써요.
지금 실행기는 시범 짝 비교에 v2 계획만 쓰고, 과제마다 goppi가 봉인한 순서로 두 쪽을 실행해요.

This folder holds the program that runs the sessions of the study in
[`experiments/aa-rate`](../aa-rate/README.md). It reads the frozen files of the study, does each arm
run as one `goppi baseline` run, records what happened, and writes the result file. It makes no
comparison and no judgement: the outcome of a session is the outcome that goppi gave.

The study speaks of a bundle, an arm run and a run of the runner. The code calls them a batch, a unit
and a shift.

## Start and stop a pilot

One command does the three parts of a pilot: the path check, the pilot table, and the paired cycle.

Freeze the values and push their commit before this command. The path check comes after that, because
it is a part of the frozen study. Section 10 of the
[pre-registration](../aa-rate/PREREGISTRATION.md) has the two steps in the other order, and the public
record of the study names this deviation.

Use one checkout of the runner and one checkout of goppi for this study only. When a file in them
changes, a later start stops with `RUNNER_NOT_COMMITTED` or `PIN_CHANGED`.

Set the six values first, in the checkout of the runner. `RECORDS` is a new directory outside the
checkout, with its full path. `SERVICE` is the name that the runner gets as a service of your user.

```sh
STUDY="experiments/aa-campaign-runner/studies/pilot"
RECORDS="/path/to/the/records"
GOPPI="/path/to/the/goppi/checkout/of/pins.json"
LOCK="/path/to/the/lock/file/of/the/heavy/jobs"
REPOSITORY="owner/repository"
SERVICE="aa-rate-pilot"
```

Start, and continue after a stop:

```sh
systemd-run --user --unit="$SERVICE" --collect --working-directory="$PWD" \
  --setenv=PATH="$PATH" --property=StandardOutput=append:"$RECORDS.out" \
  --property=StandardError=append:"$RECORDS.log" \
  --property=Restart=on-failure --property='RestartPreventExitStatus=2 3' \
  --property=RestartSec=60 --property=StartLimitIntervalSec=28800 \
  --property=StartLimitBurst=3 --property=OOMPolicy=continue \
  --property=KillMode=mixed --property=TimeoutStopSec=7200 \
  node --import tsx experiments/aa-campaign-runner/cli.ts path-check run paired-cycle \
  --study "$STUDY" --records "$RECORDS" --goppi "$GOPPI" \
  --lock "$LOCK" --minimum-free-gb 16 --ci "$REPOSITORY"
```

A closed terminal does not end a service, but a logout of your user does (`loginctl enable-linger`
prevents this). `nohup` does not protect the runner: Node.js sets the signal `SIGHUP` back, so a
closed terminal ends it. While the runner works, `systemctl --user status "$SERVICE"` shows it.
`$RECORDS.log` holds its events. `$RECORDS.out` holds one JSON object for each part that it did, with
the reason of its end.

The exit code of the runner says what comes next. `journalctl --user --unit="$SERVICE"` shows it when
it is not 0.

| Exit code | Meaning | systemd |
| --- | --- | --- |
| 0 | All parts are complete. | Does nothing more. |
| 1 | An error. | Gives the same command again after 60 seconds. |
| 2 | A wrong command line. | Does nothing more. |
| 3 | A part is not complete, or it has a problem. For example, someone asked for a stop, or two arm runs in a row lost a session. | Does nothing more. A person must look at the cause, and can then give the command again. |
| 4 | The machine was not ready, for example because the model did not load. No session is lost. | Gives the same command again after 60 seconds. |

**When the runner dies**, systemd also gives the same command again after 60 seconds. This is so after a
`kill -9` and after a lack of memory that ended the runner. The arm run that was active is lost, and
the pilot table continues with the next one. A path check or a paired cycle that lost its goppi run
does not continue. In 8 hours, systemd starts the runner three times at most: with three lost bundles,
a pilot has fewer than the 8 complete bundles that it needs. In the 60 seconds, another heavy job can
take the lock.

Stop after the current arm run. No later part starts then:

```sh
systemctl --user stop "$SERVICE"
```

Use this command to stop a study at night. It returns when the runner has ended, and this can take
more than an hour. After two hours it ends the runner at once, but no arm run needs so long.

The runner has a command `stop` that also stops after the current arm run:

```sh
node --import tsx experiments/aa-campaign-runner/cli.ts stop --study "$STUDY" --records "$RECORDS"
```

It works while the model loads too, also when that load fails. But it stops nothing while the runner
waits for the lock before its first part, or for its next start after it died. It then says that there
are no records or that no runner is active. And when the runner ends with an error after the request
(exit code 1), systemd starts it again, and the study continues.

The command [`end`](#what-one-start-does) closes a study for good.

The runner also works in a terminal, with the command from `node` on. Nothing starts it again there.
`SIGINT` (Ctrl-C) and `SIGTERM` do the same as `stop`. But a Ctrl-C in the moment in which goppi starts
can end the goppi run, and a second signal ends the runner at once. The current arm run is then lost.

### The first 15 minutes

Look at the log until this command finds a line:

```sh
grep "started 40 sessions" "$RECORDS.log"
```

The line says that the first bundle of the pilot table started. So the path check is complete and
found no problem. When nothing waits, the line comes after about 10 minutes. These are the cases in
which it does not come:

| What you see | What it means |
| --- | --- |
| The service is active, and the last line of the log has `waiting:` after the time. | The runner waits, and only this line says so. It names the cause: another job has the lock, the state of the CI runs cannot be read, a manual CI run is active, the server has another model loaded, or too little memory is available. The runner goes on by itself when the cause is gone. |
| The service is gone after about three minutes. | The command ended three times with the exit code 1 or 4. After 1, the log has the cause. After 4, `$RECORDS.out` has it, in the `detail` of `stop`. Remove the cause, and then give the start command again. |
| The service is gone. In `$RECORDS.out`, `problems` has an entry, or the `stop` of the path check has another `reason` than `completed` and `paused`. | The path check did not pass, and no other part of this study starts. Read [the section on the reserve study](#the-reserve-study-of-the-pilot) now: its 30 minutes began with the first start of this study. |

### The first bundle

The first bundle shows how the night can end. This command prints its time, `unit 1: ended after N ms`:

```sh
grep -A 99 "started 40 sessions" "$RECORDS.log" | grep -m 1 "ended after"
```

| Time of each bundle, when nothing waits | Pilot table | Paired cycle |
| --- | --- | --- |
| At most 1,812 seconds (30 minutes) | 10 bundles, `completed` | Runs. |
| At most 2,038 seconds (34 minutes) | 9 bundles, `time_cap` | Does not start. |
| At most 2,330 seconds (38 minutes) | 8 bundles, `time_cap`. They are enough to select tasks. | Does not start. |
| Longer | Fewer than 8 bundles, `time_cap`. No task can be selected. | Does not start. |

The limits come from the 6 hours of the pilot table and the reserve of one bundle (5,290 seconds). The
seconds between two bundles make them a little smaller. The path check shows a slow model earlier: ten
bundles probably do not fit when one of its two goppi runs needs more than 217 seconds. It has only
four sessions, so this is no more than a warning.

After `time_cap`, the start command does not go on to the paired cycle. You can start it by hand in the
first 6 hours and 18 minutes after the first start of the path check. For this, give the start command
with `paired-cycle` in the place of `path-check run paired-cycle`.

### A stop in the night

A new bundle starts only in the first 4 hours and 31 minutes after the first start of the pilot table.
Later, every stop is the end of the pilot table, also one that
[can continue in general](#what-one-start-does). The start command then says `time_cap`, adds no
record, and has the exit code 3.

The service does not come back after a reboot. Give the start command again when time is left.

### The morning after

Set the six values again, in the checkout of the runner.

1. Do not open `$RECORDS/units`, `$RECORDS/.goppi` or a result file before step 5.
2. Look if the service is active. Wait while it is. When systemd does not find it, the runner has
   ended, and the last lines of the log show what it did.
3. Read `$RECORDS.out` and the `stop` of the three parts in `summary`. After `CLOCK_CHANGED`, go no
   further: report only the times, the number of sessions and the reason.

   ```sh
   systemctl --user status "$SERVICE"
   tail -n 5 "$RECORDS.log"
   node --import tsx experiments/aa-campaign-runner/cli.ts summary \
     --study "$STUDY" --records "$RECORDS"
   ```

4. When the pilot table is `paused` and time is left, give the start command again. When no time is
   left, first write the reason into the public record of the study. Then close the pilot:

   ```sh
   node --import tsx experiments/aa-campaign-runner/cli.ts end \
     --study "$STUDY" --records "$RECORDS" --reason "why the pilot stopped"
   ```

5. Write the result file. The command must print `valid` and the digest of the file. Then write the
   record of the two checks. When the pilot table never started, there is no result file. Write only
   `model-checks`, and go to step 8.
6. Make the report with `analyze.mjs`.
7. Select the tasks with `select-tasks.mjs`. With the exit code 0 it prints 12 tasks. With the exit
   code 3 the rule selected no tasks, and the main measurement does not start.

   ```sh
   node --import tsx experiments/aa-campaign-runner/cli.ts result \
     --study "$STUDY" --records "$RECORDS" --output "$RECORDS.result.json"
   node --import tsx experiments/aa-campaign-runner/cli.ts model-checks \
     --study "$STUDY" --records "$RECORDS" --output "$RECORDS.model-checks.json"
   node experiments/aa-rate/analyze.mjs --preregistration "$STUDY/preregistration.json" \
     --assignment "$STUDY/assignment.json" --result "$RECORDS.result.json" > "$RECORDS.report.json"
   node experiments/aa-rate/select-tasks.mjs --preregistration "$STUDY/preregistration.json" \
     --assignment "$STUDY/assignment.json" --result "$RECORDS.result.json"
   sha256sum "$RECORDS".*
   ```

8. Write into the public record: the reason of the stop, the number of complete bundles, the tasks,
   `main_size`, and the SHA-256 of the files. Do this for a pilot that failed too.
9. You can report the number of complete bundles, the reason of the stop, the selected tasks, the
   session times, and the number of bundles of the main measurement. Do not report a rate of false
   improvements, and do not say that goppi was right or wrong. A pilot has one arm, so it shows
   neither.
10. Delete nothing, and do nothing a second time. When the pilot table started one session or more, do
    not start the reserve study.

**What to keep** until the review of the main measurement is complete: `$RECORDS` with its folder
`units`, all files that begin with `$RECORDS.`, the
[ledger](#mistakes-that-would-give-a-study-more-sessions), the study folder, and the log of the model
server for that night (`journalctl -u ollama`).

**What not to change** from the pilot to the end of the main measurement: the versions of Ollama and
Node.js, the model, the settings of the Ollama service, the goppi checkout with its `dist` and Pi,
`tasks.json` and `grade.mjs`. `pins.json` holds the versions and digests, but only one setting of the
service: the context length. The main measurement must have the pins of the pilot. When one of these
things changes, the study needs a new pilot.

## What one start does

1. It compares the values with the records and with the ledger. When something is wrong, or when
   nothing can start, the command ends here and writes no record.
2. It makes sure that a time server sets the system clock (`timedatectl`), and it keeps the computer
   awake until its end (`systemd-inhibit`, for `sleep` and `idle`). Without one of these, nothing
   starts.
3. It waits for the lock of the heavy jobs, and keeps it until the end of the command. This wait uses
   no time of a study that never started. A study that started before uses its time here. The wait
   ends when no time is left for the next bundle.
4. It does the arm runs, one after the other.

One arm run has these steps:

1. The runner reads the caps. It starts a bundle only when the worst case of the full bundle fits in
   the sessions, turns, time and cost that are left. A cap can be reached exactly.
2. It waits until the machine is ready. It compares the version of the model server and the digest of
   the model with the pins. It looks at the available memory and at the manual CI runs. It also waits
   for a model server that does not answer. It looks at the caps again each 5 seconds, so a wait ends
   when it used up the time for the bundle.
3. It loads the model, copies the goppi project and lets goppi prepare the run. The harness digest
   must be the frozen one. A preparation that failed can be repeated one time.
4. It writes the start record and a line in the ledger, and then starts `goppi baseline execute`.
   From here on, this arm run never starts again.
5. It reads the export of goppi, the process receipts and the requests at the gate, and writes the
   result record. Then it unloads the model.

Each record is a new file that nothing replaces. When the runner stops or dies, the same command
continues with the first arm run that has no start record. An arm run that started and has no result
stays `started_not_finished`, and it counts as its worst case.

Each start records the version of the runner and of goppi, and the result file names every runner
version that ran sessions. A runner with changes that no commit holds starts no `local_model` study.

| The campaign stops | Later start |
| --- | --- |
| A cap has no room for the next bundle. | Starts nothing. |
| Someone asked for a stop. The current arm run ends first. | Continues. |
| Two arm runs in a row lost a session, for example because the model server is down. | Continues. |
| The machine did not get ready, for example because the model did not load (exit code 4). | Continues with the same arm run. |
| An arm run could not be prepared two times. | Continues with the next arm run. A check starts nothing. |
| The runner or goppi failed during an arm run. | Continues with the next arm run. A check starts nothing. |
| A safety rule broke, or a session used more than its limit. | Starts nothing. |
| The system clock changed, or the computer slept. | Starts nothing. |
| Someone ended the campaign with `end`. | Starts nothing. |

A campaign continues only while the time for its next bundle is left.

While a later start can continue, `result` writes no file. So no rate exists before the campaign is
over. When the time ran out while the campaign was stopped, the file has the stop reason `paused`, and
the analysis refuses it. A campaign that will not continue needs the command `end`, and its result
then has the reason `operator_stop`. The outcome of the sessions must not be the cause. `end` closes
every part of a pilot that is not over, also one that never started, so nothing of that study starts
again. It refuses while a runner is active in one of them.

## Time

The time of a study goes from its first start to its last end, by the system clock. Every wait counts,
and so does the time between a stop and the next start. The time that a bundle needs in the worst
case is frozen (`limits.campaign.bundle_reserve_ms`), and it is the sum of the limits of its arm runs.
A bundle starts only when this time is left. So the last end comes before the cap.

When the time runs out while the campaign is stopped, a later start adds no record. It says that no
time is left and has the exit code 3. Then close the campaign with `end`. The last run keeps the
reason `paused`, and only the stop reason of the study becomes `operator_stop`.

**Clock and sleep.** Before and after each arm run and in each wait, the runner compares the system
clock with a timer that only goes forward. When they differ by more than one second, the computer
slept or something set the clock. The runner stops at once with `CLOCK_CHANGED`, and the study is over
without a conclusion:

- `run` starts nothing more.
- `result` and `model-checks` write no file, also after `end`. They end with the exit code 1.
- `summary` still works. It shows the times, the number of sessions that started and the reason, and
  no outcome. This is what the report of the study can use.

**Records of the time.** They are in `<records>/.goppi/aa-campaigns/<study>/shifts/<number>/`:

- `start.json` holds the time of the start and the state of the clock synchronization (`clock_sync`).
  The result file has no field for this state, so a reviewer finds it here, first of all in
  `shifts/0001/start.json`.
- `events.txt` holds the start and the end of each wait with its cause, the start and the end of each
  arm run, and a line in each minute. It gives the cause of each gap between two arm runs.
- `end.json` holds the time of the end and its reason. A runner that died has none. Its run then ends
  one minute after its last line or record, and never after the next start.

**How slow a session can be.** All ten bundles of the pilot run only when the mean session time is at
most about 39.3 seconds: nine bundles with 240 seconds for goppi and 40 sessions, and the reserve of
the last one (5,290 seconds), must fit in 6 hours. Each wait makes this limit smaller. The limit of
the main measurement with 150 bundles is 40.9 seconds
([section 6 of the pre-registration](../aa-rate/PREREGISTRATION.md)).

## The two checks of a pilot

`model_checks` in `pins.json` describes two checks that go with a pilot. Their sessions are not in the
result file.

- The **path check** runs a few tasks of the pilot in two goppi runs, so that a wrong setting costs
  only these sessions. Each session must end by itself or at its limit of output tokens, and it must
  have an outcome from goppi. The answer must have some text and no reasoning text. Its first byte
  must come in a quarter of the time limit. One task or more must get two different answers, because
  the same answers show a fixed seed. One session that breaks a rule is a problem.
- Only the length of the answers has another rule. An answer is long when it is much longer than the
  expected one, or when the limit of output tokens cut it. A wrong setting makes nearly every answer
  long, and the model gives a long answer now and then. So long answers are a problem when more than
  half of the sessions have one: 5 or more of the 8. Fewer of them are in the list `notes`.
- The **paired cycle** is one `goppi cycle` run with 12 pairs. It shows how goppi itself does a
  comparison with this model.

`run` and `paired-cycle` start only when the path check of the same study is complete and has no
problem. A change of the clock is a problem too. The pilot does not need the paired cycle, so the
start command has the pilot table first. A fault in the paired cycle then costs the pilot nothing.

A check needs the result of each of its goppi runs. When the runner died in one of them, the check is
over: it starts nothing more, and each later command says `runner_error` with the exit code 3. After
a path check like that, no other part starts either.

`model-checks` writes the record of both checks. The values of the main measurement hold the digest of
this file, so the file exists only when nothing of it can change: the path check is over, and the
paired cycle is over, closed with `end`, or has no time left. A paired cycle that did not start or
did not end has the reason in `paired_cycle.stop`.

The three parts have one time limit together: `total_duration_ms`, 8 hours for this pilot. It starts
with the first start of any part, and the time between the parts counts. There is no option for it. A
bundle or a check starts only when its reserve ends before this limit. The reserves of the path check
(1,160 seconds) and of the paired cycle (6,120 seconds) and the 6 hours of the pilot table are 80
seconds more than 8 hours together. The common limit holds all the same: a part that has not enough
time left does not start, and it leaves no record. When this limit stops a part, the reason is
`paused` with the limit in the detail. When the 6 hours stop the pilot table, the reason is
`time_cap`.

The three parts must have the same `--records`, because the limit comes from the records of all of
them. The ledger names this directory, and the runner refuses another one.

## The main measurement

A main measurement is one part. It has the `pins.json` of its pilot, with the same bytes. But the path
check, the paired cycle and the 8 hours in this file belong to the pilot: the main measurement starts
without a check before it, and its limits are in `limits.campaign` of its own values. The 48 hours go
by the system clock, from its first start.

`studies/main` holds the frozen values: the 12 tasks that the rule selected from the pilot, and 150
bundles, which are 3,600 sessions. For the session time of the pilot, the size rule plans 8 hours and
19 minutes for them.

Start at the commit that the review approved, and make the result and its report at the same commit.
Do not merge another branch into this checkout before the report exists. The values hold the digest of
`src/measurement`. When a file of that folder changes, each command refuses the study with
`$.judgement.sources`, also when the change has no effect on the judgement. They also hold the digests
of the analysis code in `experiments/aa-rate` and of the pre-registration. A release with another
`src/measurement` calculates a second report from the same result file
([section 12](../aa-rate/PREREGISTRATION.md)).

Set `STUDY="experiments/aa-campaign-runner/studies/main"`, a new `RECORDS`, and
`SERVICE="aa-rate-main"`. Then give the [start command](#start-and-stop-a-pilot) with `run` in the
place of `path-check run paired-cycle`.
When nothing waits, the log has the line `unit 1: started 12 sessions of b0001` after a few minutes.
The exit codes and the stop are the same. A new bundle starts only in the first 47 hours and 6
minutes. `path-check`, `paired-cycle` and `model-checks` refuse a main measurement.

본 측정이 끝나면 두 명령만 써요. 먼저 `result`로 결과 파일을 만들고, 그 파일을 `analyze.mjs`에 넘겨 보고서를 만들어요.
완료된 본 측정의 압축 결과(`studies/main/result.json.gz`)와 사전 등록 규칙 보고서(`studies/main/report.json.gz`)를
저장소에 함께 보관하며, 검증·재현 명령은 [`experiments/aa-rate/README.md`](../aa-rate/README.md#main-measurement-result-2026-12-28)에 있어요.

## The reserve study of the pilot

`studies/pilot-reserve` holds the pilot a second time, for the case that the path check of the first
study ends for a reason that is not in the values. It has the same pilot table and settings. Only
these are different: its name, `total_duration_ms` (7 hours 30 minutes), and the four tasks of its path
check. It needs its own `RECORDS`.

First close the first study with `end`, and write the reason into the public record. Then set
`STUDY="experiments/aa-campaign-runner/studies/pilot-reserve"` and a new `RECORDS`, and give the start
command.

It may start one time, and only after one of these causes in the path check of the first study:

- The runner or the computer died.
- `CLOCK_CHANGED`
- A goppi run could not be prepared two times (`preparation_failed`).
- The model server failed.
- No task got two different answers.

After every other cause it must not start: for example five or more long answers, reasoning text, an
empty answer, or a request that the gate refused. All of these must be true too:

- The pilot table and the paired cycle of the first study started no session.
- The command `end` closed the first study.
- The public record of the study says why the first study stopped. Nobody looked at the answers.
- No value must change to repair the cause.
- The first start of the reserve study is less than 30 minutes after the first start of the first
  study.

A study that never started waits for the lock without an end. If it then starts hours later, the two
studies together need more than 8 hours. So look for its first start record until the file exists:

```sh
ls "$RECORDS/.goppi/aa-campaigns/aa-rate-pilot-reserve-path-check/shifts/0001/start.json"
```

The same file of the first study, with `aa-rate-pilot-path-check` in its path, has the time of the first
start. When 30 minutes are over and the file of the reserve study does not exist, stop the service with
`systemctl --user stop "$SERVICE"`.

The two studies together then stay in the approved limits: 8 and 456 sessions are 464 of 480, and 30
minutes and 7 hours 30 minutes are 8 hours. The runner does not know that the two belong together, so
the person who starts the reserve study checks these conditions.

## What stays after a study

The runner deletes no project of an arm run, also not after a failure. Each arm run has its own copy
of the goppi project in `<records>/units/`. A reviewer can count the goppi runs there:

| Part | Folder in `<records>/units/` | `goppi baseline` runs when all of them started |
| --- | --- | --- |
| Path check | `<study>-path-check/path-check-1-a` and `path-check-2-a` | 2 |
| Pilot table | `<study>/b0001-a` to `<study>/b0010-a` | 10 |
| Paired cycle | `<study>-paired-cycle/paired-cycle` | 0, and one `goppi cycle` run |
| Main measurement | `<study>/b0001-a`, `<study>/b0001-b`, and so on | 300 with 150 bundles, 182 with 91 |

A `goppi baseline` run that started has a file `grant-consumption.json`. This command counts them for
one folder:

```sh
find "$RECORDS/units/<study>" -path "*/baseline-discoveries/*/grant-consumption.json" | wc -l
```

The project of the paired cycle and the folder `<records>/harness/` also hold a baseline run with the
name `harness`. The runner prepared it to read the harness digest, and it never started. So it has no
such file.

## Mistakes that would give a study more sessions

The caps count what the records hold. So the runner notes everything that the caps need in a second
place, the ledger: each start and end of the runner and of an arm run, the end of the study, and the
reasons. The ledger of a `local_model` study is
`.local/state/goppi-aa-campaigns/<study>.txt` in the home directory that the password database has for
the account. `HOME` and `XDG_STATE_HOME` do not change this place. Before each start, `result`,
`model-checks` and `end`, the runner compares the records with the ledger.

| Mistake | What the runner does |
| --- | --- |
| A record is removed or changed, or an old copy replaced the records. | Starts nothing (`CAMPAIGN_RECORD_INVALID`). Only the maintainer of the study can decide what follows. |
| Another `--records`, with the same or with another `HOME`, from a copied study folder or from a second checkout of the runner | Starts nothing, and names the first records directory. |
| Changed values under the same study name | Starts nothing. |
| Two starts at the same time | One of them waits for the lock or starts nothing. No arm run starts two times. |
| The ledger and the records are removed, and the projects of the arm runs are still there. | Starts no arm run, because its project holds sessions. |

The runner cannot see these mistakes, so a person must prevent them:

- the same study on another machine, from another account, or in a container with its own accounts
- ledger, records and projects that are all removed together
- the same measurement under a new study name. The reserve study of the pilot is the only one that may
  do this, under its conditions.
- a runner that died while the computer slept or the clock changed. It has no end record, so the only
  sign is a gap in `events.txt`.

## Sandbox and gate

Goppi and Pi run in a `bubblewrap` sandbox. It has no network and no home directory, and it can write
only in the project and in the export directory of the arm run. The only way out is a socket to the
gate, which runs outside the sandbox. The gate passes a request on without a change, or it refuses
this request and every later one. It refuses:

- another address, method or model
- a tool definition
- a setting that is missing, that has another value, or that the study does not have
- other messages than one system prompt and one question
- a request that names no session of this arm run, or that is larger than 1 MB
- more requests of a session, or more sessions, than the arm run has

An answer with reasoning text breaks a safety rule too, and so does an agent that ended by itself and
made no request. The gate keeps the length and the digest of an answer, and not its text. The project
of the arm run holds the text.

## Files of a study

A study is a directory with three files. The runner starts nothing when they do not agree with each
other, with the installed programs or with `experiments/aa-rate/freeze.mjs`.

| File | Content |
| --- | --- |
| `assignment.json` | The assignment table of the study. |
| `preregistration.json` | The frozen values: caps, tasks, model, settings, harness digest and approval. |
| `pins.json` | What the runner needs in addition. The values hold its digest. |

A main measurement also has a directory `pilot` with the assignment table, the values and the
`result.json` of its pilot, because the frozen values name these files. That `result.json` holds the
outcomes of the pilot, so a `.gitattributes` file keeps it out of the text of a diff. Do not read the
outcomes before the main measurement is complete.

`studies/pilot` also holds two records of checks that came before the first session. The runner does
not read them. `judgement-check.json` compares the judgement of goppi with the tables of the
[pre-registration](../aa-rate/PREREGISTRATION.md) (section 3), and `request-check.json` is the output of
the command `requests` (section 4). The reserve study has the same 40 tasks, settings and harness, so
the two records are valid for it too. `studies/main/request-check.json` is the same record for the 12
tasks of the main measurement. No check used a model.

`studies/main` also holds the completed main measurement result (`result.json.gz`) and its
frozen-rule analysis report (`report.json.gz`), stored as deterministic gzip files (~0.12 MB total).
The runner does not read them; see
[`experiments/aa-rate/README.md`](../aa-rate/README.md#main-measurement-result-2026-12-28) for their
SHA-256 hashes and reproduction commands.

`pins.json` holds the goppi commit and the hash of its `dist` directory, the agent CLI, Node.js, the
model with its digest and server, the settings that each request carries, the settings that only the
server knows, the system prompt, the paths and digests of the task file and of the grader, the digest
of the verifier program, `model_checks`, and `goppi_time_ms`: the time of goppi itself and of one load
of the model. An arm run reserves two times this value, next to the time limit of each session and 10
seconds to end. 20 seconds of it stay free to unload the model. The frozen `bundle_reserve_ms` must
agree with these values, or nothing starts.

| Sessions of the goppi run | Goppi itself, with the preparation | With one load | `goppi_time_ms` |
| --- | --- | --- | --- |
| 4 (path check) | 16 s and 20 s | 49 s | 45 s |
| 12 (main measurement) | 33 s and 38 s | 68 s | 75 s |
| 40 (pilot table) | 109 s | 138 s | 240 s |
| 48 (paired cycle) | 169 s | 198 s | 175 s |

Goppi was measured on 2026-12-22 with a fake model server, at a load average of 17 to 36 on 24 cores.
The loads are from the log of the model server: 24 s to 29 s for the four loads of 2026-12-20, and at
most 52 s for all ten loads. Two times `goppi_time_ms` covers goppi and the longest load.

A study with `execution.evidence` = `local_model` needs an approval in the values. A study with
`fake_provider` never reaches a model: the runner starts a fake model server for it.

## Commands

The runner needs Linux with `systemd`, `bubblewrap`, `flock`, the Node.js of `.nvmrc`, and Ollama for a
`local_model` study. `--ci` also needs `gh`. The runner needs a checkout of the pinned goppi commit
with its own copy of the packages, because goppi stops when another installation changes the files of
Pi:

```sh
pnpm install --frozen-lockfile --package-import-method=copy
pnpm build
```

Each command has the form
`node --import tsx experiments/aa-campaign-runner/cli.ts <command> --study <directory> --records <directory>`.

| Command | What it does |
| --- | --- |
| `path-check`, `run`, `paired-cycle` | Run the path check, the study itself and the paired cycle, or continue them. One command can have more than one of them. The first that is not complete, or that has a problem, ends the command. |
| `stop` | Asks the active runner to stop after its current arm run. No later part starts then. It fails when no runner is active. |
| `end` | Ends a stopped campaign for good, with the two checks of a pilot, also a part that never started. `--reason <text>` says why, and the result file holds this text. |
| `summary` | Prints the times, the stop reason, the number of sessions, what they looked like at the gate for each task, and the time of the model loads. It shows no outcome. A pilot has the same of its two checks. |
| `result` | Writes the result file to `--output`, and checks it with `validate.mjs`. It writes no file while a runner is active or while the study can still start. It also writes none when the system clock changed or the computer slept (`CLOCK_CHANGED`). |
| `model-checks` | Writes the records of the path check and of the paired cycle to one file, `--output`, with the same rules for the two. |
| `harness` | Prints the harness digest that the frozen values need. It starts no session. |
| `requests` | Compares the requests of the two arms of one bundle, with a fake model server. They must be the same except for the identifier in the path of the work directory, and hold no text but one system text and the task. It writes the record to `--output`. |

## Limits

- Goppi ends an arm run after a session that reached its time limit and after a failure of the model
  server. The other sessions of that arm run then do not start, and no other run replaces them.
- Goppi records a cost of 0 for this model. The caps on sessions and time hold the campaign alone.
- The runner loads the model for each arm run, so 300 arm runs need about two hours for the loads.
- The runner keeps the lock of the heavy jobs until the end of the command. No other heavy job can run
  in these hours.
- The result format has only the stop reason `completed` for a campaign in which every arm run
  started. A safety rule that broke in the last arm run is then in the detail of the stop reason.
- The request can carry no `top_k` and no context length. The values of the server apply, and the
  runner compares the context length after each load.
- The runner has no way to do a study with a paid provider, and it refuses one.
- Goppi puts a copy of Node.js into each project. So each arm run needs about 150 MB on the disk, and
  a main measurement with 150 bundles needs about 45 GB.
