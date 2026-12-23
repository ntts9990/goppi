# External submission format

An external submission holds one result that your own tool made for one planned slot. Goppi does
not run that tool. `goppi assessment paired-submit` reads the file.

The format ID is `goppi.external_paired_submission.v2`. This format is a draft. A later release can
change it. The change log records each change.

The JSON Schema is
[`external_paired_submission.v2.schema.json`](../resources/external-paired-submission/external_paired_submission.v2.schema.json).
The npm package includes this file.

## Example

```json
{
  "schema": "goppi.external_paired_submission.v2",
  "case_id": "count-orders",
  "arm": "candidate",
  "repeat_index": 0,
  "artifact": { "kind": "final_answer", "text": "RESULT: 7" },
  "tool": {
    "provenance": "operator_declared_unverified",
    "name": "codex-cli",
    "version": "1.2.3",
    "model": "example/model-1"
  },
  "execution": {
    "provenance": "operator_declared_unverified",
    "agent_count": 1,
    "agent_hours": 0.05,
    "cost": { "currency": "USD", "amount": 0.12 },
    "started_at": "2026-12-01T00:00:00Z",
    "finished_at": "2026-12-01T00:03:00Z"
  }
}
```

## Slot

| Field | Value |
| --- | --- |
| `case_id` | The case ID in the sealed plan. |
| `arm` | `baseline` or `candidate`. |
| `repeat_index` | The repeat number. The first repeat is zero. |

These fields must agree with `--case`, `--arm`, and `--repeat`. If they differ, Goppi refuses the
file with `EXTERNAL_PAIRED_SUBMISSION_SLOT_MISMATCH`. Goppi records nothing, and the slot stays open.

## Artifact

| `kind` | Other fields | Use |
| --- | --- | --- |
| `final_answer` | `text` | The last message of the agent. |
| `patch` | `text` | The changes as patch text. Goppi does not apply the patch. |
| `repo_head` | `commit`, `bundle_digest`, `build_script` | The HEAD of a repository, for one agent or many. |

The sealed verifier gets `text` and nothing else from the submission. The text can be empty.

### `repo_head`

| Field | Value |
| --- | --- |
| `commit` | The full 40-character SHA of the repository HEAD. |
| `bundle_digest` | `sha256:` and the SHA-256 of the bundle file, as 64 lowercase hexadecimal characters. |
| `build_script` | The path of the build script in the tree of `commit`. |

`build_script` is a relative path with forward slashes and a maximum of 512 characters. It can
contain ASCII letters, digits, `.`, `_`, and `-`. It cannot start with `-`. It cannot contain an
empty segment, or a `.` or `..` segment.

To get the values, run these commands in the repository:

```sh
git rev-parse HEAD
git bundle create ../result.bundle HEAD
shasum -a 256 ../result.bundle
```

If `shasum` is not on your system, use `sha256sum ../result.bundle`.

`bundle_digest` identifies the bundle file that you give. It does not identify the commit. Git can
write a different file for the same commit, for example with another compression setting. Thus keep
the file, and calculate the digest from that file.

This release defines the format only. It does not build a repository or run a test on it. Thus
`paired-submit` refuses a valid `repo_head` file with `EXTERNAL_PAIRED_REPO_HEAD_NOT_GRADED`. Goppi
records nothing, and the slot stays open. A
[synthetic example](https://github.com/ntts9990/goppi/blob/main/examples/external-submission/repo-head.submission.json)
shows a complete file.

## Declared values

You write the values in `tool` and `execution`. Goppi does not check them. Each object must contain
`"provenance": "operator_declared_unverified"`. Goppi keeps the values in its private report. It
does not use them for a verdict. It does not put them in an eosa input file.

`tool` is necessary:

| Field | Value |
| --- | --- |
| `name` | The name of the tool. This field is necessary. |
| `version` | The version of the tool. This field is necessary. |
| `model` | The name of the model that the tool used. This field is optional. |

Each value is printable ASCII text of 1 to 128 characters, with no space at the start or the end.
Characters such as `/`, `:`, `@`, `.`, `[`, and `]` are permitted.

For `model`:

- If the tool tells you which model it used, write that name. Do not change its spelling.
- If the tool does not tell you, write the name that you gave to the tool. Use the same method for
  the baseline and the candidate. An alias or a router name, for example `openrouter/auto`, does not
  show which model answered.
- If the tool used more than one model, write the main model. The report does not show the others.
- If you do not know the model, leave the field out. The model is then unknown. Do not write a word
  such as `unknown`. Goppi compares each value as a name. If both arms declare `unknown`, the report
  shows `same`.

Before you submit, make sure that the name obeys the rule for the characters and the length. If it
does not, leave the field out. An empty name, `null`, or a name that is too long is a format error,
and you cannot submit that slot again. Goppi has no list of model names.
[The report compares these values](EXTERNAL_PAIRED_ASSESSMENT.md#compare-the-declared-tools).

`execution` is optional. Each field in it is also optional:

| Field | Value |
| --- | --- |
| `agent_count` | The number of agents that worked on the slot. The minimum is 1. |
| `agent_hours` | The sum of the working time of all agents, in hours. |
| `cost` | `currency` has three capital letters from A to Z. Use an ISO 4217 code, for example `USD`. Goppi does not compare it with the ISO 4217 list. `amount` is a number of zero or more. |
| `started_at`, `finished_at` | UTC times in RFC 3339 format. Each time must end with `Z`. |

If you do not know a value, leave the field out. An amount of zero declares that the cost was zero.
The report field `cost_declarations` counts the submitted slots with a cost and with no cost. A slot
with a format error counts as a slot with no cost.

## Refused content

The format has no field for a verdict, a score, or grader isolation. Goppi accepts no unknown field
at any level.

If the content of a file does not agree with the format, Goppi refuses the file and records a format
error for that slot. You cannot submit that slot again. Thus compare the file with the JSON Schema
before you submit it.

Goppi refuses a file that is larger than 1,048,576 bytes (`ARTIFACT_TOO_LARGE`) or has bytes that are
not valid UTF-8 (`PATH_INVALID`). It also refuses a file that does not have mode 0600, or whose folder
does not have mode 0700 (`PATH_INVALID`). It then records nothing, and the slot stays open.

Some rules are not in the JSON Schema. Goppi also applies these rules:

- The file must be JSON text in UTF-8 without a byte order mark. `NaN` and `Infinity` are not JSON.
  In Python, use `json.dumps(value, allow_nan=False)`.
- The text must be well-formed Unicode.
- `finished_at` must not be before `started_at`. Goppi compares the two times in milliseconds.

The JSON Schema is for validators that have lookahead in regular expressions, for example in
JavaScript and Python. The `regexp` package of Go does not have it.

Goppi also reads the earlier format `goppi.external_paired_submission.v1`. That format holds an
answer or a patch only. Its report rows have no declared tool, model, time, or cost.

## If Goppi refuses a file

The output has a code in `failure_code` and tells you what to do in `remediation`. For the codes in
this table, it also shows the names of incorrect fields or options in `invalid_fields`, if Goppi can
name them. It shows a maximum of eight names. It does not show a value or an unknown field name from
your file.

| `failure_code` | Slot | What you can do |
| --- | --- | --- |
| `EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID` | Used | The report counts a format error. To use the result, correct the file, seal the plan with a new ID, and submit all answers there. |
| `IMMUTABLE_CONFLICT` | Used | The slot already has a different submission or a format error. Goppi keeps the first record. To use the new file, seal the plan with a new ID. |
| `EXTERNAL_PAIRED_SUBMISSION_SLOT_MISMATCH` | No change | Correct the options or the file. Then submit again. |
| `EXTERNAL_PAIRED_SLOT_INVALID` | Not in the plan | Correct `--case` or `--repeat`. Then submit again. |
| `EXTERNAL_PAIRED_REPO_HEAD_NOT_GRADED` | No change | Submit a `final_answer` or `patch` artifact. This release always refuses `repo_head`. |
| `EXTERNAL_PAIRED_GRADING_STARTED`, `EXTERNAL_PAIRED_ALREADY_GRADED` | Closed | To grade a new answer, seal the plan with a new ID and submit all answers there. |

If you submit the same file to its slot again before grading starts, the result is the same as the
first time. A used slot does not close the other slots. Submit to all slots that you want to use
before you run `paired-grade`, because it closes every empty slot.

## Next steps

- [Assess external answers in pairs](EXTERNAL_PAIRED_ASSESSMENT.md) shows the complete flow.
- [Two examples](https://github.com/ntts9990/goppi/tree/main/examples/external-submission) use your
  Codex CLI and your Claude Code CLI to make the submissions.
