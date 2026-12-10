<div align="center">

<h1><picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/goppi-lockup-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/brand/goppi-lockup-light.svg">
  <img alt="Goppi" src="assets/brand/goppi-lockup-light.svg" width="400">
</picture></h1>

**goppi is a tool that checks what an AI agent's change actually did.** It is not affiliated with
other projects named goppi.

### Check an agent change before you adopt it.

Bring reviewed cases and a local verifier you trust. Compare a supported baseline and candidate
under one sealed plan to see gains, regressions, missing work, and limits.

**Unpublished `0.0.2` source preview · Local CLI · MCP read-only by default · Native execution by default**

[![CI](https://github.com/ntts9990/goppi/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/ntts9990/goppi/actions/workflows/ci.yml)
[![Source: 0.0.2 candidate](https://img.shields.io/badge/source-0.0.2%20candidate-f59e0b)](#project-status)
[![Node.js 24 | 26](https://img.shields.io/badge/Node.js-24%20%7C%2026-339933?logo=nodedotjs&logoColor=white)](docs/SUPPORT_MATRIX.md)
[![License: Apache--2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**[Run the synthetic example](#quickstart)** · [Choose a workflow](#supported-workflows) ·
[Use with an agent](#agent-use) · [Docs](#documentation)

**English** · [한국어](README.ko.md)

</div>

> **goppi holds the reins. eosa audits the ride.**
> goppi runs agent evaluations under fixed conditions and records the evidence. Its companion
> [eosa](https://github.com/ntts9990/eosa) (PyPI `eosa`) independently reads goppi exports and
> checks that evidence. Both tools are released together with the same version number. goppi works
> without eosa.
>
> Compatible releases:
>
> | goppi | eosa |
> | --- | --- |
> | `0.0.2` (npm `@ntts9990/goppi`) | `0.0.2` (PyPI `eosa`) |

One-case answer assessment is a separate route: it does not run or authenticate the producer,
prove the answer's source, or establish a paired effect. Evaluated-runner support is narrower than
CLI/MCP access (see the [support matrix](docs/SUPPORT_MATRIX.md)). Goppi keeps observed results, missing work, and
uncertainty distinct. The evidence stays local; adoption, merge, and revert decisions stay with you.

> [!NOTE]
> **This README describes the unpublished `0.0.2` source candidate.** It does not claim that a
> GitHub Release or npm package contains these commands. Build this checkout for the workflow below.
> A candidate tarball is available only when a maintainer supplies both its exact file and SHA-256.
> For any packaged copy, check `goppi --version` and `goppi --help`, then follow its included documentation.

## Quickstart

Requires macOS or Linux. The installed CLI runs on Node.js **24 or 26** (any 24.x or 26.x
release); other majors, including 25 and 27, are refused with `NODE_VERSION_UNSUPPORTED`.
Building from source needs Node.js **26**, or **24.11.0 or newer** on Node 24, and pnpm **9.15.9**;
`.nvmrc` pins the development version, **26.14.0**. WSL2 is an unverified compatibility path; native Windows is unsupported. Build the source checkout below.
Native execution needs a self-contained Node.js, such as the nodejs.org binaries or those nvm and fnm
install. Homebrew's `node` on macOS loads libnode from beside itself and is refused with
`NODE_EXECUTABLE_LOCATION_DEPENDENT`; see the [support matrix](docs/SUPPORT_MATRIX.md).
For packaged candidate review, the [Quickstart guide](docs/QUICKSTART.en.md) explains how to verify
and install a maintainer-provided tarball. The command creates a new `goppi-try/` directory and runs a
deterministic native example without a model API key.

```sh
git clone https://github.com/ntts9990/goppi.git
cd goppi
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
node dist/cli.mjs try --human
```

The first two result lines are exactly:

```text
Result: classification indeterminate; observed change better; 36 paired / 0 missing (synthetic example, not model or harness evidence)
Authority: human_review required; merge authorized false; revert authorized false
```

The candidate did better in this generated fixture, but confirmation is disabled, so the
classification remains `indeterminate`. The 36 pairs are stage-level case units, not 36 unique
cases. A successful demo proves that the local workflow completed; it does not prove that a real
agent or harness improved.

Read the stored report from the source checkout:

```sh
cd goppi-try
node ../dist/cli.mjs report --run try-1 --human
```

The [Quickstart guide](docs/QUICKSTART.en.md) explains the first run and its limits. The
[detailed Korean guide](docs/QUICKSTART.md) covers each field, side effect, recovery path, and the
move from this synthetic fixture to your own reviewed evaluation.

## Why Goppi

- **Start with observed failures.** Run an approved explore set, inspect the current baseline, and
  give a proposed change a concrete target before comparing it.
- **Check one final answer from any producer.** Bind one reviewed binary case to one exact UTF-8
  final-message file; Goppi runs the local verifier without starting or integrating its producer.
- **Compare under the same conditions.** Bind the evaluation set, split, verifier, configuration,
  repeats, baseline, and candidate into reviewable paired evidence.
- **Keep uncertainty and authority visible.** Missing work, verifier failures, incomplete execution,
  classifications, and human decision authority remain separate in human output and canonical JSON.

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

<a id="choose-your-route"></a>
<a id="supported-workflows"></a>

## Supported workflows

Choose the route that matches the evidence you actually have.

| Your task | Supported scope | Start here |
| --- | --- | --- |
| Try the complete flow | Generated native `better` fixture; no model call; synthetic paired result only | [`goppi try --human`](docs/QUICKSTART.en.md) |
| Draft a historical coding task world | Read-only base-tree context and separate, unapproved model and acceptance sketches; no agent or test run | `goppi world --help` |
| Assess one answer Goppi did not produce | One reviewed binary case, one exact final-message file, two declared controls, and a trusted unsandboxed CommonJS verifier | [One-case answer assessment](docs/OPERATOR_ANSWER_ASSESSMENT.md) |
| Find current failures | Supported native baseline runner with separately approved scope and an input-bound execution grant | [First evaluation](docs/FIRST_OWN_EVALUATION.md) · [Baseline discovery](docs/BASELINE_DISCOVERY.md) |
| Compare a harness change | Sealed native paired plan; explicit Docker path when stronger resource isolation is required | [Native evaluation](docs/LOCAL_NATIVE_EVALUATION.md) · [Docker evaluation](docs/LOCAL_DOCKER_EVALUATION.md) |
| Let an agent inspect stored evidence | Local CLI, or local stdio MCP with read-only tools by default | [MCP and run access](docs/MCP.md) |
| Run one task with the live model | Your own Git repository and sealed acceptance test; one `glm-5.3-flash` attempt on the Z.ai Coding Plan with your own key; a local, unverified verdict | [Task path first run](docs/TASK_QUICKSTART.md) (Korean) |
| Hand evidence to another tool | Baseline and paired-run exchanges; separate historical operator-answer and terminal reviewed-answer exchange profiles, each with its own five-file closure | [Baseline export](docs/BASELINE_DISCOVERY.md) · [Paired export](docs/PAIRED_EXPORT.md) · [Answer exchange profiles](docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |

For a local single-parent fix commit, `goppi world draft --fix <commit> --problem <reported failure> --action <reproduction step> --expected <required observation>` prints base-only agent context. Add `--view review` to inspect the held reference fix; `--view probe` and `--view acceptance` print separately digest-bound sketches. Never pass the review view to the evaluated agent. The bounded search covers `src/` files outside test, verifier, fixture, hidden, and private paths; its output gives paths, digests, and line numbers without source lines. Check `search_scope.complete` before treating absent matches as evidence. This is an unapproved draft: it does not create a base-only checkout or establish reference isolation. The acceptance sketch is not an executable or approved test. The command does not run an agent or verifier.

For one explicit state claim, `goppi world predict --help` shows an operator-only command that records a state name, optional starting value, expected value after the action, a base source path and line, and how to check the outcome. Goppi binds the source line to the base Git blob and the full file inventory without printing source text. The state values and their relationship to the requirement are **your declarations**; the source line does not prove their meaning. The result remains a digest-bound, unapproved draft with no observed action or executable acceptance test. This is an advanced diagnostic while the shorter `goppi task` flow is being built.

Use `goppi world materialize` with the same task options and `--output <new-absolute-directory>` to create a separate Git workspace containing the exact base tree. Its receipt confirms the reference fix object is absent and no source remote is configured. The first profile accepts regular files only and fails on symlinks, submodules, unsafe paths, and oversized trees. It leaves `answer_leakage_review:not_performed`, `filesystem_isolation:not_established`, and `context_delivery:not_attempted`: creating the workspace does not audit its files, start an agent, or confine filesystem access.

For an operator's file review, run `goppi world exposure` with the same task options. It lists every regular base-tree file with its path, mode, Git blob ID, size, and raw SHA-256, including tracked tests and hidden files that the workspace would contain. This review-only inventory has `human_content_review_required` and `answer_leakage_review:not_performed`; it neither inspects the file contents for answer leakage nor establishes what an agent can read outside the workspace. Keep this operator view away from the evaluated agent.

To draft a smaller candidate file set, run `goppi world select-files` with the same task options plus one or more `--include <base-file-or-directory/>` selectors. A directory selector ends in `/`. The JSON lists exact base blobs, the full exposure digest, and paths withheld from the selection. The first coding profile conservatively withholds non-ASCII names alongside recognized test, verifier, fixture, hidden, and private names. This is an **operator-only, read-only file selection draft**: keep the output away from the evaluated agent because it names withheld paths. It is not a filtered workspace or content approval. Review selected file contents and agent access before any run; `world materialize` still creates the full base tree.

To create a separate Git workspace from that draft, run `goppi world make-workspace` with the same task options and `--include` selectors, its `content_digest` as `--scope-digest`, and `--output <new-absolute-directory>`. The command recomputes the selection and refuses a changed digest. Its receipt names the derived Git tree and selected file count; it does not include withheld paths. The synthetic repository contains only selected base blobs, no source remote, and no reference fix object. `content_digest` excludes the workspace location; `workspace_binding_digest` binds it. **Content review, agent access, and host isolation remain unapproved or unassessed.** This command starts no agent or test. `world materialize` continues to create the exact full base tree.

`goppi task create --help` is the first task-ID route over that selection and workspace. It requires existing, separate source, evidence-project, and workspace-root directories plus the reviewed `select-files` digest. Create generates an opaque random ID; `--task <id>` retries an ID already stored in the evidence project. `task list` can find IDs in the evidence project after interrupted output. `task show` reads the stored state; `task check` rechecks file bytes and Git history and exits blocked with whichever content review, independent acceptance, and execution-policy gates remain. `task resume` can finish an interrupted creation from an intact workspace even after the source is gone; it preserves partial workspaces for inspection. The reference fix stays in a private project intent, outside the public task view and candidate workspace. Task commands do not run an agent or authorize candidate access. `task test review` records only a caller-declared approve/hold decision, and `task test seal` freezes that test before calibration; neither establishes an authenticated independent reviewer. MCP `goppi_list_tasks` and `goppi_get_task` read the same application state.

For a selected task, `goppi task files --project <evidence-directory> --task <id>` lists the exact candidate file paths and hashes for an operator. Open every listed file under the reported workspace path and inspect its content. Then `goppi task review` records `--manifest <digest>`, `--decision acceptable|hold`, `--review-file <private-absolute-json-path>` once. The mode-0600 input file contains `{"schema":"goppi.task_world_file_review_input.v1","reviewer_label":"...","reason":"..."}` so private notes stay out of process arguments. The label and decision are **caller declarations**, not authenticated human identity or proven content safety. `task check` rechecks the current file bytes and Git history; a changed workspace makes an acceptable declaration stale. Neither the declaration nor a passing check grants candidate access or starts an agent.

After the file review, put the requirement and the test's two Node ESM scripts in an owner-only JSON file with schema `goppi.task_world_acceptance_input.v2`, plus `image_repo_digest`, `timeout_ms`, and `author_label`. `exercise_script` runs the candidate's code in `/work` and prints only what it observes; the hidden `judge_script` runs afterwards in a separate container that holds only that observation (`/work/stdout`, `/work/stderr` and `/work/observation.json`, which says how the exercise ended) and prints the verdict line. The image needs Node's `module.registerHooks` (added in Node 22.15.0 and 23.5.0), which calibration's hostile controls use; without it calibration stays unknown. A `goppi.task_world_acceptance_input.v1` file with one `test_script` is refused (`test_profile_retired`): that retired profile ran the hidden test in the candidate code's process. Run `goppi task test create --project <evidence-directory> --task <id> --file <private-absolute-json-path>`. `task test list` recovers an interrupted ID; `task test show --private` reveals both scripts and must stay evaluator-only. A different reviewer label supplies an owner-only `goppi.task_world_acceptance_review_input.v2` file to `task test review`, which also declares `exercise_reports_observations_only: true`: the exercise prints no verdict, no pass or fail token, no exit code standing for one and no expected value. `task test seal` freezes an approved version. Changed tests get new IDs. The result is **`sealed_uncalibrated`** until calibration. Labels and exposure statements are local declarations, not proof of two people or an unseen patch.

To run evaluator-only controls, create a separate private `--workspace-root` outside the source and evidence directories. Put `known_wrong_commit`, `known_wrong_reason`, and `alternative` in a mode-0600 JSON file with schema `goppi.task_world_calibration_input.v1`. The alternative is either a preselected direct-child `commit_oid` with reason and reviewer label, or `kind: "not_available"` with the same declarations; both require `reviewed_before_candidate: true`. Run `goppi task test calibrate --project <evidence-directory> --task <id> --test <test-id> --workspace-root <private-directory> --file <private-absolute-json-path>`. Goppi runs the sealed test on isolated copies of the selected base, reference, and known-wrong files, plus the alternative when supplied, each as an exercise and then a judge. It also runs the controls a gamed test fails: the known-wrong files with the first file the known-wrong commit changed that the exercise imports as an ES module made slow (by the test's whole timeout) or made to exit 0 while it is imported, which must still be rejected, and a forged observation holding an accept verdict line, which the judge must reject. These controls change only that one load, so calibration checks only how the test treats a candidate whose first ES module load of a changed file is that slow or exits there. It does not check a candidate that is slow or exits elsewhere: in a call made after the import, in a module the known-wrong commit did not change, in a later load of a changed file (a second instance, or after another changed file), in a changed file read as data or loaded as CommonJS, in a slow `require(esm)` load, in a copy loaded from outside `/work`, or in a worker thread or child process. Nor does it check an exercise that blocks `process.exit`, or tell a time window from a timeout, and it does not record whether either control reached the code the exercise ran; the test review covers those. A known-wrong commit that changes more than 32 selected files is refused. A control's exercise that prints the verdict protocol's name fails calibration too. `goppi task test result --project <evidence-directory> --task <id> --test <test-id>` replays the public status without running Docker; `--private` exposes raw evaluator evidence and must stay evaluator-only. A matching control matrix is **`controls_match_local_unverified`**: reviewer identity and provenance remain unverified, and `task check` still blocks agent execution. A failed or unknown control is not acceptance.

`task show`, `task check`, and MCP `goppi_get_task` also report one **execution gate** for the task's single Pi attempt: no policy, a prepared policy, a one-use grant claim without a Docker attempt, an attempt in progress, owned by another host, or needing recovery, a recorded attempt with its outcome, or `execution_evidence_invalid` when the stored records cannot be verified against this task and build. `goppi task run` starts the live attempt below; no MCP tool starts one, and a fixture-provider rehearsal exists only in the application API used by tests, calls no model, and still consumes the policy's single attempt. `goppi task policy --project <evidence-directory> --task <id> --policy-file <private-absolute-json-path>` prepares the task's one **live** attempt in the live model `glm-5.3-flash` on the Z.ai Coding Plan from a mode-0600 `goppi.task_world_execution_policy_input.v2` file (test ID, Pi and gateway image digests, model, allowed new paths, numeric limits and a declared reported cost; see `goppi task --help`); a file naming another model, such as the retired `glm-5.3`, is refused before any host check. It refuses a task that is not ready or already reserved its attempt under another policy (the same file again on the same host answers the recorded policy and what its attempt already holds), files beyond the live workspace's initial cap (64 MiB in 4 KiB pages and 5,000 entries including directories), the candidate UID 61000 as operator, and a host that fails a no-provider capability check of the Docker context's local Engine API and a tmpfs workspace volume, which it creates, measures and removes. It computes every digest, binds your UID, host and Docker daemon under your account's host key and contacts no provider. `goppi task grant --project <evidence-directory> --task <id> --authorization-file <private-absolute-json-path> --grant-out <new-absolute-json-path>` then records your `goppi.task_world_execution_authorization_input.v1` declaration (label, expiry within 24 hours, the policy's request limit, a declared reported cost no higher than the policy's and two explicit acknowledgements) as a sealed one-use grant in a new mode-0600 file. The declared reported cost is not a limit: the live attempt does not measure reported cost or stop on it, and reported cost is not a provider billing cap. What the attempt enforces is its request count, request size, the output tokens each request may ask for, workload time and workspace, and every request and response together stay within this build's fixed 524,288-byte exchange budget. Z.ai counted reasoning tokens within that per-request output limit when checked on 2026-11-23 UTC (`glm-5.3-flash` at `reasoning_effort: high` stopped at 64 generated tokens, 62 of them reasoning, under a limit of 64, and under a limit of 2048 reported 283 completion tokens, 278 of them reasoning), so the limit bounds each response's generated tokens, reasoning included; the gateway checks the requested limit and relies on the provider to honor it. The `--grant-out` directory must already exist, be yours with mode `0700`, have no symbolic link on its path (macOS `/tmp` is a link to `/private/tmp`) and lie apart from (neither inside nor containing) the evidence project, source repository and task workspace: for example `mkdir -m 700 ~/goppi-authorizations`, then pass a new file there. Exit 0 means the declaration is recorded, not independent approval; nothing is consumed. Inspect the policy and the grant file, set `GLM_API_KEY` in the environment or in the evidence project's mode-0600 `.env` (no option takes the key), then run `goppi task run --project <evidence-directory> --task <id> --workspace-root <private-0700-directory> --grant-file <the-grant-file>`. Before it claims anything it checks the grant and policy against your account, host and Docker daemon, the task's readiness, the attempt root, the credential's presence and shape, the host capability check, the pinned images and the Pi version; a refusal there prints `grant_consumed: false`, `provider_contact: not_contacted` and the prerequisite to fix (exit 3). Where no host record here can show the grant unconsumed, as under another account, host or host key than the policy was sealed with or when no verified grant or live policy names the attempt, it prints `grant_consumed: null` instead, or `true` once a record shows it consumed; under another account, host or host key, while the project records no claim, `task show`, `task check`, `task result` and MCP `goppi_get_task` name the attempt `decided_on_policy_host`, with the next action `run_on_policy_host` once the task is ready (or `recorded_grant_expired` with `create_new_task` once its recorded grant has expired), and `task recover` prints `grant_consumed: null`. A live policy sealed for a model this build no longer starts (policy v2 named `glm-5.3`, retired on 2026-11-23) stays readable. `task policy` and `task grant` refuse such a policy as `policy_model_retired` before any host probe, and so does `task run` before any credential read or claim while the project records no claim, so the refusal consumes no grant; only a new task can run. While its records verify and neither the project nor this account's host records show its attempt claimed or consumed, every view names that attempt `model_retired` with `create_new_task`. An attempt an earlier build already claimed, consumed or ran keeps reading as it was recorded. Every `policy_model_retired` refusal, and every `task run` refusal once its grant is consumed, names the task view's own next action (such as `preserve_evidence` or `resolve_unstarted_claim`), so the commands and the views agree; a policy or authorization file that cannot be read and a task that is not ready are refused first, with their own fix. Then it claims the grant in your account's host records and in the project, so the grant is consumed whatever follows, copies the reviewed files into a private attempt copy below `--workspace-root`, and runs Pi as UID 61000 without a network beside a gateway that alone holds the key and reaches only `api.z.ai:443` through a CONNECT relay. It reports provider contact (`not_contacted`, `contact_unknown_after_forward`, or `http_response_received` with its status), model completion, the gateway's credential scan (Q5), the workspace quota and collection, whether the grant is consumed, and the next action; an exchange forwarded without a known answer is never retried. `grant_consumption` is `consumed`, `not_consumed`, or `unknown`, which you must treat as consumed: never count on such a grant, and never delete, replace or restore host authorization state (its key or records) to retry. Only the host records where the policy was sealed can show a grant unconsumed, and while they survive unchanged a run there refuses a consumed grant before any provider is contacted. Exit 0 means a durable terminal record of a completed run with HTTP 2xx, a complete model turn and a clean credential scan was read (the workspace quota and collection are reported, not part of it), never acceptance or a billed amount; 3 is anything else, and 130 or 143 means Ctrl-C or SIGTERM arrived and the attempt was settled first. `task show`, `task result`, and MCP `goppi_get_task` report the same live dimensions and, once the grant is consumed, the same next action. The packed-install check covers this sequence only up to `task run`'s refusal without a credential; the whole installed sequence with a provider is verified only in the separately authorized live rehearsal. `goppi task recover --project <evidence-directory> --task <id>` handles an attempt whose recorded owner process is gone from this host: it stops the attempt's containers, records the outcome, collects the gateway ledger (for a live attempt also the relay and the workspace, which only the process that started its holder collects), and cleans up. It never restarts Pi, the gateway or the relay and calls no provider; an outcome after a start stays `outcome_unknown_after_start`. Recovery refuses while a process with the recorded owner PID exists on this host or when the owner was recorded on another host; a recorded attempt whose cleanup or delta is unfinished is likewise changed only on its recorded host once that process is gone, under the recovery lock, and is otherwise answered from its journal without Docker. It checks only that the task exists, so an unrelated invalid acceptance or calibration record does not block it. When an attempt cannot be concluded, the run or recovery reports `STOP_UNCONFIRMED` if a start or possible unjournaled creation leaves its stop unconfirmed; provider spending may continue. Retry recovery after a transient Docker failure. For a changed or foreign host, follow the [operations runbook](docs/OPERATIONS_RUNBOOK.md#task-pi-foreign-host-recovery-limit); Goppi does not stop that host's resources. If it stays blocked, preserve the project evidence and inspect the recorded Docker Engine for containers with this attempt's ownership labels: a renamed container without a journaled ID can be stopped when exactly one full-label, role and image match is found. Zero or multiple matches remain unconfirmed, and repeated recovery may not conclude the attempt. `CONCLUSION_PENDING` means its stop is recorded but its ledger, receipt or delta is incomplete; retry recovery to finish those records. A recorded attempt's delta is unattributed. The view also reports `patch_receipt` and `acceptance_run`. `goppi task evaluate --project <evidence-directory> --task <id> --workspace-root <evaluator-only-directory>` seals a completed attempt whose delta stays inside the allowed paths (a live attempt also needs a complete provider turn, the request's own gateway and relay programs, and its collected workspace within quota) and runs its sealed acceptance test once, without a model, a provider or a grant: the exercise in a read-only, network-free container on a copy with the sealed bytes, then, once that container is removed, the judge in another on the exercise's observation alone. Pass an existing owner-only evaluator directory apart from the project, source, task workspace and Pi attempt copy; a resumed run needs the root it started with. Only a run proven never started is retried, at most three exercises and at most three judges on one exercise's observation, and every other run is final, including one recorded as `transport_failed` because its event watcher failed and one stopped by Ctrl-C after its start, whose verdict is then unknown. Exit 0 means the run is recorded, not accepted: read `acceptance_run` in its JSON. `goppi task result --project <evidence-directory> --task <id>` prints the task's result without Docker or writes, even after the source and workspaces are gone: the view, the attempt's evidence and changed paths, the patch seal and acceptance verdict with its reason code, `world_prediction: not_bound` and the verdict's `limits`. MCP `goppi_get_task` returns the same result as the subject of its agent result (`goppi.agent_result.v1`, with the verdict, its limits and the next actions), which `task result --json-envelope` prints too, and `task show --human` prints the same text. An accept stays `observed_accept_local_unverified` and grants no merge authority (`merge_authorized: false`). The candidate's code never runs beside the judge, so it can neither write the verdict nor read the judge script (`verdict_integrity: candidate_code_outside_judge_container`), but it controls what the exercise prints: a candidate that knows the expected observation, for example from a public requirement, can print it without implementing the behavior. Prefer observations that are hard to guess, review the patch, and know that code can still notice it is being evaluated. A task with a sealed test of the retired profile is `profile_retired` (next action `create_new_task`): its journaled run is only resumed, under `candidate_code_shares_test_process`, and no new run starts. MCP cannot evaluate an attempt yet.

An evaluator can add `--private` only to `task result` to receive the verified candidate stdout and stderr as exact base64 plus the stdout arrival index. This explicitly discloses local evidence to the same OS user; it is not authentication or authorization, and its output must not be given to the candidate. It cannot be combined with `--human`, `--json-envelope`, or paging. MCP, public JSON, human output, and result pages continue to expose only the public candidate-output state, size, and sealed record digest.

After a separately stopped coding attempt, `goppi world delta` with the same task options and `--workspace <materialized-directory>` compares every regular workspace file with the base-tree inventory. It reports added, modified, and deleted paths with before/after hashes and modes; it does not use the workspace's writable Git metadata. The status is `no_changes_observed` for an unchanged workspace or `unattributed_workspace_delta` when files differ. Neither status establishes that this workspace started from the base, who changed it, whether an agent or tests ran, whether it was quiescent, or whether the reference fix was inaccessible to that agent. Linked, special, unsafe, or oversized entries cause a refusal rather than a partial success.

`goppi world check-docker --help` describes an optional **model-free Docker wiring diagnostic**. With a locally available pinned image and two separate existing directories outside the source repository, `world check-docker` creates the base workspace itself, runs one fixed two-file edit in Docker, and prints the observed delta. JSON output also includes attempt and mount digests; `--human` shows changed files and the next command. `world show-attempt` reads the retained Docker attempt without starting another container. The diagnostic does not run an AI agent or acceptance test, establish exclusive patch authorship, or seal a final result. Its JSON keeps those limits explicit; an unavailable attempt names whether to inspect it or start a new ID. This is a preparation check for the future coding-task flow, not that flow's completion.

After a successful check, `goppi world show-check --project <evidence-directory> --attempt <id>` reads the attempt and, when recorded, its immutable local observation with the two-file delta and bound Docker receipt digests. It reads only the evidence directory, so the original source and workspace can be gone. The stored observation has `producer_authenticity:not_established`; it is neither an AI-agent result nor independently approved acceptance. The raw `world show-attempt` and `world show-observation` reads remain available. A successful attempt with no observation is incomplete and should be rechecked after waiting, with its evidence preserved.

An AI client can call the read-only MCP tool `goppi_get_world_check` after connecting to the same evidence directory used as the CLI check's `--project`. It shows the Docker attempt and the recorded observation state in one read, without starting a coding check or establishing agent execution or acceptance.

**Optional first-party analysis:** [eosa](https://github.com/ntts9990/eosa) reads
supported Goppi exports as a separate app; start with [baseline auditing](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#audit-a-completed-goppi-baseline-as-common-evidence)
or [paired trajectory analysis](https://github.com/ntts9990/eosa/blob/main/AGENT_USAGE.md#compare-a-goppi-paired-trajectory).
Goppi works without it, and other consumers can use the same export contracts. eosa's
analysis does not authenticate the original producer or authorize adopting a change.

Runner support is deliberately narrower than agent access. This source candidate selects Pi `1.5.0`
for new native baseline and paired execution; Pi `0.84.4` and `1.3.0` records remain readable but cannot start
or resume work after the upgrade. Claude Code has an opt-in, baseline-only preview under its documented
profile. Other clients can use the CLI or configured MCP to inspect evidence; that does not make
them supported evaluation runners. See the [support and trust matrix](docs/SUPPORT_MATRIX.md).

Native execution is a trusted local process on macOS and Linux. It enforces time and output limits,
but does not provide memory, CPU, PID, filesystem, or network isolation. In native runs and in the
live baseline, cycle and paired runs, the evaluated model's process gets the provider key in its
environment and can use the network (a bridge network on the Docker route), so it can read the
key and send it anywhere. Goppi's leak check reads only the output it stores: a run whose stored
output holds the key stops with `CREDENTIAL_LEAK_DETECTED` before that output is kept. It finds
the key as written, in any letter case, as hex (including conventional offset-column dumps),
UTF-16, or base64 starting anywhere in the encoded text, inside up to two layers of JSON or percent
escapes, split by line breaks, terminal escape codes, spaces, punctuation, or zero-width characters,
cut short by up to three characters at either end, either half of an `id.secret` key on its own,
and split where one stream ends and the next begins. A terminal control sequence can be arbitrarily
long; if its introducer lies outside the bounded boundary scan, the check reports an incomplete
scan and the output is withheld or the run stops instead of passing it. It does not find a key cut
shorter, split by other text or across more than two streams, encoded another way (such as base32,
gzip, or `\x` escapes), or encrypted. WSL2
may run the Linux path, but has not been verified; native Win32 is refused. The explicit Docker
route provides
stronger resource isolation while still trusting the host, operator, and Docker daemon. It creates
every container with `--pull never` from the local image it inspected, so an image removed in the
meantime fails the create instead of being pulled with the Docker CLI's registry credentials; this
needs Docker CLI 20.10 or later. Its receipts hash a container's output as the bytes the process
wrote. An acceptance test's output, and an isolated JSON producer's invalid output kept as failure
evidence, are stored as those bytes; the verdict is read from them only when they are UTF-8 and is
`invalid_output` otherwise, and output that is not UTF-8 ends any other role's run as that role's
failure. A task-world Pi attempt keeps its candidate's output as those bytes too, in its local
attempt journal; a task result shows only its state, size and digest. When that output holds a
provider credential the attempt's gateway was given, in a form the leak check above finds, or its
scan cannot complete, only its digests are kept; a fixture attempt's gateway in this build is given
none, and an attempt
whose gateway held one would not be evaluated (`provider_profile_not_enabled`), because its patch
and acceptance-test output are stored unchecked. Other values, such as a secret the repository
holds, are not filtered, so treat the evidence directory as privately as the repository. Output
an executor held when it stopped before recording it is not kept.

Historical isolated producer checkpoints remain byte-exact and readable. A v1 checkpoint predates
the authenticated credential-scan pass, so live resume stops with
`PRODUCER_CREDENTIAL_SCAN_UNATTESTED`; offline views leave the stored result unchanged and report
that stage as `source_binding: unavailable` with `incomplete_scored_source`.

Its evaluation, diagnostic, and acceptance-test containers count the workload time limit from the
container's start, so a slow start does not use it up. Docker's start CLI does not say when the
container started or when its process ended, so Goppi follows the container's own events from its
creation (`docker events --since`) and both enforces and judges the limit itself: it sends the start
only once Docker has replayed the container's `create` event within the Docker CLI limit, arms the
limit when the `start` event arrives, counts it on its own monotonic clock, and clears it at the
`die` event. A run is a `timeout` only when the limit fired before the `die` event and before the
caller or the output consumer stopped it, so a `timeout` can fall short of the limit by the events'
few milliseconds of delivery: in 120 measured Docker Desktop starts the `start` event reached Goppi
a median 2.2 ms and at most 18.3 ms after the workload's first output, never before it. A run the
limit stopped can run past it by that delay and its kill: at most the Docker CLI limit when the kill
works, and otherwise until the removal or last kill described below, or recovery, stops it. Waiting
for the start is bounded by the larger of the Docker CLI and workload limits, and Docker Desktop's
hold of a bind-mounted container's start falls within that wait, never within the limit: it was
measured at up to 4.2 s in 120 starts, 6.85 s and 7.9 s in earlier measurements, 30.10 s in an
installed end-to-end run, and 17.1 s behind another start held 50.8 s. A run whose start event does
not come in time, or whose event watcher ends first, is stopped at once. It is recorded as
`start_failed` only on proof that Docker never started it: no start was sent, the watcher saw the
container removed without a start, or Docker reported the start failed. Otherwise it is
`transport_failed`, because a workload that may have started never had its limit. The attached start
call is capped at that wait plus the workload limit, and the watcher ends at its `--until`, set by
Docker's clock from the container's creation to cover the start wait, the workload limit, the
Docker calls around them and the wait for a late OOM report below, even if Goppi dies; every
other Docker call, such as image and mount inspection, create, kill, and remove, has its own Docker
CLI limit. A created container is started
only while Docker still reports it as the attempt's, by name, image and labels, and not yet started.
One Docker reports as another's or as already started is never started: a v1 or v2 run answers
`CONTAINER_IDENTITY_MISMATCH` and kills the attempt's own container if it runs, leaving it to
recovery, and a v3 or v4 run's mount check answers `MOUNT_POLICY_MISMATCH`, removes the attempt's
own container and records the attempt `interrupted_before_start`. A malformed answer is
`CONTAINER_IDENTITY_MISMATCH` in every version, and a v1 or v2 run whose look fails or finds no
container sends no start and is recorded as `start_failed`. A run is concluded only after its
container is observed stopped or Docker confirms its removal: one still running after its kill, or
one Docker cannot inspect, is removed, and one that never started is removed before it is concluded,
because Docker can still process the start it was sent (5 of 12 starts landed 8-1,084 ms after their
start call was killed). Docker reports such a late start as an event before the removal's, so a run
that started between the last inspection and the removal is recorded as `transport_failed`, not
`start_failed`. Its receipt has no start time, which Docker never reported, so a reader that counts
started runs by that time, such as the local A/A assurance, counts it as not started. A process that
ended with exit status 137, SIGKILL's, which Goppi did not send, is recorded as `oom` only when Docker
reports the OOM kill. Docker reports it only when it handles containerd's separate OOM event, which
can follow the exit: Docker 24 and later then set `State.OOMKilled` and write an `oom` event, and
earlier versions write only the event. So Goppi keeps such a stopped container for up to 2 s and
takes Docker's `oom` event for it as the report, which ends the wait; a task's Pi attempt watches no
events and waits the 2 s. Without the event it looks once more for `State.OOMKilled` of the same
run, then removes the container. A kill Docker still does not explain is recorded as
`killed_cause_unknown`, never as `completed`: the OOM killer whose report Docker lost, another
process on the host, or the workload's own exit status 137. A process that exits with another
status keeps its own exit, even when Docker reports an OOM kill in its container only after the
first inspection. To find a cause, look for an OOM kill in the kernel log of the machine that runs
the containers (`journalctl -k` or `dmesg` on Linux; Docker Desktop's virtual machine on macOS) and
for another client stopping containers. A Docker cycle whose workload needs more memory needs a new
run with a higher `resources.memory_bytes`; a task's Pi attempt has a fixed memory limit. Without an
observed end nothing is recorded: the container gets one last kill and the attempt is left to
recovery, and if that kill fails too it can keep running until recovery. Each Docker call uses the
daemon the Docker context names at that moment, so switching the context during a run or before its
recovery can make another daemon's missing container look like an end: the attempt is then concluded
and later recoveries no longer look at it, while its container on the first daemon keeps running, a
v1 or v2 agent with its key and network, until it is stopped by hand. A process started after the
host name changed treats attempts recorded under the old name as another host's and only reads them.

<a id="ai-agent-workflow"></a>
<a id="agent-use"></a>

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
transcript and complete the declaration. Follow the [one-case guide](docs/OPERATOR_ANSWER_ASSESSMENT.md)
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

## Project status

Goppi is Apache-2.0 licensed pre-release software. This checkout declares the unpublished source
candidate package version `0.0.2`; non-versioned `0.x` surfaces may change. Documented versioned
contracts retain their stated compatibility. No matching `0.0.2` GitHub Release or npm package has
been published. The earlier npm `0.0.1` preview remains under its original MIT registry metadata
and is not the supported distribution; current source and future official Goppi releases use
Apache-2.0. Third-party components keep their own licenses in [the notices](THIRD_PARTY_NOTICES.md).

The project has local quick, full, and native acceptance gates. Pull request checks on
GitHub-hosted runners run the quick gate on Node 26 and Node 24, the full gate on Node 26, and the
packed runtime on macOS with Node 26 and Node 24 (`Quality / Linux`, `Full / Linux` and
`Packed runtime / macOS` are the required checks); native acceptance and Docker jobs are manual. A green automatic check does not establish that the acceptance gate passed. Synthetic fixtures verify workflow mechanics, not
model efficacy, adoption, return on investment, or statistical calibration.

## Documentation

| I want to… | Guide |
| --- | --- |
| Understand the synthetic result | [Quickstart](docs/QUICKSTART.en.md) · [Example interpretation](docs/PREVIEW_EXAMPLE.md) |
| Run one task with the live model | [Task path first run](docs/TASK_QUICKSTART.md) (Korean) |
| Run my first real baseline | [First evaluation](docs/FIRST_OWN_EVALUATION.md) · [Baseline discovery](docs/BASELINE_DISCOVERY.md) |
| Assess one final answer from another agent | [One-case answer assessment](docs/OPERATOR_ANSWER_ASSESSMENT.md) |
| Compare a harness change | [Native evaluation](docs/LOCAL_NATIVE_EVALUATION.md) · [Docker evaluation](docs/LOCAL_DOCKER_EVALUATION.md) |
| Connect an AI client | [MCP setup and trust boundaries](docs/MCP.md) |
| Export evidence | [Baseline export](docs/BASELINE_DISCOVERY.md) · [Paired export](docs/PAIRED_EXPORT.md) · [Historical and reviewed answer exchange](docs/OPERATOR_ANSWER_EXCHANGE_PROFILE.md) |
| Interpret measurements and reports | [Measurement profiles](docs/MEASUREMENT_PROFILES.md) · [Report schema](docs/REPORT_SCHEMA.md) · [Product contract](docs/PRODUCT_CONTRACT.md) |
| Back up, resume, or repair records | [Observation storage](docs/OBSERVATION_STORAGE.md) · [Operations runbook](docs/OPERATIONS_RUNBOOK.md) |

## Development

Use the pinned Node and pnpm versions. The automatic CI badge above covers the quick gate only.

```sh
pnpm run quality:quick
```

Run tests for the changed behavior and its callers. Choose full or installed acceptance checks
when the change's impact warrants them, following the local CI policy below.

[Contributing](https://github.com/ntts9990/goppi/blob/main/CONTRIBUTING.md) ·
[Local CI](https://github.com/ntts9990/goppi/blob/main/docs/LOCAL_CI.md) ·
[Security policy and private contact](SECURITY.md)

## Brand assets

[Light lockup](assets/brand/goppi-lockup-light.svg) ·
[Dark lockup](assets/brand/goppi-lockup-dark.svg) ·
[Mark](assets/brand/goppi-mark.svg)

## License

Copyright (c) 2026 ntts9990. Licensed under the [Apache License 2.0](LICENSE). Third-party notices
are recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
