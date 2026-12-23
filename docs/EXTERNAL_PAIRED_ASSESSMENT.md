# Assess external answers in pairs

Use this flow when another tool produces final answers or patch text. Goppi does not run that tool.
Goppi runs a local verifier after submission. The verifier receives the submitted text as
`task.assistant_output`. Goppi does not execute a submitted patch.

Keep the plan and its verifier outside the candidate tool's readable workspace. This release
does not check that access boundary. Every CLI report therefore records
`grader_isolation: "prompt_only"` and requires human review. A submitted isolation claim has no
effect. The verifier runs as trusted local CommonJS code. It has the host process's file and
network access. Review its code before you seal the plan.

## Prepare and seal

1. Make a private folder, for example with `mkdir -m 700 my-comparison`, and go into it. Write a plan
   file with schema `goppi.external_paired_plan.v1`. Run `chmod 600 plan.json`. Goppi refuses the file
   with `PATH_INVALID` if the folder does not have mode 0700 or the file does not have mode 0600.
   The plan contains your private cases, so do not commit it to Git.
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
It records `evidence_grade: "external_submission"`. It cannot make a controlled execution claim.
The report records `grader_isolation` for each row and for the assessment. A `prompt_only` result
needs human review.

`paired-grade` works in this order:

1. It reads and authenticates the seal and all submissions. If it refuses here, submissions stay
   open.
2. It stores `submissions-closed.json`. From now on every new `paired-submit` ends with
   `EXTERNAL_PAIRED_GRADING_STARTED` and stores nothing.
3. It stores a signed closing record in each empty slot. A submission that was already running at
   step 2 either gets its slot first and is graded, or it is refused.
4. It stores `grading-started.json`. This signed record holds the plan digest and the SHA-256 of
   every slot. Only then does the first verifier start.

A submission that ends as submitted is graded.

- If a grading stops before the report, run `paired-grade` again. It continues with the same
  submissions.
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

The comparison includes the accepted submissions of all repeats. Eosa uses only the first repeat for
its paired evidence. To find the slots with a different value, read `tool` in the `rows` of the report.
The comparison does not include missing slots and format errors.

The report has no `tool_comparison` if no submission declares a tool, for example if all submissions
use the v1 format.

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

The eosa binary input includes the evidence grade in metadata. The common statistics input
has no evidence-grade field. Keep it with Goppi's signed report. Eosa's direct input mode does
not authenticate Goppi's local seal or report. Run `paired-show` before you use the eosa result.
Neither eosa command approves a merge.
