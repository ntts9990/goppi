import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { readExternalJournal } from "../../../src/application/offline-assessment/external-run/journal.js"
import { readExternalSummary } from "../../../src/application/offline-assessment/external-run/read-summary.js"
import { sealGateClaimPolicy } from "../../../src/evidence/gate-claim-policy.js"
import { external, externalWorkspace, goppi, resultFile } from "./fixture.js"
import {
  attachStaged,
  declareAndReviewStaged,
  exportStaged,
  fillCases,
  fillStage,
  gateStage,
  planCases,
  recloseStaged,
  resequence,
  reserveStaged,
  STAGED_ALIAS,
  type Stage,
  type StagedSpecFixture,
  stageArgs,
  stagedSlotArgs,
  stagedSpec,
  useOperatorVerifier,
} from "./staged-fixture.js"

const workspace = externalWorkspace()
afterEach(workspace.cleanup)

async function project(change: (spec: StagedSpecFixture) => void = () => {}) {
  const root = await workspace.temporary("goppi-external-staged-")
  const spec = stagedSpec()
  change(spec)
  await declareAndReviewStaged(root, spec)
  return root
}
const exported = async (root: string) =>
  exportStaged(root, await workspace.temporary("goppi-external-output-"))
const verify = (root: string, output: string) =>
  goppi(root, ["run", "verify-paired", "--input", output])
const showStages = async (root: string) =>
  (await external(root, "staged-show", "--import", STAGED_ALIAS)).data.stages.map(
    (item: Record<string, unknown>) => [
      item["stage"],
      item["state"],
      item["classification"],
      item["not_run_reason"],
    ],
  )
const signalReads = async (root: string, stage: Stage) => {
  const { events } = await readExternalJournal(root, STAGED_ALIAS, 2000)
  const evidence = events.find(
    (event) => event.kind === "evidence" && event.value["stage"] === stage,
  )
  return ((evidence?.value["signals"] ?? []) as { read: string }[]).map((signal) => signal.read)
}
/** The fixture gives the effect the claim effect `validity`. This makes its failure disqualifying. */
function makeEffectDisqualifying(spec: StagedSpecFixture) {
  const { content_digest: _digest, ...policy } = spec.gate_claim_policy
  spec.gate_claim_policy = sealGateClaimPolicy({
    ...policy,
    required_claims: Object.fromEntries(
      Object.entries(policy.required_claims).map(([stage, claims]) => [
        stage,
        claims.map((claim) => ({ ...claim, effect: "disqualifying" })),
      ]),
    ),
  })
}
const exploreCases = ["explore-a", "explore-b", "explore-c"]

describe("results of an external stage", { timeout: 120_000 }, () => {
  it.each([
    [
      "a built-in control that does not fit",
      (spec: StagedSpecFixture) => {
        const [item] = spec.plan.stages[0]?.cases ?? []
        if (item !== undefined) item.control_pass = "another answer"
      },
    ],
    [
      "an operator verifier that stops",
      (spec: StagedSpecFixture) => {
        useOperatorVerifier(spec)
        const [item] = spec.plan.stages[0]?.cases ?? []
        if (item !== undefined) item.verifier_source = "process.exit(1)"
      },
    ],
  ])("verifies an untouched export after %s", async (_name, change) => {
    const root = await project(change)
    const graded = await fillCases(root, "same_batch", exploreCases)
    expect(graded).toMatchObject({ observed_slots: 4, verifier_missing_slots: 2 })
    expect(await gateStage(root, "same_batch")).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["claim_not_measured"],
    })
    const output = await exported(root)
    expect(await verify(root, output)).toMatchObject({ exit: 0, data: { verified: true } })
    await recloseStaged(output, (document) => {
      document.stages[0].rows[0].result.reason = "unknown"
    })
    expect(await verify(root, output)).toMatchObject({ exit: 3 })
  })

  it.each([
    ["disqualifying", 2, 0.49],
    ["disqualifying", 5, 0.05],
    ["validity", 5, 0.05],
    // Two sampled sign vectors of 64 are extreme for every result: (2 + 1) / (64 + 1) is above 0.04.
    ["disqualifying", 13, 0.04],
  ] as const)(
    "holds back a plan (%s) whose %i improved cases cannot reach alpha %d",
    async (effect, count, alpha) => {
      let cases: string[] = []
      const root = await project((spec) => {
        cases = planCases(spec, "same_batch", { count, alpha })
        if (count > 12) {
          const [stage] = spec.plan.stages
          Object.assign(stage?.statistics_policy ?? {}, {
            sign_flip_iterations: 64,
            sign_vectors: Array.from({ length: 64 }, (_, row) =>
              Array.from({ length: count }, (_, index) => (row < 2 || index % 2 === 0 ? 1 : -1)),
            ),
          })
        }
        if (effect === "disqualifying") makeEffectDisqualifying(spec)
      })
      await fillCases(root, "same_batch", cases)
      const unreachable_effect = {
        reason: "alpha_unreachable",
        planned_cases: count,
        smallest_p_value: count > 12 ? 3 / 65 : 2 / 2 ** count,
        alpha,
      }
      expect(await gateStage(root, "same_batch")).toMatchObject({
        classification: "indeterminate",
        reason_codes: ["claim_not_measured"],
        not_run_reason: "earlier_stage_indeterminate",
        unreachable_effect,
        disposition: "created",
      })
      expect(await gateStage(root, "same_batch")).toMatchObject({
        unreachable_effect,
        disposition: "existing",
      })
      expect(await signalReads(root, "same_batch")).toEqual(["pass", "pass", "not_measured"])
      const human = await goppi(
        root,
        ["external", "staged-gate", ...stageArgs("same_batch")],
        "--human",
      )
      expect(human.stdout).toContain(`This stage has ${count} planned cases.`)
      const output = await exported(root)
      expect(await verify(root, output)).toMatchObject({ exit: 0, data: { verified: true } })

      // The verifier computes the same rule again, so the exchange cannot call it a failure.
      await recloseStaged(output, (document) => {
        const [stage, ...later] = document.stages
        const rejected = effect === "disqualifying"
        stage.evidence.signals[2].read = "fail"
        stage.gate.classification = rejected ? "rejected" : "indeterminate"
        stage.gate.reason_codes = [`${effect}_claim_failed`]
        if (rejected)
          for (const item of [stage.gate, ...later]) item.not_run_reason = "earlier_stage_rejected"
      })
      expect(await verify(root, output)).toMatchObject({ exit: 3 })
    },
  )

  it("still screens and still rejects when the planned cases can reach alpha", async () => {
    let cases: string[] = []
    const reachable = (spec: StagedSpecFixture) => {
      cases = planCases(spec, "same_batch", { count: 6, alpha: 0.05 })
      makeEffectDisqualifying(spec)
    }
    const improved = await project(reachable)
    await fillCases(improved, "same_batch", cases)
    const screened = await gateStage(improved, "same_batch")
    expect(screened.classification).toBe("screened")
    expect(screened).not.toHaveProperty("unreachable_effect")

    const unchanged = await project(reachable)
    await fillCases(unchanged, "same_batch", cases, () => ({ answer: "wrong" }))
    expect(await gateStage(unchanged, "same_batch")).toMatchObject({
      classification: "rejected",
      reason_codes: ["disqualifying_claim_failed"],
    })
  })

  it.each([
    ["every case improved", 6, {}, "indeterminate", ["external_origin_unverified"]],
    ["every case became worse", 6, { worse: true }, "rejected", ["disqualifying_claim_failed"]],
    [
      "one arm breaks the fixed condition",
      6,
      { broken: true },
      "rejected",
      ["disqualifying_claim_failed", "claim_not_measured"],
    ],
    ["the plan cannot reach alpha", 5, {}, "indeterminate", ["claim_not_measured"]],
  ] as const)(
    "judges the last stage by its signals when %s",
    async (_name, count, plan: { worse?: true; broken?: true }, classification, reason_codes) => {
      let cases: string[] = []
      const root = await project((spec) => {
        cases = planCases(spec, "held_out", { count, alpha: 0.05 })
        makeEffectDisqualifying(spec)
      })
      for (const [stage, prefix] of [
        ["same_batch", "explore"],
        ["held_in", "validate"],
      ] as const) {
        await fillStage(root, stage, prefix)
        expect((await gateStage(root, stage)).classification).toBe("screened")
      }
      await fillCases(root, "held_out", cases, (caseId, arm) => ({
        ...(plan.worse ? { answer: arm === "baseline" ? caseId : "wrong" } : {}),
        ...(plan.broken && caseId === cases[0] && arm === "candidate"
          ? { method: "remote-sensor" }
          : {}),
      }))
      expect(await gateStage(root, "held_out")).toMatchObject({
        classification,
        reason_codes,
        next_stage: null,
        not_run_reason: null,
        confirmed: false,
      })
      expect((await showStages(root))[2]).toEqual(["held_out", "gated", classification, null])
      const shown = (await external(root, "staged-show", "--import", STAGED_ALIAS)).data.stages
      expect(shown.map((item: Record<string, unknown>) => item["reason_codes"])).toEqual([
        ["stage_screened"],
        ["stage_screened"],
        reason_codes,
      ])
      expect(await readExternalSummary(root, STAGED_ALIAS)).toMatchObject({ stages: shown })
      const shownText = await goppi(
        root,
        ["external", "staged-show", "--import", STAGED_ALIAS],
        "--human",
      )
      expect(shownText.stdout).toContain(
        `held_out: gated; classification ${classification}; reasons ${reason_codes.join(", ")};`,
      )
      const human = await goppi(
        root,
        ["external", "staged-gate", ...stageArgs("held_out")],
        "--human",
      )
      expect(human.stdout).toContain(
        `Stage held_out: ${classification}. Reasons: ${reason_codes.join(", ")}.`,
      )

      const output = await exported(root)
      const verified = await verify(root, output)
      expect(verified).toMatchObject({ exit: 0, data: { verified: true } })
      expect(verified.data.stages[2]).toMatchObject({ stage: "held_out", classification })

      // One wrong field is enough: the verifier computes the gate from the signals again.
      const original = await readFile(join(output, "stages.json"), "utf8")
      const other = classification === "rejected" ? "indeterminate" : "rejected"
      for (const change of [
        { classification: other },
        { classification: "screened" },
        { classification: "confirmed" },
        { reason_codes: ["stage_confirmed"] },
        {
          classification: "indeterminate",
          reason_codes: [
            reason_codes[0] === "external_origin_unverified"
              ? "claim_not_measured"
              : "external_origin_unverified",
          ],
        },
      ]) {
        await writeFile(join(output, "stages.json"), original)
        await recloseStaged(output, (document) => Object.assign(document.stages[2].gate, change))
        expect(await verify(root, output), JSON.stringify(change)).toMatchObject({ exit: 3 })
      }
      await writeFile(join(output, "stages.json"), original)
      await recloseStaged(output, () => {})
      expect(await verify(root, output)).toMatchObject({ exit: 0 })
    },
  )

  it("does not screen an effect that is smaller than the declared improvement", async () => {
    let cases: string[] = []
    const root = await project((spec) => {
      cases = planCases(spec, "same_batch", { count: 6, alpha: 0.49 })
      const [stage] = spec.plan.stages
      if (stage !== undefined) stage.minimum_meaningful_improvement = 0.9
    })
    // Five of six cases improve: the effect is 5/6, and the p-value is below alpha.
    await fillCases(root, "same_batch", cases, (caseId, arm) =>
      arm === "candidate" && caseId === cases[0] ? { answer: "wrong" } : {},
    )
    expect(await gateStage(root, "same_batch")).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["validity_claim_failed"],
    })
    expect(await signalReads(root, "same_batch")).toEqual(["pass", "pass", "fail"])
    expect(await verify(root, await exported(root))).toMatchObject({ exit: 0 })
  })

  it("gives each stage that did not run the reason of the exchange, and no other stage", async () => {
    const root = await project()
    await fillStage(root, "same_batch", "explore")
    await gateStage(root, "same_batch")
    // Nothing blocks the last stage yet: the second stage is still open.
    expect(await showStages(root)).toEqual([
      ["same_batch", "gated", "screened", null],
      ["held_in", "available", null, null],
      ["held_out", "not_run", null, null],
    ])
    await fillStage(root, "held_in", "validate", "remote-sensor")
    await gateStage(root, "held_in")
    const shown = await showStages(root)
    expect(shown).toEqual([
      ["same_batch", "gated", "screened", null],
      ["held_in", "gated", "rejected", null],
      ["held_out", "not_run", null, "earlier_stage_rejected"],
    ])
    const { data } = await verify(root, await exported(root))
    const reasons = (rows: unknown[][]) => rows.map(([stage, , , reason]) => [stage, reason])
    expect(
      data.stages.map((item: Record<string, unknown>) => [item["stage"], item["not_run_reason"]]),
    ).toEqual(reasons(shown))
  })

  it("gives both later stages a reason when the first gate stops the run", async () => {
    const root = await project()
    await external(root, "staged-grade", ...stageArgs("same_batch"), "--close-unattached")
    await gateStage(root, "same_batch")
    expect(await showStages(root)).toEqual([
      ["same_batch", "gated", "indeterminate", null],
      ["held_in", "not_run", null, "earlier_stage_indeterminate"],
      ["held_out", "not_run", null, "earlier_stage_indeterminate"],
    ])
  })

  it.each(["exclude", "record"] as const)(
    "sees one attached arm that breaks the fixed condition (%s)",
    async (invariantMismatch) => {
      const root = await project((spec) => {
        for (const stage of spec.plan.stages) stage.policy.invariant_mismatch = invariantMismatch
      })
      await fillCases(root, "same_batch", exploreCases, (caseId, arm) => {
        if (caseId === "explore-a")
          return arm === "candidate" ? { method: "remote-sensor" } : "untouched"
        if (caseId === "explore-b")
          return arm === "baseline" ? { method: "remote-sensor" } : "reserved"
        return {}
      })
      expect(await gateStage(root, "same_batch")).toMatchObject({
        classification: "rejected",
        reason_codes: ["disqualifying_claim_failed", "claim_not_measured"],
      })
      const output = await exported(root)
      expect(await verify(root, output)).toMatchObject({ exit: 0, data: { verified: true } })
      const excluded = { status: "missing", reason: "unknown" }
      const observed = (value: 0 | 1) => ({ status: "observed", value_kind: "binary", value })
      const kept = invariantMismatch === "record"
      await recloseStaged(output, (document) => {
        expect(document.stages[0].rows.map((row: { result: unknown }) => row.result)).toEqual([
          excluded,
          kept ? observed(1) : excluded,
          kept ? observed(0) : excluded,
          excluded,
          observed(0),
          observed(1),
        ])
        document.stages[0].evidence.signals[0].read = "not_measured"
      })
      expect(await verify(root, output)).toMatchObject({ exit: 3 })
    },
  )

  it.each([
    ["an ungraded history", { terminal_state: "abandoned" }],
    [
      "no attachment",
      { attachment_digest: null, attachment_sequence: null, invariant_value: null },
    ],
  ])("refuses a graded row with %s", async (_name, change) => {
    const root = await project()
    await fillStage(root, "same_batch", "explore")
    await gateStage(root, "same_batch")
    await external(root, "staged-grade", ...stageArgs("held_in"), "--close-unattached")
    await gateStage(root, "held_in")
    const output = await exported(root)
    expect(await verify(root, output)).toMatchObject({ exit: 0 })
    await recloseStaged(output, (document) => Object.assign(document.stages[0].rows[0], change))
    expect(await verify(root, output)).toMatchObject({
      exit: 3,
      data: { storage_code: "EXTERNAL_STAGED_EXCHANGE_INVALID" },
    })
  })

  it.each([
    [
      "the digest of the statistics",
      (document) => {
        document.stages[0].evidence.statistics_result_digest = `sha256:${"0".repeat(64)}`
      },
    ],
    [
      "the import name",
      (document) => {
        document.import_id = "another-import"
      },
    ],
    [
      "the fixed condition, to a longer one than a declaration permits",
      (document) => {
        document.stages[1].invariant_expected = "x".repeat(1025)
      },
    ],
    [
      "the status of a stage that did not run",
      (document) => {
        document.stages[1].execution_status = "evaluated"
      },
    ],
    [
      "a gate in a stage that did not run",
      (document) => {
        document.stages[1].gate = { ...document.stages[0].gate, stage: "held_in" }
      },
    ],
    [
      "the rows in a stage that did not run",
      (document) => {
        document.stages[1].rows = document.stages[0].rows
      },
    ],
    [
      "the evidence in a stage that did not run",
      (document) => {
        document.stages[1].evidence = { ...document.stages[0].evidence, stage: "held_in" }
      },
    ],
    [
      "the reason of a stage that did not run",
      (document) => {
        document.stages[2].not_run_reason = "earlier_stage_rejected"
      },
    ],
    // biome-ignore lint/suspicious/noExplicitAny: a forgery can break any part of the document.
  ] as [string, (document: any) => void][])(
    "refuses an exchange in which only %s changed",
    async (_name, change) => {
      const root = await project()
      await external(root, "staged-grade", ...stageArgs("same_batch"), "--close-unattached")
      await gateStage(root, "same_batch")
      const output = await exported(root)
      await recloseStaged(output, () => {})
      expect(await verify(root, output)).toMatchObject({ exit: 0 })
      await recloseStaged(output, change)
      expect(await verify(root, output)).toMatchObject({
        exit: 3,
        data: { storage_code: "EXTERNAL_STAGED_EXCHANGE_INVALID" },
      })
    },
  )

  it("refuses a manifest that names another import", async () => {
    const root = await project()
    await external(root, "staged-grade", ...stageArgs("same_batch"), "--close-unattached")
    await gateStage(root, "same_batch")
    const output = await exported(root)
    await recloseStaged(
      output,
      () => {},
      (manifest) => {
        manifest["import_id"] = "another-import"
      },
    )
    expect(await verify(root, output)).toMatchObject({ exit: 3 })
  })

  it("refuses event numbers that no journal can have", async () => {
    const root = await project()
    for (const [stage, prefix] of [
      ["same_batch", "explore"],
      ["held_in", "validate"],
      ["held_out", "confirm"],
    ] as const) {
      await fillStage(root, stage, prefix)
      await gateStage(root, stage)
    }
    const output = await exported(root)
    const original = await readFile(join(output, "stages.json"), "utf8")
    for (const [name, exit, change] of [
      ["the untouched adjacent normal order", 0, (sequence: number) => sequence],
      [
        "all reservations before all attachments in each stage",
        0,
        (sequence: number, stage: Stage, kind: "attach" | "grade", rowIndex: number) => {
          if (kind === "grade") return sequence
          const firstAttach = stage === "same_batch" ? 8 : stage === "held_in" ? 29 : 50
          return firstAttach + rowIndex
        },
      ],
      [
        "interleaved reserve-attach-grade order within each stage window",
        0,
        (_sequence: number, stage: Stage, kind: "attach" | "grade", rowIndex: number) => {
          const base = stage === "same_batch" ? 1 : stage === "held_in" ? 22 : 43
          return base + rowIndex * 3 + (kind === "attach" ? 2 : 3)
        },
      ],
      ["phantom gaps doubling every sequence", 3, (sequence: number) => sequence * 2],
      ["a phantom shift before the first attachment", 3, (sequence: number) => sequence + 5],
      [
        "a phantom gap between stages above stage capacity",
        3,
        (sequence: number, stage: Stage) =>
          stage === "same_batch" ? sequence : stage === "held_in" ? sequence + 5 : sequence + 10,
      ],
      [
        "sequences exceeding the staged journal event limit",
        3,
        (sequence: number) => sequence + 2000,
      ],
      [
        "no room for review and reserve before the first attachment (att=2)",
        3,
        (sequence: number) => sequence - 1,
      ],
      [
        "no room before the first attachment (att=1)",
        3,
        (sequence: number) => Math.max(1, sequence - 2),
      ],
      [
        "one slot too few at the same_batch to held_in boundary",
        3,
        (sequence: number, stage: Stage) => (stage === "same_batch" ? sequence : sequence - 1),
      ],
      [
        "no boundary slots between same_batch grade and held_in attach",
        3,
        (sequence: number, stage: Stage) => (stage === "same_batch" ? sequence : sequence - 4),
      ],
      [
        "one slot too few at the held_in to held_out boundary",
        3,
        (sequence: number, stage: Stage) => (stage === "held_out" ? sequence - 1 : sequence),
      ],
      [
        "no room for the second slot reservation inside same_batch",
        3,
        (sequence: number, stage: Stage, kind: "attach" | "grade", rowIndex: number) =>
          stage === "same_batch" && kind === "attach" && rowIndex === 1 ? 4 : sequence,
      ],
      ["one number for two events", 3, (sequence: number) => (sequence === 5 ? 3 : sequence)],
      [
        "the last stage before the first",
        3,
        (sequence: number, stage: Stage) => (stage === "held_out" ? sequence : sequence + 100),
      ],
    ] as const) {
      await writeFile(join(output, "stages.json"), original)
      await recloseStaged(output, (document) => resequence(document, change))
      expect((await verify(root, output)).exit, name).toBe(exit)
    }
  })

  it("enforces exact sequence bounds on retried, abandoned, and unstarted slots", async () => {
    const root = await project()
    // Slot 0: reserve twice (retry), then attach (att=4). Slot 1: abandoned (res=1 at seq 5).
    // Slot 0 is graded at seq 6. Remaining slots: not_started. Exact same_batch window is [2..6] (gate=9).
    await reserveStaged(root, "same_batch", "explore-a", "baseline")
    const retry = await external(
      root,
      "staged-reserve",
      ...stagedSlotArgs("same_batch", "explore-a", "baseline"),
      "--retry-reason",
      "runner_crashed",
    )
    expect(retry).toMatchObject({ exit: 0, data: { reservation_count: 2 } })
    const attached = await attachStaged(
      root,
      "same_batch",
      "explore-a",
      "baseline",
      resultFile(String(retry.data.nonce), "baseline", {
        inspection_method: "visual",
        answer: "wrong",
      }),
    )
    expect(attached.exit).toBe(0)
    await reserveStaged(root, "same_batch", "explore-a", "candidate")
    await external(root, "staged-grade", ...stageArgs("same_batch"), "--close-unattached")
    await gateStage(root, "same_batch")
    const output = await exported(root)
    expect(await verify(root, output)).toMatchObject({ exit: 0, data: { verified: true } })
    const original = await readFile(join(output, "stages.json"), "utf8")
    // Legal non-contiguous placements inside [2..6]: abandoned reserve first (att=5, grd=6)
    // or after grade (att=4, grd=5).
    for (const [name, change] of [
      [
        "abandoned reserve before attached slot (att=5, grd=6)",
        (_sequence: number, _stage: Stage, kind: "attach" | "grade") => (kind === "attach" ? 5 : 6),
      ],
      [
        "abandoned reserve after attached slot grade (att=4, grd=5)",
        (_sequence: number, _stage: Stage, kind: "attach" | "grade") => (kind === "attach" ? 4 : 5),
      ],
    ] as const) {
      await writeFile(join(output, "stages.json"), original)
      await recloseStaged(output, (document) => resequence(document, change))
      expect(await verify(root, output), name).toMatchObject({ exit: 0, data: { verified: true } })
    }
    // Phantom gaps beyond [2..6] or insufficient room for 2 reserves are refused.
    for (const [name, change] of [
      [
        "phantom gap exceeding stage window (att=5, grd=7)",
        (_sequence: number, _s: Stage, kind: "attach" | "grade") => (kind === "attach" ? 5 : 7),
      ],
      ["phantom gap doubling sequences", (sequence: number) => sequence * 2],
      ["shifting down to att=3 (too few slots for 2 reserves)", (sequence: number) => sequence - 1],
    ] as const) {
      await writeFile(join(output, "stages.json"), original)
      await recloseStaged(output, (document) => resequence(document, change))
      expect(await verify(root, output), name).toMatchObject({
        exit: 3,
        data: { storage_code: "EXTERNAL_STAGED_EXCHANGE_INVALID" },
      })
    }
  })

  it("verifies a real multi-stage round-trip with retries, interleaved partial grading, and abandoned slots", async () => {
    const root = await project()
    for (const [stage, cases] of [
      ["same_batch", ["explore-a", "explore-b", "explore-c"]],
      ["held_in", ["validate-a", "validate-b", "validate-c"]],
    ] as const) {
      for (const [caseIndex, caseId] of cases.entries()) {
        for (const arm of ["baseline", "candidate"] as const) {
          let nonce = await reserveStaged(root, stage, caseId, arm)
          if (caseIndex === 0 && arm === "baseline") {
            const retried = await external(
              root,
              "staged-reserve",
              ...stagedSlotArgs(stage, caseId, arm),
              "--retry-reason",
              "runner_crashed",
            )
            expect(retried).toMatchObject({ exit: 0, data: { reservation_count: 2 } })
            nonce = String(retried.data.nonce)
          }
          const attached = await attachStaged(
            root,
            stage,
            caseId,
            arm,
            resultFile(nonce, arm, {
              inspection_method: "visual",
              answer: arm === "candidate" ? caseId : "wrong",
            }),
          )
          expect(attached.exit).toBe(0)
          if (caseIndex === 0 && arm === "baseline") {
            // Interleaved partial grade before remaining slots are reserved or attached.
            const partial = await external(root, "staged-grade", ...stageArgs(stage))
            expect(partial).toMatchObject({ exit: 2, data: { state: "incomplete" } })
          }
        }
      }
      const closed = await external(root, "staged-grade", ...stageArgs(stage))
      expect(closed).toMatchObject({ exit: 0, data: { state: "closed" } })
      expect((await gateStage(root, stage)).classification).toBe("screened")
    }
    // held_out: 1 retried attached slot, 1 abandoned slot, remaining slots not_started.
    await reserveStaged(root, "held_out", "confirm-a", "baseline")
    const retried = await external(
      root,
      "staged-reserve",
      ...stagedSlotArgs("held_out", "confirm-a", "baseline"),
      "--retry-reason",
      "environment_unavailable",
    )
    expect(retried).toMatchObject({ exit: 0, data: { reservation_count: 2 } })
    expect(
      (
        await attachStaged(
          root,
          "held_out",
          "confirm-a",
          "baseline",
          resultFile(String(retried.data.nonce), "baseline", {
            inspection_method: "visual",
            answer: "wrong",
          }),
        )
      ).exit,
    ).toBe(0)
    await reserveStaged(root, "held_out", "confirm-a", "candidate")
    await external(root, "staged-grade", ...stageArgs("held_out"), "--close-unattached")
    expect((await gateStage(root, "held_out")).classification).toBe("indeterminate")
    const output = await exported(root)
    expect(await verify(root, output)).toMatchObject({ exit: 0, data: { verified: true } })
  })

  it("tells what to do about a staged exchange that it refuses", async () => {
    const root = await project()
    await external(root, "staged-grade", ...stageArgs("same_batch"), "--close-unattached")
    await gateStage(root, "same_batch")
    const output = await exported(root)
    await recloseStaged(output, (document) => {
      document.counts.row_count = 5
    })
    const human = async () =>
      (await goppi(root, ["run", "verify-paired", "--input", output], "--human")).stdout
    expect(await verify(root, output)).toMatchObject({
      data: { remediation: expect.stringContaining("goppi external staged-export") },
    })
    expect(await human()).toContain("refused (EXTERNAL_STAGED_EXCHANGE_INVALID, exit 3)\nNext: ")
    await rm(join(output, "manifest.json"))
    expect(await human()).toContain("refused (PAIRED_VERIFY_INPUT_INVALID, exit 3)\nNext: ")
  })

  it("names a temporary file that a stopped command left, and reads the import without it", async () => {
    const root = await project()
    const left = join(
      root,
      `.goppi/external/${STAGED_ALIAS}/events/.000002.json.4242.0f8fad5b-d9cb-469f-a165-70867728950e.tmp`,
    )
    await writeFile(left, "{", { mode: 0o600 })
    const refused = await external(root, "staged-show", "--import", STAGED_ALIAS)
    expect(refused).toMatchObject({
      exit: 3,
      data: {
        failure_code: "EXTERNAL_JOURNAL_TEMPORARY_FILE",
        remediation: expect.stringContaining("delete only the files"),
      },
    })
    expect(refused.stdout).not.toContain("4242")
    await rm(left)
    expect((await external(root, "staged-show", "--import", STAGED_ALIAS)).exit).toBe(0)
  })
})
