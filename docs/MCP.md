# Local MCP and run access

The local stdio adapter supports MCP 2025-06-18, 2025-11-25, and 2026-07-28.
Raw-wire tests cover tool discovery and read-only calls on each protocol;
packed-package smoke covers 2026-07-28, and lifecycle tests cover owned process
cleanup on connection shutdown. An earlier isolated check of the rebuilt local
server on 2026-10-18 passed with Claude Code 2.1.283 (`claude mcp get`: connected) and Codex CLI
0.157.1 (app-server: connected with the five read tools available then). The Claude result establishes
connection only; the Codex result also establishes discovery of the five tools listed
at that date; the later world-check and task read tools were not in that check.
The check used temporary client settings and started no model turn. It does not
establish model-driven tool selection, invocation, or evaluated-runner support. From a
repository checkout with both clients installed, repeat the opt-in check with
`pnpm run test:e2e:agent-clients` under a supported Node (24.x, or 26.15.1 and later 26.x) after building.

On 2026-12-15, the installed `0.0.4` candidate connected through Claude Code 2.1.341 with isolated
local settings. An independent stdio client listed eight default tools. It called
`goppi_list_runs`, `goppi_get_execution_state`, and `goppi_inspect_project`. The server refused
`goppi_evaluate_plan` without `--allow-execution`. The client observed no network request.
The CLI accepted a synthetic evaluation draft in the same local session without a provider key.
An installed CLI fixture submitted a local patch and read a fake-Docker result. MCP does not expose
draft or patch submission tools. These checks did not start a Claude model turn or test Codex
or Cursor on this candidate.

Goppi uses the same stored cycle evaluation results from the CLI, Pi, and MCP. A run
alias is the user-facing identifier; callers do not need to copy artifact digests.
New native and Docker cycles always use a `goppi.local_run_reservation.v3`
reservation and a `goppi.local_run_result.v4` terminal result. No CLI or MCP
argument selects a reservation or result generation.

## Find an evaluation

```sh
goppi run list --human
goppi run show --run demo-1 --human
goppi run show --run demo-1 --include-attempts --human
goppi run diagnose --run demo-1 --human
```

In Pi, use `/goppi-runs` or `/goppi-runs show --run demo-1`. These commands read
stored evidence. A reservation without a final result has **activity unknown**:
it may have been interrupted or may still be executing. Listing a run never
starts or resumes evaluation.

For external imports, use `/goppi-external` or `/goppi-external show --import <alias>` in Pi. These commands read stored state. They do not attach, grade, or run an external agent. Use the CLI for authorized write steps.

Sealed v4 results remain readable without their live observation, transport-wait,
resume-replay, or inventory-presence entries. This version refuses each comparison run
of Goppi 0.0.6 or earlier, finished or not, with `VERSION_NOT_READ`. Read such a run with
the version that made it. Result-bound evidence is still required: for example, replay of a paused
result fails closed when its authenticated fixed execution scope is missing or
invalid.
For current v4 runs, a missing stage artifact/reference copy also makes list, show,
diagnose and report refuse a complete review state; the read does not repair it.

If an initialized project has no stored runs, `goppi_list_runs` suggests the
explicit `goppi try --human` command as a **synthetic local example**. The
structured next action requires a user decision; the read tool does not run it
or claim that the project is ready for a real evaluation. Missing or invalid
projects and incomplete run inventories do not receive this suggestion.

An unfinished comparison run of Goppi 0.0.6 or earlier receives no evaluate action, and
this version cannot show its state. `goppi_list_runs` gives it as `invalid`. Inspect it with
the version that started it. An unfinished v3 reservation receives an
evaluate action only when its authenticated inventory-presence marker and all
three private inventory directories are valid, and, for a run that starts
goppi's fixed programs, when the marker records the current fixed program
version. A valid marker that records another version gives the run its
execution state and a new alias instead. That marker
proves directory presence and the recorded version only; it does not prove a
complete record roster, producer provenance, observation truth, liveness,
cleanup, or billing settlement.

For a valid unfinished v3 reservation, the action carries the alias and the plan
digest already sealed by the reservation. Its immutable identity also covers the
workspace snapshots, so another plan or a moved harness is refused as an identity
conflict. The action sets **requires user decision** because resuming may spend
local execution and model budget.

A missing or invalid marker, or a missing, symlinked, or non-private required
directory, reports `inventory_coverage_unavailable` and provides no evaluate
action. Preserve `.goppi/` and `.goppi/local-integrity/key.json`, then inspect
`goppi_get_execution_state` for possible prior charges before choosing a new
alias.

`goppi run diagnose` prints a bundle for a support request: versions, digests, storage state and
reason codes, and nothing else. Every field is declared as a digest, an enumerated value or a
version string and the shape refuses any other, so there is no field for a prompt, a model answer,
verifier text, an environment value or a credential. It is a CLI command; the MCP server does not
expose it. See the [operations runbook](OPERATIONS_RUNBOOK.md).

For noninteractive CLI automation, use `--json-envelope` with the application
commands (`init`, `doctor`, `config`, `evalset`, `run`, `measure`, `gate`, `propose`,
`report`, and `cycle`) to receive the full sealed `goppi.command_result.v1` on
standard output. The commands an MCP read tool mirrors print that tool's agent result
(`goppi.agent_result.v1`, see [Agent results](#agent-results)) for the same arguments instead,
argument values the tool refuses included: `run list`, `run show` and `run state`, whose subject
is that command result and whose `--json` still prints the command result itself, and
`task list`, `task show`, `task check`, `task result` and `world show-check`.
`world show-attempt` and `world show-observation` retain their raw JSON and human reads, but no
longer accept `--json-envelope`. Malformed flags stay usage errors. `aa --json-envelope` has its own
`goppi.local_aa_command_result.v1` schema; the `try` composite accepts
`--json` instead. A completed application command exits 0, incomplete setup
exits 2, and a refused command or usage error exits 3. `goppi cycle` and
`goppi baseline execute` also exit 3 with the status `refused` after a run that
is finished and stored, for example with `RUN_MEASURED_NOTHING` or
`CLAUDE_API_KEY_REFUSED`. That run can have cost money, and its alias is used.
Read `data.failure_code` and `data.remediation` before you start another run.
Interrupted local
execution may exit 130 (SIGINT) or 143 (SIGTERM). The command result's
`exit_code` matches the process status, except `gate` may use its quality exit
code. Parse the result even on a nonzero exit and inspect `status`, `code`, and
`data`; for example, `doctor` includes `remediation_command` on failed checks.
Application-command usage errors write a separate JSON error to standard error.
They write no result to standard output. Guided task and world CLI errors use
`goppi.cli_error.v2`. Live `task policy`, `task grant`, and pre-dispatch `task run`
refusals use it too. Default `world show-check` refusals use it.
The strict schema is packaged at `resources/cli-error/cli_error.v2.schema.json`.
Remediation is fixed for each error code and next action. The live refusals keep
grant consumption, provider contact, and host diagnostic fields in the error.
Use `world show-check --json-envelope` to read the complete
`goppi.agent_result.v1`, including a saved subject when one exists.
Dispatched task results keep their existing standard-output format.
`task submit` keeps its separate semantic report format.
Stored `goppi.command_result.v1` results also remain separate, including valid
and refused `run verify-paired` results. Command completion and candidate
assessment are separate. A generated report can show an indeterminate or
rejected candidate.

`goppi task result --private` is a separate evaluator-only CLI projection. It can disclose verified
candidate stdout and stderr bytes as base64 and therefore has no MCP tool, agent-result envelope,
human form, or paging form. `goppi_get_task`, `task show`, `task check`, public `task result`, and all
of their text and envelope forms continue to expose only the candidate-output state, size, and
sealed record digest.

## Connect an AI client

Use Node 24.x, or 26.15.1 and later 26.x, and a client that supports MCP **2025-06-18**, **2025-11-25**, or
**2026-07-28**. Start one server for one project:

```sh
goppi mcp --project /absolute/path/to/project
```

Pass the project's actual path. Startup always refuses a project path that is itself a symlink. It
also refuses an ancestor symlink whose directory entry is writable by the effective process; use
the link's actual target instead.
Static macOS aliases such as `/tmp` and `/var` remain supported. This check interprets effective
uid/gid, supplementary groups, and POSIX mode bits for a stable startup path. It does not model
root capabilities, ACLs, network-filesystem policy, or every same-user path race after startup.

The terminal CLI is the direct command path, while stdio MCP lets a configured client invoke
structured Goppi tools. An evaluated runner is the separate agent process that Goppi starts under
an approved plan. Connecting Codex or Claude Code to MCP does not make that client an evaluated
runner.

The default tools inspect the project, validate a sealed plan, list runs,
show a stored run, and read a model-free task-world Docker probe attempt.
They do not require a running Docker daemon or model API
credentials. Tool arguments cannot switch the project or execute shell commands.

Register a reviewed local source build with current Claude Code or Codex CLI from the
client project that will use it. Replace both absolute paths. Claude's `local` scope is
the default and keeps this registration local to that project; its `user` and `project`
scopes have wider or shared configuration effects. Current Codex CLI uses the stdio
launcher after `--` and has no corresponding scope flag.

```sh
claude mcp add --scope local goppi -- node /absolute/path/to/goppi/dist/cli.mjs mcp --project /absolute/path/to/project
codex mcp add goppi -- node /absolute/path/to/goppi/dist/cli.mjs mcp --project /absolute/path/to/project
```

For an installed reviewed package, use its absolute executable path in place of the
`node /absolute/path/to/goppi/dist/cli.mjs` launcher. In either form, one server is bound
to the one absolute project path supplied at startup. Do not put credentials in the
registration command or client configuration.

The equivalent command/args shape is:

```json
{
  "command": "node",
  "args": [
    "/absolute/path/to/goppi/dist/cli.mjs",
    "mcp",
    "--project",
    "/absolute/path/to/project"
  ]
}
```

Explicitly add `--allow-execution` at server startup to expose
`goppi_evaluate_plan`. This tool accepts a sealed plan and run alias. Seal plans via CLI.
Only a self-improvement gate may use policy v2. Seal with `--for-self-improvement-gate`
and explicitly pass `for_self_improvement_gate: true` to evaluate or resume it. Without
both statements the operation returns `VERSION_ONLY_FOR_THE_GATE`.
Replaying a completed result is a read and requires neither statement. Evaluate and resume a
sealed policy v3 plan without the gate flag. `goppi_get_run` returns a fresh
`goppi.local_run_view.v7` for an authenticated comparison. Its classification and the decision
in `goppi_get_execution_state` name the comparison result. Read the reason, decided stage,
failed screen claims, mixed order, excluded repeats and notices in the view. The separate gate
refuses without an Eosa check, even for `better`. The self-improvement gate keeps view v6.
The tool uses the
native runtime, approval evidence, budgets, and credential resolver.
Credentials belong in the private project environment, never in tool arguments
or the client configuration. Startup execution permission does not authorize
merging, reverting, or approving an evaluation set.

A native Pi plan needs a Pi that [you install](QUICKSTART.en.md#install-pi). The server looks for it
with its own `PATH` and `GOPPI_PI_EXECUTABLE`. A client can start the server with a different `PATH`
than your terminal has. If the server does not find your Pi, set `GOPPI_PI_EXECUTABLE` to the
absolute path of the `pi` command in the client's environment settings for this server. Then restart
the server.

The read-only default and `--allow-execution` limit only the tools exposed by this Goppi
server. They do not remove a client's separate terminal, Bash, filesystem, or other MCP
permissions. A sealed plan and client permission prompt are not a sandbox or independent
attestation: the Goppi server, native runner, and verifier remain trusted code running with
the host user's access. Local integrity checks do not protect against a malicious concurrent
process with the same user identity.

Keep the client, Goppi server, and native execution path in the same supported macOS or Linux
environment. Native Windows execution is refused. WSL2 is an unverified compatibility path; no mixed
Windows-to-Linux wrapper is documented as tested.

Client-owned launcher and permission settings are documented in the
[Codex CLI reference](https://learn.chatgpt.com/docs/cli/reference) and
[Claude Code MCP guide](https://code.claude.com/docs/en/mcp). Those client settings do not extend
Goppi's runtime support or establish isolation inside the server.

## Tools and the shortest workflow

<!-- goppi:mcp-tools:start -->
| Tool | Arguments | Result |
| --- | --- | --- |
| `goppi_inspect_project` | none | Project state, checks, execution readiness limits and next actions. |
| `goppi_get_world_check` | `attempt_id` | The attempt, observation state, limits and next actions. |
| `goppi_list_tasks` | optional `limit`, optional `cursor` | A bounded page of task IDs; next action continues. |
| `goppi_get_task` | `task_id`, optional `check_workspace`, optional `paths_offset` | Verdict, limits, next action, result and paged changed paths. Limits: a file review is an unverified operator declaration and an accept stays local and unverified. No merge approval. |
| `goppi_list_external` | none | The aliases and the next read action. |
| `goppi_get_external` | `import_alias` | The state, mismatch count or staged gates, evidence limits and next human review action. |
| `goppi_validate_plan` | `plan` | Validity and evaluate arguments. Execution requires user decision and startup permission, else use CLI. |
| `goppi_list_runs` | optional `limit`, optional `cursor` | Paged aliases, storage states, classifications and continuation action. |
| `goppi_get_run` | `run_alias`, optional `include_attempts` | The gate classification or comparison result, limits and next actions. Only subject.data.storage_state=complete includes a locally authenticated stored result. See subject.data.view.evidence_scope for stage source binding. No merge approval. |
| `goppi_get_execution_state` | `run_alias` | Stored result record state, decision, resume_possible and may_have_charged. Activity, cleanup and billing remain unknown. |
| `goppi_evaluate_plan` | `plan`, optional `for_self_improvement_gate`, `run_alias` | Classification or failure code and next actions. Reuse run_alias to recover. Never approves merges or evaluation sets. (execution profile only) |
<!-- goppi:mcp-tools:end -->

### Agent results

Every tool returns one agent result, `goppi.agent_result.v1`, as its `structuredContent`, and its
one `content` text block is that result as printable JSON: it parses to the same value, and every
control, formatting and line separator character, which only its strings hold, is written as its
`\uXXXX` escape. A client that passes either part to the model passes the same facts, and a name
the candidate chose reaches a reader of the text neither as a line break nor as bidirectional
formatting. A tool error is the same envelope with `isError: true`. Each tool's `outputSchema` is
the envelope narrowed to its `operation`: the verdict its operation can state and the errors it
can end in. It is one self-contained JSON Schema 2020-12 document whose only `$defs` entry is
the JSON value that the action arguments and the subject reference. The CLI commands a tool
mirrors print, with `--json-envelope`, the same text the default read-only server returns for the
same arguments, followed by a newline, refusals of those arguments included.

- `status` says whether the call did its job: `complete` or `pending`, or a tool error
  (`blocked`, `refused`, `not_found`, `unavailable`). An unknown run alias, task or attempt is
  `not_found`; a run, task or attempt record that cannot be read or verified is `unavailable`.
  The execution state of such a run still answers, with `result_record: invalid`.
- `verdict` says what the evidence shows, for the run, plan and task reads and the evaluation:
  `run_classification`, `plan_validity` or `task_acceptance` with its value, its authority (for
  example `local_controls_unverified` for a task verdict or `local_result_authenticated` for a
  verified local run result) and the reason codes that explain the value, from one vocabulary
  per kind: a task's attempt reason and, for an attempt that did not complete, its outcome
  (`attempt_outcome_timeout`, ...); a plan check's reasons; `run_unfinished` for a reserved run,
  with `run_fixed_program_changed` when it cannot resume under the current fixed programs. A
  code that only says how a record is stored is no reason. Lists, the project inspection, the
  execution state and the world reads carry none.
- `limits` holds the constants `merge_authorized: false` and `human_review: "required"`, also
  constants of every `outputSchema`, and the codes of what the result does not establish, such as
  `not_merge_approval` on every result, `acceptance_local_unverified`, `activity_unknown` or
  `billing_settlement_unknown`.
- `next_actions` names each next step from one registry with who may take it (`agent`,
  `operator` or `person`, a hint and no security boundary), its effects, whether it is
  irreversible and whether it needs a user decision, which every step that changes anything does.
  Spending model budget, as `evaluate` does, cannot be undone. `via` gives the tool and the
  arguments it takes, `available` when this server registers the tool, then the CLI command; a
  tool this server lacks, such as `goppi_evaluate_plan` in the read-only profile, is always followed by
  its CLI command. A step with neither says why, for example `human_judgment`. A command line
  with an angle-bracket word names a value only its operator chooses. A CLI step's `argv` is an
  argument vector: start it as it is, in its `cwd` when one is given (the project an application
  command reads from its working directory), and never join it into a shell string.
- `error` holds a registry code with its category and retry rule. `MCP_INPUT_INVALID` answers
  arguments outside the input schema and argument values the call cannot use: a page offset past
  the last path, a plan alias no sealed plan has, a cursor no page of the list named.
  `MCP_SERVER_BUSY` names the same call again as its next step, with that call's own effects, so
  a busy evaluation's retry is the operator's budget-spending `evaluate`. `MCP_RESULT_TOO_LARGE`
  names a narrower call and an operator's CLI read of the whole result (`read_with_cli`);
  `MCP_RESULT_INVALID` a read whose result could not be read or verified; `MCP_EVALUATION_FAILED`
  an evaluation that failed after it started, whose activity and charges stay unknown. A lookup
  ends in `run_not_found`, `run_read_failed`, `task_not_found`, `task_read_failed`,
  `task_list_failed` or a `world_*` code. A refused evaluation ends in its failure's family:
  `EVALUATION_BUDGET_EXCEEDED`, `EVALUATION_TIME_LIMIT`, `EVALUATION_CANCELLED`,
  `EVALUATION_INFRASTRUCTURE_UNAVAILABLE` or `EVALUATION_EVIDENCE_UNVERIFIABLE`, which is never
  retried after a change. A run alias that goppi's current fixed programs cannot resume ends in
  `EVALUATION_RUN_PROGRAM_CHANGED`, whose next actions are the run's execution state and then a new
  alias; a run alias another evaluation holds ends in `MCP_EVALUATION_IN_PROGRESS`, the error this
  server also gives a second call for an alias it is evaluating itself. A Docker create whose
  outcome goppi could not settle ends in `EVALUATION_RECOVERY_REQUIRED`. The run has no terminal
  result and Docker may have started its container. Its next actions are the run's execution state
  and then the same evaluation with the same plan and alias. Repeat the evaluation only after any
  command still using the run ends. The recovery removes a late container without starting it,
  and it never creates another container. Any other failure is
  `COMMAND_FAILED`. Other input, isolation or trust refusals keep their command code.
  If a native Pi plan finds no Pi that Goppi can use, `goppi_validate_plan` and
  `goppi_evaluate_plan` end in `NATIVE_PI_NOT_FOUND`, `NATIVE_PI_VERSION_UNSUPPORTED` or
  `NATIVE_PI_INSTALLATION_INVALID`, with status `blocked`. This result is not a verdict on the plan.
  The next action is `install_pi`, which a person does, and `subject.data.remediation` has the
  install command. Do not change the plan.
  If a Pi file changed while Goppi read it, both tools end in `NATIVE_PI_RUNTIME_CHANGED`, also with
  status `blocked` and no verdict. The error is `after_wait`, and the next action is the same call.
  Wait until other package installations are complete, then make the call again.
  If the plan has a different Pi profile identity, `goppi_evaluate_plan` ends in
  `NATIVE_PI_PROFILE_IDENTITY_MISMATCH`, and `goppi_validate_plan` gives the verdict `invalid` with that
  reason code. `subject.data.remediation` tells how
  to install Pi again first, because damaged Pi files also change the identity, and how to make a new
  plan if the result stays the same.
  If the run alias belongs to a run that another plan, Goppi version or input started,
  `goppi_evaluate_plan` ends in `LOCAL_RUN_IDENTITY_CONFLICT`. Its next actions are the run's
  execution state and then a new run alias.
  The failure code stays in the summary and the subject.
  Every error names at least one next action.
- `summary` is the first line `--human` prints for the same result, and `subject` is the read
  model itself, byte for byte what `--json` prints. `sealed_refs` names the sealed records the
  result rests on by digest, and `evidence` the project-relative locations a run result points
  to, which are pointers, not proof (`evidence_refs_not_proof`).
- The subject's fields and states are declared by its own contract, which the subject's `schema`
  and its `sealed_refs` entry with role `subject` name, such as `goppi.task_world_task_result.v1`
  for `goppi_get_task`, whose `attempt_trace` states are listed below; the `outputSchema` declares
  the envelope and leaves the subject as JSON. A paged subject names the whole result it is part
  of as its `paged_result`. A result too large for one MCP frame comes without its subject, with
  the limit `subject_omitted`, and its first next action reads it with the CLI.

To inspect `goppi world check-docker` from an AI client, start its MCP server with
`--project` set to the **same evidence directory** passed to the CLI check's
`--project`, then call `goppi_get_world_check` with the printed attempt ID. This one read
returns the retained attempt status and, when recorded, its bound two-file observation and delta.
The equivalent CLI read is `goppi world show-check --project <evidence-directory> --attempt <id>`;
neither path starts or recovers execution. The older `world show-attempt` and
`world show-observation` commands remain available for raw journal and observation inspection.
For a failed attempt with no observation, the combined read says `not_recorded`. A successful
attempt without its observation is `WORLD_CHECK_INCOMPLETE` and preserves the verified attempt
while asking for a later recheck. The same code answers when a folder of the attempt moved while
Goppi looked for it: nothing is known about the record yet, so ask again. A damaged observation is
unavailable and asks to preserve evidence. An absent observation does not prove no Docker attempt
ran. The observation is not producer-authenticated, an AI run, or an independently approved acceptance result. No MCP tool
currently starts a coding task world.

After `goppi task create`, use `goppi_list_tasks` if the output was interrupted,
continue with `next_cursor` until the desired ID is found, then call
`goppi_get_task` with that ID. The list's next action carries the cursor of the next page. Project read access reveals task existence and
IDs through these tools; keep the project directory private when that metadata
is sensitive. Set
`check_workspace:true` to recheck the selected workspace against the stored
private manifest and Git history. The recheck reads the workspace's `.git` only as
data, through a bare Git directory that Goppi writes owner-only beside the workspace
and removes afterwards; it writes nothing in the workspace or the project. A process
that dies during the recheck leaves that directory behind. The tool's agent result carries
the task result read model that `goppi task result` prints as its subject. Its `view` is
the same blocked application view
as `goppi task show`, or `goppi task check` with `check_workspace:true`; its
`missing` list names whichever content review, independent acceptance, execution
policy, and workspace integrity gates remain. The result's summary is the first line that
`goppi task show --human` and `goppi task result --human` print, and `goppi task show`, `check` or
`result` with `--json-envelope` print the result itself; both hosts name the project by its
canonical path. An unknown task ID is a tool error (`isError: true`) with status `not_found`,
code `task_not_found` and the next action `list_tasks`, and a record that cannot be read or
verified one with status `unavailable`, code `task_read_failed` and `preserve_evidence`. Its
summary is the lookup text the CLI prints, which starts with
`status=not_found code=task_not_found next_action=list_tasks` or
`status=unavailable code=task_read_failed next_action=preserve_evidence`. The CLI
reports a `--task` value that is not a task ID as such an unknown task and shows
it only as an escaped JSON string, cut to 64 characters after escaping. With `--json-envelope`
the command prints what `goppi_get_task` returns for that value: invalid input.
An `acceptable` file-review declaration is shown only as
`operator_declared_unverified`; the tool cannot authenticate the reviewer or
authorize agent access. The private reference fix, reviewer label, and review
reason are not included in the MCP result. `task files` and `task review` remain
operator CLI commands. `task resume` does not run an agent.

`goppi_get_task` also reports the count and stage of private acceptance test IDs.
`sealed_uncalibrated` means an approved local review was frozen before a Goppi
coding attempt, with distinct **declared** author/reviewer labels. The evaluator
can use `goppi task test calibrate` to run local base/reference/known-wrong and
optional alternative controls, then read `task test result`. A matching matrix is
`controls_match_local_unverified`: reviewer identity and pre-patch independence
are not authenticated. The hidden script, raw control output and private review
notes are not in MCP. The tool still lists `independent_acceptance` as missing
and readiness as `blocked`; no MCP tool starts calibration or a coding attempt.
Operators use `task test show --private` or `result --private` only on the
evaluator side, away from the evaluated agent.

The result's `view` is the same view as `goppi task show`/`check`, including
`execution_gate` for the task's single Pi attempt: `not_prepared`,
`policy_prepared`, `grant_claimed_not_started`, `attempt_in_progress`,
`attempt_owner_other_host`, `attempt_recovery_needed`, `attempt_recorded` with
`attempt_outcome`, or `execution_evidence_invalid` when the stored policy, grant,
claim, or Docker journal cannot be verified against this task and build, or a
sealing outcome or acceptance record exists before the attempt is recorded. The
view also states `policy_attempt`, `agent_execution`, and `model_execution`.
Under another account, host, or host key than the live policy's, whose host
records alone can show its attempt still available, an attempt the project has
not claimed is `decided_on_policy_host` and a ready task's next action is
`run_on_policy_host`, for which this host names no command (an expired recorded
grant still reads `recorded_grant_expired` with `create_new_task`). On every host,
while its records verify and neither the project nor the host records read there show
its attempt claimed or consumed, a live policy sealed for a model this build no longer
starts (a historical policy v2) reads `model_retired` with
`create_new_task`: its attempt never runs, and only a new task, whose policy names the
live model, can try again. A
fixture-provider rehearsal records `not_performed_fixture_provider`: it is not a
model run, and its workspace delta is unattributed. `patch_receipt` says whether
that delta is sealed for the sealed acceptance test: `not_applicable` (no concluded
attempt), `not_eligible` (no completed exit 0 with a removed cleanup and a delta
inside the allowed paths and the 16 MiB seal cap, or a recorded refusal because the
stopped attempt copy, its `.git` placeholder, or its Pi controls changed after the
run, which names `preserve_evidence`), `not_sealed`, `sealed`, or `unknown` when the
seal, its refusal, the claim it binds, or the execution evidence cannot be verified.
A changed task workspace, or an input the seal could not read now, is not
recorded; before the seal the view names `repair_workspace` once a check has seen
a changed task workspace, and a sealed patch, tested on the task's base blobs,
never does. A candidate that leaves enough empty directories to push the seal's
reread past its time cap can keep its patch `not_sealed` that way, never sealed or
accepted. `acceptance_run` reports the sealed test's run on the sealed bytes:
`not_applicable`, `not_run` (nothing ran, or the newest run's start was not
observed as Docker reports it; at most three runs are started in all),
`in_progress` (a run is journaled without a record: a concluded run is recorded by
the next evaluation; an unfinished one stays in progress while a process with its
owner's PID exists on this host, so a reused PID holds it, and one whose owner was
recorded on another host never finishes on this host),
`observed_accept_local_unverified`, `observed_reject`, `apply_failed` (the patch
left no file to test), or `unknown` (any started run that ended without a verdict,
including one whose evaluator died while it ran, is final, even when only a
transient failure kept its input check from being resumed). An accept stays local
and unverified: the candidate's code runs in the hidden test's own Node process and
could forge or disable the verdict; it can also read the hidden test there, so the
evaluator-only record's raw output can hold test material. It grants no merge
authority. The test source, its raw output, and verdict reasons are never in the
MCP result. No MCP tool or CLI command in this build starts, claims or prepares
a Pi attempt, so `run_attempt` names a step without a command. `evaluate_attempt`
is the operator's `goppi task evaluate`, which seals the patch and runs the sealed
test once in local Docker; MCP cannot evaluate in this build. `inspect_attempt_result`
is this result. When `next_action` is `recover_attempt`, an operator runs
`goppi task recover`; it stops and records the attempt, never restarts Pi or the
gateway, and refuses while the recorded owner's PID exists on this host or the
owner was recorded on another host. MCP never recovers. The agent result names the view's
`next_action` as its first next action, with the operator's command line where one exists.

Beside the view, the result's `attempt` holds what the view does not: the attempt
and acceptance attempt IDs, provider, exit code, cleanup, binding check, the
unattributed delta with its `changed_paths` and `scope_violations`, the gateway
ledger counts, and `reason_code` (why the patch cannot be sealed, how the sealed
test's run ended, or that the evaluation records cannot be verified). A live agent that ran out
of a gateway budget never finished, so the patch is not evaluated, as after a timeout.
`reason_code` names the budget and so the next step, in a new task since a task has one
attempt: `request_limit_reached` (raise `max_gateway_requests` in its policy and grant alike,
for example twice as many, at most 100), `request_bytes_exceeded` (one request, as received or
once normalized, was over `max_gateway_request_bytes`; raise it, for example twice as large, at
most 524,288) or `exchange_budget_exceeded` (requests and responses together, or one response
alone, passed this build's fixed 524,288-byte exchange, which no policy field raises; split the
change into smaller tasks, as at a field's maximum). Every request and response shares that
exchange budget, so a raised limit may still end there. The result's `next_actions` then add
`create_new_task` after the view's own `inspect_attempt_result`. A sealed patch whose evaluation
the executor refused before any run shows `acceptance_run: not_run` with that refusal's
lower-cased executor code as `reason_code` (such as `docker_unavailable`, also when the daemon
does not answer, `image_unavailable`, `image_identity_mismatch` or `aborted`) until a later
evaluation runs it; the next action stays `evaluate_attempt`. If the refusal record cannot be
written, the `goppi task evaluate` call returns `evaluation_record_unavailable`; an unreadable or
invalid record yields `evaluation_evidence_invalid` and `preserve_evidence`.

The workload deadline is separate from those gateway budgets. A live ledger reason
`attempt.live.model_completion.reason: deadline` records that the gateway's configured workload
deadline was reached; the human result names the limit and new-task path, while `goppi_get_task`
adds `create_new_task` after `inspect_attempt_result`. `attempt.outcome: timeout` alone only says
the attempt did not complete; it does not identify which limit ended it, so the result does not
claim `workload_timeout_ms` was spent or add `create_new_task` for that reason.

For a live attempt (`provider: openai_compatible`, started by `goppi task run`; MCP starts nothing),
`attempt.live` adds its separately sealed outcome dimensions: `provider_contact`
(`not_contacted`, `contact_unknown_after_forward`, `http_response_received` with its
status, `unknown` or `pending`), `model_completion` (`incomplete` with the gateway's refusal as
its reason even when a first request was refused before any contact), the gateway's credential
scan `q5`,
`workspace_quota`, `collection`, the `programs` that ran and `evidence`, which is
`test_profile_not_live_evidence` when an internal test profile replaced them. Its fixture
ledger counts are absent; an HTTP response alone is never model success, and the live attempt
measures no cost. Wherever a live policy is stored and the attempt's records verify (every
execution gate of such a task but `execution_evidence_invalid`),
`attempt.declared_reported_cost` names the reported cost that policy declares, in the shape
`goppi task policy` prints it:
`max_reported_cost_usd`, `measurement: not_measured` and
`reported_cost_is_not_provider_billing_cap: true`. A grant's own declaration, at most the
policy's, is not in the result. It is a declaration, not a limit and not a provider billing cap.
`world_prediction` is `not_bound`: no world prediction is bound to a task in this
build, so no prediction judgment exists. `limits` holds what no verdict
establishes: `acceptance_authority: local_controls_unverified`,
`merge_authorized: false`, `verdict_integrity` and
`producer_authenticity: project_local_not_established`. `verdict_integrity` is
`candidate_code_outside_judge_container`, since every new test runs the candidate's code
in an exercise container and its judge in a separate one on the exercise's observation
alone; the candidate's code still controls that observation. A task whose sealed test
is of the retired profile, which ran the hidden test in the candidate code's process,
reports `independent_acceptance: profile_retired`, the next action `create_new_task` and
`candidate_code_shares_test_process`. `attempt_trace`
names the raw candidate output and gateway exchange by state, size and digest
only, never their bytes. The candidate output is what the attempt's local journal
keeps, as its one store reader judges it against the receipt: `recorded`, with
the bytes the candidate wrote on stdout and stderr as `size_bytes` and the
content digest of the private record that keeps them as `sha256`; `withheld`,
when a credential was detected or the scan could not complete, so only the digest
is kept; `not_recorded`, when the receipt vouches for output that a journal
written before this record existed kept no copy of; `not_available`, when no
output is vouched for or kept, also while an attempt still runs before its
record; `not_vouched`, when a record exists that no receipt vouches for, also
between that record and the receipt of a running attempt; or `invalid`, when the
record or its journal fails verification. Only `recorded` names a size and only
`recorded` and `withheld` a digest. A fixture attempt of profile v1 records no gateway exchange, so its
`gateway_exchange` is `not_recorded`; a live exchange side that holds no bytes is
`response_missing`, and its ledger, not this trace, says whether contact is unknown. The agent result states the
verdict as `task_acceptance` with the acceptance run as its value, the attempt's reason code
and the authority `local_controls_unverified`, and its limits as the codes
`acceptance_local_unverified`, `delta_unattributed`, `producer_origin_not_established`,
`world_prediction_not_bound`, `candidate_code_shares_test_process` for a retired task only
and, for a declared file review, `file_review_unverified`.

The text's first line, and the result's summary, is `evaluation=<concluded|pending|blocked>
verdict=<acceptance_run> merge_authorized=false`. `evaluation` is the reading `goppi task
evaluate` uses for its exit status: `concluded` once the sealed patch's run is recorded,
whatever its verdict; `pending` while the patch can still be sealed or its run has not
concluded; `blocked` otherwise. It is not the agent result's `status`, which says only that the
read did its job. Every judgment, limit and next-action sentence is built from Goppi's own codes
and counts. Paths in the delta are the candidate's choice, so the `--human` text shows them only
in its last two lines, `Changed paths` and `Scope violations`, each labelled as chosen by the
candidate and unverified, as escaped JSON strings with control and bidirectional formatting
characters escaped, at most 20 names and 1,000 characters each. The agent result's text block,
which is JSON, writes them escaped too, as it writes every string, and so does
`--json-envelope`; only the structured content and `--json` carry them as the candidate wrote
them.

The agent result's subject holds both path lists whole while they fit one page: at most 100 paths
of each list and at most 16,000 characters of paths across both, as the text writes them escaped.
A page ends at whichever it reaches first, so a page of long or heavily escaped names holds fewer
paths. A longer delta is paged: the subject is then a `goppi.task_world_task_result_page.v1` page
with `result_digest`, the sealed result's digest; `paths_offset`, both bounds as `paths_limit` and
`path_characters_limit`, `paths_total`, `scope_violations_total` and `paths_digest`, the digest of
both whole lists (`goppi:task-result-paths:v1` over their canonical JSON); `next_paths_offset`;
`result`, the read model without its digest and with each list cut to the page; and its own
`content_digest` (`goppi:task-world-task-result-page:v1`). Its `sealed_refs` name the page as
`subject` and the sealed whole result as `paged_result`. The next action reads the next page with
`paths_offset`, and the limits add `subject_paged`. A checked first page keeps
`check_workspace:true` in that next action and uses `goppi task check --json-envelope` as its CLI
equivalent; an unchecked first page stays unchecked. Follow the returned action to keep the
workspace-check state and whole-result digest consistent across pages. A `paths_offset` at or past the end of the
longer list is invalid input, except 0 for a delta without paths. With 27-character paths a
result, whose text and structured content each hold the envelope, took about 7,900 characters
with 2 changed paths, 14,000 with 100 and 16,100 for any longer delta's page, against about
158,500 for 5,100 paths whole before paging. A worst case, 100 names of 500 characters made of
`"` or of line separators in both lists, took 13 or 50 pages whose text is at most 20,730
characters (58,000 bytes a frame). `goppi task result` and its `--json` still print the whole
result, and `goppi task result --json-envelope --paths-offset <n>` prints the page the tool
returns for that offset.

A Pi delta of more than 5,100 changed paths is recorded with `delta_status: unavailable`
and a bounded scope-violation witness rather than being truncated into a successful result.
`goppi task show`, `check`, `result` and `goppi_get_task` present no changed-path list and
the one known scope violation; the patch is `not_eligible`. Historical v1 observations above
this limit remain readable with their original digest and receive the same bounded public
projection. The new v2 observation's total counts and firstness are claims of the local writer:
the reader checks the witness against the reserved base and allowed paths, but cannot reconstruct
every changed file from that bounded record.

For an existing evaluation, list runs and retrieve the desired alias. For a new
evaluation, inspect the project, validate the already sealed plan, then evaluate
with an explicit alias. Drafting an evaluation set and approving its verifier
remain explicit CLI/human steps. MCP does not manufacture missing approval or
turn an incomplete setup into a valid experiment. Evaluation never automatically
approves, merges, reverts, publishes, or deploys a candidate.

`goppi_get_run` returns the stable `goppi.run_get_result.v1` data, in its subject's `data`, when
`include_attempts` is omitted or false. With `include_attempts: true`, it returns
`goppi.run_get_result.v2` and an `attempt_diagnostics` projection.
Its verdict is the run's classification once a verified local result exists
(`local_result_authenticated`) and `unfinished`, with the reason `run_unfinished`, for a reserved
run. A reserved run that goppi's current fixed programs cannot resume adds the reason
`run_fixed_program_changed`; its next actions are `get_execution_state`, for its possible charges,
and `edit_input`, for a new run alias, and its execution state's `resume_possible` is `no`. A completed verdict carries no reason codes. Read `subject.data.view.reason` for policy v3
or the gate report for policy v2. A run whose record cannot be read or verified is a tool error
with status `unavailable`, code `run_read_failed` and the next steps `preserve_evidence` and the
operator's `goppi run diagnose`; the execution state of the same alias still answers. The same error
answers a run whose result is authentic but whose
[run view goppi cannot read](REPORT_SCHEMA.md#a-run-view-that-goppi-cannot-read): the subject's
`data.failure_code` is then `LOCAL_RUN_VIEW_UNREADABLE` and `data.causes` tells why. For such a run
`goppi_evaluate_plan` ends in `EVALUATION_EVIDENCE_UNVERIFIABLE`. If the cycle was refused for another
cause first, for example `RUN_MEASURED_NOTHING`, that cause stays and only the view is left out.
The agent result lists the read model's project-relative `evidence_refs` as `evidence` that is
`not_checked`, with the limit `evidence_refs_not_proof`: a displayed reference is not proof that
its source or contents are valid. A resumable reservation names `evaluate` as an operator's next
step that spends model budget, cannot be undone and needs a user decision, through
`goppi_evaluate_plan` when the server registers it and always through its `goppi cycle` command, which
runs in the project directory its `cwd` names.
Completed local views now carry `evidence_scope`: `result_authentication: checked` means this
reader verified the local result HMAC. A stage becomes `source_binding: checked` only when the
supported isolated Docker scorer chain is rechecked against its approved cases, requests and
retained receipts. Native, Pi, repeated, held-out and historical stages state why that additional
check is unavailable or not captured. `coverage.status: not_measured` is not zero. Copying
`structuredContent` elsewhere does not transfer local authentication or certify producer origin,
verifier correctness or statistical validity.
The attempt projection reports bounded terminal, exit-code, signal,
transport-marker, and evaluated-evidence counts from authenticated retained receipts. It excludes
raw streams and text, identifiers for individual attempts, paths, credentials, duration, usage and
cost. Counts describe retained observations, not complete host activity, liveness, cleanup,
billing, or verifier truth. Non-native completed runs report `not_applicable`; missing or
unverifiable results report `unavailable` without manufactured zero counts. The execution-state
tool remains alias-only and refuses `include_attempts`.

Evaluation remains attached to its request. Cancellation requests cleanup of owned work,
but a client stop or timeout does not prove that every process stopped, no work occurred, or
provider billing settled. An MCP server startup timeout means that the client did not establish
the session within its startup window; it is separate from the sealed evaluation's workload and
model budgets. The MCP SDK may suppress a cancelled request's reply.

After interruption, inspect the same alias with `goppi_get_execution_state`, or parse the CLI's
agent result, whose subject is the command result, even when the process exits nonzero:

```sh
goppi run state --run SAME_ALIAS --json-envelope
```

Keep live activity, cleanup, billing, result completion, and quality decision distinct when they
remain unknown. Do not create a fresh alias or automatically rerun merely because the client timed
out or stopped. A resume action requires a v3 reservation with an authenticated marker and all
three required private inventory directories. For measurement policy v2 the reservation must
also record `for_self_improvement_gate: true` at creation and the plan must still have a valid
gate sidecar matching its digest. Resuming still requires execution validation and a user
spending decision. Historical
unfinished v1/v2 reservations and v3 reservations with unavailable inventory coverage receive no
evaluate action. One goppi process at a time evaluates a run alias. An evaluation of an alias that
another evaluation on this host holds is refused before it prepares or runs anything
(`MCP_EVALUATION_IN_PROGRESS`, failure code `LOCAL_EVALUATION_ALREADY_RUNNING`). Until the holder
reserves the run, `goppi_get_execution_state` reports the alias as not found; wait for it instead
of choosing a new alias, which would run and charge the evaluation again. A holder goppi cannot
observe, recorded on another host, in another Linux PID namespace, or under this process's own ID
by another process, is refused as
`LOCAL_RUN_CLAIM_UNCONFIRMED` (`COMMAND_FAILED`), which waiting does not clear: a person confirms
that holder ended, as the subject's remediation says.

## Protocol and limits

The server supports MCP 2025-06-18, 2025-11-25, and 2026-07-28 through local
stdio, using `@modelcontextprotocol/server` 2.3.1. The two 2025 revisions use
`initialize` and `notifications/initialized`; 2026-07-28 requests carry the
namespaced protocol version and client capabilities. Client information is
optional on the 2026-07-28 path, and valid additional metadata is accepted. See
the [2026-07-28 transport specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports).

Standard output is reserved for JSON-RPC. Diagnostics go to standard error.
Requests and responses are bounded, and stored artifact reads and directory
inventories have explicit limits. `goppi_get_run` on a native-plan-v2 or Docker-plan-v5 run with held-out
exposure receipts may read up to 64 MiB more for the receipt summary, which uses
its own budget so every surface renders the same summary. An incomplete **directory scan** does not
issue a cursor that could skip undiscovered aliases. If alias enumeration completed but per-run
reads exhausted the shared budget, the list remains indeterminate and may issue a cursor after
the last inspected alias so the next page gets a fresh budget. Missing or damaged evidence is
reported without starting replacement execution.
The supported isolated source check has a separate 64 MiB/5-second/5,000-entry allowance and
refuses missing required approved material or scorer evidence rather than displaying a checked
stage from partial records.

HTTP hosting, remote authentication, draft Tasks, detached jobs, arbitrary file
access, and approval tools are outside this version's scope. MCP improves
discovery and structured invocation; meaningful evaluation still depends on the
user's dataset, verifier, and declared criteria.

Attached evaluation uses native execution by default: host filesystem/network access with bounded
time/input/output and owned POSIX process-group cleanup. It does not provide resource/network
isolation. EOF/SIGTERM cancellation applies the same local execution contract. A sealed explicit
Docker plan selects the Docker backend. See [Native boundary](LOCAL_NATIVE_EVALUATION.md).

Local A/A uses the installed CLI `goppi aa --plan <private authoring path> --run <alias> --for-self-improvement-gate` and its
separate `.goppi/aa-pairs` records. See [A/A setup and replay](LOCAL_AA_PAIR.md). The MCP adapter's
attached evaluation remains the cycle path; it does not expose an A/A execution tool or grant
additional execution authority.

`goppi run state --run <alias>` exposes the same read-only state projection as
`goppi_get_execution_state`. A complete result may contain a rejected or incomplete
quality decision. Neither completion nor the projection establishes process liveness,
cleanup, billing settlement, or deployment. Resuming an unfinished alias requires
separate execution validation and may spend budget. Historical four-tool client checks
predate this additive tool; the current check of the eight default tools supersedes them
for connection and discovery evidence only.
