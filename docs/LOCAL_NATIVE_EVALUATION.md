# Local native evaluation

Native execution is the default for Node 24.x, or 26.15.1 and later 26.x, on macOS and Linux. Goppi
pins Pi 1.8.0 for new runs. Versions `0.0.x` do not keep backward compatibility; see
[Versions and compatibility](../README.md#versions-and-compatibility).
This runtime eligibility does not mean every architecture or filesystem has been tested. WSL2 is
an unverified compatibility path, and native Windows is unsupported.
Install the npm package `@ntts9990/goppi` or build this checkout as described in
[Quickstart](QUICKSTART.en.md). The synthetic first journey needs no model key and makes no
model/API call. A native Pi evaluation uses the Pi that you install; see
[Install Pi](QUICKSTART.en.md#install-pi).

```sh
npm install -g @ntts9990/goppi@0.0.7
goppi try --human
```

The default synthetic example uses [comparison policy v3](MEASUREMENT_PROFILES.md#comparison-policy-v3)
and view v7. `goppi try --scenario policy-better` uses the policy v2 self-improvement gate and view v6.

From a source checkout, run `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm run build`
and `node dist/cli.mjs try --human` instead. See
[the detailed Korean quickstart](QUICKSTART.md) for explicit synthetic author, review, approve,
import and evaluate steps; use [First evaluation](FIRST_OWN_EVALUATION.md) for your own cases.
The native commands below assume the installed `goppi` binary; from a source checkout, use
`node dist/cli.mjs` in place of `goppi`:

```sh
goppi config plan seal --spec .goppi/examples/local/better/native-plan-authoring.json --for-self-improvement-gate --human
goppi cycle --plan synthetic-local-better-proposal-v1-native-plan --run preview-1 --for-self-improvement-gate --human
goppi run show --run preview-1 --human
goppi report --run preview-1 --human
```

The seal shows one `Limitation:` line, because the example has only 12 held-out cases. The line is
information and not an error. [Too few approved cases](MEASUREMENT_PROFILES.md#too-few-approved-cases)
describes it.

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

Goppi accepts the bytes of a Pi file only from a read during which the file's change time stayed the
same. A new or removed hard link changes only this time, as when pnpm installs the same package in
another project. Goppi then reads the file again, at most ten times in about one second. It continues
only if the change time stays the same during one read and all reads gave the same bytes. A different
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

Linux before 6.13 counts file times in steps of up to 10 ms. If a file gets other content of the same
size in the same step as its last change, and its modification time is set back, its times show
nothing. Goppi can then miss the new content. This limit is not new.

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
goppi config plan profile --json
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
them to keep the cost cap, and it refuses a plan without them. To send a reasoning level, set
`thinking_level`, and with Chat Completions also declare `reasoning_request_field`. To use the
Responses API, declare `request_api`. If the provider documents that the model accepts images, declare
`input_types`. See
[Declare the token prices](FIRST_OWN_EVALUATION.md#declare-the-token-prices),
[Send a reasoning level](FIRST_OWN_EVALUATION.md#send-a-reasoning-level),
[Send images to the model](FIRST_OWN_EVALUATION.md#send-images-to-the-model) and
[Select the API for a new OpenAI model](FIRST_OWN_EVALUATION.md#select-the-api-for-a-new-openai-model).
The paired-plan draft copies these fields from the baseline.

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

The copied worksheet has `schema: "goppi.local_native_cycle_plan_authoring.v2"` and
`backend: "native"`. This version seals [the order of the two arms](#seal-the-order-of-the-two-arms).
Earlier `v1` worksheets and plans are no longer read and fail closed with `VERSION_NOT_READ`. It retains the baseline's Pi resource entrypoints, model, exact executable
identity, separate verifier program and resource limits. A real verifier must already accept the
model's answer contract and emit the v2 response identities from the request's `expected` object;
the synthetic arithmetic verifier is not suitable. System-prompt/memory Markdown, skills and
declared extension entrypoints must be part of the frozen baseline harness. If one of these fixed
inputs needs to change, create a new reviewed baseline instead of editing its copied identity.

Use this v2 worksheet only for a self-improvement gate. For a general comparison, see
[policy v3](MEASUREMENT_PROFILES.md#comparison-policy-v3). Seal and run it without
`--for-self-improvement-gate`. After reviewing the budget, run
`goppi cycle --plan <alias> --run <run> --human`. Read the authenticated comparison with
`goppi run show --run <run> --human` and [export v4](PAIRED_EXPORT.md#v4-exchange-format)
for an independent check. The gate does not accept this policy.

Review the copied execution limits and explicit repeats. Complete the `null` thresholds and each
stage's claim/effect list with policies reviewed for this evaluation; do not copy the synthetic
thresholds merely to make schema validation pass. The proposal's hypothesis and predicted benefit
remain author claims. The existing sealed plan records the reviewed plan fields; it does not add a
separate cryptographic baseline-run provenance field.

```sh
goppi config plan seal --spec RETURNED_OUTPUT_PATH --for-self-improvement-gate --human
goppi cycle --plan RETURNED_PLAN_ID --run pi-evaluation-1 --for-self-improvement-gate --human
goppi report --run pi-evaluation-1 --human
```

To stop after an authenticated development boundary, native execution also accepts:

```sh
goppi cycle --plan RETURNED_PLAN_ID --run pi-screen-1 --pause-after same_batch --for-self-improvement-gate --human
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

## Seal the order of the two arms

A plan sealed from authoring schema `goppi.local_native_cycle_plan_authoring.v2` has the field
`arm_schedule`. For every paired `goppi cycle` plan, `goppi cycle` runs the two sessions of a case
one after the other, and the sealed schedule names the arm that starts. In each stage (`same_batch`,
`held_in`, `held_out`) and each repeat, half of the cases start with the baseline and half with the
candidate. With an odd number of cases one arm starts one case more, and the next repeat of that
stage gives the extra case to the other arm. The order of the cases does not change. The
verifiers run after all sessions of the stage and repeat: first those of the baseline, then those
of the candidate. Docker plans do the same from authoring schema
`goppi.local_docker_cycle_plan_authoring.v5`, which takes the plan fields and, optionally,
`holdout_exposure`.

The author writes no order and no seed. Goppi calculates the schedule from the other content of
the plan and from the cases of the approved evaluation set. It draws no random number. Thus the
same authoring file, with the same approved draft and the same proposal, always gives the same
plan and the same plan digest. An authoring file with `arm_schedule`, or with a seed, is refused.

Write the v2 schema name in the authoring file and seal it. Both `goppi config plan draft` and
`goppi init example` write `v2` (and `v5` for Docker).

```json
{
  "schema": "goppi.local_native_cycle_plan_authoring.v2"
}
```

This block shows only the schema field.

### Earlier fixed-order plans are no longer read

Fixed-order plans (`goppi.local_native_cycle_plan.v1`, `goppi.local_native_cycle_plan_authoring.v1`,
`goppi.local_docker_cycle_plan.v1` through `.v4`, and `goppi.local_docker_cycle_plan_authoring.v1`
through `.v4`) are removed and refused with `VERSION_NOT_READ` (exit code 3). Read an older run
with Goppi 0.0.6, or write a new plan using `goppi.local_native_cycle_plan_authoring.v2` (or
`goppi.local_docker_cycle_plan_authoring.v5` for Docker) and run it under a new run alias.

`goppi aa` and `goppi baseline` do not use this schedule.

### Where the order is shown

- **The sealed plan.** `.goppi/native-plans/<64 characters>.json` (Docker:
  `.goppi/docker-plans/`) holds `arm_schedule`: the method name, the seed, and for each stage the
  case IDs in run order and, for each repeat, the first arm of each case.
- **The seal output.** `goppi config plan seal` gives `arm_order` in JSON and, with `--human`,
  the lines below.
- **`goppi run show` and `goppi report`.** They give `arm_order` in JSON and these lines for a
  person. The report has them in the section `Planned arm order`.

```text
Planned arm order: the two sessions of a case run one after the other, and the sealed schedule names the arm that starts (balanced_first_arm_per_case_v1, seed sha256:<64 characters>). Half of the cases of each stage and repeat start with each arm; with an odd number one arm starts one case more.
Planned order, held_in, repeat 0: baseline first in 2 cases ("case-b", "case-c"); candidate first in 2 cases ("case-a", "case-d").
Stored start times: 4 of 4 session pairs with a stored session started in the planned order; 0 started in the other order; 0 have no two start times to compare. A session pair is one case in one stage and repeat.
```

The lines say "planned" because they come from the plan. The line `Stored start times` compares
the plan with the start times of the stored runner sessions
(`observation.receipt.observed_started_at`). It counts session pairs: a case counts once for each
stage and repeat. A pair is in "no two start times" when one of its two sessions is not stored,
has no observed start, or has the same start time as the other. A count above 0 in "the other
order" means that the stored times do not agree with the plan; read the attempt records before
you use the result.

These outputs have a fixed upper number of entries. `arm_order` gives, for each stage, the number of cases
(`cases`) and of repeats (`repeats_total`), and the first 3 repeats with the number of cases that
start with each arm. It names the case IDs only for `same_batch` and `held_in`, and only for at most
100 cases. The case IDs of `held_out` are never shown, because the work on a candidate must not use
them. The text for a person names at most 8 case IDs of a list. The whole table is always in the
sealed plan, and the text says so when it leaves something out. So the plan file names the held-out
cases. Keep it private, as the approved evaluation set, and do not give it to an agent that works on
a candidate.

The run result (`goppi.local_run_result.v4`), the paired exchange (v1, v2 and v3) and the common
statistics input do not store the order, and their formats did not change. They name the plan by
its digest. A reader of an exchange who needs the order must read the sealed plan, which also names the held-out cases.

`endpoint failures` in the report is the sum of all stages and repeats, so one slow case can
count more than once.

### What the order balances and what it does not

- A condition that changes between two cases affects the two arms alike, because the two
  sessions of a case are neighbours.
- A condition that changes inside a case, or an advantage of the second session of a case (a
  cache that the first session filled), affects one arm for that case. Because half of the cases
  start with each arm, each arm gets this for the same number of cases. It is balanced over the
  cases; it is not removed from one case.
- With an odd number of cases, one arm starts one case more in each repeat. With one case and one
  repeat, one arm starts and nothing is balanced.
- The verifiers always run for the baseline first. They are local programs and call no provider.
- The balance is that of the planned cases. When a pair has no complete result (a session failed
  at transport level, or a resume could not use a stored answer), the pairs that are left may
  start more often with one arm. For a plan with `arm_schedule` and a missing result, the
  limitations of the run view and the report say this.
- A slow provider can stop both sessions of a case at the time limit. Then the case is a failure in
  both arms. It favors no arm, but it also shows no difference. If many cases are lost in this way,
  a real improvement can stay undetected. The order does not correct this.
- The order does not make the cases independent. If neighbouring cases rise and fall together (for
  example, variants of one task), the rule can read `better` or `worse` too often, in any order.
- The balance is that of the number of cases, not of their difficulty. As an average over all orders
  that a seed can give, no arm has an advantage. One order can still favor an arm if the second
  session has a very large advantage and the cases have very different difficulty.
- The size of an order effect was not measured. The verdict and the interval do not include it.
- An author who changes a free field of the authoring file (for example `plan_id`) and seals
  again gets another seed and another order. So an author can choose among orders. Each order is
  half and half: no order puts all cases of one arm first. This does not make the choice harmless.
  An author who knows which cases are difficult, and where the second session has a very large
  advantage, can find an order in which two equal versions read `better`. Goppi cannot see this and
  no output shows it. If this choice matters to you, record the plan digest before any result
  exists, and ask why a plan was sealed more than once.
  Calculated example, not a measurement: 12 cases, 6 that pass 95% and 6 that pass 5% of the time,
  two equal versions, and the improvement rule of `goppi.measurement_policy.v2` with alpha 0.05 and
  a minimum improvement of 0.05. The most favorable order gives a false `better` in 2% of runs if
  the second session has an advantage of 0.2, in 27% with 0.5, and in 90% if the second session
  always passes. A pass rate above 100% is cut to 100%. Cases that differ less in difficulty give
  less for the two larger advantages. If the rule changes, calculate these numbers again.
- A plan can seal at most 400,000 first-arm entries (the cases of the three stages, times the
  repeats). A larger design is refused with `ARM_SCHEDULE_TOO_LARGE` before a plan is written.

### A stop and a resume

When a session stops the stage (the rollout budget, an unknown cost, or a transport limit), no
later session starts, and the stage is closed. In this order both arms are then unfinished: the
arm that did not stop has one session more or as many as the other.

Goppi then grades the sessions that had finished, in both arms. Grading runs the local verifier
only. It starts no session, and no session is graded twice. The run view and the report show the
counts of both arms under `Stopped stage` and say that these counts are not a comparison. This
is also true when some cases have both sessions graded: they are only a part of the planned
cases. The gate and the measurement do not read these counts, so a stopped stage
gives no improvement. A session that never started has no row in `stopped_stage_grades`; the view
counts it as missing. With isolated JSON evidence in Docker, the finished sessions of an
unfinished arm are not graded: only a session that failed on its own has a row.

Goppi stores the stop before it grades. A signal or a grader error during the grading of one arm
also ends the grading of the other arm: no verifier starts after it, the verdicts that exist are
kept, and `grading_ended_by` names the cause.

The verifier process itself can also stop the stage, after every session has run. When it cannot
start for the baseline, no verifier starts for the candidate, whose finished sessions then have
no grade. When it cannot start for the candidate, the baseline is already graded in full.

A resumed run uses the same sealed order. It does not start a stored session again, so the
stored sessions keep their start times and the line `Stored start times` still agrees with the
plan. The other rules of a resume are those of an earlier plan. A completed stage is used again
as it is. A stored session of the unfinished stage that had completed has no stored answer, so
Goppi counts it as missing and names the number of such sessions as a limitation of the run. The
pairs of these sessions are lost, so the limitation about missing pairs is there too. A stored
session that had stopped at its time or output limit stays a failure. If the run ended between the
two sessions of such a case, the second session runs after the resume and the pair counts. This
pair can only favor the arm that ran second. It is at most one pair for each interruption. A
Docker plan with isolated JSON evidence restores the answer that it stored.

Before a run starts, Goppi compares the case IDs of the schedule with the approved evaluation
set. If they differ, the run is refused with `ARM_SCHEDULE_CASES_MISMATCH` and no session starts.

### Definition of `balanced_first_arm_per_case_v1`

A later change of the method gets a new name. A plan with this name keeps this order.

`H(parts)` is SHA-256 over the parts in order. Each part is written as the number of its UTF-8
bytes in decimal, a colon, and its bytes. The result is `sha256:` and 64 lowercase hexadecimal
characters.

1. **Seed.** `seed = H(["goppi:arm-schedule-seed:v1", J])`. `J` is the canonical JSON of the
   sealed plan without `arm_schedule` and without `content_digest`: all other fields of the
   stored plan, with the resolved digests of `approved_draft` and `proposal` and with the
   defaults that sealing adds. Canonical JSON has the keys of each object sorted in code-unit
   order, no white space, and numbers and strings as `JSON.stringify` writes them. It is the form
   that the plan digest uses.
2. **Keys.** For a stage `s`, a repeat index `r` (decimal, from 0) and each case ID `c` of the
   stage: `key = H(["goppi:arm-schedule-case:v1", seed, s, r, c])`. The cases are put in the
   order of their keys, compared as text. Two equal keys keep their run order.
3. **How many.** With `n` cases, `k` cases start with the baseline. For an even `n`, `k = n / 2`.
   For an odd `n`, let `b` be the last hexadecimal digit of
   `H(["goppi:arm-schedule-odd:v1", seed, s])`. If `b + r` is even, `k = (n + 1) / 2`. If it is
   odd, `k = (n - 1) / 2`.
4. **Result.** The `k` cases with the smallest keys start with the baseline. The others start
   with the candidate.

The case IDs of a stage and their run order come from the approved evaluation set. `same_batch`
and `held_in` have the explore cases. `held_out` has the confirm cases.

In the plan:

```json
{
  "arm_schedule": {
    "schema": "goppi.arm_schedule.v1",
    "method": "balanced_first_arm_per_case_v1",
    "seed": "sha256:<64 characters>",
    "stages": [
      {
        "stage": "held_in",
        "case_ids": ["case-a", "case-b", "case-c", "case-d"],
        "repeats": [
          { "repeat_index": 0, "first_arms": ["candidate", "baseline", "baseline", "candidate"] }
        ]
      }
    ]
  }
}
```

A real plan has the three stages in the order `same_batch`, `held_in`, `held_out`. When Goppi
reads a plan, it calculates the seed and the whole table again. It refuses a plan whose seed or
table is different, also when the plan digest was calculated again.

### Worked example

This example uses a short text in place of the plan content, so that you can calculate it
yourself. Let `J` be `{"example":"arm order"}` (23 bytes).

```sh
printf '%s' '26:goppi:arm-schedule-seed:v123:{"example":"arm order"}' | shasum -a 256
```

The seed is `sha256:cf66906248239b85f26bc6494307a2ea509ec924af64b0b8df0cb97a57292bc6` (71
characters). The key of `case-a` in `held_in`, repeat 0:

```sh
printf '%s' '26:goppi:arm-schedule-case:v171:sha256:cf66906248239b85f26bc6494307a2ea509ec924af64b0b8df0cb97a57292bc67:held_in1:06:case-a' | shasum -a 256
```

`held_in` with the cases `case-a`, `case-b`, `case-c`, `case-d` (even: `k = 2`):

| Repeat | Key of `case-a` | `case-b` | `case-c` | `case-d` | Baseline first | First arms in run order |
| ---: | --- | --- | --- | --- | --- | --- |
| 0 | `cf9d6afb…` | `76aa8b59…` | `87dc9ed7…` | `aa4e35d9…` | `case-b`, `case-c` | candidate, baseline, baseline, candidate |
| 1 | `f131bf30…` | `f66df0b6…` | `6d2305b1…` | `cf35acb4…` | `case-c`, `case-d` | candidate, candidate, baseline, baseline |

`held_out` with the cases `case-e`, `case-f`, `case-g` (odd). The hash
`H(["goppi:arm-schedule-odd:v1", seed, "held_out"])` ends with `2`, so `b = 2`:

```sh
printf '%s' '25:goppi:arm-schedule-odd:v171:sha256:cf66906248239b85f26bc6494307a2ea509ec924af64b0b8df0cb97a57292bc68:held_out' | shasum -a 256
```

| Repeat | `b + r` | `k` | Key of `case-e` | `case-f` | `case-g` | Baseline first | First arms in run order |
| ---: | ---: | ---: | --- | --- | --- | --- | --- |
| 0 | 2 | 2 | `6abbecf7…` | `6313a39b…` | `3a33ac63…` | `case-g`, `case-f` | candidate, baseline, baseline |
| 1 | 3 | 1 | `7674f948…` | `8b0a1361…` | `c4af8620…` | `case-e` | baseline, candidate, candidate |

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

Every supported paired plan seals a per-case arm schedule (`arm_schedule`); see
[What the order balances and what it does not](#what-the-order-balances-and-what-it-does-not).
Fixed-order plans from earlier Goppi versions are no longer read (`VERSION_NOT_READ`). Even with a
sealed per-case order, a short provider issue or a failed baseline session can still affect the
comparison.

### Checking session start times

- **Read the start times.** Each attempt record in `.goppi/runs/<run id>/native-observations/`
  has the arm (`observation.variant`), the case (`observation.case_id`) and the start time
  (`observation.receipt.observed_started_at`). Find out if a cluster of failures occurred at the
  same time as a provider problem, a usage limit or a long connection wait. Only read these files.
  An attempt without an observed start has `null`. `goppi run show` and `goppi report` print the
  run id as `sha256:` and 64 characters. The folder name is the 64 characters without `sha256:`.
- **Do the comparison again at a different time.** Use a new run alias. A second run has its own
  cost. If the two conclusions are different, do not use either as evidence of an improvement.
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

A sealed per-case arm order spreads prolonged slowdowns over the two arms, but a single timeout
or failure in the baseline arm can still change the conclusion.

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
