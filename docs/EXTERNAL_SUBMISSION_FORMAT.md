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
| `repo_head` | `commit`, `bundle_digest`, `build_script` | The HEAD of a repository, for one agent or many. Goppi builds it and runs it in containers. |

For `final_answer` and `patch`, the sealed verifier gets `text` and nothing else from the
submission. The text can be empty.

A case of the sealed plan takes one kind of artifact. A `repo_head` case takes `repo_head`. Each
other case takes `final_answer` or `patch`. If the kind does not agree with the case, Goppi refuses
the file with `EXTERNAL_PAIRED_ARTIFACT_KIND_MISMATCH`. Goppi records nothing, and the slot stays
open.

### `repo_head`

| Field | Value |
| --- | --- |
| `commit` | The full 40-character SHA of the repository HEAD. |
| `bundle_digest` | `sha256:` and the SHA-256 of the bundle file, as 64 lowercase hexadecimal characters. |
| `build_script` | The path of the build script in the tree of `commit`. |

`build_script` is a relative path with forward slashes and a maximum of 512 characters. It can
contain ASCII letters, digits, `.`, `_`, and `-`. It cannot start with `-`. It cannot contain an
empty segment, or a `.` or `..` segment.

A [synthetic example](https://github.com/ntts9990/goppi/blob/main/examples/external-submission/repo-head.submission.json)
shows a complete file.

#### Make the bundle

Run these commands in the repository. Replace `<project>` with the path of the Goppi project:

```sh
git rev-parse HEAD
git bundle create <project>/candidate-0.bundle HEAD
chmod 600 <project>/candidate-0.bundle
shasum -a 256 <project>/candidate-0.bundle
```

The first command prints `commit`. The last command prints the hash for `bundle_digest`.

If `shasum` is not on your system, use `sha256sum <project>/candidate-0.bundle`.

`bundle_digest` identifies the bundle file that you give. It does not identify the commit. Git can
write a different file for the same commit, for example with another compression setting. Thus keep
the file until you submit it, and calculate the digest from that file.

Goppi reads only a bundle in the form that `git bundle create <file> HEAD` writes:

- The repository uses SHA-1 object names. This is the Git default.
- `HEAD` is the only reference in the bundle. Goppi refuses a bundle that you make from a branch
  name.
- The bundle has no prerequisite commit. Goppi refuses a bundle of a commit range, for example
  `HEAD~1..HEAD`.

Goppi refuses a bundle in another form and stores nothing.

The bundle file can have a maximum of 33,554,432 bytes (32 MiB). A bundle contains the full history
of `HEAD`. If the bundle is too large, make a commit of the same files that has no parent. Then make
the bundle from that commit. Use the new SHA as `commit` and the new hash for `bundle_digest`:

```sh
git switch --detach "$(git commit-tree -m submission 'HEAD^{tree}')"
git rev-parse HEAD
git bundle create <project>/candidate-0.bundle HEAD
chmod 600 <project>/candidate-0.bundle
shasum -a 256 <project>/candidate-0.bundle
git switch -
```

#### Submit the bundle

Give the bundle file to `paired-submit` with `--bundle`:

```sh
goppi assessment paired-submit --assessment pair-a --case one --arm candidate --repeat 0 --input candidate-0.json --bundle candidate-0.bundle --human
```

The bundle file must be in the project. It must have mode 0600 and one name: no hard link and no
symbolic link. The folder that directly holds it must have mode 0700, also when this is the project
folder. Git 2.45 or later must be installed at `/usr/bin/git`, `/usr/local/bin/git`, or
`/opt/homebrew/bin/git`.

`paired-submit` runs nothing from the repository. It does these steps in this order:

1. It compares the SHA-256 of the bundle file with `bundle_digest`. Git does not open the file
   before this comparison.
2. It lets Git read the bundle as data, in a new temporary directory. Git uses no hook, no filter,
   and no configuration from the repository. Goppi does not check out the files.
3. It reads the tree of `commit` and applies the rules below.
4. It stores the bundle in the record of the slot. You can then delete the bundle file.

If Goppi cannot get the commit and its files from the bundle, it stores nothing, and you can submit
again. If the files do not obey the rules below, Goppi records a format error for the slot.

Goppi accepts a tree only if all of these rules are true:

- Each entry is a regular file. A symbolic link and a submodule are refused.
- The tree has a maximum of 5,000 files, 8 MiB for one file, and 64 MiB for all files. With its
  directories, it has a maximum of 5,000 entries.
- Each path has a maximum of 512 characters, and each name in it a maximum of 255 bytes. A name does
  not start or end with a space, and it contains no backslash, no control character, and no invisible
  format character. No path is in `.git`, and no path has a name that a file system can read as
  `.git`. Goppi accepts some names that are not valid on Windows, for example `CON` and `x:y`.
- No two paths are the same on a file system that ignores letter case or Unicode form.
- `build_script` is a file in the tree, and it is executable in the tree.

Each refusal in this table stores nothing. The slot stays open, and you can submit again:

| Failure code | Cause |
| --- | --- |
| `EXTERNAL_PAIRED_BUNDLE_REQUIRED` | The file holds a `repo_head` artifact, and `--bundle` is absent. |
| `EXTERNAL_PAIRED_BUNDLE_UNREADABLE` | The bundle file is absent, is not in the project, has more than one name, or does not have mode 0600. Or the folder that directly holds it does not have mode 0700. |
| `EXTERNAL_PAIRED_BUNDLE_TOO_LARGE` | The bundle file is larger than 32 MiB. |
| `EXTERNAL_PAIRED_BUNDLE_DIGEST_MISMATCH` | The SHA-256 of the bundle file is not `bundle_digest`. Git did not open the file. |
| `EXTERNAL_PAIRED_BUNDLE_INVALID` | Goppi could not get the commit from the bundle. The remediation gives one reason: `bundle_header_unsupported` (the file does not have the necessary form), `bundle_unreadable` (Git could not read the objects), `commit_missing` (`HEAD` of the bundle is not `commit`), or `tree_unreadable` (Git could not read the tree). |
| `EXTERNAL_PAIRED_BUNDLE_READ_UNAVAILABLE` | This computer could not read the bundle: no Git that Goppi can use, not sufficient time, or no temporary directory. |
| `EXTERNAL_PAIRED_BUNDLE_UNEXPECTED` | `--bundle` is present, and the file holds a `final_answer` or `patch` artifact. |

If Git read the commit and Goppi refuses its files, the command ends with
`EXTERNAL_PAIRED_REPO_HEAD_REFUSED`. The slot then records a format error with one of these
reasons. You cannot submit that slot again:

| Reason | Cause |
| --- | --- |
| `tree_entry_unsupported` | An entry is not a regular file, a path is not supported, or a path occurs two times. |
| `tree_limit_exceeded` | The tree has too many files or too many bytes. |
| `path_unsupported`, `git_alias`, `path_collision`, `file_directory_conflict` | A path does not obey the path rules. |
| `workspace_limit_exceeded` | The files and their directories are more than 5,000 entries or 64 MiB. |
| `build_script_missing` | `build_script` is not a file in the tree. |
| `build_script_not_executable` | `build_script` is not executable in the tree. Run `git update-index --chmod=+x <path>`, and commit. |

`paired-grade` builds the repository and runs it in Docker containers.
[Assess a repository head](EXTERNAL_PAIRED_ASSESSMENT.md#assess-a-repository-head) shows the plan,
the build, and the report. An
[example](https://github.com/ntts9990/goppi/tree/main/examples/external-repo-head) makes four
synthetic repositories and their submission files.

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
The report field `cost_declarations` counts the submitted slots with a cost and with no cost. If the
submission file has a format error, the slot counts as a slot with no cost. If Goppi refused the
files of a `repo_head` commit, the slot keeps the cost that you declared.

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
| `EXTERNAL_PAIRED_ARTIFACT_KIND_MISMATCH` | No change | The case does not take this kind of artifact. Submit a file of the kind that the case takes. |
| `EXTERNAL_PAIRED_REPO_HEAD_REFUSED` | Used | The files of the commit do not obey the rules. To use the result, correct the repository, seal the plan with a new ID, and submit all answers there. |
| A code that starts with `EXTERNAL_PAIRED_BUNDLE_` | No change | See [Submit the bundle](#submit-the-bundle). Then submit again. |
| `EXTERNAL_PAIRED_GRADING_STARTED`, `EXTERNAL_PAIRED_ALREADY_GRADED` | Closed | To grade a new answer, seal the plan with a new ID and submit all answers there. |

If you submit the same file to its slot again before grading starts, the result is the same as the
first time. A used slot does not close the other slots. Submit to all slots that you want to use
before you run `paired-grade`, because it closes every empty slot.

## Next steps

- [Assess external answers in pairs](EXTERNAL_PAIRED_ASSESSMENT.md) shows the complete flow.
- [Two examples](https://github.com/ntts9990/goppi/tree/main/examples/external-submission) use your
  Codex CLI and your Claude Code CLI to make the submissions.
