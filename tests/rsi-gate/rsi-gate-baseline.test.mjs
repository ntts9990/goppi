import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it } from "vitest"
import { z } from "zod"

import { CONTRACT_DOCUMENT_URL } from "../../examples/rsi-gate/contract-tables.mjs"
import {
  BASELINE_NEXT_STEPS,
  checkBaselineBeforeComparison,
  checkPlanPolicyBeforeComparison,
  evaluateRsiGate,
  loopView,
  PLAN_POLICY_UNSUPPORTED_CODE,
  REQUIRED_MEASUREMENT_POLICY_SCHEMA,
  SETUP_REJECTION_REASONS,
} from "../../examples/rsi-gate/gate-rules.mjs"
import { evidenceFromGoppiOutput } from "../../examples/rsi-gate/goppi-output.mjs"
import { runGateCall } from "../../examples/rsi-gate/synthetic-gate-runner.mjs"
import {
  ADOPTED_VERSION,
  BASELINE,
  baseCall,
  baseRegistration,
} from "../../examples/rsi-gate/synthetic-scenarios.mjs"
import {
  createLocalNativeCyclePlan,
  loadLocalNativeCyclePlan,
  storeLocalNativeCyclePlan,
} from "../../src/application/live-execution/native-plan.ts"
import {
  checkExecutionPolicy,
  hasGateRecord,
} from "../../src/application/live-execution/plan-policy.ts"
import {
  declareSealedCallBudget,
  finishSealedCall,
  inspectSealedCallBudget,
  reserveSealedCall,
} from "../../src/gates/sealed-call-budget.ts"
import {
  nativeAuthoringOfVersion,
  RESOLVED_REFERENCES,
  STAGE_CASES,
} from "../application/live-execution/plan-version-fixtures.ts"
import { FAILED_COMPARISONS, UNWRITABLE_EVIDENCE } from "./gate-call-process.mjs"

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"))
const v1 = json("../../resources/rsi-gate/rsi_gate_result.v1.schema.json")
const v2 = json("../../resources/rsi-gate/rsi_gate_result.v2.schema.json")
const contractText = readFileSync(CONTRACT_DOCUMENT_URL, "utf8").replace(/\s+/gu, " ")
const BASELINE_CODES = SETUP_REJECTION_REASONS.filter((code) => code.startsWith("baseline_"))
const text = JSON.stringify

/** Judges the base call with three values of the baseline. */
const judge = (compared, before, after) => {
  const call = baseCall()
  call.binding.baseline = {
    compared_digest: compared,
    in_use_before_digest: before,
    in_use_after_digest: after,
  }
  return evaluateRsiGate({ registrationText: text(baseRegistration()), callText: text(call) })
}
const check = (comparedDigest, inUseDigest, registration = baseRegistration()) =>
  checkBaselineBeforeComparison({
    registrationText: text(registration),
    comparedDigest,
    inUseDigest,
  })

const rejectedView = (...codes) => ({
  schema: "goppi.rsi_gate_loop_view.v2",
  verdict: "rejected",
  reason_codes: codes,
})

/** What one gate call gives to the loop, from its own process, and what only the reviewer sees. */
const gateCallProcess = (...args) =>
  new Promise((resolve, reject) => {
    const script = fileURLToPath(new URL("./gate-call-process.mjs", import.meta.url))
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    })
    const output = ["", "", "", ""]
    for (const fd of [1, 2, 3])
      child.stdio[fd].setEncoding("utf8").on("data", (chunk) => {
        output[fd] += chunk
      })
    child.on("error", reject)
    child.on("close", (exit_code) =>
      resolve({
        loop: { exit_code, stdout: output[1], stderr: output[2] },
        reviewer: output[3] === "" ? null : JSON.parse(output[3]),
      }),
    )
  })

const directories = []
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

/**
 * One loop with a real call budget (`src/gates/sealed-call-budget.ts`) and a fake comparison. The
 * steps that ran are in `log`.
 */
async function syntheticLoop({ maxCalls = 3, state, inUse = () => BASELINE } = {}) {
  const registration = baseRegistration()
  const sealedSetDigest = registration.held_out.case_list_digest
  const budget = state ?? {
    stateRoot: mkdtempSync(join(tmpdir(), "goppi-rsi-gate-baseline-")),
    key: new Uint8Array(32).fill(7),
    sealedSetDigest,
  }
  if (state === undefined) {
    directories.push(budget.stateRoot)
    const declared = await declareSealedCallBudget({ ...budget, maxCalls })
    budget.registeredBudgetDigest = declared.budget_digest
  }
  registration.call_budget = { budget_digest: budget.registeredBudgetDigest, max_calls: maxCalls }
  const log = []
  let reservation
  const base = baseCall()
  const steps = {
    readPlan: () => {
      log.push("plan")
      return {
        measurement_policy: { schema: REQUIRED_MEASUREMENT_POLICY_SCHEMA },
        loop_id: base.loop_id,
        change_digest: base.candidate.change_digest,
        measured_change_digest: base.binding.measured_change_digest,
        evaluation_side: base.binding.evaluation_side,
        held_out_case_list_digest: base.binding.held_out_case_list_digest,
        baseline_digest: BASELINE,
      }
    },
    readVersionInUse: () => {
      log.push("in use")
      return inUse(log)
    },
    reserveCall: async () => {
      log.push("reserve")
      reservation = await reserveSealedCall(budget)
      const { budget_digest, call_index, max_calls } = reservation
      return { budget_digest, call_index, max_calls }
    },
    compareAndCheck: () => {
      log.push("compare")
      return base.evidence
    },
    finishCall: async () => {
      log.push("finish")
      await finishSealedCall(budget, reservation)
    },
  }
  return {
    registration,
    steps,
    log,
    state: budget,
    run: (changes = {}) => runGateCall(text(registration), { ...steps, ...changes }),
    spent: async () => (await inspectSealedCallBudget(budget)).spent_calls,
  }
}
/** Another candidate is adopted when the comparison starts. */
const adoptedDuringComparison = (log) => (log.includes("compare") ? ADOPTED_VERSION : BASELINE)

describe("the baseline of a gate call", () => {
  it("passes only when the four values are one version, for each combination", () => {
    const values = [BASELINE, ADOPTED_VERSION, null]
    for (const compared of values)
      for (const before of values)
        for (const after of values) {
          const result = judge(compared, before, after)
          const given = [compared, before, after]
          const expected = [
            given.includes(null) && "baseline_not_recorded",
            compared === ADOPTED_VERSION && "baseline_mismatch",
            before === ADOPTED_VERSION && "baseline_outdated",
            before !== null &&
              after !== null &&
              before !== after &&
              "baseline_changed_during_comparison",
          ].filter(Boolean)
          const same = given.every((value) => value === BASELINE)
          expect(result.verdict).toBe(same ? "human_review_required" : "rejected")
          expect(result.reason_codes.filter((code) => BASELINE_CODES.includes(code))).toEqual(
            expected,
          )
          expect(expected.length === 0).toBe(same)
          expect(result.conditions.baseline_in_use).toBe(same ? "pass" : "fail")
          expect(result.baseline).toEqual({
            registered_digest: BASELINE,
            compared_digest: compared,
            in_use_before_digest: before,
            in_use_after_digest: after,
          })
        }
  })

  it("shows the reviewer the baseline, and the loop only a code", () => {
    const result = judge(BASELINE, BASELINE, ADOPTED_VERSION)
    expect(result.baseline.in_use_after_digest).toBe(ADOPTED_VERSION)
    expect(loopView(result)).toEqual({
      schema: "goppi.rsi_gate_loop_view.v2",
      verdict: "rejected",
      reason_codes: ["baseline_changed_during_comparison"],
    })
  })

  it("shows no baseline when it cannot read the call", () => {
    const result = evaluateRsiGate({ registrationText: text(baseRegistration()), callText: "{" })
    expect(result.baseline).toBeNull()
    expect(result.conditions.baseline_in_use).toBe("not_assessed")
  })

  it("has one next step for each baseline code, in the document also", () => {
    expect(BASELINE_NEXT_STEPS.map((entry) => entry.reason_code)).toEqual(BASELINE_CODES)
    for (const { next_step: step } of BASELINE_NEXT_STEPS) {
      expect(contractText).toContain(step)
      // Each code can follow a comparison, and then the call is used.
      expect(step).toMatch(
        / When the budgets of the sealed set do not allow another call, use a new sealed set\.$/u,
      )
    }
  })
})

describe("the check of the plan measurement policy before the comparison", () => {
  it("accepts only goppi.measurement_policy.v2", () => {
    expect(
      checkPlanPolicyBeforeComparison({
        measurement_policy: { schema: "goppi.measurement_policy.v2" },
      }),
    ).toEqual({
      proceed: true,
      exit_code: null,
      code: null,
      reason: null,
      policy_schema: "goppi.measurement_policy.v2",
      loop_view: null,
      next_steps: [],
    })
    expect(
      checkPlanPolicyBeforeComparison({
        measurement_policy_schema: "goppi.measurement_policy.v2",
      }).proceed,
    ).toBe(true)
  })

  it.each([
    [
      "measurement_policy.v3",
      { measurement_policy: { schema: "goppi.measurement_policy.v3" } },
      "goppi.measurement_policy.v3",
    ],
    [
      "measurement_policy_schema v3",
      { measurement_policy_schema: "goppi.measurement_policy.v3" },
      "goppi.measurement_policy.v3",
    ],
    [
      "measurement_policy.v1",
      { measurement_policy: { schema: "goppi.measurement_policy.v1" } },
      "goppi.measurement_policy.v1",
    ],
    [
      "an unknown policy schema",
      { measurement_policy: { schema: "goppi.measurement_policy.v99" } },
      "goppi.measurement_policy.v99",
    ],
    ["a missing measurement_policy", {}, null],
    ["a null plan", null, null],
    [
      "an inherited prototype measurement_policy",
      Object.create({ measurement_policy: { schema: "goppi.measurement_policy.v2" } }),
      null,
    ],
    [
      "conflicting policy declarations",
      {
        measurement_policy: { schema: "goppi.measurement_policy.v2" },
        measurement_policy_schema: "goppi.measurement_policy.v3",
      },
      null,
    ],
    [
      "string measurement_policy paired with v2 measurement_policy_schema",
      {
        measurement_policy: "goppi.measurement_policy.v3",
        measurement_policy_schema: "goppi.measurement_policy.v2",
      },
      null,
    ],
    [
      "null measurement_policy paired with v2 measurement_policy_schema",
      {
        measurement_policy: null,
        measurement_policy_schema: "goppi.measurement_policy.v2",
      },
      null,
    ],
    [
      "array measurement_policy paired with v2 measurement_policy_schema",
      {
        measurement_policy: ["goppi.measurement_policy.v3"],
        measurement_policy_schema: "goppi.measurement_policy.v2",
      },
      null,
    ],
    [
      "empty measurement_policy object paired with v2 measurement_policy_schema",
      {
        measurement_policy: {},
        measurement_policy_schema: "goppi.measurement_policy.v2",
      },
      null,
    ],
    [
      "undefined schema inside measurement_policy paired with v2 measurement_policy_schema",
      {
        measurement_policy: { schema: undefined },
        measurement_policy_schema: "goppi.measurement_policy.v2",
      },
      null,
    ],
  ])("refuses %s before any comparison starts", (_, plan, expectedSchema) => {
    const answer = checkPlanPolicyBeforeComparison(plan)
    expect(answer.proceed).toBe(false)
    expect(answer.exit_code).toBe(3)
    expect(answer.code).toBe(PLAN_POLICY_UNSUPPORTED_CODE)
    expect(answer.policy_schema).toBe(expectedSchema)
    expect(answer.reason).toContain("goppi.measurement_policy.v2")
    expect(answer.next_steps).toHaveLength(1)
    expect(answer.next_steps[0]).toContain("--for-self-improvement-gate")
    expect(answer.loop_view).toEqual(rejectedView("gate_input_invalid"))
  })

  it("refuses a measurement_policy.v3 plan in runGateCall with zero budget and loop invocations", async () => {
    let compareCalls = 0
    let reserveCalls = 0
    let versionCalls = 0
    const loop = await syntheticLoop()
    const basePlan = loop.steps.readPlan()
    loop.log.length = 0

    const answer = await loop.run({
      readPlan: () => {
        loop.log.push("plan")
        return {
          ...basePlan,
          measurement_policy: { schema: "goppi.measurement_policy.v3" },
        }
      },
      readVersionInUse: () => {
        versionCalls += 1
        return BASELINE
      },
      reserveCall: async () => {
        reserveCalls += 1
        return loop.steps.reserveCall()
      },
      compareAndCheck: () => {
        compareCalls += 1
        return loop.steps.compareAndCheck()
      },
    })

    expect(answer.result).toBeNull()
    expect(answer.exit_code).toBe(3)
    expect(answer.loop_view).toEqual(rejectedView("gate_input_invalid"))
    expect(answer.error).toEqual({
      code: PLAN_POLICY_UNSUPPORTED_CODE,
      reason:
        "Plan uses goppi.measurement_policy.v3; the RSI gate accepts only goppi.measurement_policy.v2.",
      policy_schema: "goppi.measurement_policy.v3",
    })
    expect(answer.next_steps[0]).toContain("--for-self-improvement-gate")
    expect(answer.next_steps[0]).toContain("goppi.measurement_policy.v3")
    expect(loop.log).toEqual(["plan"])
    expect(versionCalls).toBe(0)
    expect(reserveCalls).toBe(0)
    expect(compareCalls).toBe(0)
    expect(await loop.spent()).toBe(0)
  })

  it("refuses a plan without measurement_policy in runGateCall with zero calls", async () => {
    const loop = await syntheticLoop()
    const { measurement_policy: _, ...planWithoutPolicy } = loop.steps.readPlan()
    loop.log.length = 0

    const answer = await loop.run({
      readPlan: () => {
        loop.log.push("plan")
        return planWithoutPolicy
      },
    })

    expect(answer.result).toBeNull()
    expect(answer.exit_code).toBe(3)
    expect(answer.error.code).toBe(PLAN_POLICY_UNSUPPORTED_CODE)
    expect(answer.error.policy_schema).toBeNull()
    expect(loop.log).toEqual(["plan"])
    expect(await loop.spent()).toBe(0)
  })

  it("refuses malformed measurement_policy paired with v2 measurement_policy_schema with zero calls", async () => {
    for (const badPolicy of [
      "goppi.measurement_policy.v3",
      null,
      ["v3"],
      {},
      { schema: undefined },
    ]) {
      const loop = await syntheticLoop()
      const basePlan = loop.steps.readPlan()
      loop.log.length = 0
      let versionCalls = 0
      let compareCalls = 0
      const answer = await loop.run({
        readPlan: () => {
          loop.log.push("plan")
          return {
            ...basePlan,
            measurement_policy: badPolicy,
            measurement_policy_schema: "goppi.measurement_policy.v2",
          }
        },
        readVersionInUse: () => {
          versionCalls += 1
          return BASELINE
        },
        compareAndCheck: () => {
          compareCalls += 1
          return loop.steps.compareAndCheck()
        },
      })
      expect(answer.result).toBeNull()
      expect(answer.exit_code).toBe(3)
      expect(answer.error.code).toBe(PLAN_POLICY_UNSUPPORTED_CODE)
      expect(loop.log).toEqual(["plan"])
      expect(versionCalls).toBe(0)
      expect(compareCalls).toBe(0)
      expect(await loop.spent()).toBe(0)
    }
  })

  it("passes a sealed measurement_policy.v2 (--for-self-improvement-gate) plan end-to-end and rejects a sealed v3 plan with zero calls", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "goppi-rsi-gate-sealed-plans-"))
    directories.push(projectRoot)
    const v2Authoring = nativeAuthoringOfVersion(2, 1)
    v2Authoring.measurement_policy = {
      ...v2Authoring.measurement_policy,
      schema: "goppi.measurement_policy.v2",
      expected_repeats: 1,
      primary_metric: {
        kind: "paired_binary_task_success_rate",
        success_source: "independent_verifier",
        analysis_unit: "case",
        contrast: "candidate_minus_baseline",
      },
      fixed_horizon: {
        alpha: 0.05,
        non_inferiority_margin: 0.1,
        minimum_pairs: 12,
        minimum_meaningful_improvement: 0.05,
      },
    }
    const sealedV2 = createLocalNativeCyclePlan(v2Authoring, {
      ...RESOLVED_REFERENCES,
      stageCases: STAGE_CASES,
      forSelfImprovementGate: true,
    })
    await storeLocalNativeCyclePlan(projectRoot, sealedV2, { forSelfImprovementGate: true })
    expect(
      await hasGateRecord(
        projectRoot,
        sealedV2.content_digest,
        `.goppi/native-plans/${sealedV2.content_digest.slice(7)}.gate.json`,
      ),
    ).toBe(true)
    const loadedV2 = await loadLocalNativeCyclePlan(projectRoot, sealedV2.content_digest)
    await expect(
      checkExecutionPolicy(projectRoot, loadedV2, { forSelfImprovementGate: true }, "start"),
    ).resolves.toBeUndefined()

    const betterGoppiOutput = json("goppi-gate-output/better.json")
    const v2Loop = await syntheticLoop()
    const v2BasePlan = v2Loop.steps.readPlan()
    v2Loop.log.length = 0
    const v2Answer = await v2Loop.run({
      readPlan: () => {
        v2Loop.log.push("plan")
        return { ...v2BasePlan, measurement_policy: loadedV2.measurement_policy }
      },
      compareAndCheck: () => {
        v2Loop.log.push("compare")
        const extracted = evidenceFromGoppiOutput(betterGoppiOutput, {
          planDigest: loadedV2.content_digest,
          minimumPairs: loadedV2.measurement_policy.fixed_horizon.minimum_pairs,
          heldInPairs: 12,
          independentUnits: 12,
          armsRunSeparately: true,
        })
        const evidence = structuredClone(baseCall().evidence)
        evidence.comparison = extracted.comparison
        evidence.comparison_design = extracted.comparison_design
        evidence.unplanned_image_failures = extracted.unplanned_image_failures
        evidence.independent_check.record = {
          ...evidence.independent_check.record,
          cycle_run_id: extracted.comparison.run_id,
          plan_digest: loadedV2.content_digest,
        }
        return evidence
      },
    })
    expect(v2Answer.exit_code).toBe(4)
    expect(v2Answer.result.verdict).toBe("human_review_required")
    expect(v2Answer.loop_view.verdict).toBe("human_review_required")
    expect(await v2Loop.spent()).toBe(1)

    // Now seal a real measurement_policy.v3 plan and prove zero calls in runGateCall.
    const v3Authoring = {
      ...nativeAuthoringOfVersion(2, 1),
      plan_id: "plan-version-fixture-v3",
      independence_declared: true,
      gate_policy: {
        schema: "goppi.gate_claim_policy.v1",
        required_claims: { same_batch: [], held_in: [], held_out: [] },
      },
      measurement_policy: {
        schema: "goppi.measurement_policy.v3",
        one_means: "pass",
        question: "improvement",
        improvement_threshold: "0.05",
        missing_outcomes: "count_against_candidate",
      },
    }
    const sealedV3 = createLocalNativeCyclePlan(v3Authoring, {
      ...RESOLVED_REFERENCES,
      stageCases: {
        same_batch: ["s1", "s2"],
        held_in: Array.from({ length: 12 }, (_, index) => `hi-${index + 1}`),
        held_out: Array.from({ length: 12 }, (_, index) => `ho-${index + 1}`),
      },
    })
    await storeLocalNativeCyclePlan(projectRoot, sealedV3)
    const loadedV3 = await loadLocalNativeCyclePlan(projectRoot, sealedV3.content_digest)

    const v3Loop = await syntheticLoop()
    const v3BasePlan = v3Loop.steps.readPlan()
    v3Loop.log.length = 0
    let cycleCalls = 0
    const v3Answer = await v3Loop.run({
      readPlan: () => {
        v3Loop.log.push("plan")
        return { ...v3BasePlan, measurement_policy: loadedV3.measurement_policy }
      },
      compareAndCheck: () => {
        cycleCalls += 1
        return v3Loop.steps.compareAndCheck()
      },
    })
    expect(v3Answer.result).toBeNull()
    expect(v3Answer.exit_code).toBe(3)
    expect(v3Answer.error.code).toBe(PLAN_POLICY_UNSUPPORTED_CODE)
    expect(v3Answer.error.policy_schema).toBe("goppi.measurement_policy.v3")
    expect(v3Loop.log).toEqual(["plan"])
    expect(cycleCalls).toBe(0)
    expect(await v3Loop.spent()).toBe(0)

    // Also seal a real non_regression v3 plan and prove zero calls in runGateCall.
    const nonRegressionAuthoring = {
      ...nativeAuthoringOfVersion(2, 1),
      plan_id: "plan-version-fixture-v3-non-regression",
      independence_declared: true,
      gate_policy: {
        schema: "goppi.gate_claim_policy.v1",
        required_claims: { same_batch: [], held_in: [], held_out: [] },
      },
      measurement_policy: {
        schema: "goppi.measurement_policy.v3",
        one_means: "pass",
        question: "non_regression",
        margin: "0.1",
        improvement_threshold: "0.05",
        missing_outcomes: "count_against_candidate",
      },
    }
    const sealedNonRegression = createLocalNativeCyclePlan(nonRegressionAuthoring, {
      ...RESOLVED_REFERENCES,
      stageCases: {
        same_batch: ["s1", "s2"],
        held_in: Array.from({ length: 12 }, (_, index) => `hi-${index + 1}`),
        held_out: Array.from({ length: 12 }, (_, index) => `ho-${index + 1}`),
      },
    })
    await storeLocalNativeCyclePlan(projectRoot, sealedNonRegression)
    const loadedNonRegression = await loadLocalNativeCyclePlan(
      projectRoot,
      sealedNonRegression.content_digest,
    )
    const nrLoop = await syntheticLoop()
    const nrBasePlan = nrLoop.steps.readPlan()
    nrLoop.log.length = 0
    let nrReserveCalls = 0
    let nrCompareCalls = 0
    const nrAnswer = await nrLoop.run({
      readPlan: () => {
        nrLoop.log.push("plan")
        return { ...nrBasePlan, measurement_policy: loadedNonRegression.measurement_policy }
      },
      reserveCall: async () => {
        nrReserveCalls += 1
        return nrLoop.steps.reserveCall()
      },
      compareAndCheck: () => {
        nrCompareCalls += 1
        return nrLoop.steps.compareAndCheck()
      },
    })
    expect(nrAnswer.result).toBeNull()
    expect(nrAnswer.exit_code).toBe(3)
    expect(nrAnswer.error.code).toBe(PLAN_POLICY_UNSUPPORTED_CODE)
    expect(nrAnswer.error.policy_schema).toBe("goppi.measurement_policy.v3")
    expect(nrLoop.log).toEqual(["plan"])
    expect(nrReserveCalls).toBe(0)
    expect(nrCompareCalls).toBe(0)
    expect(await nrLoop.spent()).toBe(0)

    // Reading measurement_policy through a getter must invoke it only once.
    let policyReads = 0
    const getterPlan = {}
    Object.defineProperty(getterPlan, "measurement_policy", {
      enumerable: true,
      get() {
        policyReads += 1
        return { schema: "goppi.measurement_policy.v2" }
      },
    })
    expect(checkPlanPolicyBeforeComparison(getterPlan).proceed).toBe(true)
    expect(policyReads).toBe(1)
  })
})

describe("the check of the baseline before the comparison", () => {
  it("gives the two values for the call when the three values are one version", () => {
    expect(check(BASELINE, BASELINE)).toEqual({
      proceed: true,
      exit_code: null,
      loop_view: null,
      next_steps: [],
      baseline: { compared_digest: BASELINE, in_use_before_digest: BASELINE },
    })
  })

  it.each([
    ["the version in use is another one", BASELINE, ADOPTED_VERSION, ["baseline_outdated"]],
    ["the comparison would use another one", ADOPTED_VERSION, BASELINE, ["baseline_mismatch"]],
    [
      "only the registration is old",
      ADOPTED_VERSION,
      ADOPTED_VERSION,
      ["baseline_mismatch", "baseline_outdated"],
    ],
    ["the baseline of the comparison is not known", null, BASELINE, ["baseline_not_recorded"]],
    ["the version in use is not known", BASELINE, null, ["baseline_not_recorded"]],
    ["a value is absent", BASELINE, undefined, ["baseline_not_recorded"]],
    ["a value is not a digest", BASELINE, "version 1", ["baseline_not_recorded"]],
  ])("stops when %s", (_, compared, inUse, codes) => {
    const answer = check(compared, inUse)
    expect(answer.proceed).toBe(false)
    expect(answer.exit_code).toBe(3)
    expect(answer.loop_view).toEqual(rejectedView(...codes))
    expect(answer.next_steps).toHaveLength(codes.length)
  })

  it("stops for a registration that the gate would refuse, also one of contract version 1", () => {
    const { baseline_digest: _, ...rest } = baseRegistration()
    const earlier = { ...rest, schema: "goppi.rsi_gate_registration.v1" }
    const repeated = baseRegistration()
    repeated.held_out.cases[1] = repeated.held_out.cases[0]
    for (const registration of [earlier, repeated, null]) {
      const answer = check(BASELINE, BASELINE, registration)
      expect(answer.proceed).toBe(false)
      expect(answer.loop_view).toEqual(rejectedView("gate_input_invalid"))
    }
  })
})

describe("one gate call of the synthetic gate runner", () => {
  it("fixes the binding, then takes a call, then compares, and reads the version in use again", async () => {
    const loop = await syntheticLoop()
    const answer = await loop.run()
    expect(answer.exit_code).toBe(4)
    expect(loop.log).toEqual(["plan", "in use", "reserve", "compare", "in use", "finish"])
    expect(await loop.spent()).toBe(1)
    expect(answer.result.baseline).toEqual({
      registered_digest: BASELINE,
      compared_digest: BASELINE,
      in_use_before_digest: BASELINE,
      in_use_after_digest: BASELINE,
    })
  })

  it("takes no call and compares nothing when another candidate was adopted first", async () => {
    let inUse = BASELINE
    const [first, second] = [
      await syntheticLoop({ inUse: () => inUse }),
      await syntheticLoop({ inUse: () => inUse }),
    ]
    expect((await first.run()).exit_code).toBe(4)
    // A person adopts the candidate of the first loop.
    inUse = ADOPTED_VERSION
    const answer = await second.run()
    expect(answer).toMatchObject({ result: null, exit_code: 3 })
    // The loop sees no digest, no next step and nothing else.
    expect(answer.loop_view).toEqual(rejectedView("baseline_outdated"))
    expect(answer.next_steps).toEqual([
      "Register the version in use as the new baseline. Make the candidate again from that version, and compare again. When the budgets of the sealed set do not allow another call, use a new sealed set.",
    ])
    expect(second.log).toEqual(["plan", "in use"])
    expect(await second.spent()).toBe(0)
  })

  it("takes no call when the plan compares with another baseline", async () => {
    const loop = await syntheticLoop()
    const plan = { ...loop.steps.readPlan(), baseline_digest: ADOPTED_VERSION }
    const answer = await loop.run({ readPlan: () => plan })
    expect(answer.loop_view).toEqual(rejectedView("baseline_mismatch"))
    expect(await loop.spent()).toBe(0)
    expect(loop.log).not.toContain("compare")
  })

  it("rejects when the version in use changed while the comparison ran", async () => {
    const loop = await syntheticLoop({ inUse: adoptedDuringComparison })
    const answer = await loop.run()
    expect(answer.exit_code).toBe(3)
    expect(answer.result.reason_codes).toEqual(["baseline_changed_during_comparison"])
    expect(answer.next_steps).toHaveLength(1)
    expect(answer.next_steps[0]).toContain("use a new sealed set")
    expect(await loop.spent()).toBe(1)
  })

  it("keeps the count when the same sealed set is registered again", async () => {
    const loop = await syntheticLoop({ inUse: adoptedDuringComparison })
    await loop.run()
    // The sealed set and its call budget stay, so the next call is the second one.
    const again = await syntheticLoop({ state: loop.state })
    const answer = await again.run()
    expect(answer.result.call_budget.call_index).toBe(2)
    expect(answer.result.reason_codes).toEqual(["significance_budget_exceeded"])

    // A stop before the comparison took no call, so the sealed set can still be used.
    const stopped = await syntheticLoop({ inUse: () => ADOPTED_VERSION })
    await stopped.run()
    const next = await syntheticLoop({ state: stopped.state })
    expect((await next.run()).exit_code).toBe(4)
  })

  it("reads a version in use that is not a digest as not known, and shows the baseline", async () => {
    const loop = await syntheticLoop({
      inUse: (log) => (log.includes("compare") ? "version 2" : BASELINE),
    })
    const { result } = await loop.run()
    expect(result.reason_codes).toEqual(["baseline_not_recorded"])
    expect(result.baseline.in_use_after_digest).toBeNull()
  })

  it("keeps the result when it cannot record that the call ended", async () => {
    const loop = await syntheticLoop()
    const answer = await loop.run({
      finishCall: () => {
        throw new Error("the state cannot be written")
      },
    })
    expect(answer.exit_code).toBe(4)
    expect(await loop.spent()).toBe(1)
  })

  it("does not see that an earlier registration had a design that takes more, as the document says", () => {
    const registration = baseRegistration()
    registration.comparison_design.nominal_alpha = 0.025
    const call = baseCall()
    call.evidence.comparison_design.nominal_alpha = 0.025
    call.binding.sealed_call.call_index = 3
    const { verdict, significance_budget: budget } = evaluateRsiGate({
      registrationText: text(registration),
      callText: text(call),
    })
    expect(verdict).toBe("human_review_required")
    expect(budget.spent_after).toBe(0.0867)
    const real = Number((0.0587 + 2 * budget.max_false_pass_probability).toFixed(4))
    expect(real).toBeGreaterThan(budget.loop_budget)
    expect(contractText).toContain(
      `A new registration with 0.025 counts three calls as ${budget.spent_after}. The real sum is ${real}, which is larger than the budget of 0.1, and the gate does not see it.`,
    )
    expect(contractText).toContain(
      "Keep the call budget, the comparison design and the significance level budget. Continue the count of the calls.",
    )
  })

  /** Each outcome of the comparison that sealed rules reject. */
  const failures = {
    "a comparison that failed": () => {
      throw new Error("the comparison ended with an error")
    },
    "a comparison that ran out of time": () =>
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("timeout")), 5)
      }),
    "a comparison without a result": () => undefined,
    "an incomplete comparison": () => {
      const { evidence } = baseCall()
      Object.assign(evidence.comparison, {
        classification: "incomplete",
        quality_exit_code: 2,
        comparison_result: "not_available",
        comparison_result_reason: "evidence_incomplete",
      })
      return evidence
    },
    "a worse candidate": () => {
      const { evidence } = baseCall()
      Object.assign(evidence.comparison, {
        classification: "rejected",
        quality_exit_code: 3,
        comparison_result: "worse",
        comparison_result_reason: "decline_rule_met",
      })
      return evidence
    },
  }
  const answers = async (inUse) => {
    const found = {}
    for (const [name, compareAndCheck] of Object.entries(failures)) {
      const loop = await syntheticLoop({ inUse })
      const run = await loop.run({
        compareAndCheck: () => {
          loop.log.push("compare")
          return compareAndCheck()
        },
      })
      found[name] = text({ exit_code: run.exit_code, loop_view: run.loop_view })
      // The version in use is read again for each outcome, and the call ends.
      expect([name, loop.log.slice(-3)]).toEqual([name, ["compare", "in use", "finish"]])
    }
    return found
  }

  it("gives the loop the same bytes for each comparison that fails or is rejected", async () => {
    const stable = await answers(() => BASELINE)
    expect(new Set(Object.values(stable))).toEqual(
      new Set([
        '{"exit_code":3,"loop_view":{"schema":"goppi.rsi_gate_loop_view.v2","verdict":"rejected","reason_codes":["sealed_evidence_rejected"]}}',
      ]),
    )
    const changed = await answers(adoptedDuringComparison)
    expect(new Set(Object.values(changed)).size).toBe(1)
    expect(Object.values(changed)[0]).toContain('["baseline_changed_during_comparison"]')
  })

  it.each([
    ["the version in use stays", [], "sealed_evidence_rejected", ["sealed_evidence_invalid"]],
    [
      "another version was adopted",
      ["adopted"],
      "baseline_changed_during_comparison",
      ["baseline_changed_during_comparison", "sealed_evidence_invalid"],
    ],
  ])(
    "gives the loop the same bytes when JSON cannot write the evidence and %s",
    async (_, change, code, codes) => {
      const names = Object.keys({ ...FAILED_COMPARISONS, ...UNWRITABLE_EVIDENCE })
      const waiting = [...names]
      const found = {}
      const worker = async () => {
        for (let name = waiting.shift(); name !== undefined; name = waiting.shift())
          found[name] = await gateCallProcess(name, ...change)
      }
      await Promise.all([worker(), worker()])
      // The loop gets one line and the exit code. Nothing is on the standard error output.
      const expected = {
        loop: { exit_code: 3, stdout: `${text(rejectedView(code))}\n`, stderr: "" },
        reviewer: {
          log: ["in use", "reserve", "compare", "in use", "finish"],
          reason_codes: codes,
        },
      }
      expect(found).toEqual(Object.fromEntries(names.map((name) => [name, expected])))
    },
    60_000,
  )

  it("would show the loop a failed comparison if a binding value came from its record", () => {
    // A failed run has no record, so the value would be null. This is why the rule exists.
    const call = baseCall()
    call.evidence = null
    call.binding.baseline.compared_digest = null
    const view = loopView(
      evaluateRsiGate({ registrationText: text(baseRegistration()), callText: text(call) }),
    )
    expect(view.reason_codes).toEqual(["baseline_not_recorded"])
  })
})

describe("the two versions of the contract", () => {
  const reader = (schema, name) =>
    z.fromJSONSchema(name === undefined ? schema : { $ref: `#/$defs/${name}`, $defs: schema.$defs })

  it("still reads the results and the loop views that the gate of version 1 wrote", () => {
    const records = json("rsi-gate-v1-results.json")
    expect(new Set(records.map(({ result }) => result.verdict)).size).toBe(2)
    for (const { result, loop_view: view } of records) {
      expect(result.schema).toBe("goppi.rsi_gate_result.v1")
      expect(reader(v1).safeParse(result).success).toBe(true)
      expect(reader(v1, "loop_view").safeParse(view).success).toBe(true)
      // The schema name tells a reader which file to use.
      expect(reader(v2).safeParse(result).success).toBe(false)
    }
  })

  it("does not accept a baseline code in a loop view of version 1", () => {
    const view = loopView(judge(BASELINE, ADOPTED_VERSION, ADOPTED_VERSION))
    expect(reader(v2, "loop_view").safeParse(view).success).toBe(true)
    const earlier = { ...view, schema: "goppi.rsi_gate_loop_view.v1" }
    expect(reader(v1, "loop_view").safeParse(earlier).success).toBe(false)
  })

  it("knows the same reasons of the comparison as version 1, in the same order", () => {
    const reasons = (contract) => contract.$defs.comparison_reasons.const
    expect(reasons(v2).length).toBeGreaterThan(0)
    expect(reasons(v2)).toEqual(reasons(v1))
  })

  it("differs from version 1 only in the baseline, the failed tests after an image, the rows of more pairs, policy v4 blank limit code and the names", () => {
    const changed = structuredClone(v2)
    const defs = changed.$defs
    const remove = (object, name) => {
      expect(object.required).toContain(name)
      object.required = object.required.filter((entry) => entry !== name)
      delete object.properties[name]
    }
    remove(changed, "baseline")
    remove(defs.registration, "baseline_digest")
    remove(defs.call_binding, "baseline")
    remove(defs.conditions, "baseline_in_use")
    remove(defs.conditions, "image_tests")
    // A call of an earlier gate runner does not have this value, so it is not required.
    expect(defs.call_evidence.required).not.toContain("unplanned_image_failures")
    delete defs.call_evidence.properties.unplanned_image_failures
    delete defs.unplanned_image_failures
    delete defs.image_failure_count
    const imageCodes = ["unplanned_image_failure", "unplanned_image_failures_not_known"]
    defs.sealed_rejection_reason.oneOf = defs.sealed_rejection_reason.oneOf.filter(
      (entry) => !imageCodes.includes(entry.const),
    )
    delete defs.call_baseline
    delete defs.baseline_next_steps
    defs.setup_rejection_reason.oneOf = defs.setup_rejection_reason.oneOf.filter(
      (entry) => !BASELINE_CODES.includes(entry.const),
    )
    defs.condition_rules.const = defs.condition_rules.const.filter(
      (entry) => !["baseline_in_use", "image_tests"].includes(entry.condition),
    )
    defs.false_pass_table.const = defs.false_pass_table.const.filter((row) => row.pairs <= 12)
    // v2 adds VIOLATIONS_AND_BLANKS_ABOVE_LIMIT from statistics_synthesis_policy.v4 to the limit row.
    const limitRow = defs.eosa_output_table.const.find((row) =>
      row.reasons.includes("limit_exceeded"),
    )
    expect(limitRow.eosa_output).toBe(
      "Conclusion `reject` with the code `VIOLATIONS_ABOVE_LIMIT` or `VIOLATIONS_AND_BLANKS_ABOVE_LIMIT`",
    )
    limitRow.eosa_output = "Conclusion `reject` with the code `VIOLATIONS_ABOVE_LIMIT`"
    // Three descriptions name the new parts.
    const described = (schema) => [schema, schema.$defs.call_binding, schema.$defs.false_pass_table]
    const texts = described(v1).map((part) => part.description)
    for (const [index, part] of described(changed).entries()) {
      expect(part.description).not.toBe(texts[index])
      part.description = texts[index]
    }
    const names = ["gate_result", "gate_registration", "gate_call", "gate_loop_view"]
    const asVersion1 = names.reduce(
      (value, name) => value.replaceAll(`${name}.v2`, `${name}.v1`),
      JSON.stringify(changed),
    )
    expect(JSON.parse(asVersion1)).toEqual(v1)
  })
})
