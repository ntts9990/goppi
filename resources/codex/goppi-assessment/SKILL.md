---
name: goppi-assessment
description: Prepare and inspect one Goppi reviewed binary assessment of an existing AI agent final-answer file. Use for a user-requested one-case answer evaluation; not for paired-run improvement claims or general repository setup.
---

# Review one agent answer with Goppi

Work in the target project's root. Use the installed `goppi assessment --help` to check that
`author`, `review`, `execute`, and `show` exist. If this Goppi binary lacks them, report the missing
capability instead of choosing a similarly named old command.

An assessment needs explicit project-relative paths for an instruction, private material,
trusted CommonJS binary verifier, known-correct control, known-incorrect control, and the full
final-message file. The case, control labels, source claim, and answer-to-case mapping are not
inferred from filenames or repository code. If required material is absent or ambiguous, name the
missing input; do not fabricate a gold answer, score, provenance, verifier rule, or approval.
Create case material only when that creation is within the user's task. If you authored or saw
private evaluation material, do not imply that it was hidden from this agent.

With the selected paths and a new assessment ID, call the existing CLI once using
`--json-envelope`:

```sh
goppi assessment author --assessment <id> \
  --instruction <project-relative-file> --private-material <project-relative-file> \
  --verifier <project-relative-cjs> --control-pass <project-relative-file> \
  --control-fail <project-relative-file> --answer <project-relative-final-message> \
  --json-envelope
```

Only use `--source-kind synthetic` or `--source-kind git_pr` with a real
`--source-reference`; otherwise the unverified manual component-file claim is the default.
`author` prepares a canonical one-case input and must return `pending_human_review` with zero
verifier starts and zero model/provider calls. Do not interpret that as an approved or completed
evaluation. The zero-call field covers the Goppi command only; the Codex host uses a model to
follow this skill and its tokens/cost are separate. Preserve the assessment ID and private paths
without printing their contents.

**Private review is a person-only boundary.** Never invoke `assessment review-material` through a
model-visible tool, read the generated private case spec, worksheet, declaration, or review packet
as a workaround, fill the declaration's reviewer/approval/exposure fields, or ask the person to
paste the private output into chat. Tell the person to run this command in a separate local
terminal outside the agent transcript and complete the generated declaration there:

```sh
goppi assessment review-material --assessment <id> --include-private --human
```

File permissions and a separate terminal do not isolate files from an agent with the same OS
user. Treat material already exposed to this agent as exposed. Wait for the person's statement
that the declaration is complete. Then submit its path without reading it:

```sh
goppi assessment review --assessment <id> --declaration <private-project-relative-json> --json-envelope
```

Successful `review` establishes only the existing operator declaration, not reviewer identity or
permission to run the trusted verifier. Run `goppi assessment execute --assessment <id> --json-envelope`
only if the user's existing or later instruction authorizes that verifier
execution. One clear authorization can cover both review submission and execution; do not ask
again when it already does. Before execution, the `author` and `review` results already state
whether the assessment is pending or ready; do not call `show` to reinterpret those states. After
execution has started, use `goppi assessment show --assessment <id> --json-envelope` for read-only
inspection and recovery. Do not start a new assessment or retry an ambiguous or partial execution
automatically.

Report the control outcomes, subject outcome, missing or operational failures, stored state, and
next action from the actual result. Distinguish successful command completion from answer success.
The record does not authenticate the original answer producer, private source truth, reviewer
identity, or external activity of the unsandboxed verifier; one answer cannot establish an
improvement effect or merge/revert authority.
