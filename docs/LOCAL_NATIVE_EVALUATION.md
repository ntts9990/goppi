# Local native evaluation

Native execution is the default for Node 24.x, or 26.15.1 and later 26.x, on macOS and Linux. Goppi
pins Pi 1.8.0 for new runs; `0.0.3` is the first forward-compatibility baseline, and compatibility with earlier specifications and records is outside the guarantee.
This runtime eligibility does not mean every architecture or filesystem has been tested. WSL2 is
an unverified compatibility path, and native Windows is unsupported.
Install the npm package `@ntts9990/goppi` or build this checkout as described in
[Quickstart](QUICKSTART.en.md). The synthetic first journey needs no model key and makes no
model/API call. A native Pi evaluation uses the Pi that you install; see
[Install Pi](QUICKSTART.en.md#install-pi).

```sh
npm install -g @ntts9990/goppi@0.0.6
goppi try --human
```

From a source checkout, run `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm run build`
and `node dist/cli.mjs try --human` instead. See
[the detailed Korean quickstart](QUICKSTART.md) for explicit synthetic author, review, approve,
import and evaluate steps; use [First evaluation](FIRST_OWN_EVALUATION.md) for your own cases.
The native commands below assume the installed `goppi` binary; from a source checkout, use
`node dist/cli.mjs` in place of `goppi`:

```sh
goppi config plan seal --spec .goppi/examples/local/better/native-plan-authoring.json --human
goppi cycle --plan synthetic-local-better-proposal-v1-native-plan --run preview-1 --human
goppi run show --run preview-1 --human
goppi report --run preview-1 --human
```

The generated example authoring includes the Node executable's absolute path and content digest.
A sealed plan binds executable/profile bytes, verifier argv, bounded execution limits, approved
cases, proposal, repeats, measurement and gate policies. An executable change requires a new plan.
For Pi, the sealed runner's `profile_identity_digest` identifies the package launcher, public SDK
runtime/JSON print protocol, and package manifests plus complete `dist` trees of the eight pinned
first-party Pi 1.8.0 implementation packages. Seal and preparation verify these bytes; drift returns
`NATIVE_PI_PROFILE_IDENTITY_MISMATCH` before workspace publication or credential acquisition.
Goppi refuses a missing or empty first-party Pi file that it can recognize as damage with
`NATIVE_PI_INSTALLATION_INVALID`. Other damage, such as a shortened file in `dist`, shows only as a
different identity. If you did not change Goppi, install Pi again before you seal a new plan.
This base identity is independent of aliases and case budgets. Each prepared case separately binds
its model, controls and absolute frozen-harness resource paths into the execution profile identity.
Third-party dependency bytes outside those eight Pi packages are outside this profile identity.
The runtime scan runs once per preparation; mutation by the same user during a live preparation
is outside the trust boundary.

Goppi accepts the bytes of a Pi file only from a read during which nothing about the file changed.
A new or removed hard link changes only the file's change time, as when pnpm installs the same package
in another project. Goppi then reads the file again, at most ten times in about one second. It
continues only if one read ends without a change and all reads gave the same bytes. A different
content, type, mode, owner, path or modification time, or a file that keeps changing, is refused with
`NATIVE_PI_RUNTIME_CHANGED`. Goppi compares only the mode, the user and the group that `stat` shows.

Some other changes also leave only a new change time. Goppi cannot separate them from a hard link, so
it reads the file again and accepts it if the bytes are the same:

- A changed access control list, extended attribute or file flag. This change can stay on the file.
- A mode, an owner or a file name that was changed and set back.

A file whose content was changed and then restored is treated as follows:

- While Goppi reads the file: Goppi refuses it if its modification time is different or if one read
  gave different bytes. If all times were set back and every read gave the same bytes, Goppi accepts
  those bytes. This case also looks the same as a hard link.
- Between two checks, such as plan sealing and the cycle: Goppi compares content digests only, so it
  does not see the change. It never did.

Pi uses the public SDK runtime and JSON print mode with an in-memory session and explicit resources
from the frozen harness. Goppi loads the SDK of the Pi that you installed and uses no shell bootstrap.
If that Pi changes to a different version during a run, the launcher refuses to start it with
`NATIVE_PI_VERSION_UNSUPPORTED`. A real model-backed Pi run
requests its model key when it is executed; plan sealing, stored reports, replay and `try` do not
request a key.

## Author a model-backed Pi plan

For the full path from `try` to your own reviewed cases, verifier, proposal, and
sealed plan, use [First evaluation with your own Pi harness](FIRST_OWN_EVALUATION.md).

Start with the installed package in your project. Complete evaluation-set drafting and human
approval, observe a baseline failure, then import one bounded proposal using
[the detailed Korean quickstart](QUICKSTART.md), or follow
[First evaluation](FIRST_OWN_EVALUATION.md) for your own cases. After importing a proposal bound
to an authenticated baseline failure, use its returned `config plan draft` command with the exact
baseline run/case and an explicit reviewed repeat count. That command authenticates the imported
proposal and Pi 1.8.0 baseline controls, then copies the approved draft, runner, verifier and
resource limits into a new private mode-0600 worksheet. It supplies the invariant stable
paired-binary policy shape and all three gate stage names while leaving consequential thresholds
and stage claim/effect lists `null`, so review and complete them before sealing. The optional
`aa.max_false_fail_probability` bound is unresolved too; omitting it deliberately leaves true A/A
reliability `not_measured`. The draft reports `paired_binary_score_v1` and the nominal Tango score
interval as fixed methods, without claiming calibration or approval. Incomplete worksheets are
refused with up to eight field paths per refusal before any sealed plan or alias write. The draft
does not run a model, read credentials, create a grant or seal the plan. The generated synthetic
native authoring remains a synthetic plan template;
its cases have zero model-cost budgets and its arithmetic verifier is not a general
model-quality scorer. For a real evaluation, use your reviewed model evaluation set, suitable
case cost/token/timeout budgets, an independent verifier and a proposal bound to that harness.
Prepare your Pi prompt/skill/extension harness before creating that proposal; the example's
`harness/tools/task-runner.mjs` is a synthetic executable, not a Pi extension. A prompt-only Pi
harness should omit that synthetic tool and use `pi_resources.extension_entrypoints: []`. An
extension writes its diagnostics to stderr, never stdout, where Pi's events go: a native run has
no guard against a stray `console.log` (see the trust boundary below). An extension that imports a
package needs that package in the harness; see
[When a harness needs files of the project](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md#when-a-harness-needs-files-of-the-project).

If you author a baseline plan with explicit Pi extensions, read the installed runtime identity
before executing that baseline, without a key or project-state change:

```sh
npx goppi config plan profile --json
```

`--human` shows the same identity in readable form. Bind the returned executable and Pi profile
identity in the baseline plan before running it. The paired-plan draft copies the exact stored
runner, verifier and resource fields from that authenticated baseline; do not refresh or replace
them in the derived worksheet. Changing the package, Node executable, model, verifier or harness
requires a new baseline and paired plan. A new Goppi version can change the Pi profile identity. Then
`config plan seal` refuses a worksheet from the older baseline with
`NATIVE_PI_PROFILE_IDENTITY_MISMATCH`. Run a new baseline with the new version, then draft the paired
plan from it.

For an OpenAI-compatible endpoint, declare the token prices in `runner.declared_model`. Goppi uses
them to keep the cost cap, and it refuses a plan without them. To send a reasoning level, declare
`reasoning_request_field` and set `thinking_level`. See
[Declare the token prices](FIRST_OWN_EVALUATION.md#declare-the-token-prices) and
[Send a reasoning level](FIRST_OWN_EVALUATION.md#send-a-reasoning-level). The paired-plan draft
copies both fields from the baseline.

For a proposal imported from an authenticated baseline failure, create the worksheet without
copying the synthetic plan or transcribing runtime identities:

```sh
goppi config plan draft --proposal YOUR_IMPORTED_PROPOSAL_DIGEST --run YOUR_BASELINE_ALIAS --case YOUR_EXACT_CASE_ID --repeats REVIEWED_REPEAT_COUNT --human
```

Replace `REVIEWED_REPEAT_COUNT` with the count you chose. The output path and plan ID are
deterministic from immutable source identities and that count. A repeated command preserves
policy edits only when the fixed source bindings still match; conflicting, unsafe or
oversized worksheets are refused without replacement. The imported proposal must contain the
single evidence digest for the selected failure in both its manifest and root-cause reference and
must still target the recorded parent harness. Historical imports without a baseline failure,
deterministic/legacy Pi and Claude baselines do not qualify for this derived worksheet. For case
IDs with control/format characters or beginning with `--`, import issues no plan-draft next command
because the CLI cannot represent them reliably as a quoted argument.

The copied worksheet keeps `schema: "goppi.local_native_cycle_plan_authoring.v1"` and
`backend: "native"`. It retains the baseline's Pi resource entrypoints, model, exact executable
identity, separate verifier program and resource limits. A real verifier must already accept the
model's answer contract and emit the v2 response identities from the request's `expected` object;
the synthetic arithmetic verifier is not suitable. System-prompt/memory Markdown, skills and
declared extension entrypoints must be part of the frozen baseline harness. If one of these fixed
inputs needs to change, create a new reviewed baseline instead of editing its copied identity.

Review the copied execution limits and explicit repeats. Complete the `null` thresholds and each
stage's claim/effect list with policies reviewed for this evaluation; do not copy the synthetic
thresholds merely to make schema validation pass. The proposal's hypothesis and predicted benefit
remain author claims. The existing sealed plan records the reviewed plan fields; it does not add a
separate cryptographic baseline-run provenance field.

```sh
npx goppi config plan seal --spec RETURNED_OUTPUT_PATH --human
npx goppi cycle --plan RETURNED_PLAN_ID --run pi-evaluation-1 --human
npx goppi report --run pi-evaluation-1 --human
```

To stop after an authenticated development boundary, native execution also accepts:

```sh
npx goppi cycle --plan RETURNED_PLAN_ID --run pi-screen-1 --pause-after same_batch --human
```

`--pause-after` accepts `same_batch` or `held_in` and is refused for Docker plans. It writes a
separate authenticated execution-scope artifact bound to the alias, sealed plan, approved evalset,
assignment and a scoped execution identity. The cumulative fresh-runner ceiling is two arms times
the explore cases and repeats through `same_batch`, or twice that through `held_in`. The sealed plan
still needs capacity for the normal complete cycle; the narrower scope cannot be used to widen that
capacity. A same-batch pause never loads confirm instructions or verifier material and produces a
paused cycle whose next stage is `held_in`.

Reusing the alias with no flag preserves its stored scope. A different flag, retrofitting a scope
onto an existing unscoped alias, or deleting/tampering with a scope bound by the reservation is
refused before new dispatch. Use a new alias for a different scope. This is a trusted-local
execution constraint, not independent authorization or a provider billing cap.

The cycle is the step that can make model calls. A Pi cycle acquires the plan's declared credential.
New Pi calls require `openai_compatible` and an explicit HTTPS endpoint. An opt-in native Claude
cycle uses the installed CLI and an API key in the variable that the plan names; see
[Claude native execution](BASELINE_DISCOVERY.md#claude-native-execution). Historical preview calls
remain refused. Profile discovery and sealing do not call a
model. The runtime base digest stays separate from each
case's model controls and harness paths; copy the base digest, not a materialized case digest.

## Seal an analysis plan

You can seal an analysis plan with a native plan before a stage runs. Add `analysis_plan` to the
native plan authoring file. Then seal the plan as usual. The analysis plan is optional. A plan
without it keeps the same plan digest as before.

The analysis plan has the schema `goppi.analysis_plan.v1` and four parts:

| Field | Content |
| --- | --- |
| `selection_input` | The shape of the planned analysis, in the Eosa `statistics_selection_input.v1` form: `goals`, `measurement`, `structure` and `counts`. It contains no result values. |
| `test_families` | Groups of hypotheses. Each family has an `alpha` and uses the Holm step-down adjustment (`multiplicity_adjustment: "holm"`). Each hypothesis names a goal and a stage. |
| `primary_specification` | The one hypothesis and the analysis choices that the conclusion reads: repeat selection, missing-result handling and infrastructure-failure handling. |
| `robustness_options` | Other analysis choices, one dimension each. `robustness_required: true` marks a choice under which a harm finding must also hold. |

A synthetic example is in the Goppi source repository, at
`tests/fixtures/analysis-plan/compare-versions.json`. The npm package does not include it.

Sealing checks `selection_input` with the field ranges and cross-field checks of the Eosa
`statistics_selection_input.v1` contract. For example, `unavailable_slots` must be at least the
number of incomplete cases and at most that number times `arms`. Every count except
`unavailable_slots` is at most 10,000.

`counts.complete_cases` and `counts.unavailable_slots` are planned values. Before a run, declare
the design you plan: usually every planned case complete and no unavailable slot. These values are
not observed counts. Count them again from the exchange rows after the run.

Each robustness option names its alternative in `choice`. Goppi does not use the key `value`,
because Eosa refuses it as a result value.

Sealing also checks the analysis plan against the native cycle design:

- `structure.arms` is `2` and `structure.pairing` is `paired_by_case`.
- `structure.planned_inventory` is `true`.
- `counts.judges` is `1`, because the plan seals one deterministic verifier.
- `counts.runs` is equal to the plan's `repeats`.
- A `repeat_mean` choice needs at least two repeats.

Sealing then writes `analysis_plan_digest` into the plan. The plan digest covers the analysis plan
and its digest. Goppi refuses a stored plan when the analysis plan changes after sealing. Do not
write `analysis_plan_digest` in the authoring file; sealing refuses it.

The analysis plan does not change a gate. The gate policy, the measurement policy and their results
stay the same. The analysis plan is a declaration for a later statistics consumer, such as Eosa. Use
[paired export v3](PAIRED_EXPORT.md#v3-exchange-format) to send it with the run.

## Run order and its limit

`goppi cycle` uses the same order in each stage (`same_batch`, `held_in`, `held_out`) and each
repeat. It runs all cases of the baseline arm first. Then it runs all cases of the candidate arm.
In one arm, all runners finish before the verifiers start. The order is fixed. A plan cannot
change it. Docker plans use the same order.

### A change over time can look like an effect of the candidate

The two arms run at different times. A condition that changes during the run can thus affect one
arm only. Examples are the state of the provider's model, server load, a cache, a usage limit and
the load of this computer. Goppi cannot separate this from an effect of the candidate. The
direction is as follows:

- If the success rate decreases during the run, the candidate looks worse than it is, because it
  runs later.
- If the success rate recovers during the run, the candidate looks better than it is.
- If a later run of a case has an advantage, the candidate looks better than it is. An example
  is a cache that an earlier run filled. In each stage and repeat, the candidate runs each case
  after the baseline.

The size of this effect was not measured. It depends on the provider and on the time of the run.
The verdict, the interval and the `Limitation` lines do not include it.

You can make these checks:

- **Read the start times.** Each attempt record in `.goppi/runs/<run id>/native-observations/`
  has the arm (`observation.variant`), the case (`observation.case_id`) and the start time
  (`observation.receipt.observed_started_at`). Find out if the runs of one arm were at the same time
  as a provider problem, a usage limit or a long connection wait. Only read these files. An attempt
  without an observed start has `null`. `goppi run show` and `goppi report` print the run id as
  `sha256:` and 64 characters. The folder name is the 64 characters without `sha256:`.
- **Do the comparison again at a different time.** Use a new run alias. A second run has its own
  cost. If the two conclusions are different, do not use either as evidence of an improvement.
  The same conclusion does not exclude an effect of the order, because each run uses the same
  order.
- **Compare two A/A runs that differ only in the order.** [`goppi aa`](LOCAL_AA_PAIR.md) runs one
  harness as the two arms, and its plan accepts the two values of `arm_order`. One run with each
  order can show a large effect of the order in this environment. One pair of runs does not
  separate a small effect from chance. In this version,
  `goppi aa` supports only the `deterministic_node_conformance` runner, which does not call a
  model. Thus this check cannot show a change in a model provider.

### A failed baseline run makes the candidate look better

When a runner ends with an agent failure, Goppi counts that unit as a failure (0) in either arm.
An agent failure is a time limit (`agent_timeout`), a turn, output or cost limit (`agent_budget`),
or no answer that can be accepted (`agent_answer`). When this occurs in the baseline arm, the
baseline has 0 for that case. If the candidate passes that case, Goppi counts an improvement.
An environment failure (`infra`, `verifier_infra`, a transport failure) is a missing value and
not 0.

One failure can change the conclusion. This example uses the values of the `policy-better`
example: 12 pairs, improvement 0.05, alpha 0.05, and a failed `target_improvement` at `held_in`
gives `rejected`.

| Result at `held_in` | Lower interval limit | Classification at `held_in` |
| --- | ---: | --- |
| Only the candidate passes in 5 cases, only the baseline in 1, both arms in 6 | −0.003 | `rejected` |
| The same, but the baseline run of one case that both arms pass ends at the time limit | 0.060 | `screened` |

The candidate is the same in the two rows. A policy with other values gives other numbers.

The baseline arm runs first. Thus, if the provider is slow at the start of a run, time-limit
failures can collect in the baseline arm.

`goppi report` shows the number of agent failures for each arm:

```text
- Missing units: 0 (baseline 0, candidate 0); endpoint failures: 1 (baseline 1, candidate 0)
```

If the baseline count of `endpoint failures` is more than 0, do these steps:

1. Do not use the result as evidence of an improvement until you know the cause.
2. Find the cases that failed. In the rows of
   [`goppi run export-paired`](PAIRED_EXPORT.md), look for `arm` `baseline` with `result.status`
   `endpoint_failure`. `goppi run show --run <alias> --include-attempts --human` gives the number
   for each reason in the line `Evaluated evidence endpoint failures`. The same numbers are in
   `.goppi/runs/<run id>/local-result.json` for each measured stage, at
   `cycle.stage_artifacts[].measurement_receipt.accounting.endpoint_failures.by_reason`. They are
   the sum of the two arms.
3. Find the cause. If the baseline harness really exceeds the limit in that case, the 0 is correct.
   If the provider was slow or this computer was busy, the failure is not the performance of the
   baseline.
4. If the cause is the environment, or if you cannot find it, do the comparison again with a new
   run alias. If the two conclusions are different, do not use either as evidence of an
   improvement. If the baseline fails in the same case again and you find no problem in the
   environment, accept the failure as a result of the baseline.

## Trust boundary

Native runs are **trusted local** execution. Runner and verifier have host filesystem access and
host network access under the operator's user identity. Native execution enforces workload timeout,
termination grace, bounded input and stdout/stderr limits. It provides no memory, CPU, PID or
network isolation. A native plan requesting those guarantees is refused with
`NATIVE_GUARANTEE_UNSUPPORTED`.

The published harness has a separate native manifest and content digest. Snapshot directories and
files are checked for ownership, canonical paths, symlinks, hard links, modes and exact contents.
The snapshot is rechecked before spawn. Read-only file modes support repeatable publication; they
are not an immutability boundary against the same user. Mutable work, HOME and temporary storage
are owned per attempt. They are in a run directory outside the project, with a read-only copy of
the published harness. The process can still open the project by its absolute path, so it can read
the private evaluation data and signing keys below `.goppi/`. See
[Where a native process runs](https://github.com/ntts9990/goppi/blob/main/docs/EXECUTION_BOUNDARIES.md#where-a-native-process-runs).

Cancellation signals the POSIX process group owned by a live child handle. Descendants that escape
that process group, for example by starting a new session, are outside this cleanup guarantee.
There is no hostile-code containment, OOM detection, remote attestation or statistical independence
claim. Native win32 is unsupported. WSL2 may run the Linux path, but no Windows-hosted WSL2
execution has been verified. Native Windows support would need an implemented
[Job Object mechanism](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) and real process-tree acceptance coverage.
Node documents the POSIX session/process-group behavior in its
[child-process contract](https://nodejs.org/download/release/v24.20.0/docs/api/child_process.html#optionsdetached).

A Pi harness's extension runs inside Pi's own process, so it can write, rewrite or forge the events
Pi reports (its answer, usage and steps), and it holds the run's model credential and network. The
step limit, the case and rollout cost limits and the recorded usage all come from those events, and
a model call the extension makes with the key itself appears in none of them; only the native
timeout and output limits bind the harness. No reader can tell its lines from Pi's, so a stream it
makes unreadable is `infra`, missing data, bounded only by the plan's case drop-rate limit and the
held-out missingness sensitivity (worst-case imputation and the arm missing-rate difference limit).
A native run also lacks the stdout guard Pi's own CLI installs, so even an accidental `console.log`
in an extension makes the stream unreadable; an extension writes its diagnostics to stderr
(`console.error`).

For code that needs stronger filesystem/resource/network isolation, choose the explicit
[Docker execution path](LOCAL_DOCKER_EVALUATION.md). Its image preflight, sealed Docker plans,
container receipts and Docker conformance lane remain separate; existing Docker artifact bytes and
digests are unchanged.

## Durable evidence and recovery

Native receipts describe process attempts: request, snapshot, executable/profile identities,
platform/architecture, observed process instance/PID/process group, timing, exit/signal reason and
output byte counts/digests. They contain no fabricated image or container identifiers. A local
integrity key authenticates immutable records. It detects modifications when the original key and
records remain available; it does not make the operator or host an external trust authority.

Raw stdout/stderr, model keys, private environment values and private verifier input are not copied
into public reports or durable receipt records. Private state lives below `.goppi/`, including
`.goppi/native-plans`, `.goppi/workspaces`, `.goppi/native-attempts` and `.goppi/local-integrity`.
Back up the complete project state and its original integrity key together. Do not partially delete
journals or generate a replacement key to force replay. Run directories and executable copies are
not project state. Goppi makes them below the temporary directory, and removes a run directory
after its run.

Use the same `cycle --plan ... --run ...` command to inspect and resume an interrupted run. While
another goppi process on this host still runs the alias, that command refuses with
`LOCAL_EVALUATION_ALREADY_RUNNING` before it prepares or runs anything; run it again once that
process has ended ([one goppi process per alias](OPERATIONS_RUNBOOK.md#one-goppi-process-per-alias)).
Completed attempts replay authenticated receipts without re-executing a model or process. After controller
termination, a started attempt with no trustworthy terminal outcome becomes
`outcome_unknown_after_start`; it is not run again or filled with fabricated output. Recovery never
signals PID/PGID values loaded from disk. PID reuse cannot grant cleanup authority.
For an unfinished cost-bearing Pi run, retained runner-attempt state without its authenticated
observation makes prior spending unaccountable; the cycle refuses further execution under that
alias. Deterministic conformance runs can still resume a receipt-only attempt as missing evidence.
Goppi does not store the answers of a stage that did not finish. If you stop a comparison with Ctrl-C and
run the same command again, the finished answers of that stage become missing. With Pi and with Claude
Code, the command can make more paid model calls and still end as `incomplete`. For a complete comparison,
use a new run alias.
Preserve the original project artifacts and key, and inspect possible charges before deciding on a
fresh paid run.

CLI SIGINT/SIGTERM use shell status 130/143 after cancellation. Pending cleanup is reported rather
than assumed complete. Inspect `run show` and `report` before starting a new alias. `SIGKILL` cannot
wait for cleanup. See [Operations runbook](OPERATIONS_RUNBOOK.md) for backup, resume and retained
state, [A/A](LOCAL_AA_PAIR.md) for conformance pairing and [Support matrix](SUPPORT_MATRIX.md) for
platform limits.

Held-out material follows the same existing approval, partition and exposure policy. Native process
execution does not authorize confirmation, merge or revert. Unsupported provider proposals remain
disconnected, and scheduler activation is not available in this CLI release.
