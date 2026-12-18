# First evaluation with your own agent

Use this guide after [`goppi try`](QUICKSTART.en.md) has confirmed that installation and local storage
work. The first real task is to observe your current agent on reviewed `explore` cases. A candidate
change and paired cycle come later, after a real failure gives the change a concrete purpose.

Choose the path that matches your question:

| Question | Start here | What it can establish |
| --- | --- | --- |
| Does Goppi run correctly here? | `goppi try --human` | Synthetic local workflow only |
| Where does my current agent fail? | Baseline steps below | Reviewed baseline observations on explore cases |
| Did a specific harness change help without regressions? | [Paired follow-up](#after-the-baseline-test-a-change) | Same-condition baseline/candidate comparison |
| How can another AI agent inspect the result? | [Neutral export](#8-export-for-another-agent-or-analysis-tool) | Versioned rows, scope, missingness, and provenance |

The deterministic `try` plan is a paired-cycle example, not a baseline authoring spec. Baseline
discovery requires a reviewed evalset and verifier, an OpenAI-compatible Pi plan,
provider credentials for execution, and a separate input-bound execution grant. Drafting
and `baseline prepare` make no evaluated-model call; `baseline execute` can incur model charges.

The authoring commands do not start the evaluated model runner. `baseline execute` starts that
runner only with a separate input-bound grant. The verifier check below executes your verifier code,
which can independently access files, credentials, network, or model services under your account.
Goppi does not observe that external activity; see the [native boundary](LOCAL_NATIVE_EVALUATION.md).

Pi 1.8.0 is selected for new baseline and paired execution. `0.0.3` is the first forward-compatibility
baseline; compatibility with and migration from earlier specifications and records are outside the
guarantee. Historical Claude preview records remain readable, but new calls through that preview
are refused. An opt-in native Claude account runner supports baseline and paired execution.
CLI, MCP, and neutral export let other AI clients
read stored evidence, but do not make those clients evaluated runners.

## 1. Create a separate project

Do not run the first evaluation inside the Goppi source checkout or an existing production harness.
Start from the parent directory where the earlier `goppi try --human` created `goppi-try/`.

```sh
mkdir own-eval
cd own-eval
umask 077
goppi init --target harness --human
install -d -m 700 .goppi/authoring verifier
cp ../goppi-try/.goppi/examples/local/better/evalset-authoring.json .goppi/authoring/evalset.json
chmod 600 .goppi/authoring/evalset.json
```

Put the current harness in `harness/`. A prompt-only Pi harness can start with
`harness/system-prompt.md`. Pi skills and extensions must use the supported paths and declare their
entrypoints as described in [native Pi resources](LOCAL_NATIVE_EVALUATION.md#author-a-model-backed-pi-plan).

If you plan to test a prompt change later, mark the bounded block in the current harness before
running the baseline, for example `<!-- extraction-policy:start -->` and
`<!-- extraction-policy:end -->` around the existing instructions. Proposal import targets an
existing block; adding markers or editing the harness after the baseline changes its identity.

Keep `.goppi/authoring/`, verifier material, grants, `.env`, and results out of version control.
Private files should normally be mode `0600`.

The copied file is only a shape reference. Every synthetic case and identifier must be replaced.
Do not run `goppi init example` in the real project: it can add synthetic harness material that does
not belong in the evaluation. Do not copy the example approval or observed result.

## 2. Author cases that match the real job

### Draft in your current agent session

Ask the agent in your current CLI or app session to write a private
`goppi.evalset_authoring_spec.v1` file from the task context. Ask it to write a separate verifier
file. Review both files before you run `goppi evalset draft --spec <project-relative-private.json>`.
Read the command result in the same session and continue with the review worksheet below. This
path uses the agent's existing model session. Goppi does not start another model call, read its
account, or need a provider endpoint. The MCP server can read stored evidence. Its default tools
cannot submit a draft, so use the CLI for this step.

### Explicit extra model call

If you want Goppi to start one additional model call, put the task description, entry point,
contract, tests, known failures, and protected behavior in a private project-relative UTF-8 file.
Set its mode to `0600`. Run this command:

```sh
goppi evalset generate --context .goppi/authoring/task-context.txt \
  --provider openai_compatible --endpoint https://models.example.com/v1 \
  --model YOUR_MODEL --credential-env MODEL_SERVICE_KEY --max-output-tokens 4096 --human
```

Replace the example endpoint, model, and environment variable name with values for your selected
service. The built-in adapter uses the [Chat Completions API](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) and a bearer credential from
the selected environment variable or the project's protected `.env`. It does not select a service
or model, change APIs after a failure, or call a vendor-specific API. The selected service must
accept `max_completion_tokens` and the Chat Completions response format. Goppi does not verify a
service's compatibility until that service answers a request. The output token bound does not cap
the service's bill. A failed request creates no generation record or draft.

The proposal supplies `task_goal`, `primary_outcome`, `protected_regressions`,
`expected_results`, `verifier_draft`, `unresolved`, and `authoring_spec`. The last field must
match the existing `goppi.evalset_authoring_spec.v1` contract. Goppi keeps older linked
generation records readable. The current command does not start an external model tool.

Goppi stores the complete response and any unresolved fields privately. Incomplete or invalid
output exits 2, names the missing fields, and creates no draft or approval. A complete proposal
returns a private generated spec and CommonJS verifier draft plus a `Next:` command. Inspect
the private generation record, expected results, case sources, budgets, split, and verifier code;
challenge the verifier with known correct, incorrect, malformed, and missing answers. The
generated verifier has not been run or approved. The returned `evalset draft --generation` command
binds the exact generated spec to the draft; editing that spec breaks the generation binding and
is refused. Regenerate from corrected context, or draft an edited spec without a generation claim.
Continue with the worksheet and human review below.

After drafting, `goppi evalset export-authoring --draft DIGEST --output /new/absolute/directory`
checks the private draft locally, then exports its salt-free public projection and any existing
evalset approval receipt. The matching
`goppi evalset verify-authoring-exchange --input /that/directory` checks the content closure
offline. Neither command exports the split salt, confirm instructions, private expected material,
or verifier source. An offline consumer cannot recompute the private draft digest from this
projection; it can check the public projection and approval receipt's digest bindings. The
exchange's `evalset_approved` state means the existing evalset review was recorded;
it does not mean the model's task outcome, protected regression criterion, or selection policy
was separately sealed. Content digests alone do not authenticate the model or reviewer.

Edit `.goppi/authoring/evalset.json` before drafting.

| Field | Required choice |
| --- | --- |
| `evalset_id`, `created_at` | A new alias and actual ISO UTC authoring time |
| `classification` | `curated_development` for this workflow |
| `split_policy` | Delete `salt`; keep `schema` and `algorithm`; set `confirm_fraction` before candidate results. Drafting generates the salt |
| `cases[]` | Real task IDs, families, instructions, source references, and reviewed budgets |
| `cases[].source.kind` | `manual` or `git_pr`, not `synthetic` |
| `cases[].verifier` | Your verifier ID/digest contract and `outcome: "binary"` for the stable binary path |
| `cases[].verifier_body` | Private expected material, kept out of the instruction and candidate harness |

For the Docker isolated JSON method, drafting generates and stores a private random commitment
nonce for this body; it is not a field to choose or copy into the candidate harness. Drafting also
generates each case's candidate-call nonce and refuses a `commitment_nonce` written in the spec.
Keep the authoring source and `.goppi/authoring/private/` outside the candidate's readable workspace.
Previously published unkeyed verifier digests and custom verifiers do not acquire this protection.

Drafting also generates the split salt: 32 random bytes, kept for this `evalset_id` in one private
record under `.goppi/authoring/private/split-salts/` and written only to private files. Exports
publish a `split_policy_digest`; a salt a person chooses can be guessed from it, which reveals the
split of any guessed case ID. So a `curated_development` spec must not write `split_policy.salt`,
not even `""` or `null`. The copied example spec still has one: delete it. Drafting the same
`evalset_id` again reuses the kept salt, so editing or adding cases keeps the split of existing
cases. A new split needs a new `evalset_id`. The four refusals below write nothing, with one
exception: if another draft of the same `evalset_id` keeps its salt first and that salt leaves your
explore or confirm empty (`PARTITION_INCOMPLETE`), or its record cannot be read, the refusal comes
after any candidate-call commitment nonces were stored under `.goppi/authoring/private/`; they stay
there unused.

| Code | Next action |
| --- | --- |
| `SPLIT_SALT_SUPPLIED` | Remove `split_policy.salt`, then draft again. If a draft already uses this `evalset_id`, approve that draft as it is or use a new `evalset_id`. |
| `SPLIT_SALT_RECORD_MISSING` | A draft already uses this `evalset_id`, but Goppi keeps no generated split salt for it, so drafting without `split_policy.salt` would quietly re-split its cases. Approve the existing draft as it is, or use a new `evalset_id` for a new split. If `.goppi/authoring/private/split-salts/` was removed or moved, restore it to keep the earlier split. |
| `SPLIT_SALT_RECORD_INVALID` | The record named in the guidance is damaged or belongs to another `evalset_id`. Restore the original record, or use a new `evalset_id`. Goppi never repairs or replaces it. |
| `PARTITION_INCOMPLETE` | Explore or confirm would be empty. Add cases or move `confirm_fraction` toward `0.5`. |

A record that is not a private regular file of at most 4 KiB, for example one with mode `0644`, a
second hard link, or a directory or symlink in its place, keeps the file's own refusal code, such as
`PATH_INVALID`; the guidance names the record and its repair, `chmod 600` for a wrong mode.

Use distinct source groups for independent tasks. Reworded copies and repeat executions do not
increase the independent-case count. Both explore and confirm must be nonempty for a later full
paired cycle. The schema minimum does not establish statistical power.

Set each case's `max_steps`, `max_tokens`, `max_cost_usd`, and `timeout_ms` for the actual runner.
Reported-cost stops are observations after calls, not provider billing hard caps.

## 3. Build and challenge an independent verifier

Keep the verifier outside `harness/`, for example `verifier/verify.cjs`. It receives one
`goppi.verifier_request.v2` JSON object on stdin and must emit exactly one
`goppi.verifier_response.v2` JSON object on stdout. The model answer is
`request.task.assistant_output`; private expected material is `request.material.verifierBody`.
The response must copy `case_id`, `run_id`, `variant_id`, `config_hash`, `trace_digest`, `verifier`,
and `verifier_runtime_digest` from `request.expected`, then add a deterministic `outcome`, for
example `{ "kind": "binary", "value": true }`. Do not log to stdout. The protocol and executable
binding are also documented under [native plan authoring](LOCAL_NATIVE_EVALUATION.md#author-a-model-backed-pi-plan).

Author controls with a known correct answer, a plausible but
wrong answer, missing or malformed output, and the task-specific failures you care about. After
preparation, run them through the supported [verifier check](#6-check-the-prepared-verifier). The
verifier may return an unknown outcome when it cannot judge. It must not turn its own crash or
protocol error into a passing model score. Baseline prepare checks executable identity but does not
prove that your grading rule is valid.

This early command checks syntax only; it does not run those controls:

```sh
node --check verifier/verify.cjs
```

## 4. Draft, review, and approve the evalset

```sh
umask 077
goppi evalset draft --spec .goppi/authoring/evalset.json --human
```

A successful result shows the draft digest, case count, split salt record, private approval
worksheet path and exact next command. Goppi fills the schema and ordered case IDs automatically.
With `--json`, these are `draft_digest`, `case_ids`, `split_salt_record`, `approval_spec_path`,
`approval_spec_status` and `next_command`. `split_salt_record` is `created` when Goppi pins this
ID's first assignment and `reused` when a later draft keeps that assignment. A synthetic fixture
may supply its own public salt; Goppi pins that value too, so omitting it from a
later spec cannot silently change the split. Older saved outputs may still report `not_used` for a
fixed synthetic salt. A refusal is a stop. Do not reuse the synthetic cases to make it pass.

Open the returned worksheet at `.goppi/authoring/evalset-approval-<draft-digest>.json`.
A newly created file has `decision: "pending"`, placeholder reviewer and time, and four unchecked
items. It cannot be submitted as approval. Record your actual `reviewer_id` and ISO UTC
`decided_at`, and set these checks to `true` only after verifying them:

- `no_solution_diffs`
- `no_hidden_verifier_in_authoring`
- `split_fixed_before_candidate_results`
- `private_confirm_separated`

Preserve the generated schema and case IDs. Change `pending` to `approved` only after the review
is complete, then run the exact `Next:` command returned by drafting. That command binds the
worksheet to the immutable draft digest, so a later draft using the same alias cannot silently
change what you approve. An unchanged worksheet is refused without creating approval.

The status is `created` for a new worksheet or `existing_preserved` when Goppi kept an existing
file. Repeating the draft command reuses the generated split salt and preserves your edits,
including incomplete or invalid edits; that status does not mean the file is approved or valid.
A changed draft gets its own worksheet. If a check fails, revise the assets and create a new
draft. Approval is local evidence of your review, not external certification.

The approval result names where the split salt came from. In JSON, `split_salt.origin` is
`csprng_generated` for a salt Goppi generated, `human_supplied` for a salt a curated spec supplied
before this rule, or `synthetic_fixture_fixed` for a synthetic fixture. The human result prints a
`Split salt:` line. Every origin except `csprng_generated` carries the limitation
`split_salt_guessable`: the published `split_policy_digest` lets a reader guess the salt and
compute the split of any guessed case ID. Such an evaluation set stays usable; draft a new one
without `split_policy.salt` when that matters. A result without a limitation still does not make
private material shareable: approved records, private backups and terminal closures hold the salt
itself.

Optionally inspect the approved draft using the digest shown by the command:

```sh
goppi evalset inspect --draft YOUR_DRAFT_DIGEST --human
```

Inspection is read-only. Confirm the displayed explore IDs and evalset, approval, and assignment
digests. The assignment digest binds the split policy; this command does not display a separate
split-policy digest. It does not reveal private confirm instructions or verifier bodies.

## 5. Bind a runner and prepare the baseline

For a Pi baseline without explicit extension entrypoints, the command below emits the complete
current baseline authoring plan and embeds the exact reviewed verifier bytes in `argv`. The verifier must be a private,
project-relative regular file of at most 65,536 UTF-8 bytes. Review the selected model, verifier
digest, resources, retention and both budgets before preparing the plan. The plan ID, approved
draft, model, attempt count and cost below are examples, not recommended defaults; replace all five
with values reviewed for this evaluation.

```sh
umask 077
chmod 600 verifier/verify.cjs
goppi config baseline-plan draft \
  --plan-id own-baseline-plan \
  --approved-draft my-approved-evalset \
  --provider openai_compatible \
  --endpoint https://api.example-provider.test/v1 \
  --model example-model-1 \
  --credential-env EXAMPLE_API_KEY \
  --verifier verifier/verify.cjs \
  --max-fresh-runner-attempts 20 \
  --max-reported-cost-usd 0.25 \
  --json > .goppi/authoring/baseline-plan.json
```

The JSON output contains the private verifier source. Keep both input and output private and out of
Git. Drafting is read-only: it does not resolve or approve the draft, inspect the harness, prepare
a run, create authority, load credentials, execute either program, contact a model or establish a
provider billing cap. `baseline prepare` resolves the reviewed evalset and binds the harness,
executables, resources and budgets without loading credentials or contacting a model. Execution
still requires a separate input-bound grant.

Shell redirection can create or truncate the output even when the command exits nonzero. Do not
consume that file after a refusal; use successful command chaining in automation before invoking
prepare. `--human` omits the verifier source and path and is suitable for reviewing the source-free
summary, while `--json` and `--json-envelope` intentionally contain the private plan artifact.

The verifier source file remains authoring input; execution uses the captured bytes in `argv`. A
verifier, Node, package, harness, case, or budget change requires a new plan and run alias. Empty
extension entrypoints do not prevent prepare from binding system prompts, memory or skills from the
harness.

For explicit extensions or other Pi runner settings, use the existing
`goppi config plan profile --json` identity output and
[native runner authoring](LOCAL_NATIVE_EVALUATION.md#author-a-model-backed-pi-plan). That manual
route retains its paired-plan next command; construct and review the baseline spec explicitly.

The older Claude preview profile remains a read-only historical input. For a new native Claude
baseline, use the separate [Claude account profile](BASELINE_DISCOVERY.md#claude-native-execution).
This profile uses the installed CLI and the user's existing login. Goppi does not request a new
model key. Prepare checks the CLI version and login without making a model request.

```sh
chmod 600 .goppi/authoring/baseline-plan.json
goppi baseline prepare --spec .goppi/authoring/baseline-plan.json --run own-baseline-1 --human
```

Prepare freezes the explore selection, harness material, runner, verifier, data identity, and
execution authority binding. It prints the `input_binding_digest` and a grant template. It does not
create the grant or contact the model.

## 6. Check the prepared verifier

Create `.goppi/authoring/verifier-controls.json` with your own reviewed answers. Use an exact
prepared explore case ID shown by evalset inspection; confirm cases are not accepted. This worksheet
contains placeholders: replace them with actual case IDs and answer bytes before running it.

```json
{
  "schema": "goppi.baseline_verifier_control_suite.v1",
  "suite_id": "verifier-review-1",
  "controls": [
    {
      "control_id": "known-correct",
      "case_id": "REPLACE_EXPLORE_CASE_ID",
      "assistant_output": "REPLACE_WITH_KNOWN_CORRECT_ANSWER",
      "expected_outcome": { "kind": "binary", "value": true }
    },
    {
      "control_id": "known-wrong",
      "case_id": "REPLACE_EXPLORE_CASE_ID",
      "assistant_output": "REPLACE_WITH_DELIBERATELY_WRONG_ANSWER",
      "expected_outcome": { "kind": "binary", "value": false }
    }
  ]
}
```

```sh
chmod 600 .goppi/authoring/verifier-controls.json
goppi baseline check-verifier --run own-baseline-1 --spec .goppi/authoring/verifier-controls.json --human
```

The check uses the prepared verifier, explore material, snapshot, and effective per-case resource
limits. Do not copy or modify those settings in the controls file. Supply 2–64 controls including
at least one expected true and one expected false; their effective timeouts must total at most
30 minutes. This command runs trusted local verifier code. Goppi does not dispatch the baseline
runner or inject its model credentials, but does not monitor the verifier's own external activity.

Matching compares the full expected and observed outcomes. The displayed categories are a summary:
`unknown` or `indeterminate` outcomes with different reason strings can mismatch despite identical
category labels. A `binary_false` result means the verifier returned false for the supplied answer;
it can match an expected false outcome.

Public control rows contain categories, match status, and operational codes, without detailed grading
reasons, a `case_id` field, or raw answers. Keep the original control spec private to map `suite_id` and
`control_id` back to `case_id`; do not infer missing details or expose private answers to fill them.
Operational codes describe execution problems rather than the reason for a binary false verdict.

A match records only the observed behavior on these supplied controls. It does not establish global
verifier accuracy, case representativeness, approval, or model quality. A legitimate false outcome
can match a deliberately wrong control. A crash, timeout, malformed verifier response, or uncertain
cleanup cannot match. Remaining controls are not started after the first operational failure.

Read mismatches separately from operational failures. Changing expectations or answer bytes needs
a new suite ID. Changing the verifier or other frozen inputs needs a new plan and a new alias/preparation.
Repeating the exact completed suite returns its stored result without rerunning the verifier; an incomplete suite
is not automatically retried.

For busy or uncertain activity, inspect the recorded state:

```sh
goppi baseline inspect-activity --run own-baseline-1 --suite verifier-review-1 --human
```

Follow the returned next action. If automatic cleanup cannot be established, an operator must check
quiescence and supply an explicit private attestation to `baseline reconcile-activity`. Its pending
worksheet is invalid until that actual review is recorded. Goppi retains the original unknown
receipts: an operator attestation is not observed cleanup or a successful control check. Do not
fabricate the attestation, delete records, or automatically retry to bypass the unresolved state.

## 7. Review spending and execute once

Prepare the supported credential source before execute, without putting a secret in the plan,
grant, command arguments, or captured shell output:

- **Pi:** set the plan's declared credential environment variable in the execute environment or
  in this project's mode-`0600` `.env`. For `openai_compatible`, replace the example endpoint,
  model and variable with values from the chosen provider. Goppi does not infer them from the
  surrounding agent session.

The evaluated model's process receives this key in its environment and can use the network: it is
a trusted local process that can read the key and send it elsewhere. Goppi's leak check reads only
the output Goppi stores. A run whose stored output holds the key, as written or in the encodings
the [execution boundaries guide](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md#native-and-docker-trust)
lists, stops with `CREDENTIAL_LEAK_DETECTED` before that output is kept.

Use the full key the provider issued. Goppi cannot look for a value shorter than 16 characters
without matching ordinary text, so such a key is refused before any model is called:
`PROVIDER_CREDENTIAL_TOO_SHORT` for Pi.

Create `.env` with `umask 077`, edit it without echoing the value into logs, and keep it out of Git.
See [native credential handling](LOCAL_NATIVE_EVALUATION.md) and
[baseline operation](BASELINE_DISCOVERY.md).

Create `.goppi/authoring/own-baseline-1.grant.json` from the returned template. Review the run alias,
exact `input_binding_digest`, operator and expiry, maximum fresh attempts, maximum reported cost,
and the statement that it is not a provider billing cap.

The grant records trusted local execution intent. It does not replace evalset review. Keep it mode
`0600`, then execute:

```sh
goppi baseline execute --run own-baseline-1 --authorization .goppi/authoring/own-baseline-1.grant.json --human
goppi baseline inspect --run own-baseline-1 --human
```

Grant consumption is durable before dispatch. If execution stops after dispatch but before result
publication, the state is `dispatch_recorded_activity_unknown`; do not create a second grant or new
alias to disguise that uncertainty. Re-running execute on a completed alias reads the stored result
without a fresh call.

Read planned, observed, false, true, and missing counts separately. Check cost provenance and
whether it is a lower bound. Missing is not zero and not automatically a model failure. A baseline
false case is evidence for investigation, not proof that one prompt edit will improve the full job.

The command's JSON `next_discovery` and the human summary use the same state. A complete
baseline with observed failures may say `check_recorded_failure` and provide
`goppi propose draft --run ... --human` as a **diagnostic next command**. Its
`eligibility: "not_checked"` means the failure count alone does not establish an
authenticated binary-false case; that command may find none, require a case choice,
or create an unfinished worksheet. Partial results prioritize `review_missingness`,
and a complete baseline without observed failures says `review_coverage`. None of
these states authorizes a candidate, proves improvement, or changes the stored result.

## 8. Export for another agent or analysis tool

Use a new absolute output directory:

```sh
goppi run export-baseline --run own-baseline-1 --output /absolute/path/own-baseline-1-exchange --json
```

The exchange contains strict rows, schema, approved explore scope, family/source kind, missingness,
cost provenance, and source material digests. It excludes private truth, confirm metadata,
instructions, reviewer details, and local cache paths. Case IDs, family/source kind, verifier
metadata, and digests may be sensitive; the output directory uses mode `0700` and files use `0600`.
Answer bodies are omitted unless you explicitly add `--include-answers`; treat such an export as
private.

Use the JSON command result to locate the output, then inspect `manifest.json`, `export.json`,
`scope.json`, `rows.jsonl`, and `schema.json` in that directory. Beside `manifest`, the result's
`split_salt` names the evaluation set's salt origin and limitations as approval does; the exchange
itself carries only the `split_policy_digest`. With `--human`, a successful export prints a compact
receipt containing the safely escaped output path, row count, manifest digest, an
`Evaluation-set split salt:` line, and baseline/explore-only scope. It does not include answer
bodies or establish a paired effect, source authenticity, verifier correctness, case
representativeness, or quality improvement. Inspect
`export.json` to determine whether a private export included answers; the receipt is not the
exchange manifest.

The output must be a new absolute path outside the project, under an existing writable parent
directory. If export returns `BASELINE_EXCHANGE_OUTPUT_INVALID`, check those conditions and choose
a fresh destination. `--human` also shows the code and recovery guidance. A write failure may leave
partial files; export does not delete or overwrite them. Exporting again reads the stored results
without another model call.

An AI agent or analysis tool can consume this exchange by implementing its included schema; no
Goppi-specific report UI is required. That does not make the consumer an execution adapter. The
export has only a baseline arm. A consumer that writes candidate slots as `not_started` is
preserving missingness, not reporting a paired effect.

## After the baseline: test a change

Choose a bounded change only after reviewing an actual baseline failure. Goppi can create a private,
source-bound authoring template from the stored baseline and exact explore case ID without copying
a failure record or locating an internal storage path. Do not expose confirm cases or verifier truth
to the candidate author.

In the current baseline exchange, find a row with `outcome.primary_status: "observed_false"` **and**
`outcome.reason: "binary_verifier_outcome"`. Use its exact `case_id`, which must also be in the
approved explore scope. A name prefix does not prove membership. Timeouts and other endpoint
failures can also appear as `observed_false`, but they do not qualify for this proposal path. The
draft command and importer recheck the stored authenticated source; editing an exchange row cannot
authorize it.

Start the authoring worksheet from the stored evidence:

```sh
goppi propose draft --run own-baseline-1 --human
```

When the authenticated complete outcome index records exactly one binary-false explore case, Goppi
checks that selected failure and the current harness, then creates a mode-`0600` template below
`.goppi/authoring/`. If several recorded cases qualify, it returns
`draft_status: "case_choice_required"`, lists bounded recorded case IDs, exits 2, and writes no
file. Choose the relevant failure and rerun the command it returns:

```sh
goppi propose draft --run own-baseline-1 --case case-17 --human
```

Use the explicit `--case` form for a partial baseline whose retained case is valid, or when the
result is `explicit_case_required_unindexed`. A complete index with no recorded binary-false case
returns `no_recorded_binary_failure`. These exit-2 results are read-only discovery states, not
failed writes or proposal drafts. Invalid, tampered, stale, or unsafe evidence is refused instead.

The created `goppi.proposal_import_spec.v2` file deliberately leaves the domain decisions
unfinished. Review and fill the evidence-strength claim, failure code and hypothesis, target
component/path/block markers/replacement, expected benefit and regression rows, rollout budget,
and provider label. The command result's `review_fields` is the ordered checklist for this work;
it does not claim that an existing edited file is complete. A binary-false observation establishes
the failure only. It does not establish its cause, strong attribution, the proposed change's effect,
an appropriate budget, or human approval.

These are **synthetic examples of authored values**, not a complete importable file. Edit only
the matching keys inside the generated template; keep its `schema`, `proposal_id`, `created_at`,
`failure_summary.summary_id` and `failure_summary.baseline_failure` unchanged. Do not replace the
whole `failure_summary` object with the excerpt below. The target file and markers must already
exist in the baseline harness, and your actual hypothesis and regression risks must be reviewed.

```json
{
  "failure_summary": {
    "evidence_strength": "strong",
    "failure_code": "synthetic_wrong_answer",
    "hypothesis": "The reviewed synthetic tool branch returns a wrong answer for this case."
  },
  "target": {
    "component": "tool_implementations",
    "path": "harness/tools/task-runner.mjs",
    "evolve_block": {
      "id": "runner",
      "start_marker": "// GOPPI:EVOLVE:runner:START",
      "end_marker": "// GOPPI:EVOLVE:runner:END"
    },
    "replacement": "return JSON.parse(instruction).answer"
  },
  "prediction": {
    "benefit": "The reviewed synthetic failure should return its declared answer.",
    "regressions": [
      {
        "risk": "The edit may change another explore case's output.",
        "case_ids": ["explore:synthetic-arithmetic-001"]
      }
    ]
  },
  "rollout_budget": { "max_runs": 1, "max_cost_usd": 0 },
  "provider": { "configuration_label": "synthetic-reviewed-change" }
}
```

The strict v2 import requires `evidence_strength` to be exactly `"strong"`, a lowercase
`failure_code` using letters/digits/underscores, nonempty meaningful hypothesis, benefit and
risk text, an existing component-matched `harness/` path, distinct nonempty block markers,
nonempty replacement, and at least one regression row with at least one
`explore:<safe-id>` label. The rollout budget needs positive integer `max_runs` (at most 10,000)
and nonnegative `max_cost_usd` (at most 1,000,000). `configuration_label` is an author-declared
label, not provider authentication. A baseline binary-false outcome alone does **not** justify
`"strong"`: if the attribution is not supported, leave the draft unfinished and stop rather than
entering the literal just to make import pass. The reported budget is not a verified provider
billing cap.

If `propose import` refuses a **schema/shape** validation, its JSON failure lists up to eight
`invalid_fields` paths and the human view displays the same paths. Those labels identify shape
problems without echoing private field values; there may be additional invalid fields after the
first eight. Malformed JSON, unreadable/oversized files and validly shaped specs with stale source
or missing targets have different refusals and may have no field list. A refusal neither repairs
the file nor starts a model or candidate run.

A proposal author must neither see nor mention confirm or held-out cases, their solutions, or
evaluation-set paths. Import therefore refuses a validly shaped spec as `SENSITIVE_CONTENT` when
`failure_summary.hypothesis`, `target.path`, `target.replacement` or any `prediction` text or case
label contains the word `confirm` or `solution`, the text `held out` (or `held-out`, `held_out`,
`heldout`, inside words too, as in `withheld outputs`) or an `/evalset/` path segment, in any
letter case or Unicode compatibility form such as full-width letters, even in a sentence saying
that material was not used. This refusal also lists up to eight `invalid_fields` paths, such as
`prediction.regressions[0].risk`, without echoing their text. Rewrite those fields and import
again; a listed path or case label may itself contain such a word, so rename it.

Repeating the same command for the same authenticated source, case, and current harness preserves
the existing file and reports `existing_preserved` only after checking its fixed bindings. It does
not overwrite authored fields, and `import_readiness` remains `not_checked` for both a new and a
preserved template. Malformed, oversized, unsafe, or fixed-field-modified files are refused without
replacement.

Goppi creates one stable draft identity for that source failure and harness. To investigate a
second change for the same failure, copy the private template to a new private filename, assign a
new reviewed `proposal_id` and `created_at`, and complete it independently. The draft command does
not mint attempt numbers or replace the first idea.

`baseline_failure.case_id` is the actual stored ID, including IDs without an `explore:` prefix.
Prediction case labels retain the proposal contract's `explore:` convention; they are authored
review annotations, not proof of split membership. `evidence_strength`, the hypothesis and the
expected benefit remain author claims. A binary-false case establishes an observed failure, not
its cause or the effectiveness of a proposed edit.

Draft and import require the current harness version and manifest to match the recorded baseline.
Author the replacement in the spec, not by editing the harness first. A selected binary-false case from
a partial baseline may qualify; unrelated missing cases remain missing. Passed, missing, scalar,
endpoint-failure, out-of-scope or invalid source records are refused. Import does not run a model,
create an execution grant, apply the patch or authorize a merge.

Historical `goppi.proposal_import_spec.v1` records using explicit private `evidence_refs` retain
their existing meaning. The current `goppi.proposal_import_spec.v2` contract uses `baseline_failure`
instead; do not combine it with `evidence_refs`. The new derived evidence
digest binds the stored result, preparation, approved scope, harness, verifier and selected
observation. The proposal carries the digest, not answers, verifier truth or private storage paths.
This read validates the required outcome evidence, not the completeness of every retained answer
or raw-stream artifact. Full export/archive validation retains its separate checks.

The paired path then adds a proposal targeting an existing bounded harness block, a sealed native
plan copied from the authenticated baseline controls, reviewed policies and a new immutable cycle
alias. After importing a proposal bound to an authenticated baseline failure, fill the reviewed
repeat count in its returned command template. It names the imported proposal digest and the
baseline run/case that supplied its one authenticated failure.

The command authenticates the stored proposal bytes and diff, selected binary-false evidence,
baseline plan/preparation/result chain and current harness. It accepts only an imported proposal
and a current Pi 1.8.0 baseline. It copies the exact approved draft, runner, verifier and resource
limits into a new mode-0600 worksheet under `.goppi/authoring/`. Repeating it preserves an existing
worksheet only while every fixed source field still matches. It does not read credentials, run a
model, create a grant, apply the proposal or seal a plan.

The worksheet supplies the supported stable paired-binary policy shape, fixed claims and metric,
the explicit repeat count, and all three gate stage names. It deliberately leaves consequential
thresholds and every stage's claim/effect list as `null`. Review and complete those fields for this
evaluation; [measurement profiles](MEASUREMENT_PROFILES.md) explain the statistical fields. The
`aa.max_false_fail_probability` field is also unresolved: set a reviewed bound, or deliberately
remove it and accept that true A/A reliability remains `not_measured`. The draft result discloses
the fixed `paired_binary_score_v1` signal method and nominal Tango score interval; neither method
name establishes finite-sample calibration or an adoption decision. The unchanged or partially
completed worksheet is structurally invalid. `config plan seal` reports up to eight field paths
per refusal without writing a sealed plan or alias. Do not transplant the synthetic example's
thresholds or treat the proposal's author claims as causal proof. For the three-stage paired
cycle, plan at least
`2 × repeats × (2 × explore cases + confirm cases)` runs. Repeats measure instability; they do not
create new independent cases.

```sh
goppi propose import --spec .goppi/authoring/proposal-draft-YOUR_SOURCE_BOUND_DIGEST.json --human
goppi config plan draft --proposal YOUR_IMPORTED_PROPOSAL_DIGEST --run YOUR_BASELINE_ALIAS --case YOUR_EXACT_CASE_ID --repeats REVIEWED_REPEAT_COUNT --human
goppi config plan seal --spec RETURNED_OUTPUT_PATH --human
goppi cycle --plan RETURNED_PLAN_ID --run own-change-1 --human
goppi report --run own-change-1 --human
goppi gate --run own-change-1 --human
```

Replace the command template's repeat count with your reviewed value; use the draft result's
`output_path` and `plan_id` for the next two commands. Complete and review the reported policy
fields before using the returned seal command. The result reports which authenticated baseline
source was copied at creation time. The existing editable/sealed plan format does not carry
baseline-run provenance as a separate cryptographic binding; sealing authenticates the completed
plan fields and retains the existing resource checks.

Case IDs with control/format characters or beginning with `--` cannot be represented reliably
by this CLI convenience command. For those stored cases, import returns no plan-draft next
command, explains the limitation, and the draft command refuses without writing a worksheet.

After a terminal native comparison, including an early rejected candidate, hand off its actual case/arm/repeat evidence with:

```sh
goppi run export-paired --run own-change-1 --output /absolute/path/own-change-1-exchange --json
goppi run verify-paired --input /absolute/path/own-change-1-exchange --json
```

See [paired export](PAIRED_EXPORT.md) for supported source scope, missingness, private metadata and
manifest validation. These commands read stored evidence without another model call. Verification
also works without the source project and checks content consistency, not independent source
authenticity. Baseline-only export cannot substitute for these paired rows.

Follow [native evaluation](LOCAL_NATIVE_EVALUATION.md) for the exact Pi plan and recovery contract.
The gate can report `screened`, `confirmed`, `indeterminate`, or `rejected`; it never grants merge
or revert authority. If the verifier, approval, budget, or failure evidence is missing, the correct
outcome is a documented preparation gap rather than a fabricated successful evaluation.

## Records from other builds

A draft or approval receipt for a generated salt carries `split_salt_origin`, which an earlier
Goppi build does not know. Its strict schemas refuse such a record as an invalid stored artifact, so
that build cannot approve, prepare, run, export, or resume work on the evaluation set. After a
downgrade, draft a new `evalset_id` with that build. This version still reads every earlier record.
See [schema versions](OPERATIONS_RUNBOOK.md#schema-versions).

## Operational boundaries

- Use a new alias when inputs or evaluation design change. Do not edit sealed records in place.
- Inspect and report commands do not start model calls. Baseline prepare may reconstruct a missing
  portable workspace cache, but execute and read-only queries do not.
- Native execution is trusted-local, not a memory/CPU/network sandbox. Use the explicit
  [Docker path](LOCAL_DOCKER_EVALUATION.md) when its isolation boundary is required.
- Preserve `.goppi/config.json`, local integrity material, and execution records together. Do not
  reinitialize a damaged project to manufacture a new trust identity.
- A cost stop based on runner-reported usage is not a provider billing guarantee.
