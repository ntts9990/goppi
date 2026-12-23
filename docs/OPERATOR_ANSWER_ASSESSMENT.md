# Assess one final answer

`goppi assessment` evaluates one project-relative final-message file against one reviewed binary
case. Preparation captures the exact UTF-8 bytes, creates private review material, and starts no
verifier or model. After a human records the required declaration, execution runs the two controls
and the subject with the captured trusted local verifier.

This route does not run or authenticate the answer producer, prove where the case or answer came
from, measure producer cost or runtime, compare two producers, or estimate an effect. It produces a
locally authenticated assessment record that still requires human interpretation.

Codex users with an already available Goppi executable can run `goppi setup codex --human` from
the target repository root. It installs exactly one repository-scoped `$goppi-assessment` skill,
leaves existing Codex settings and other skills untouched, and does not initialize Goppi or start
an evaluation. Repeating the command leaves an identical installed skill unchanged. A changed or
unsafe skill file is refused; `goppi setup codex --remove --human` removes only an unmodified
matching copy. Installation does not prove that a Codex session discovered or followed the skill;
start a new conversation if it is not visible. The skill's private review boundary is the same as
the CLI flow below. A zero model/provider-call count from `assessment author` covers that Goppi
command, not the Codex host model and its separate token or cost use.

The repository root, `.agents`, `.agents/skills` and `.agents/skills/goppi-assessment` must be
real directories you own that other users cannot write. Group write is accepted only when the
directory's group is your user private group, the rule of login.defs(5) `USERGROUPS_ENAB` under
which pam_umask gives a default Ubuntu account umask 002: you are not root, your UID equals your
GID, `/etc/group` has a line for that GID, and that group is named after you and lists no other
member. If `/etc/group` cannot be read, has no such line, or your account name is unknown (for
example an LDAP or SSSD account), group write is refused as before and the refusal names the
directory and the `chmod go-w` command that fixes it. Two gaps remain. Goppi reads no other
account source, so an account whose primary group is your GID, or a member that LDAP or SSSD adds,
could still write there. It also reads only the mode bits, not POSIX ACLs: a named user or group
entry (`setfacl -m`), or a default ACL inherited from a parent directory, can grant write that the
mode does not show. Only root, the directory's owner, or the owner of a parent directory whose
default ACL passes the entry down can set such an entry, and an account given write that way can
usually write the rest of the repository too.

## Trust boundary

The verifier is unsandboxed CommonJS. It runs as an ordinary local process with the filesystem,
network, and environment access of that process. Goppi injects no model or provider credentials,
but it cannot prevent the verifier from finding credentials already available through the host or
making external calls. Goppi does not observe that external activity.

The reviewer ID and review time are operator declarations. Goppi validates their shape and binds
them into local records; it does not authenticate the reviewer's identity. The case source claim,
producer claim, and the mapping from the selected file to the case are also reviewed claims, not
independent provenance.

## 1. Author one case and prepare one answer

Initialize the project first. Put the instruction, private material, CommonJS verifier, known
correct control, known incorrect control, and selected final message in separate project-relative
UTF-8 files. The private-material file must exist even when it is intentionally empty. The selected
answer file's **entire content** is the final message; Goppi does not extract it from a transcript.
The assessment ID is copied as written into any exchange you export later, so choose one that
names no person, claim or policy.

From the initialized project root, run:

```sh
goppi assessment author \
  --assessment answer-review-1 \
  --instruction cases/instruction.txt \
  --private-material cases/private-material.txt \
  --verifier cases/verifier.cjs \
  --control-pass cases/known-correct.txt \
  --control-fail cases/known-incorrect.txt \
  --answer answers/final-message.txt \
  --human
```

`author` reads these files without trimming or newline conversion, creates one private canonical
case spec, and calls the existing preparation service. It returns `pending_human_review` plus the
private case-spec, worksheet, and declaration-template paths. It starts no verifier or model and
does not approve the case or answer. Repeating the same case reuses its stable project-local ID
and original creation time; a different answer still needs its own assessment ID and answer review.
These IDs are not proof of the case's provenance.

The default source claim is `manual` / `manual:component-files` with family `operator-authored`.
For a synthetic or Git PR claim, specify `--source-kind synthetic|git_pr` and
`--source-reference <reference>`; use `--family <label>` when a meaningful grouping exists. Source
claims are not independently authenticated. Goppi does not inspect the repository to infer a case,
answer mapping, or verifier. The two controls are ordered positive then negative, and their declared
labels must be checked by a person before execution.

Each component and answer path must be project-relative and point to a regular file owned by the
current user, with mode `0600` or `0644`, one hard link, no symbolic-link path component, strict
UTF-8 content, and the existing field-specific size limit. The final answer is limited to 1 MiB.
An omitted or missing private-material file is an error, distinct from an explicitly empty file.
Reusing an assessment ID with different case or answer content is refused. A crash may leave a
valid private prefix; retry the same command and inspect its result rather than editing stored
evidence.

If a canonical case spec already exists, the advanced route remains available:

```sh
goppi assessment prepare \
  --case-spec .goppi/authoring/one-case.json \
  --answer answers/final-message.txt \
  --assessment answer-review-1 \
  --human
```

This spec uses `goppi.case_inventory_authoring_spec.v1` with exactly one case, binary
`json_stdio_assessment_v1` verifier, and true/false controls. It must be one canonical JSON value
followed by one newline. `prepare` refuses noncanonical, multi-case, or scalar input. The spec file
must have mode `0600` and its folder mode `0700`, as `.goppi/authoring` has; otherwise `prepare`
refuses with `PATH_INVALID`. The declaration file that you give to `review` has the same rule. Both routes
produce the same private worksheet and declaration template under `.goppi/authoring/` and bind
the selected answer and fixed resource limits without a verifier or model call.

## Verifier protocol

Goppi starts the captured verifier once for each control and, when the controls pass, once for the
subject. Each process receives one canonical `goppi.assessment_verifier_request.v1` JSON value on
stdin. The case instruction is `request.material.instruction`, private expected material is
`request.material.private_material`, and the candidate text is
`request.task.assistant_output`.

The verifier must write exactly one `goppi.assessment_verifier_response.v1` JSON value. It must
echo `request.request_digest` and `request.verifier.runtime_digest`. Outcomes are binary, unknown,
or indeterminate. The following neutral example applies an exact-text rule; replace that rule with
the independently reviewed rule for your case:

```js
// .goppi/authoring/verify.cjs — neutral exact-text example
"use strict"
const fs = require("node:fs")
const request = JSON.parse(fs.readFileSync(0, "utf8"))
const value = request.task.assistant_output === request.material.private_material
process.stdout.write(
  JSON.stringify({
    schema: "goppi.assessment_verifier_response.v1",
    request_digest: request.request_digest,
    verifier_runtime_digest: request.verifier.runtime_digest,
    outcome: { kind: "binary", value },
  }),
)
```

For `author`, save this source in the file passed to `--verifier`; for advanced `prepare`, embed it
as the case spec's `verifier_body`. Execution uses the captured source, not a live verifier path.
Syntax-check the same source before authoring:

```sh
node --check .goppi/authoring/verify.cjs
```

Challenge the rule with the two reviewed controls before accepting it. Passing those controls only
shows that this captured verifier returned the declared values for those two exact inputs. It does
not calibrate the verifier or certify the control labels.

## 2. Review the exact private material

Private review output is available only through the CLI with both explicit switches:

```sh
goppi assessment review-material \
  --assessment answer-review-1 \
  --include-private \
  --human
```

Review the exact instruction, hidden material, source claim, controls and labels, complete verifier
source, selected answer bytes/text and mapping, resource limits, fixed `unknown` / `unverified`
producer claim, and verifier authority. This command deliberately prints private content to the
terminal. Run it in a separate local terminal outside the evaluated agent's transcript. A skill
or agent must not invoke it through a model-visible terminal tool. File mode `0600`, the `--human`
flag, and that workflow do not isolate private files from another process running as the same OS
user. If the agent has seen the material, record that exposure rather than claiming none. This
command starts no verifier or model.

If the case inventory already has a locally authenticated review, the private packet shows its
declared reviewer, time and exposure separately. That case review can be reused for another
answer; the new declaration records a distinct review of this answer, mapping and resources.
Neither reviewer identity is independently authenticated.

Complete the declaration template reported by `author` or `prepare`. Use a real reviewer ID and stable RFC
3339 timestamp. For a new case review, set all four case-review fields to `true` after checking
the instruction/material, controls, verifier source and source claims. When the private packet
shows an existing authenticated case review, those four fields may remain `false` unless this
reviewer checked them again. Set `approved`, the answer/mapping/resource/reference and verifier
authority fields, and `subject_answer_seen_before_decision` to `true`; set `external_exposure` to
`none_known`, `known`, or `unknown`. Preserve canonical JSON bytes and the trailing newline; the
review command refuses reformatted or incomplete declarations.

```sh
goppi assessment review \
  --assessment answer-review-1 \
  --declaration .goppi/authoring/offline-assessment-declaration-answer-review-1.json \
  --human
```

Review rechecks the selected source file's current admissibility and captured bytes. A content
change, unsafe link, or unsupported current file mode is refused. Replacing the file with an
equally admissible file containing identical bytes is not detected as a provenance change. Success records
`operator_declaration_unverified_identity`, marks the assessment ready, and still starts no
verifier or model.

## 3. Execute and inspect

```sh
goppi assessment execute --assessment answer-review-1 --human
goppi assessment show --assessment answer-review-1 --human
```

A new execution attempts the controls in order and starts the subject only after both controls
match their declared binary outcomes. An operational failure can leave the second control and
subject unstarted. Failed controls produce `blocked_controls`; operational failures
remain distinct from binary false, unknown, and indeterminate results. A terminal replay starts no
new verifier processes. `show` is always read-only and starts none. Before execution it refuses
with `OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW` or `OFFLINE_ASSESSMENT_READY_NOT_EXECUTED` after
validating the stored preparation; those states are not evidence corruption or scored results.
An invalid preparation still reports `OFFLINE_ASSESSMENT_ARTIFACT_INVALID`.
Calling `execute` before the human review also reports `OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW`
after validating the pending packet, without starting a verifier. A damaged pending packet is still
reported as invalid, not as a normal review wait.

JSON callers can use `--json-envelope`. `data.invocation` describes only the current call, including
observed verifier starts. `data.assessment` contains the stored finding and its limitations. Public
output omits the raw selected answer, private material, verifier source, and private capture
identities.

The result does not authenticate the producer or reviewer, prove source/answer provenance, validate
external verifier activity, compare a baseline and candidate, estimate a paired effect, or
authorize merge or revert. A clean command exit means the command produced its contracted record;
it does not mean the answer was approved.

## Historical v1 records

`goppi assessment show --assessment <id>` remains able to read historical
`goppi.offline_answer_assessment.v1` records. The following `evalset` commands are retained for
historical v1 records and exchanges only; they do not create, execute, or compare the new reviewed
one-case assessment:

```sh
goppi evalset export-assessment --assessment <historical-id> --output <private-directory> --human
goppi evalset verify-assessment-exchange --input <private-directory> --human
goppi evalset compare-assessments \
  --baseline <historical-baseline-id> \
  --candidate <historical-candidate-id> \
  --human
```

The removed `evalset answer-template`, `evalset assess-answers`, and `evalset inspect-assessment`
writer path is not a supported way to start new work. Historical export verification establishes
only the exchange's declared content closure; historical comparison reports aligned case
transitions, not a comparative causal effect or producer identity.

## Reviewed insurance claim shadow exchange

A terminal reviewed assessment can be handed to another tool with `goppi assessment export`. It
writes a private five-file exchange and, outside it, a private salt directory; the exchange carries
only a salted commitment to the retained answer, never the answer, its digest or its length.
[Answer exchange profiles](OPERATOR_ANSWER_EXCHANGE_PROFILE.md#reviewed-insurance-claim-shadow-exchange)
owns the format, the exact commitment computation, a synthetic insurance claim packet and the
complete command sequence through `goppi assessment verify-exchange`.
