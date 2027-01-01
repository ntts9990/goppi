import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { assessBinaryMissingnessSensitivity } from "../../src/measurement/missingness-sensitivity.js"
import { failClosedMissingness } from "../../src/measurement/provider-result.js"
import { MissingnessSensitivityReceiptSchema } from "../../src/measurement/receipt-details.js"
import type { MeasurementReceipt } from "../../src/measurement/receipts.js"
import { MeasurementReceiptSchema, sealMeasurementReceipt } from "../../src/measurement/receipts.js"
import {
  fixtureAuthoring,
  runFixtureCycle,
} from "../application/live-execution/stored-run-fixtures.js"

type Sensitivity = MeasurementReceipt["missingness_sensitivity"]

const mutations = [
  {
    name: "complete cases above planned cases",
    message: "complete cases exceed planned cases",
    mutate: (value: Sensitivity) => ({
      ...value,
      complete_cases: value.planned_cases + 1,
    }),
  },
  {
    name: "complete-table total",
    message: "complete-case count total must equal complete cases",
    mutate: (value: Sensitivity) => ({
      ...value,
      counts: {
        ...value.counts,
        complete_case: { ...value.counts.complete_case, fail_fail: 1 },
      },
    }),
  },
  {
    name: "candidate-worst table total",
    message: "candidate-worst count total must equal planned cases",
    mutate: (value: Sensitivity) => ({
      ...value,
      counts: {
        ...value.counts,
        candidate_worst_baseline_best: {
          ...value.counts.candidate_worst_baseline_best,
          fail_fail: 1,
        },
      },
    }),
  },
  {
    name: "candidate-best table total",
    message: "candidate-best count total must equal planned cases",
    mutate: (value: Sensitivity) => ({
      ...value,
      counts: {
        ...value.counts,
        candidate_best_baseline_worst: {
          ...value.counts.candidate_best_baseline_worst,
          fail_fail: 1,
        },
      },
    }),
  },
  {
    name: "baseline missing bound",
    message: "arm missing counts cannot exceed planned cases",
    mutate: (value: Sensitivity) => ({
      ...value,
      missingness: { ...value.missingness, baseline_missing: value.planned_cases + 1 },
    }),
  },
  {
    name: "candidate missing bound",
    message: "arm missing counts cannot exceed planned cases",
    mutate: (value: Sensitivity) => ({
      ...value,
      missingness: { ...value.missingness, candidate_missing: value.planned_cases + 1 },
    }),
  },
  {
    name: "missing lower coverage",
    message: "arm missing counts must cover incomplete planned cases",
    mutate: (value: Sensitivity) => ({
      ...value,
      missingness: { ...value.missingness, baseline_missing: 1 },
    }),
  },
  {
    name: "missing upper coverage",
    message: "arm missing counts must cover incomplete planned cases",
    mutate: (value: Sensitivity) => ({ ...value, complete_cases: value.complete_cases - 1 }),
  },
  {
    name: "baseline missing rate",
    message: "baseline missing rate must match its count",
    mutate: (value: Sensitivity) => ({
      ...value,
      missingness: { ...value.missingness, baseline_missing_rate: 0.25 },
    }),
  },
  {
    name: "candidate missing rate",
    message: "candidate missing rate must match its count",
    mutate: (value: Sensitivity) => ({
      ...value,
      missingness: { ...value.missingness, candidate_missing_rate: 0.25 },
    }),
  },
  {
    name: "signed missing-rate difference",
    message: "arm missing-rate difference must match arm rates",
    mutate: (value: Sensitivity) => ({
      ...value,
      missingness: { ...value.missingness, arm_missing_rate_difference: 0.25 },
    }),
  },
  {
    name: "absolute missing-rate difference",
    message: "absolute arm missing-rate difference must match the signed difference",
    mutate: (value: Sensitivity) => ({
      ...value,
      missingness: { ...value.missingness, absolute_arm_missing_rate_difference: 0.25 },
    }),
  },
  {
    name: "candidate-worst complete-cell containment",
    message: "extreme-imputation tables must contain every complete-case cell",
    mutate: (value: Sensitivity) => ({
      ...value,
      counts: {
        ...value.counts,
        candidate_worst_baseline_best: {
          fail_fail: 1,
          fail_pass: 0,
          pass_fail: 0,
          pass_pass: value.planned_cases - 1,
        },
      },
    }),
  },
  {
    name: "candidate-best complete-cell containment",
    message: "extreme-imputation tables must contain every complete-case cell",
    mutate: (value: Sensitivity) => ({
      ...value,
      counts: {
        ...value.counts,
        candidate_best_baseline_worst: {
          fail_fail: 1,
          fail_pass: 0,
          pass_fail: 0,
          pass_pass: value.planned_cases - 1,
        },
      },
    }),
  },
  {
    name: "baseline-success delta",
    message: "baseline success extremes must match baseline missing count",
    mutate: (value: Sensitivity) => ({
      ...value,
      counts: {
        ...value.counts,
        candidate_best_baseline_worst: {
          fail_fail: 0,
          fail_pass: 1,
          pass_fail: 0,
          pass_pass: value.planned_cases - 1,
        },
      },
    }),
  },
  {
    name: "candidate-success delta",
    message: "candidate success extremes must match candidate missing count",
    mutate: (value: Sensitivity) => ({
      ...value,
      counts: {
        ...value.counts,
        candidate_worst_baseline_best: {
          fail_fail: 0,
          fail_pass: 0,
          pass_fail: 1,
          pass_pass: value.planned_cases - 1,
        },
      },
    }),
  },
  {
    name: "worst-case interval estimate",
    message: "worst-case interval estimate must match candidate-worst counts",
    mutate: (value: Sensitivity) => {
      if (!value.worst_case_interval) throw new Error("Expected a gate interval")
      return { ...value, worst_case_interval: { ...value.worst_case_interval, estimate: 0.1 } }
    },
  },
  {
    name: "candidate-worst invented favorable discordance",
    message: "candidate-worst fail-pass count must equal the complete-case count",
    mutate: (value: Sensitivity) => ({
      ...value,
      planned_cases: 2,
      complete_cases: 0,
      counts: {
        complete_case: { fail_fail: 0, fail_pass: 0, pass_fail: 0, pass_pass: 0 },
        candidate_worst_baseline_best: {
          fail_fail: 0,
          fail_pass: 1,
          pass_fail: 1,
          pass_pass: 0,
        },
        candidate_best_baseline_worst: {
          fail_fail: 0,
          fail_pass: 2,
          pass_fail: 0,
          pass_pass: 0,
        },
      },
      missingness: {
        baseline_missing: 1,
        candidate_missing: 1,
        baseline_missing_rate: 0.5,
        candidate_missing_rate: 0.5,
        arm_missing_rate_difference: 0,
        absolute_arm_missing_rate_difference: 0,
      },
      worst_case_interval: { estimate: 0, level: 0.9, low: -1, high: 1 },
    }),
  },
  {
    name: "candidate-best invented unfavorable discordance",
    message: "candidate-best pass-fail count must equal the complete-case count",
    mutate: (value: Sensitivity) => ({
      ...value,
      planned_cases: 2,
      complete_cases: 0,
      counts: {
        complete_case: { fail_fail: 0, fail_pass: 0, pass_fail: 0, pass_pass: 0 },
        candidate_worst_baseline_best: {
          fail_fail: 0,
          fail_pass: 0,
          pass_fail: 2,
          pass_pass: 0,
        },
        candidate_best_baseline_worst: {
          fail_fail: 0,
          fail_pass: 1,
          pass_fail: 1,
          pass_pass: 0,
        },
      },
      missingness: {
        baseline_missing: 1,
        candidate_missing: 1,
        baseline_missing_rate: 0.5,
        candidate_missing_rate: 0.5,
        arm_missing_rate_difference: 0,
        absolute_arm_missing_rate_difference: 0,
      },
      worst_case_interval: { estimate: -1, level: 0.9, low: -1, high: 1 },
    }),
  },
] as const

describe("measurement receipt missingness coherence", () => {
  const roots: string[] = []
  let receipts: readonly MeasurementReceipt[] = []

  beforeAll(async () => {
    const v1Root = await mkdtemp(join(tmpdir(), "goppi-receipt-coherence-v1-"))
    const v2Root = await mkdtemp(join(tmpdir(), "goppi-receipt-coherence-v2-"))
    roots.push(v1Root, v2Root)
    receipts = [await sameBatchReceipt(v1Root, 1), await sameBatchReceipt(v2Root, 2)]
  }, 30_000)

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  }, 30_000)

  it("accepts coherent producer receipts in both wire versions", () => {
    expect(receipts.map((receipt) => receipt.schema)).toEqual([
      "goppi.measurement_receipt.v1",
      "goppi.measurement_receipt.v2",
    ])
    for (const receipt of receipts) {
      expect(() => reseal(receipt, receipt.missingness_sensitivity)).not.toThrow()
    }
  })

  it.each(mutations)(
    "rejects a $name contradiction in both wire versions",
    ({ mutate, message }) => {
      for (const receipt of receipts) {
        const sensitivity = mutate(receipt.missingness_sensitivity)
        const malformed = { ...receipt, missingness_sensitivity: sensitivity }
        expect(() => MeasurementReceiptSchema.safeParse(malformed)).not.toThrow()
        expect(MeasurementReceiptSchema.safeParse(malformed).success).toBe(false)
        expect(() => reseal(receipt, sensitivity)).toThrow(message)
      }
    },
  )

  it.each([
    {
      name: "no missing",
      tasks: [
        task("a", observed(true), observed(true)),
        task("b", observed(false), observed(false)),
      ],
    },
    {
      name: "baseline-only missing",
      tasks: [task("a", missing(), observed(true)), task("b", observed(false), observed(false))],
    },
    {
      name: "candidate-only missing",
      tasks: [task("a", observed(true), missing()), task("b", observed(false), observed(false))],
    },
    {
      name: "joint missing",
      tasks: [task("a", missing(), missing()), task("b", observed(false), observed(false))],
    },
    {
      name: "disjoint missing",
      tasks: [task("a", missing(), observed(true)), task("b", observed(false), missing())],
    },
    { name: "zero planned", tasks: [] },
    {
      name: "endpoint failures already represented as observed false",
      tasks: [
        task("a", observed(false), observed(true)),
        task("b", observed(true), observed(false)),
      ],
    },
  ])("accepts coherent $name producer output", ({ tasks }) => {
    const result = assessBinaryMissingnessSensitivity(tasks, sensitivityPolicy())
    expect(MissingnessSensitivityReceiptSchema.parse(result)).toEqual(result)
  })

  it("accepts coherent fail-closed missingness output", () => {
    const result = failClosedMissingness(["a", "b"])
    expect(MissingnessSensitivityReceiptSchema.parse(result)).toEqual(result)
  })
})

async function sameBatchReceipt(root: string, repeats: 1 | 2): Promise<MeasurementReceipt> {
  const { cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", repeats))
  const artifact = cycle.stage_artifacts.find(
    (value) => value.status === "evaluated" && value.stage === "same_batch",
  )
  if (artifact?.status !== "evaluated") throw new Error("expected evaluated same-batch artifact")
  return artifact.measurement_receipt
}

function reseal(receipt: MeasurementReceipt, sensitivity: Sensitivity): void {
  const { content_digest: _digest, ...payload } = receipt
  sealMeasurementReceipt({ ...payload, missingness_sensitivity: sensitivity })
}

function task(
  case_id: string,
  baseline: ReturnType<typeof observed> | ReturnType<typeof missing>,
  candidate: ReturnType<typeof observed> | ReturnType<typeof missing>,
) {
  return { case_id, baseline, candidate }
}

function observed(value: boolean) {
  return { kind: "observed" as const, value }
}

function missing() {
  return { kind: "missing" as const }
}

function sensitivityPolicy() {
  return {
    one_sided_alpha: 0.05,
    non_inferiority_margin: 0.1,
    maximum_arm_missing_rate_difference: 1,
  }
}
