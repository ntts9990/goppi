import { describe, expect, it } from "vitest"
import { ExternalRunSpecSchema } from "../../src/contracts/external-run.js"

const specimen = () => ({
  schema: "goppi.external_run_spec.v1",
  import_alias: "water-check",
  plan: { shape: "single_stage", stage: "held_out", split: "confirm" },
  runner: {
    profile: "external_declared_v1",
    runner_name: "local-script",
    model_route: "none",
    human_in_loop: "none",
    identity_assurance: "declared",
  },
  arms: {
    baseline: { kind: "git_commit", value: "aaaaaaa" },
    candidate: { kind: "git_commit", value: "bbbbbbb" },
  },
  cases: ["leak-a", "leak-b"].map((case_id) => ({
    case_id,
    instruction: "Name the pipe that leaks.",
    private_material: case_id,
    verifier_source: "process.stdout.write('ok')",
    control_pass: case_id,
    control_fail: "wrong",
  })),
  repeats: 2,
  policy: {
    attempt_policy: "first_reserved_attempt",
    max_infra_retries: 1,
    invariant_mismatch: "exclude",
    nonce_pointer: "/nonce",
    answer_pointer: "/answer",
    treatment_pointer: "/revision",
    invariant_pointer: "/inspection_method",
    invariant_expected: "visual",
    forbidden_pointers: ["/environment_guard/evidence/token"],
  },
})

describe("external run declaration contract", () => {
  it("accepts a bounded, sorted, single-stage external declaration", () => {
    expect(ExternalRunSpecSchema.parse(specimen()).runner.identity_assurance).toBe("declared")
  })

  it("accepts labels where one is the start of the other", () => {
    const value = specimen()
    value.arms.baseline = { kind: "opaque_label", value: "release-1" }
    value.arms.candidate = { kind: "opaque_label", value: "release-10" }
    expect(ExternalRunSpecSchema.safeParse(value).success).toBe(true)
  })

  it.each([
    [
      "duplicate case",
      (value: ReturnType<typeof specimen>) => {
        const item = value.cases[1]
        if (item === undefined) throw new Error("fixture case missing")
        item.case_id = "leak-a"
      },
    ],
    [
      "unsorted case",
      (value: ReturnType<typeof specimen>) => {
        value.cases.reverse()
      },
    ],
    [
      "stage and split mismatch",
      (value: ReturnType<typeof specimen>) => {
        value.plan.split = "explore"
      },
    ],
    [
      "identical arms",
      (value: ReturnType<typeof specimen>) => {
        value.arms.candidate.value = "aaaaaaa"
      },
    ],
    [
      "held-out without nonce",
      (value: ReturnType<typeof specimen>) => {
        value.policy.nonce_pointer = null as never
      },
    ],
    [
      "arms that share one value under two kinds",
      (value: ReturnType<typeof specimen>) => {
        value.arms.candidate = { kind: "opaque_label", value: value.arms.baseline.value }
      },
    ],
    [
      "a commit that is the start of the other commit",
      (value: ReturnType<typeof specimen>) => {
        value.arms.candidate.value = `${value.arms.baseline.value}bbb`
      },
    ],
    [
      "an instruction the verifier request cannot carry",
      (value: ReturnType<typeof specimen>) => {
        for (const item of value.cases) item.instruction = " \n"
      },
    ],
    [
      "a fixed condition too long for the exports that repeat it",
      (value: ReturnType<typeof specimen>) => {
        value.policy.invariant_expected = "x".repeat(1_025)
      },
    ],
    [
      "material over the verifier's byte limit",
      (value: ReturnType<typeof specimen>) => {
        // 349,526 characters, one byte over 1 MiB in UTF-8.
        for (const item of value.cases) item.private_material = `${"가".repeat(349_525)}xx`
      },
    ],
  ])("refuses %s before storage", (_name, change) => {
    const value = specimen()
    change(value)
    expect(ExternalRunSpecSchema.safeParse(value).success).toBe(false)
  })
})
