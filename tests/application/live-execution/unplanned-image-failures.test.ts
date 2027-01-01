import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { localComparisonRows } from "../../../src/application/live-execution/comparison-run.js"
import {
  type ImageDelivery,
  UnplannedImageFailuresSchema,
  unplannedImageFailureLines,
} from "../../../src/application/live-execution/image-delivery.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { countUnplannedImageFailures } from "../../../src/application/live-execution/unplanned-image-failures.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import {
  FIXTURE_KEY,
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
} from "./stored-run-fixtures.js"

type Input = Parameters<typeof countUnplannedImageFailures>
type Outcome = Input[2][number]["repeats"][number]["baseline"]["outcomes"][number]["outcome"]
type Slot = readonly [stage: string, repeat: number, id: string, arm: "baseline" | "candidate"]
type Answer = Readonly<{ slot: Slot; outcome: Outcome; image?: boolean }>

const RIGHT: Outcome = { kind: "binary", value: true }
const WRONG: Outcome = { kind: "binary", value: false }
const NOT_SENT: ImageDelivery = { images: 1, not_sent: 1, resized: 0 }
const SENT: ImageDelivery = { images: 1, not_sent: 0, resized: 0 }
const TEXT_PLAN = {
  profile: "pi_1_8_0",
  provider: "openai_compatible",
  declared_model: exampleDeclaredModel(),
}

/** Only the fields that the count reads. The real records are in `omitted-images.test.ts`. */
function run(
  answers: readonly Answer[],
  options: Readonly<{
    runner?: object
    profile?: string
    statement?: boolean
    delivery?: ImageDelivery
    stagesRead?: number
  }> = {},
) {
  const {
    runner = TEXT_PLAN,
    profile = "pi_1_8_0",
    statement = true,
    delivery = NOT_SENT,
  } = options
  const stageNames = [...new Set(answers.map(({ slot }) => slot[0]))]
  const stages = stageNames.map((stage) => {
    const own = answers.filter(({ slot }) => slot[0] === stage)
    const bundle = (repeat: number, arm: string) => ({
      content_digest: `sha256:${"a".repeat(64)}`,
      outcomes: own
        .filter(({ slot }) => slot[1] === repeat && slot[3] === arm)
        .map(({ slot, outcome }) => ({ case_id: slot[2], outcome })),
    })
    return {
      stage,
      repeats: [...new Set(own.map(({ slot }) => slot[1]))].map((repeatIndex) => ({
        repeatIndex,
        baseline: bundle(repeatIndex, "baseline"),
        candidate: bundle(repeatIndex, "candidate"),
      })),
    }
  })
  const plan = { runner }
  const result = {
    profile,
    reservation: statement ? { for_self_improvement_gate: true } : {},
    cycle: {
      stage_artifacts: [
        ...stages.map(({ stage }) => ({ stage, status: "evaluated" })),
        { stage: "held_out", status: "closed" },
      ],
    },
    observations: answers.map(({ slot, image }) => ({
      operation: "runner",
      stage: slot[0],
      repeat_index: slot[1],
      case_id: slot[2],
      variant: slot[3],
      ...(image === true ? { image_delivery: delivery } : {}),
    })),
  }
  return {
    plan,
    result,
    stages,
    failures: countUnplannedImageFailures(
      plan as unknown as Input[0],
      result as unknown as Input[1],
      stages.slice(0, options.stagesRead) as unknown as Input[2],
    ),
  }
}
const counted = (baseline: number, candidate: number) => ({
  status: "counted" as const,
  baseline,
  candidate,
})
const pair = (baseline: Partial<Answer>, candidate: Partial<Answer>): readonly Answer[] => [
  { slot: ["held_in", 0, "a", "baseline"], outcome: RIGHT, ...baseline },
  { slot: ["held_in", 0, "a", "candidate"], outcome: RIGHT, ...candidate },
]
const bad = { outcome: WRONG, image: true } as const
const good = { outcome: RIGHT, image: true } as const

describe("the tests that failed after the model opened an image", () => {
  it.each([
    ["one of the baseline", pair(bad, {}), counted(1, 0)],
    ["one of the candidate", pair({}, bad), counted(0, 1)],
    ["one of each arm", pair(bad, bad), counted(1, 1)],
    ["only right answers", pair(good, good), counted(0, 0)],
    ["wrong answers without an image", pair({ outcome: WRONG }, { outcome: WRONG }), counted(0, 0)],
    ["an image in the other arm only", pair({ outcome: WRONG }, good), counted(0, 0)],
    ["no case at all", [], counted(0, 0)],
  ])("counts %s", (_name, answers, expected) => {
    expect(run(answers).failures).toEqual(expected)
  })

  it("counts each stage, repeat and case, and matches an image to its own answer", () => {
    const stages = ["same_batch", "held_in", "held_out"]
    for (const stage of stages)
      for (const repeat of [0, 1]) {
        const answers = stages.flatMap((name) =>
          [0, 1].flatMap((index) =>
            ["a", "b"].flatMap((id) =>
              (["baseline", "candidate"] as const).map((arm) => ({
                slot: [name, index, id, arm] as const,
                outcome: WRONG,
                image: name === stage && index === repeat && id === "b" && arm === "candidate",
              })),
            ),
          ),
        )
        expect(run(answers).failures).toEqual(counted(0, 1))
      }
  })

  it("counts an answer also when the model can have got the image", () => {
    expect(run(pair(bad, {}), { delivery: SENT }).failures).toEqual(counted(1, 0))
  })

  const FAILED: readonly (readonly [string, Outcome])[] = [
    ["a wrong answer", WRONG],
    ["a refusal", { kind: "unknown", reason: "agent_answer", detail: "answer_malformed" }],
    ["an empty answer", { kind: "unknown", reason: "agent_answer", detail: "no_answer" }],
    ["a timeout", { kind: "unknown", reason: "agent_timeout" }],
    ["a stop at a limit", { kind: "unknown", reason: "agent_budget" }],
    ["a candidate that does not build", { kind: "indeterminate", reason: "agent_build" }],
  ]

  it.each(FAILED)("counts a test that failed with %s, for each arm", (_name, outcome) => {
    const failed = { outcome, image: true }
    expect(run(pair(failed, {})).failures).toEqual(counted(1, 0))
    expect(run(pair({}, failed)).failures).toEqual(counted(0, 1))
    expect(run(pair(failed, failed)).failures).toEqual(counted(1, 1))
    // The same failures without an image are failures of the harness.
    expect(run(pair({ outcome }, { outcome })).failures).toEqual(counted(0, 0))
  })

  it("does not count a test without a result, which is a missing value and not a failure", () => {
    const outcomes = [
      { kind: "unknown", reason: "infra" },
      { kind: "unknown", reason: "agent_transport" },
      { kind: "indeterminate", reason: "verifier_infra" },
      // Without a known detail, it is not shown that the agent gave no answer.
      { kind: "unknown", reason: "agent_answer" },
    ] as Outcome[]
    for (const outcome of outcomes)
      expect(run(pair({ outcome, image: true }, {})).failures).toEqual(counted(0, 0))
  })

  it("counts each blank of the comparison of policy v3, and each failure after an image", () => {
    let state = 922
    const random = () => {
      state = (state + 0x6d2b79f5) | 0
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
    }
    const all = [...FAILED.map(([, outcome]) => outcome), RIGHT, RIGHT, RIGHT]
    all.push({ kind: "unknown", reason: "infra" })
    const seen = new Set<string>()
    for (let round = 0; round < 300; round += 1) {
      const answers = ["held_in", "held_out"].flatMap((stage) =>
        [0, 1].flatMap((repeat) =>
          ["a", "b", "c"].flatMap((id) =>
            (["baseline", "candidate"] as const).map((arm) => ({
              slot: [stage, repeat, id, arm] as const,
              outcome: all[Math.floor(random() * all.length)] ?? RIGHT,
              image: random() < 0.3,
            })),
          ),
        ),
      )
      const { plan, result, stages, failures } = run(answers)
      const rows = localComparisonRows({
        plan,
        result,
        stages: stages.map((facts) => ({
          executionStatus: "evaluated",
          artifact: { stage: facts.stage },
          facts,
        })),
      } as unknown as Parameters<typeof localComparisonRows>[0])
      const withImage = new Set(
        answers.filter(({ image }) => image).map(({ slot }) => slot.join("/")),
      )
      const number = (arm: string) =>
        rows.filter((row) => {
          const slot = [row.stage, row.repeat_index, row.case_id, row.arm].join("/")
          const { result: read } = row
          if (row.arm !== arm || read.status === "observed") return false
          return read.status === "missing" ? read.reason === "unplanned_image" : withImage.has(slot)
        }).length
      expect(failures).toEqual(counted(number("baseline"), number("candidate")))
      seen.add(JSON.stringify(failures))
    }
    expect(seen.size).toBeGreaterThan(20)
  })

  it("counts the answers of the largest number of repeats", () => {
    const answers = Array.from({ length: 100 }, (_, repeat) =>
      Array.from({ length: 50 }, (_item, index) =>
        (["baseline", "candidate"] as const).map((arm) => ({
          slot: ["held_in", repeat, `case-${index}`, arm] as const,
          ...bad,
        })),
      ),
    ).flat(2)
    expect(run(answers).failures).toEqual(counted(5_000, 5_000))
  })
})

describe("a run for which the number has no meaning or is not known", () => {
  const NOT_APPLICABLE = { status: "not_applicable" }
  const NOT_KNOWN = { status: "not_known" }

  it.each([
    [
      "the plan declares images",
      { runner: { ...TEXT_PLAN, declared_model: exampleDeclaredModel({ images: true }) } },
      NOT_APPLICABLE,
    ],
    [
      "the runner is Claude Code",
      { runner: { profile: "claude_code" }, profile: "claude_code_2_1_341_native" },
      NOT_APPLICABLE,
    ],
    [
      "no model ran",
      {
        runner: { profile: "deterministic_node_conformance" },
        profile: "synthetic_conformance",
      },
      NOT_APPLICABLE,
    ],
    [
      "the plan names a model and the result says that none ran",
      { profile: "synthetic_conformance" },
      NOT_KNOWN,
    ],
    [
      "the plan names no model and the result says that Pi ran",
      { runner: { profile: "deterministic_node_conformance" } },
      NOT_KNOWN,
    ],
    ["Pi 1.3.0 ran, whose images were never counted", { profile: "pi_1_3_0" }, NOT_KNOWN],
    ["the run can be older than the image count", { statement: false }, NOT_KNOWN],
    ["one stage was not read", { stagesRead: 0 }, NOT_KNOWN],
  ])("says so when %s", (_name, options, expected) => {
    // The same value with and without a record: the number must not depend on a guess.
    expect(run(pair(bad, bad), options).failures).toEqual(expected)
    expect(run(pair({}, {}), options).failures).toEqual(expected)
  })
})

describe("the view and the line", () => {
  const roots: string[] = []
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  })

  it.each([1, 2])(
    "says that the number does not apply to a run without a model, with %i repeats",
    async (repeats) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-image-failures-"))
      roots.push(root)
      const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", repeats))
      const reservation = await reserveFixtureRun(root, plan, cycle, "synthetic")
      const result = await publishHistoricalLocalRunResult(
        root,
        { reservation, cycle, profile: "synthetic_conformance", observations: [] },
        FIXTURE_KEY,
      )
      for (const action of ["gate", "cycle", "measure"] as const)
        expect(
          (await localRunView(root, result, action, { integrityKey: FIXTURE_KEY }))
            .unplanned_image_failures,
        ).toEqual({ status: "not_applicable" })
    },
  )

  it("has a line only for a run with such an answer", () => {
    for (const none of [
      undefined,
      counted(0, 0),
      { status: "not_known" },
      { status: "not_applicable" },
    ])
      expect(
        unplannedImageFailureLines(none as Parameters<typeof unplannedImageFailureLines>[0]),
      ).toEqual([])
    for (const [baseline, candidate] of [
      [1, 0],
      [0, 2],
    ] as const)
      expect(unplannedImageFailureLines(counted(baseline, candidate))).toEqual([
        `Tests that failed after the model opened an image: baseline ${baseline}, candidate ${candidate}. The plan does not declare that the model accepts images, so the self-improvement gate rejects this run.`,
      ])
  })

  it.each([
    [{ status: "counted", baseline: 1 }],
    [{ status: "counted", baseline: -1, candidate: 0 }],
    [{ status: "counted", baseline: 0.5, candidate: 0 }],
    [{ status: "not_known", baseline: 0 }],
    [{ status: "none" }],
    [null],
  ])("refuses the value %j", (value) => {
    expect(UnplannedImageFailuresSchema.safeParse(value).success).toBe(false)
  })
})
