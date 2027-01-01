# Use case: a team with a plug-in harness

This page shows one use of the [RSI gate contract](RSI_GATE_CONTRACT.md). It is a description of
the flow. An example with real runs comes with the public demonstration in a later release.

## The question

A team has an agent harness that loads plug-ins: tools, prompts and skills. People and agents
change these plug-ins. After each change, the team has one question:

> We changed a plug-in. Is the harness really better?

One score before and one score after cannot answer this question:

- Two runs of the same harness do not give the same score.
- A team that tries many changes finds a better score by chance.
- An agent that sees the hidden cases can fit its change to them.

## The two tools of the answer

- **The A/A false improvement rate.** Run the same harness as the two arms of a comparison. The
  harness did not change, so each better result is false. The rate of these results is the A/A
  false improvement rate.
- **The gate.** The gate reads the evidence of one candidate change. It rejects the candidate, or
  it sends the candidate to a person. It never approves.

## The flow

1. Measure the A/A false improvement rate of the harness before a plug-in changes.
   [Local A/A pair](LOCAL_AA_PAIR.md) shows how to run one pair.
2. Set the design from that rate: the pairs for each stage, the criterion, the nominal alpha and
   the significance level budget of the loop.
3. Seal the held-out cases. Keep the case texts in a private place.
4. Write the registration. It has the digests of the evaluation side, of the baseline and of the
   held-out case list, the design of the independent check, the two budgets and the limits. That
   design is the harm margin, the stage and the digest of the policy file.
5. During work, let each agent make quick checks with its sample of the public cases.
6. For one candidate plug-in change, let the gate runner check that the baseline is the version in
   use. Then let it compare the two harness versions on the sealed set.
7. Let the gate runner run the independent check on the exported record.
8. Let the gate runner read the version in use again, write the call and start the gate.
9. Read the answer of the gate.

Until step 1 gives a measured rate, the default values of the contract apply. They are
provisional. Replace them with the result of the A/A measurement.

## The answer

| Answer | What the team does |
| --- | --- |
| `rejected` (exit code 3) | Do not adopt the plug-in change. The loop sees no detail of the sealed results. |
| `human_review_required` (exit code 4) | A person reads the result of the gate and decides. |

The person who reviews reads these parts of the result:

- The review reasons. Example: the grader isolation is `prompt_only`, or the budget is provisional.
- The candidate change, the baseline, the run and the record that the two results come from.
- The items that the independent check did and did not check, and its harm margin. The gate accepts
  a large registered margin.
- The value that this call took from the significance level budget, and the sum for the loop.
- Whether the held-out cases can support a later confirmation (`confirmation.held_out_use`).

## What the team gets

- A changed plug-in goes to a person only when the comparison result is better and no rule rejects
  the call.
- "Better" means "improvement observed, not confirmed". It is not an approval.
- An unchanged result and a worse result are rejections. A quick check result is never approval
  evidence.
- A repeated call takes its false pass probability from one budget. The budget is a count, not a
  proved limit: the loop uses the same fixed cases again.
- Each answer gives the loop one bit at most. The call budget limits the number of answers.

## What this page does not give

- It does not give a measured A/A false improvement rate for a harness.
- It does not give a `confirmed` result. [Confirmation](RSI_GATE_CONTRACT.md#confirmation) shows
  the design.
- It does not give a command that connects the comparison, the independent check and the gate.
