# Assess external answers in pairs

Use this flow when another tool produces final answers, patch text, or a repository. Goppi does not
run that tool. Goppi runs a local verifier after submission. The verifier receives the submitted
text as `task.assistant_output`. Goppi does not execute a submitted patch. Goppi builds and runs a
submitted repository only in Docker containers.
[Assess a repository head](#assess-a-repository-head) describes that case kind.

Keep the plan and its verifier outside the candidate tool's readable workspace. Goppi does not
check that access boundary. Every CLI report therefore records `grader_isolation: "prompt_only"`
for the assessment and requires human review. A submitted isolation claim has no effect. The
verifier runs as trusted local CommonJS code. It has the host process's file and network access.
Review its code before you seal the plan.

## Prepare and seal

1. Make a private folder, for example with `mkdir -m 700 my-comparison`, and go into it. Write a plan
   file with schema `goppi.external_paired_plan.v1`. Use `goppi.external_paired_plan.v2` if the plan
   has a `repo_head` case. Run `chmod 600 plan.json`. Goppi refuses the file with `PATH_INVALID` if
   the folder does not have mode 0700 or the file does not have mode 0600. The plan contains your
   private cases, so do not commit it to Git.
2. Set `id`, `baseline_commit`, `candidate_commit`, and `repeats`. Use full 40-character Git SHAs.
   Set `repeats` to 2 or more. The maximum is 40.
3. Add 2 to 40 cases. Give each case a unique `case_id`. The number of cases multiplied by `repeats`
   must not be more than 80. Outside these limits, Goppi refuses the plan with
   `LOCAL_COMMAND_INPUT_INVALID` and does not name the field.
4. Set each case's `instruction`, `private_material`, `verifier_source`, `control_pass`, and
   `control_fail`. The verifier uses the assessment request and response protocol.
   [This page](OPERATOR_ANSWER_ASSESSMENT.md#verifier-protocol) has an example verifier. The script
   `make-synthetic-project.mjs` in the
   [examples folder](https://github.com/ntts9990/goppi/tree/main/examples/external-submission) makes
   a complete plan.
5. Seal the plan before you run the candidate tool:

```sh
goppi assessment paired-seal --spec plan.json --human
```

The seal captures the cases, verifier source, repeats, and commits in one private authenticated
record. Goppi refuses a changed plan with the same ID. Keep the local integrity key with the
project. The seal does not prove that the candidate could not read the private files.

## Submit and grade

1. Run each baseline and candidate with your own tool.
2. Write one JSON file for each planned slot. Include only the artifact kind and text:

```json
{"schema":"goppi.external_paired_submission.v1","artifact_kind":"final_answer","answer":"example"}
```

This is the v1 format. Use the [v2 format](EXTERNAL_SUBMISSION_FORMAT.md) to also name the slot,
your tool, its version, its model, and the time and cost of the run. The
[Codex CLI and Claude Code CLI examples](https://github.com/ntts9990/goppi/tree/main/examples/external-submission)
make v2 files.

Use `"artifact_kind":"patch"` for patch text. Do not put a score, verdict, or isolation claim
in the submission. Goppi rejects extra fields. It records a format error for that slot.
Keep each submission JSON file at or below 1 MiB. Goppi can grade a valid file at this limit.

3. Run `chmod 600` on each file, then submit it. Repeat indexes start at zero:

```sh
goppi assessment paired-submit --assessment pair-a --case one --arm candidate --repeat 0 --input candidate-one.json --human
```

The submission result has no verdict. You can leave a slot empty. Goppi counts it as missing.

4. Submit every planned answer before you grade. When `paired-grade` starts, it closes the
   submissions and makes every empty slot final as missing. Once closed, they stay closed, also if
   the grading stops. If you want to use `eosa statistics-paired`, make its policy now, before you see
   the results. See [Compare with eosa](#compare-with-eosa).
5. Grade the sealed plan:

```sh
goppi assessment paired-grade --assessment pair-a --json
```

The private report shows `observed`, `missing`, `format_error`, and `grader_failure` separately.
The report of a plan with a `repo_head` case also shows `build_failure` and
`infrastructure_failure`. It records `evidence_grade: "external_submission"`. It cannot make a
controlled execution claim. The report records `grader_isolation` for each row and for the
assessment. A `prompt_only` result needs human review.

`paired-grade` works in this order:

1. It reads and authenticates the seal and all submissions. If a `repo_head` slot is submitted, it
   also examines Git, Docker, and each sealed image. If it refuses here, submissions stay open.
2. It stores `submissions-closed.json`. From now on every new `paired-submit` ends with
   `EXTERNAL_PAIRED_GRADING_STARTED` and stores nothing.
3. It stores a signed closing record in each empty slot. A submission that was already running at
   step 2 either gets its slot first and is graded, or it is refused.
4. It stores `grading-started.json`. This signed record holds the plan digest and the SHA-256 of
   every slot. Only then does the first verifier start.

A submission that ends as submitted is graded.

- If a grading stops before the report, run `paired-grade` again. It continues with the same
  submissions.
- If you stop `paired-grade` with Ctrl-C or SIGTERM, it completes the verifier that runs, removes
  its containers, and ends with `EXTERNAL_PAIRED_GRADING_STOPPED`. It writes no report.
- If the seal, the record or a submission changed since the record was written, `paired-grade`
  refuses with `EXTERNAL_PAIRED_CHANGED_DURING_GRADING`. It names the changed slots and writes no
  report. Restore the original files with mode 0600, or seal the plan under a new ID.
- If two gradings run at the same time, the first stored report stays. The other command returns
  that report or refuses with `EXTERNAL_PAIRED_OTHER_GRADING`.

These records do not protect against someone who can change the project files. Code that can read
the local integrity key can forge them. Without the key, someone can delete
`submissions-closed.json`, `grading-started.json` and a closing record after a grading stopped.
That slot is then open again, and Goppi does not notice.

Run `goppi assessment paired-show --assessment pair-a --json` to read the authenticated report.
This command checks both retained eosa input files against the signed report. It refuses a
missing or changed file. It also refuses a file placed at the other input path.

To read the result on the screen, use `--human`. For each version, the screen shows how many results
of all runs passed and failed. It shows separately how many are missing, had a format error, or got no
value from the grader. These three are counted neither as passed nor as failed. The next line pairs
the first run of each case (repeat 0) and shows how many pairs went from pass to fail and from fail to
pass. Later runs are only in the counts for each version. If a version has no pass or fail for a first
run, the pair is "not compared", and one more line shows what the other version got. Goppi does not
judge external answers: the screen has no verdict, and the exit code is 0 for every graded result. For
each case, read `rows` in the `--json` output.

## Assess a repository head

A `repo_head` case takes the HEAD of a repository as the submission. One agent or many agents can
make the repository. Goppi builds the repository and runs it. A sealed verifier judges what the
programs printed.

### What runs where

| Part | Where it runs | What it can read |
| --- | --- | --- |
| The submitted build script and the built programs | Docker containers that Goppi makes. Each program gets a new container. | The submitted files. A program of an exercise also gets the arguments and the stdin of that exercise. |
| The sealed verifier | Your computer, as trusted code | `private_material` and one observation of the exercises |
| Git | Your computer | The bundle, as data. Git runs no hook, no filter, and no configuration from the bundle. |

Submitted code never runs outside a container. A container has no network, no directory of your
computer, and no capability. Its root file system is read-only. It runs as user 61000. It has
limits for time, memory, CPU, processes, and output. Goppi examines each container before it
starts the container. If Docker made a container with another setting, Goppi removes it and runs
nothing in it.

The verifier, `private_material`, the plan, the submissions, and the report never go into a
container. A submitted program cannot read them, and it cannot change the verdict or the report.

The hidden test of a case has two parts: the sealed exercises and the sealed verifier. An exercise
is a program with arguments and a stdin. Goppi runs each exercise in a new container. The built
files are read-only there. The verifier gets one text with the exit code or the signal, the
stdout, and the stderr of each exercise. A program gets the arguments and the stdin of the exercise
that runs it. Thus put the expected results in `private_material`, not in the exercises.

### What you need

- Docker. Goppi uses the `docker` command on your PATH, or the path in `GOPPI_DOCKER_EXECUTABLE`.
- Git 2.45 or later at `/usr/bin/git`, `/usr/local/bin/git`, or `/opt/homebrew/bin/git`.
- A local image for each case. Goppi never pulls an image. The image must be a Linux image with
  Node.js at `/usr/local/bin/node`, because Goppi starts each program through that Node.js. The
  image must declare no volume. Name the image by its repository digest:

  ```sh
  docker pull node:26-slim
  docker image inspect --format '{{index .RepoDigests 0}}' node:26-slim
  ```

Only a submitted `repo_head` slot needs Docker. A plan without a `repo_head` case works as before.

### Write the plan

Use schema `goppi.external_paired_plan.v2`. A v2 plan accepts each case of a v1 plan and also
`repo_head` cases. Goppi seals a v2 plan that has no `repo_head` case as the v1 plan, with the same
digest. A `repo_head` case has these fields:

| Field | Value |
| --- | --- |
| `case_id`, `instruction`, `private_material`, `verifier_source` | The same as in each other case. |
| `grader` | `"repo_head"`. |
| `image` | The local image, by repository digest. |
| `exercises` | 1 to 16 exercises. Each exercise has an `id`, an `argv`, and a `stdin`. |
| `limits` | Optional limits. See the table below. |
| `control_submission` | A small repository that passes the hidden test: a `build_script` and `files`. |
| `control_fail_observation` | An observation that the verifier must fail. |

`argv` is the program and its arguments. Goppi starts the program in the directory of the built
files. A program name without a slash is found on the PATH of the image. `stdin` can have a maximum
of 16,384 bytes. Each file of `control_submission` has a `path`, a `text`, and an optional
`executable` value.

```json
{
  "case_id": "sum",
  "grader": "repo_head",
  "instruction": "Make out/answer. It reads two integers from stdin and prints their sum.",
  "private_material": "[\"5\\n\",\"-3\\n\"]",
  "verifier_source": "<CommonJS source>",
  "image": "node@sha256:<digest>",
  "exercises": [
    { "id": "small", "argv": ["./out/answer"], "stdin": "2 3\n" },
    { "id": "negative", "argv": ["./out/answer"], "stdin": "-4 1\n" }
  ],
  "limits": { "build_timeout_ms": 120000, "exercise_timeout_ms": 30000 },
  "control_submission": {
    "build_script": "build.sh",
    "files": [
      {
        "path": "build.sh",
        "text": "#!/bin/sh\nset -eu\nmkdir out\ncp src/answer.sh out/answer\nchmod 755 out/answer\n",
        "executable": true
      },
      { "path": "src/answer.sh", "text": "#!/bin/sh\nread a b\necho $((a + b))\n" }
    ]
  },
  "control_fail_observation": "<an observation with incorrect output>"
}
```

The [synthetic example](https://github.com/ntts9990/goppi/tree/main/examples/external-repo-head)
makes a complete plan with this case, and four repositories to submit.

The verifier gets the observation as `task.assistant_output`. The observation is one line of JSON.
The exercises are in the order of the plan. `stdout_base64` and `stderr_base64` hold the bytes that
the program wrote:

```json
{"exercises":[{"exit_code":0,"id":"small","signal":null,"stderr_base64":"","stdout_base64":"NQo="}],"schema":"goppi.repo_head_observation.v1"}
```

If a signal ended the program, `exit_code` is `null` and `signal` is the name of the signal, for
example `SIGSEGV`. The name is `unknown` for a signal that has no name. If the program ended
itself, `signal` is `null`. Thus a crash does not pass an exercise that expects the exit code 139.
SIGKILL is different: the verifier gets no observation. The value is 0, and the reason is
`exercise_killed` or `exercise_memory_limit`.

Each limit applies to one container:

| Field | Default | Permitted values |
| --- | --- | --- |
| `build_timeout_ms` | 600,000 | 1,000 to 3,600,000 |
| `exercise_timeout_ms` | 60,000 | 1,000 to 600,000 |
| `memory_bytes` | 1,073,741,824 | 67,108,864 to 8,589,934,592 |
| `cpu_count` | 2 | 1 to 64 |
| `pids` | 256 | 16 to 4,096 |
| `tmpfs_bytes` | 67,108,864 | 1,048,576 to 1,073,741,824 |
| `build_output_bytes` | 1,048,576 | 1,024 to 16,777,216 |
| `exercise_output_bytes` | 16,384 | 1 to 524,288 |

A time limit starts when Docker reports that the container started. The time that Docker uses to
start a container does not count. That start has its own limit of 60 seconds. If it is not
sufficient, the reason is `container_start_failed` and the cause is `environment`.

An output limit is for stdout and stderr together. `tmpfs_bytes` is the size of `/tmp`. A program
can also write to `/dev/shm`, which Docker makes. The two directories are new and empty in each
container, so no file in them goes to a later program. The output limits of all exercises of a case
can be a maximum of 524,288 bytes together. After the build, the files can have a maximum of 128 MiB
and 10,000 entries.

### The control submission

Goppi builds and runs `control_submission` immediately before each submission, in the same image
and with the same limits. The verifier must pass the observation of the control, and it must fail
`control_fail_observation`. Only then does Goppi build the submission.

- If the control does not build or run, the row is an `infrastructure_failure`. If the verifier
  gives an incorrect verdict for a control, the row is a `grader_failure`. In the two conditions,
  Goppi does not start the submission, and the cause is `environment`.
- The files of the control obey the rules for a
  [submitted repository](EXTERNAL_SUBMISSION_FORMAT.md#submit-the-bundle). If they do not,
  `paired-seal` refuses the plan with `EXTERNAL_PAIRED_CONTROL_SUBMISSION_INVALID`.
- Make the control use the build tools that you expect a submission to use. If a submission needs
  a compiler that the control does not use, the control cannot show that the image has it.
- A build has no network. Put each dependency in the image or in the repository.

### Submit and grade

[The `repo_head` artifact](EXTERNAL_SUBMISSION_FORMAT.md#repo_head) shows how to make the bundle
and the submission file. Submit them together:

```sh
goppi assessment paired-submit --assessment pair-a --case sum --arm candidate --repeat 0 --input candidate-0.json --bundle candidate-0.bundle --human
```

`paired-submit` runs nothing from the repository. `paired-grade` examines the computer before it
closes the submissions. Each of these refusals grades nothing:

| Failure code | Cause |
| --- | --- |
| `EXTERNAL_PAIRED_GIT_UNAVAILABLE` | Goppi found no Git 2.45 or later at the three paths. |
| `EXTERNAL_PAIRED_DOCKER_UNAVAILABLE` | Goppi found no Docker command, or Docker did not answer. |
| `EXTERNAL_PAIRED_IMAGE_UNAVAILABLE` | Docker does not have the sealed image with that repository digest, or it is not a Linux image. |

For each submitted `repo_head` slot, `paired-grade` then does these steps:

1. It reads the bundle from the record of the slot. It uses the bundle only if the record still
   has the hash that `grading-started.json` holds.
2. It builds the control and runs each exercise on it. The verifier judges the two control
   observations.
3. It writes the submitted files to a new volume, not to a directory of your computer. It runs
   `build_script` in a container. The build can write to the volume. It gets no arguments and an
   empty stdin.
4. It runs each exercise in a new container.
5. The verifier judges the observation of the exercises.
6. It removes each container and the volume.

### Read the result

A row of a `repo_head` case has one of these statuses:

| Status | Value | Cause |
| --- | --- | --- |
| `observed` | 0 or 1 | The verifier judged the submission. The value is also 0 if the build ended with exit code 0 and then a program of an exercise did not start, or a limit stopped it. |
| `build_failure` | none | The build script did not end with exit code 0 in its limits, or the files after the build are above the limit. |
| `infrastructure_failure` | none | Docker or your computer failed, or the control did not build and run. |
| `grader_failure` | none | The verifier failed, or it gave an incorrect verdict for a control. |
| `format_error` | none | Goppi refused the file or the files of the commit at submission. |
| `missing` | none | The slot is empty. |

A build failure is not a failed verdict, and an infrastructure failure is neither of the two. The
row object `repo_head` gives the detail:

- `cause` is `submission` if the submitted repository caused the result, and the control passed
  immediately before. It is `environment` for each other failure. It is `null` if the verifier
  judged the submission.
- `reason` is a short code. The table below gives the codes of each status.
- `control` and `submission` hold the build time and the exercise times in milliseconds, as Docker
  reported them. Goppi makes no verdict from a time. `cleanup` is `unresolved` if Docker did not
  confirm that a container or the volume is gone.

| Status | `reason` |
| --- | --- |
| `observed` | `judged`. If a program of an exercise did not start, the value is 0 and the reason is `program_not_started`. If a limit stopped it, the value is 0 and the reason is `exercise_time_limit`, `exercise_memory_limit`, `exercise_output_limit`, or `exercise_killed`. |
| `build_failure` | `build_failed`, `build_time_limit`, `build_memory_limit`, `build_output_limit`, `build_killed`, `build_script_not_started`, or `workspace_limit_exceeded`. |
| `infrastructure_failure` | `control_failed`, `bundle_read_failed`, `workspace_unavailable`, `workspace_measure_failed`, `container_create_failed`, `container_mismatch`, `container_start_failed`, `docker_transport_failed`, `end_unconfirmed`, or `cleanup_unresolved`. |
| `grader_failure` | `verifier_failed`, `control_not_passed`, or `control_fail_observation_not_failed`. |
| `format_error` | `submission_format_invalid`, or a reason from the [table of refused files](EXTERNAL_SUBMISSION_FORMAT.md#submit-the-bundle). |

A time limit has its own codes: `build_time_limit` for the build, and `exercise_time_limit` for a
program of an exercise. A row with the status `missing` has no `repo_head` object.

On the screen, a build failure and an infrastructure failure of a version are in its line as "no pass or
fail, status build_failure" and "no pass or fail, status infrastructure_failure". A value 0 without a
verdict, for example because of a time limit, is in "failed". A later line gives the number of these
values for each version: "Failed without a verdict of your grader, because a program did not start or
a limit stopped it: baseline 0, candidate 3."

The report has `counts_by_arm`. It shows each status for the baseline and for the candidate, so
you can see which side has the build failures.

A row has `grader_isolation: "unreadable"` only if Docker started its submitted code, or did not
show that the start failed, and only in containers that Goppi examined. Each other row has the
sealed value. The assessment keeps
`grader_isolation: "prompt_only"` and `human_review: "required"`, because Goppi does not see what
the tool could read before you submitted its repository.

### Limits of this release

- Git on your computer reads the pack of a submitted bundle. Goppi limits the time and the size of
  one allocation of that Git process. It does not put Git in a container.
- A build failure has no value in this release. A build that the time limit stopped is also a build
  failure. If the first repeat of a case has a build failure, the common statistics give
  `not_measured` for the assessment, with the reason `primary_unavailable`. A submission can thus
  make its build fail and prevent a measurement.
- The planned conclusion rule counts a build failure and a time limit as a failure of that side,
  and it is the same rule for the baseline and the candidate. This release does not apply that
  rule to the two eosa input files. The report keeps the status, the cause, and the reason of each
  row for that rule. Until then, look at `counts_by_arm` before you compare the sides.
- Goppi starts each program through a small program of its own in the container. That program
  reports a program that did not start, and a program that a signal ended. A submitted program can
  print the same report. If it reports a signal, it only gets a result that a signal also gives.
  If it reports that it did not start, the value is 0. Thus a program cannot read an exercise and
  then get a row without a value from such a report.
- `program_not_started` usually shows that the build did not make the program, or that the program
  needs an interpreter that the image does not have. But Goppi cannot see why a start failed. If
  your computer has no free process or no free memory at that moment, the start also fails, and the
  value is also 0. The control started its programs immediately before, so this is not usual. If you
  see this reason and the build makes the program, examine your computer.
- If the verifier ends with an error, the row is a `grader_failure` without a value, and the cause
  is `environment`. Goppi cannot decide if the verifier or the observation caused the error. Thus a
  submission can prevent a value if its output causes an error in the verifier. Write a verifier
  that gives `false` for each output that it cannot read, as the synthetic example does.
- `paired-submit` refuses a bundle that Git cannot read in 10 seconds. `paired-grade` reads the
  bundle again, and Git then has 30 seconds for each large step. A bundle that is slow to read can
  still get the reason `bundle_read_failed` if the computer is much slower at that time.
- A background process of a program can count in `pids` after it ended, until the program ends. If
  a build starts hundreds of background processes, increase `pids`.
- Keep `memory_bytes` below the free memory of your computer. If the computer has no free memory,
  its kernel can stop Docker or `goppi` and not the program. The cause is then `environment`.
- If the `goppi` process is killed, it cannot remove its containers. Their names start with
  `goppi-isolated-`. Remove them with Docker.
- The record of each `repo_head` slot holds its bundle. A slot can use about 45 MiB of disk space.

## Compare the declared tools

If the baseline and the candidate used different tools or models, that difference can also change
the results. The report field `tool_comparison` compares the tool name, the tool version, and the
model that you wrote in the [v2 submissions](EXTERNAL_SUBMISSION_FORMAT.md#declared-values). The
`--human` output shows the same comparison. Goppi did not check these values.

The comparison only gives information. Goppi does not refuse a submission because of it. It does not
change a verdict, a count, the exit code, or an eosa input file.

Each of `name`, `version`, and `model` has one `status`:

| `status` | Meaning |
| --- | --- |
| `same` | All accepted submissions of both arms declare the same value. |
| `different` | Each arm declares one value, and the two values are different. |
| `mixed` | One arm, or each arm, declares more than one value. |
| `not_comparable` | Only one arm declares a value. Or the arms declare one equal value, but some submissions do not declare it. |
| `unknown` | No accepted submission declares a value. |

If `mixed` and a different status both apply, Goppi shows `mixed`. For each arm, the field also has the
declared values, the number of submissions for each value, and the number of submissions with no
value (`not_declared`). A value that is not declared is unknown. It is not equal to another value.

Goppi compares the exact text. `Model-A` and `model-a` are different. The output shows both names, and
you decide if they are the same model. `same` tells you only that the declared names are the same.

The comparison includes the accepted submissions of all repeats. A submission that ended as
`grader_failure`, `build_failure`, or `infrastructure_failure` is also an accepted submission. Eosa
uses only the first repeat for its paired evidence. To find the slots with a different value, read
`tool` in the `rows` of the report. The comparison does not include missing slots and format errors.

The report has no `tool_comparison` if no accepted submission declares a tool, for example if all
submissions use the v1 format.

## Compare with eosa

The report names two private files. Use `pair_binary_input_path` with `eosa pair-binary`.
Use `common_input_path` with `eosa statistics-paired`. Give each command its own reviewed policy.
`eosa statistics-paired --make-policy --input /absolute/path/placeholder-input.json --seed-hex YOUR_64_HEX_DIGITS --json`
prints a common policy. Make it before `paired-grade`, for the number of cases in your plan. The file
at `common_input_path` contains the results, so do not wait for it.
[These steps](PAIRED_EXPORT.md#optional-paired-statistics) show the placeholder file and the options.
Eosa computes paired evidence from the primary repeat, index zero. It reports the other planned
repeats as excluded slots. The extra repeats stay in Goppi's report for inspection.

```sh
eosa pair-binary --input /absolute/path/pair-binary-input.json --policy /absolute/path/paired-policy.json --json
eosa statistics-paired --input /absolute/path/common-input.json --policy /absolute/path/common-policy.json --json
```

New reports write `goppi_eosa.paired_binary_common_input.v2` with `source: "external"` and
`one_means: "pass"`. The plan does not establish session order or an independent run identity
for each slot, so `mixed_order_kept` and each slot's `run` are `null`. Goppi still reads reports
with v1 inputs. Grading an external run records evidence and gives no comparison conclusion.

In the common input, a primary `build_failure` has status `endpoint_failure` and reason
`agent_build`. A `format_error` has the same status and reason `agent_answer`.
An `infrastructure_failure` is missing with reason `infra`. The separate binary file keeps
build and infrastructure failures as missing with their original `source_reason`.
The report preserves the more detailed reason for each row. See
[Limits of this release](#limits-of-this-release).

The eosa binary input includes the evidence grade in metadata. The common statistics input
has no evidence-grade field. Keep it with Goppi's signed report. Eosa's direct input mode does
not authenticate Goppi's local seal or report. Run `paired-show` before you use the eosa result.
Neither eosa command approves a merge.
