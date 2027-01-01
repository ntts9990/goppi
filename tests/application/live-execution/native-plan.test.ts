import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  calculateArmScheduleSeed,
  createArmSchedule,
} from "../../../src/application/live-execution/arm-schedule.js"
import * as native from "../../../src/application/live-execution/native-plan.js"
import {
  LegacyNativePiRunnerSchema,
  NativeAuthoringPiRunnerSchema,
  NativePiRunnerSchema,
} from "../../../src/application/live-execution/native-plan-profiles.js"
import {
  assertLocalNativeRolloutBudget,
  calculateLocalNativeRequiredRuns,
  prepareLocalNativeCycle,
  validateLocalNativePlanResources,
} from "../../../src/application/live-execution/native-preparation.js"
import { LegacyPiRuntimeUnavailableError } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { calculateAnalysisPlanDigest } from "../../../src/measurement/analysis-plan.js"
import { exampleAnalysisPlan } from "../../measurement/analysis-plan-fixture.js"
import { createFixture } from "../cycle-fixtures.js"
import { STAGE_CASES } from "./plan-version-fixtures.js"

const digest = `sha256:${"a".repeat(64)}`
const resolved = {
  forSelfImprovementGate: true,
  approvedDraftDigest: digest,
  proposalDigest: digest,
  stageCases: STAGE_CASES,
}
function nativeAuthoring() {
  const fixture = createFixture(join(tmpdir(), "native-plan-fixture"))
  const { content_digest: _digest, ...gate } = fixture.ports.context.gatePolicy
  return {
    schema: "goppi.local_native_cycle_plan_authoring.v2",
    backend: "native",
    plan_id: "native-test",
    approved_draft: "draft",
    proposal: "proposal",
    runner: {
      profile: "deterministic_node_conformance",
      executable: { path: process.execPath, content_digest: digest },
      profile_identity_digest: digest,
      ordinary_environment_names: [],
      credential_environment_names: [],
    },
    verifier: {
      executable: { path: process.execPath, content_digest: digest },
      profile_identity_digest: digest,
      argv: ["-e", "process.exit(0)"],
      protocol: "json_stdio_v2",
    },
    resources: {
      workload_timeout_ms: 10000,
      termination_grace_ms: 100,
      stdout_bytes: 65536,
      stderr_bytes: 65536,
    },
    repeats: 1,
    measurement_policy: fixture.ports.context.measurementPolicy,
    gate_policy: gate,
  }
}

function asStoredLegacyPlan(
  plan: native.LocalNativeCyclePlan,
  profileIdentityDigest: string,
): native.LocalNativeCyclePlan {
  const { content_digest: _contentDigest, arm_schedule: _schedule, ...currentContent } = plan
  const content = {
    ...currentContent,
    runner: {
      ...currentContent.runner,
      profile: "pi_0_84_4" as const,
      model: "example-model-1" as const,
      credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] as const,
      pi_resources: { extension_entrypoints: [] },
      profile_identity_digest: profileIdentityDigest,
    },
  }
  const payload = {
    ...content,
    arm_schedule: createArmSchedule({
      seed: calculateArmScheduleSeed(content),
      repeats: content.repeats,
      stageCases: STAGE_CASES,
    }),
  }
  return native.LocalNativeCyclePlanSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:local-native-cycle-plan:v2",
      canonicalJson(payload),
    ]),
  })
}

function asStoredPi13Plan(
  plan: native.LocalNativeCyclePlan,
  profileIdentityDigest: string,
): native.LocalNativeCyclePlan {
  const { content_digest: _contentDigest, arm_schedule: _schedule, ...currentContent } = plan
  const content = {
    ...currentContent,
    runner: {
      ...currentContent.runner,
      profile: "pi_1_3_0" as const,
      credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] as const,
      pi_resources: { extension_entrypoints: [] },
      profile_identity_digest: profileIdentityDigest,
    },
  }
  const payload = {
    ...content,
    arm_schedule: createArmSchedule({
      seed: calculateArmScheduleSeed(content),
      repeats: content.repeats,
      stageCases: STAGE_CASES,
    }),
  }
  return native.LocalNativeCyclePlanSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:local-native-cycle-plan:v2",
      canonicalJson(payload),
    ]),
  })
}
describe("native plan", () => {
  it.each([
    [19, false],
    [20, true],
    [21, true],
  ] as const)("requires the full repeated split budget when max_runs is %i", (maxRuns, allowed) => {
    const assignments = [
      { case_id: "explore-a", split: "explore" as const },
      { case_id: "explore-b", split: "explore" as const },
      { case_id: "confirm-a", split: "confirm" as const },
    ]
    expect(calculateLocalNativeRequiredRuns(assignments, 2)).toBe(20)
    if (allowed) {
      expect(() => assertLocalNativeRolloutBudget(assignments, 2, maxRuns)).not.toThrow()
    } else {
      expect(() => assertLocalNativeRolloutBudget(assignments, 2, maxRuns)).toThrow(
        "LOCAL_REPEAT_RUN_BUDGET_INSUFFICIENT",
      )
    }
  })

  it("seals and reopens native plans with their own digest domain", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-plan-"))
    try {
      const plan = native.createLocalNativeCyclePlan(nativeAuthoring(), resolved)
      await native.storeLocalNativeCyclePlan(root, plan, { forSelfImprovementGate: true })
      expect(await native.loadLocalNativeCyclePlan(root, plan.content_digest)).toEqual(plan)
      expect(plan.schema).toBe("goppi.local_native_cycle_plan.v2")
      expect(native.LocalNativeCyclePlanSchema.safeParse({ ...plan, repeats: 2 }).success).toBe(
        false,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("authors only the selected Pi runner while retaining the legacy stored discriminant", () => {
    const authoring = nativeAuthoring()
    const executable = { path: "/usr/local/bin/node", content_digest: digest }
    const selectedRunner = {
      ...authoring.runner,
      executable,
      profile: "pi_1_8_0",
      provider: "example-provider",
      model: "example-model-1",
      credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
      pi_resources: { extension_entrypoints: [] },
    }
    const selected = native.createLocalNativeCyclePlan(
      { ...authoring, runner: selectedRunner, verifier: { ...authoring.verifier, executable } },
      resolved,
    )

    expect(selected.runner.profile).toBe("pi_1_8_0")
    expect(NativePiRunnerSchema.safeParse(selectedRunner).success).toBe(true)
    expect(NativePiRunnerSchema.safeParse({ ...selectedRunner, profile: "pi_1_3_0" }).success).toBe(
      true,
    )
    expect(
      NativeAuthoringPiRunnerSchema.safeParse({ ...selectedRunner, profile: "pi_1_3_0" }).success,
    ).toBe(false)
    expect(
      LegacyNativePiRunnerSchema.safeParse({ ...selectedRunner, profile: "pi_0_84_4" }).success,
    ).toBe(true)
    expect(
      native.LocalNativeCyclePlanAuthoringSchema.safeParse({
        ...authoring,
        runner: { ...selectedRunner, profile: "pi_0_84_4" },
      }).success,
    ).toBe(false)

    const storedLegacy = asStoredLegacyPlan(selected, digest)
    expect(storedLegacy.runner.profile).toBe("pi_0_84_4")
    expect(storedLegacy.content_digest).toBe(
      "sha256:3c572266e8041edaa623b31a55cdfb1b57b93799ccbdeb6ddd9088e12c2dc6af",
    )
    expect(storedLegacy.content_digest).not.toBe(selected.content_digest)
    expect(native.LocalNativeCyclePlanSchema.safeParse(storedLegacy).success).toBe(true)
  })
  it.each(["memory_bytes", "cpu_count", "pids", "network"])(
    "rejects unsupported guarantees: %s",
    (key) => {
      const spec = nativeAuthoring()
      expect(() =>
        native.createLocalNativeCyclePlan(
          { ...spec, resources: { ...spec.resources, [key]: 1 } },
          resolved,
        ),
      ).toThrow("NATIVE_GUARANTEE_UNSUPPORTED")
    },
  )
})

it("refuses unsupported holdout policy combinations and undefined optionals", () => {
  const authoring = nativeAuthoring()
  expect(
    native.LocalNativeCyclePlanAuthoringSchema.safeParse({
      ...authoring,
      holdout_exposure: { mode: "local_receipt_v1" },
    }).success,
  ).toBe(true)
  const removedPolicyWithHoldout = {
    ...authoring,
    measurement_policy: {
      schema: "goppi.measurement_policy.v1",
      profile: "stable",
      expected_repeats: 1,
      stable_claims: authoring.measurement_policy.stable_claims,
      primary_inference_repeat_index: 0,
      confirmation: { mode: "disabled" },
      fixed_horizon: { alpha: 0.05, non_inferiority_margin: 0.99, minimum_pairs: 1 },
      completeness: { maximum_case_drop_rate: 0 },
      aa: { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 },
    },
    holdout_exposure: { mode: "local_receipt_v1" },
  }
  expect(
    native.LocalNativeCyclePlanAuthoringSchema.safeParse(removedPolicyWithHoldout).success,
  ).toBe(false)
  expect(() => native.parseLocalNativeCyclePlanAuthoring(removedPolicyWithHoldout)).toThrow(
    /This document version is not read: goppi\.measurement_policy\.v1\./u,
  )
  expect(
    native.LocalNativeCyclePlanAuthoringSchema.safeParse({
      ...authoring,
      holdout_exposure: { mode: "unsupported_mode" },
    }).success,
  ).toBe(false)
  const sealed = native.createLocalNativeCyclePlan(authoring, resolved)
  expect(
    native.LocalNativeCyclePlanSchema.safeParse({ ...sealed, holdout_exposure: undefined }).success,
  ).toBe(false)
  expect(
    native.LocalNativeCyclePlanAuthoringSchema.safeParse({
      ...authoring,
      holdout_exposure: undefined,
    }).success,
  ).toBe(false)
})

it("refuses a sealed legacy Pi plan before runtime or project reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-pi-drift-"))
  try {
    const authoring = nativeAuthoring()
    const selected = native.createLocalNativeCyclePlan(
      {
        ...authoring,
        runner: {
          ...authoring.runner,
          profile: "pi_1_8_0",
          provider: "example-provider",
          model: "example-model-1",
          credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
          pi_resources: { extension_entrypoints: [] },
          profile_identity_digest: digest,
        },
      },
      resolved,
    )
    const plan = asStoredLegacyPlan(selected, digest)
    const piRuntime = {
      launcherPath: join(root, "missing-launcher.mjs"),
      sdkRoot: join(root, "missing-sdk"),
    }
    const validate = validateLocalNativePlanResources(root, plan, { piRuntime })
    await expect(validate).rejects.toBeInstanceOf(LegacyPiRuntimeUnavailableError)
    await expect(validate).rejects.toMatchObject({ code: "LEGACY_PI_RUNTIME_UNAVAILABLE" })
    const prepare = prepareLocalNativeCycle({
      projectRoot: root,
      plan,
      runAlias: "fresh",
      piRuntime,
    })
    await expect(prepare).rejects.toBeInstanceOf(LegacyPiRuntimeUnavailableError)
    await expect(prepare).rejects.toMatchObject({ code: "LEGACY_PI_RUNTIME_UNAVAILABLE" })
    await expect(readFile(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("refuses stored Pi 1.3 plans from new preparation before project reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-pi-13-drift-"))
  try {
    const authoring = nativeAuthoring()
    const selected = native.createLocalNativeCyclePlan(
      {
        ...authoring,
        runner: {
          ...authoring.runner,
          profile: "pi_1_8_0",
          provider: "example-provider",
          model: "example-model-1",
          credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
          pi_resources: { extension_entrypoints: [] },
          profile_identity_digest: digest,
        },
      },
      resolved,
    )
    const plan = asStoredPi13Plan(selected, digest)
    const piRuntime = {
      launcherPath: join(root, "missing-launcher.mjs"),
      sdkRoot: join(root, "missing-sdk"),
    }
    await expect(validateLocalNativePlanResources(root, plan, { piRuntime })).rejects.toMatchObject(
      {
        code: "LEGACY_PI_RUNTIME_UNAVAILABLE",
      },
    )
    await expect(
      prepareLocalNativeCycle({ projectRoot: root, plan, runAlias: "fresh", piRuntime }),
    ).rejects.toMatchObject({ code: "LEGACY_PI_RUNTIME_UNAVAILABLE" })
    await expect(readFile(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

describe("native plan analysis plan seal", () => {
  /** The example plan declared for this single-repeat authoring, without a repeat mean. */
  function singleRepeatAnalysisPlan(): Record<string, unknown> {
    const plan = exampleAnalysisPlan()
    const selection = plan["selection_input"] as Record<string, Record<string, unknown>>
    return {
      ...plan,
      selection_input: { ...selection, counts: { ...selection["counts"], runs: 1 } },
      robustness_options: (plan["robustness_options"] as { dimension: string }[]).filter(
        (option) => option.dimension !== "repeat_selection",
      ),
    }
  }

  it("seals the analysis plan digest into the plan identity and reopens it", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-plan-analysis-"))
    try {
      const analysisPlan = singleRepeatAnalysisPlan()
      const without = native.createLocalNativeCyclePlan(nativeAuthoring(), resolved)
      const plan = native.createLocalNativeCyclePlan(
        { ...nativeAuthoring(), analysis_plan: analysisPlan },
        resolved,
      )
      expect(without).not.toHaveProperty("analysis_plan")
      expect(without).not.toHaveProperty("analysis_plan_digest")
      expect(plan.analysis_plan).toEqual(analysisPlan)
      expect(plan.analysis_plan_digest).toBe(
        calculateAnalysisPlanDigest(
          native.LocalNativeCyclePlanSchema.parse(plan).analysis_plan as never,
        ),
      )
      expect(plan.content_digest).not.toBe(without.content_digest)
      await native.storeLocalNativeCyclePlan(root, plan, { forSelfImprovementGate: true })
      expect(await native.loadLocalNativeCyclePlan(root, plan.content_digest)).toEqual(plan)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refuses a sealed plan whose analysis plan changed after sealing", () => {
    const plan = native.createLocalNativeCyclePlan(
      { ...nativeAuthoring(), analysis_plan: singleRepeatAnalysisPlan() },
      resolved,
    )
    const sealed = plan.analysis_plan
    if (sealed === undefined) throw new Error("analysis plan was not sealed")
    const [family] = sealed.test_families
    const changes = [
      { ...sealed, test_families: [{ ...family, alpha: 0.1 }] },
      {
        ...sealed,
        primary_specification: {
          ...sealed.primary_specification,
          hypothesis_id: "held-in-pass-rate",
        },
      },
      { ...sealed, robustness_options: [] },
      {
        ...sealed,
        selection_input: {
          ...sealed.selection_input,
          goals: ["compare_versions", "violation_rate"],
        },
      },
    ]
    for (const analysis of changes) {
      // The edited plan with its old digests, and with only its analysis plan digest recomputed.
      for (const candidate of [
        { ...plan, analysis_plan: analysis },
        {
          ...plan,
          analysis_plan: analysis,
          analysis_plan_digest: calculateAnalysisPlanDigest(analysis as never),
        },
      ])
        expect(native.LocalNativeCyclePlanSchema.safeParse(candidate).success).toBe(false)
    }
    const { analysis_plan: _plan, ...digestOnly } = plan
    const { analysis_plan_digest: _digest, ...planOnly } = plan
    expect(native.LocalNativeCyclePlanSchema.safeParse(digestOnly).success).toBe(false)
    expect(native.LocalNativeCyclePlanSchema.safeParse(planOnly).success).toBe(false)
  })

  it("refuses an authored analysis plan digest, so only sealing computes it", () => {
    expect(() =>
      native.createLocalNativeCyclePlan(
        {
          ...nativeAuthoring(),
          analysis_plan: singleRepeatAnalysisPlan(),
          analysis_plan_digest: digest,
        },
        resolved,
      ),
    ).toThrow()
  })

  it.each([
    [
      "runs that differ from the planned repeats",
      "runs must equal the planned repeat count",
      (plan: Record<string, unknown>) => {
        const selection = plan["selection_input"] as Record<string, Record<string, unknown>>
        return {
          ...plan,
          selection_input: { ...selection, counts: { ...selection["counts"], runs: 2 } },
        }
      },
    ],
    [
      "more than one judge",
      "one deterministic verifier",
      (plan: Record<string, unknown>) => {
        const selection = plan["selection_input"] as Record<string, Record<string, unknown>>
        return {
          ...plan,
          selection_input: { ...selection, counts: { ...selection["counts"], judges: 3 } },
        }
      },
    ],
    [
      "an unpaired design",
      "two arms paired by case",
      (plan: Record<string, unknown>) => {
        const selection = plan["selection_input"] as Record<string, Record<string, unknown>>
        return {
          ...plan,
          selection_input: {
            ...selection,
            structure: { ...selection["structure"], pairing: "unpaired" },
          },
        }
      },
    ],
    [
      "a repeat mean with one repeat",
      "a repeat mean needs at least two repeats",
      (plan: Record<string, unknown>) => ({
        ...plan,
        primary_specification: {
          ...(plan["primary_specification"] as Record<string, unknown>),
          repeat_selection: "repeat_mean",
        },
      }),
    ],
  ] as const)("refuses an analysis plan with %s", (_name, message, change) => {
    expect(() =>
      native.createLocalNativeCyclePlan(
        { ...nativeAuthoring(), analysis_plan: change(singleRepeatAnalysisPlan()) },
        resolved,
      ),
    ).toThrow(message)
  })
})
