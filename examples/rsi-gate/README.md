# RSI gate example

This example shows the [RSI gate contract](../../docs/RSI_GATE_CONTRACT.md) as a program. A gate
runner outside a self-improvement loop starts it for each candidate change.

- The example has no dependency. It needs only Node.js. One file is different:
  `count_eosa_better_pairs.py` needs Python and Eosa. The gate and the scenarios do not use it.
- It calls no model and it uses no network.
- Each input in this directory is synthetic. No value comes from a real run.
- It is not a Goppi command. This contract version adds no command.

## Files

| File | Content |
| --- | --- |
| `rsi-gate.mjs` | The gate as a command. It always runs the gate, and each fault is a rejection. |
| `gate-rules.mjs` | The rules of the gate, and the pre-call checks of the plan measurement policy and the baseline. It reads the rule list from the contract schema. |
| `goppi-output.mjs` | A function that takes the values of `goppi gate --json` (`goppi.local_run_view.v6`) into the evidence of a call. Copy each value that it returns, also `unplanned_image_failures`: the gate rejects a call without it. |
| `eosa-output.mjs` | Functions that translate `eosa statistics-ledger --policy --json` output (including `statistics_synthesis_policy.v4` / `statistics_synthesis.v7` and `VIOLATIONS_AND_BLANKS_ABOVE_LIMIT`) into `evidence.independent_check`. |
| `synthetic-scenarios.mjs` | The synthetic registrations and calls, with the expected answer of each. |
| `synthetic-gate-runner.mjs` | The order of the steps of one gate call, as a function. It runs no tool. |
| `scenario-runner.mjs` | The functions that run the scenarios and compare each answer with the expected answer. |
| `run-synthetic-example.mjs` | The command that runs each scenario as a gate runner starts the gate: one process for each candidate. |
| `contract-tables.mjs` | The tables of the contract document, made from the contract schema. |
| `write-contract-tables.mjs` | The command that writes those tables into the contract document. |
| `count_eosa_better_pairs.py` | The command that counts [the numbers of Eosa](../../docs/RSI_GATE_CONTRACT.md#how-many-better-pairs-a-pass-needs) in the contract document again. It uses the installed Eosa. |
| `confirmation-evidence-design.mjs` | Confirmation evidence v2 as a design: one synthetic record and a function that reads it. |

The contract schema is
[`resources/rsi-gate/rsi_gate_result.v2.schema.json`](../../resources/rsi-gate/rsi_gate_result.v2.schema.json).
The gate rejects a registration or a call of
[contract version 1](../../docs/RSI_GATE_CONTRACT.md#contract-version-1).

## Run the synthetic scenarios

```bash
node examples/rsi-gate/run-synthetic-example.mjs
```

The command prints one line for each scenario. It exits with 0 only if one scenario or more ran
and each answer is the expected one.

The quick check of the repository, `pnpm run quality:quick`, runs the same scenarios in one
process.

## Judge one call

```bash
node examples/rsi-gate/rsi-gate.mjs --registration registration.json --call call.json --result result.json
```

- Each of the three options is necessary, one time.
- Standard output has the loop view. It is the only data for the loop.
- `--result` writes the full result for the reviewer. Keep that file where the loop cannot read it.
- The gate removes an earlier result file first. It writes the loop view only after it wrote the
  new result file.
- The result path must not name an input file, also through a link or with other letter case. The
  gate rejects such a call and removes no file.
- The gate keeps no state. It gives the same answer to the same call each time. The contract
  lists [the values that the gate does not verify](../../docs/RSI_GATE_CONTRACT.md#what-the-gate-does-not-verify).
- Exit code 4 sends the candidate to a person. Each other exit code is a rejection.
- The gate never exits with 0. It approves nothing.

Example of the two answers on standard output:

```json
{"schema":"goppi.rsi_gate_loop_view.v2","verdict":"rejected","reason_codes":["sealed_evidence_rejected"]}
```

```json
{"schema":"goppi.rsi_gate_loop_view.v2","verdict":"human_review_required","reason_codes":["improvement_observed_unconfirmed"]}
```

## Check the plan policy and the baseline before a comparison

A gate runner checks that the plan uses `goppi.measurement_policy.v2` (locked with
`--for-self-improvement-gate` on `goppi.local_native_cycle_plan.v2` or
`goppi.local_docker_cycle_plan.v5`) before it reads the version in use, takes a call from the call
budget or starts a comparison:

```js
import { checkBaselineBeforeComparison, checkPlanPolicyBeforeComparison } from "./gate-rules.mjs"

const policy = checkPlanPolicyBeforeComparison(plan)
if (!policy.proceed) {
  // Stop with 0 calls: give `policy.loop_view` to the loop and `policy.code`, `policy.reason`,
  // and `policy.next_steps` to a person.
}
const check = checkBaselineBeforeComparison({ registrationText, comparedDigest, inUseDigest })
```

- When `plan.measurement_policy.schema` is `goppi.measurement_policy.v3` or anything other than
  `goppi.measurement_policy.v2`, `checkPlanPolicyBeforeComparison` stops immediately with
  `exit_code: 3`, `code: "RSI_GATE_MEASUREMENT_POLICY_UNSUPPORTED"`, a reason and `next_steps`.
  No call is taken from the budget and no comparison starts.
- `comparedDigest` is the baseline that the comparison will use. `inUseDigest` is the version in use.
- When `check.proceed` is true, take one call and run the comparison and the independent check. Then
  read the version in use again, also when one of them failed. Write `check.baseline` in
  `binding.baseline` as it is, and add the new value as `in_use_after_digest`.
- When it is false, do not start the comparison. Give `check.loop_view` to the loop and
  `check.next_steps` to a person.

[Baseline in use](../../docs/RSI_GATE_CONTRACT.md#baseline-in-use) gives the rule and tells where the
digests come from.

## Who writes the inputs

- A person writes the registration before the loop starts.
- A gate runner outside the loop writes the call and starts the gate. It uses the output of the
  comparison of Goppi and the output of the independent check.
- The loop must not be able to write the registration or the call. The loop does not start the
  gate.

This contract version has no command that writes the call. A gate runner must write it. That
command comes in a later release.

## Change a rule

1. Change the rule in the contract schema.
2. Run `node examples/rsi-gate/write-contract-tables.mjs`.
3. Run the tests in `tests/rsi-gate/`.
