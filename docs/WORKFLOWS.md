# Workflows and evidence

**English** · [한국어](WORKFLOWS.ko.md)

How goppi fits into a review, which route matches the evidence you have, how an agent prepares a
one-case answer assessment, and what each kind of evidence does and does not establish.

## How it works

```mermaid
flowchart LR
    A[Reviewed one-case spec] --> D[Reviewed local assessment]
    V[Separate verifier] --> D
    B[Approved explore scope] --> E[Baseline observation]
    V --> E
    E --> F[One bounded harness change]
    F --> G[Sealed paired run]
    D --> H[Stored evidence and explicit limits]
    E --> H
    G --> H
    H --> I[Human decision]
```

Goppi can evaluate supplied answer bytes or execute a supported runner. It does not need to author
the proposed change. A human or another agent can do that work; Goppi preserves the evaluation
conditions and reports what the resulting evidence supports.

## Supported workflows

Choose the route that matches the evidence you actually have.

| Your task | Supported scope | Start here |
| --- | --- | --- |
| Try the complete flow | Generated native `better` fixture; no model call; synthetic paired result only | [`goppi try --human`](QUICKSTART.en.md) |
| Draft a historical coding task world | Read-only base-tree context and separate, unapproved model and acceptance sketches; no agent or test run | `goppi world --help` · [Task world reference](TASK_WORLD.md) |
| Assess one answer Goppi did not produce | One reviewed binary case, one exact final-message file, two declared controls, and a trusted unsandboxed CommonJS verifier | [One-case answer assessment](OPERATOR_ANSWER_ASSESSMENT.md) |
| Find current failures | Supported native baseline runner with separately approved scope and an input-bound execution grant | [First evaluation](FIRST_OWN_EVALUATION.md) · [Baseline discovery](BASELINE_DISCOVERY.md) |
| Compare a harness change | Sealed native paired plan; explicit Docker path when stronger resource isolation is required | [Native evaluation](LOCAL_NATIVE_EVALUATION.md) · [Docker evaluation](LOCAL_DOCKER_EVALUATION.md) |
| Let an agent inspect stored evidence | Local CLI, or local stdio MCP with read-only tools by default | [MCP and run access](MCP.md) |
| Run one task or submit a local patch | Your own Git repository and sealed acceptance test; either one explicitly configured model attempt or a locally prepared patch without a model key; a local, unverified verdict | [Task path first run](TASK_QUICKSTART.md) (Korean) |
| Hand evidence to another tool | Baseline and paired-run exchanges; separate historical operator-answer and terminal reviewed-answer exchange profiles, each with its own five-file closure | [Baseline export](BASELINE_DISCOVERY.md) · [Paired export](PAIRED_EXPORT.md) · [Answer exchange profiles](OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |

One-case answer assessment is a separate route: it does not run or authenticate the producer,
prove the answer's source, or establish a paired effect. Evaluated-runner support is narrower than
CLI/MCP access (see the [support matrix](SUPPORT_MATRIX.md)). Goppi keeps observed results, missing work, and
uncertainty distinct. The evidence stays local; adoption, merge, and revert decisions stay with you.

## Use with an agent

An agent with terminal access can read stored evidence through the CLI. A configured local MCP
server exposes read-only tools by default; attached evaluation requires explicit enablement.

Example task:

> List the stored Goppi runs and inspect `<run-alias>`. Report its evidence type, lifecycle state,
> classification, observed change, missing evidence, limitations, and recorded next action. Keep
> unavailable fields unknown. Do not start or resume an evaluation, consume an execution grant, or
> claim merge or revert authority.

CLI starting points:

```sh
goppi run list --human
goppi run show --run <run-alias> --human
```

For a final answer produced outside Goppi, provide project-relative UTF-8 files for the instruction,
private material, CommonJS verifier, known-correct and known-incorrect controls, and complete final
message. One command creates the canonical private case spec and a pending review; it starts no
verifier or model:

If you use Codex, `goppi setup codex --human` installs one `$goppi-assessment` skill into the
current repository. This only installs guidance; it does not install the Goppi executable,
discover a case, approve the review, or execute an assessment.

```sh
goppi assessment author --assessment answer-review-1 \
  --instruction cases/instruction.txt --private-material cases/private-material.txt \
  --verifier cases/verifier.cjs --control-pass cases/known-correct.txt \
  --control-fail cases/known-incorrect.txt --answer answers/final-message.txt --human
```

A person must inspect the exact private material in a separate local terminal outside the agent
transcript and complete the declaration. Follow the [one-case guide](OPERATOR_ANSWER_ASSESSMENT.md)
for that step. Only after the human review and a separate execution decision:

```sh
goppi assessment review --assessment answer-review-1 \
  --declaration .goppi/authoring/offline-assessment-declaration-answer-review-1.json --human
goppi assessment execute --assessment answer-review-1 --human
goppi assessment show --assessment answer-review-1 --human
```

The verifier is trusted local code with ordinary filesystem and network access. Goppi injects no
model credentials. The reviewer ID is operator-declared and unauthenticated; neither the producer
nor the case/answer source is proven. This one-case route has no comparative effect claim.

## Evidence and authority

| Evidence | What it establishes | What it does not establish or authorize |
| --- | --- | --- |
| Reviewed one-case answer assessment | How one captured final-message file scored on one binary case under the captured local verifier and two declared controls | Producer or reviewer identity, source provenance, calibrated controls, comparative effect, merge, or revert |
| Baseline observation | What a supported runner produced on one approved scope, including recorded failures and missingness | The effect of a future change, general quality, or permission to spend again |
| Paired run | Baseline/candidate observations under the same sealed plan, with condition matching and missingness | Universal improvement, independent provenance, or merge/revert authority |
| Local integrity and portable verification | Consistency or locally authenticated integrity of the exact recorded files covered by that format | Independent origin, truthful producer metadata, or remote attestation |
| Classification and next action | The result of the declared Goppi policy and the recorded review step | An automatic human decision; confirmation is disabled by default |
| Runner-reported cost stop | A limit applied to the runner-reported estimate in this workflow | A provider billing cap or proof of final provider charges |

False, unknown, missing, verifier failure, and incomplete execution are different states. A clean
command exit means the command produced its contracted result; it does not turn that result into an
approval. Keep baseline-only exports, one-case answer assessments, and paired comparisons separate when
passing evidence between tools.
