import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  calculateArmScheduleSeed,
  createArmSchedule,
} from "../../../src/application/live-execution/arm-schedule.js"
import { runLocalCycle } from "../../../src/application/live-execution/cycle.js"
import {
  createLocalDockerCyclePlan,
  declaresEvaluationCriteria,
  type LocalDockerCyclePlan,
  LocalDockerCyclePlanAuthoringSchema,
  LocalDockerCyclePlanSchema,
  loadLocalDockerCyclePlan,
  PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES,
  PI_DEFAULT_MAX_TRANSPORT_FAILURES,
  PI_DEFAULT_TRANSPORT_WAIT_SECONDS,
  PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS,
  requiresHoldoutExposureReceipt,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import { prepareLocalDockerCycle } from "../../../src/application/live-execution/preparation.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { sealGateClaimPolicy } from "../../../src/evidence/gate-claim-policy.js"
import { DocumentVersionError } from "../../../src/measurement/document-version.js"
import {
  calculateMeasurementPolicyDigest,
  MeasurementPolicyV2Schema,
} from "../../../src/measurement/policy.js"
import { COMPANION_TEST_VERIFIER_SCRIPT } from "../../../src/verifier/companion-test-script.js"
import { calculateVerifierRuntimeDigest } from "../../../src/verifier/docker-protocol.js"
import { createFixture } from "../cycle-fixtures.js"
import { STAGE_CASES } from "./plan-version-fixtures.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const IMAGE = `node@${DIGEST}`
const resolved = {
  forSelfImprovementGate: true,
  approvedDraftDigest: DIGEST,
  proposalDigest: DIGEST,
  stageCases: STAGE_CASES,
}

describe("case image plan binding", () => {
  it("binds the map in the digest while preserving an unmapped plan", () => {
    const spec = authoring()
    const legacy = createLocalDockerCyclePlan(spec, resolved)
    const images = [
      { case_id: "case-a", runner_image_repo_digest: IMAGE, verifier_image_repo_digest: IMAGE },
      {
        case_id: "case-b",
        runner_image_repo_digest: `node@sha256:${"b".repeat(64)}`,
        verifier_image_repo_digest: `node@sha256:${"c".repeat(64)}`,
      },
    ]
    const mapped = createLocalDockerCyclePlan({ ...spec, case_images: images }, resolved)
    expect("case_images" in legacy).toBe(false)
    expect(mapped.case_images).toEqual(images)
    expect(mapped.content_digest).not.toBe(legacy.content_digest)
    expect(
      LocalDockerCyclePlanSchema.safeParse({ ...mapped, case_images: [...images].reverse() })
        .success,
    ).toBe(false)
    expect(
      LocalDockerCyclePlanAuthoringSchema.safeParse({ ...spec, case_images: undefined }).success,
    ).toBe(false)
    expect(
      LocalDockerCyclePlanAuthoringSchema.safeParse({
        ...spec,
        case_images: [images[0], images[0]],
      }).success,
    ).toBe(false)
    expect(
      LocalDockerCyclePlanAuthoringSchema.safeParse({
        ...spec,
        case_images: images,
        runner: { ...spec.runner, image_repo_digest: `node@sha256:${"b".repeat(64)}` },
      }).success,
    ).toBe(false)
  })
})

function authoring() {
  const fixture = createFixture(join(tmpdir(), "goppi-plan-readonly"))
  const { content_digest: _digest, ...gate } = fixture.ports.context.gatePolicy
  return {
    schema: "goppi.local_docker_cycle_plan_authoring.v5",
    plan_id: "example-v5",
    approved_draft: "approved-cases",
    proposal: "candidate-edit",
    runner: {
      profile: "deterministic_node_conformance",
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node",
      network: "none",
      credential_environment_names: [],
    },
    verifier: {
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node",
      argv: ["-e", "process.exit(0)"],
      protocol: "json_stdio_v2",
      network: "none",
    },
    resources: {
      workload_timeout_ms: 10_000,
      docker_cli_timeout_ms: 5_000,
      output_bytes: 65_536,
      memory_bytes: 134_217_728,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16_777_216,
      work_tmpfs_bytes: 16_777_216,
    },
    repeats: 1,
    measurement_policy: {
      ...fixture.ports.context.measurementPolicy,
      fixed_horizon: {
        alpha: 0.05,
        minimum_meaningful_improvement: 0.05,
        non_inferiority_margin: 0.1,
        minimum_pairs: 12,
      },
    },
    gate_policy: gate,
  }
}

/** A Pi-runner plan spec with no `thinking_level`, fixed so its digest is reproducible. */
function goldenPiSpec(
  version: string,
  repeats: number,
  profile: "pi_0_84_4" | "pi_1_3_0" | "pi_1_8_0" = "pi_1_8_0",
) {
  const fixture = createFixture(join(tmpdir(), "goppi-golden-thinking"))
  const { content_digest: _digest, ...gate } = fixture.ports.context.gatePolicy
  const image = `goppi-cases-pilot-runner@${DIGEST}`
  const v1Policy = {
    ...fixture.ports.context.measurementPolicy,
    fixed_horizon: { alpha: 0.05, non_inferiority_margin: 0.1, minimum_pairs: 12 },
  }
  const v2Policy = {
    ...v1Policy,
    schema: "goppi.measurement_policy.v2",
    expected_repeats: 2,
    primary_inference_repeat_index: 0,
    primary_metric: {
      kind: "paired_binary_task_success_rate",
      success_source: "independent_verifier",
      analysis_unit: "case",
      contrast: "candidate_minus_baseline",
    },
    fixed_horizon: { ...v1Policy.fixed_horizon, minimum_meaningful_improvement: 0.05 },
  }
  return {
    schema: `goppi.local_docker_cycle_plan_authoring.${version}`,
    plan_id: "golden-thinking-level",
    approved_draft: "approved-cases",
    proposal: "candidate-edit",
    runner: {
      profile,
      image_repo_digest: image,
      executable: "/bin/sh",
      network: "bridge",
      provider: "example-provider",
      model: "example-model-1",
      ordinary_environment_names: [],
      credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
      pi_resources: { extension_entrypoints: [] },
    },
    verifier: {
      image_repo_digest: image,
      executable: "/usr/local/bin/node",
      argv: ["-e", "process.exit(0)"],
      protocol: "json_stdio_v2",
      network: "none",
    },
    resources: {
      workload_timeout_ms: 900_000,
      docker_cli_timeout_ms: 60_000,
      output_bytes: 8_388_608,
      memory_bytes: 3_221_225_472,
      cpu_count: 2,
      pids: 512,
      tmpfs_bytes: 1_073_741_824,
      work_tmpfs_bytes: 536_870_912,
    },
    repeats,
    measurement_policy:
      version === "v1" || version === "v2" ? { ...v1Policy, expected_repeats: repeats } : v2Policy,
    ...(version === "v4" ? { holdout_exposure: { mode: "local_receipt_v1" } } : {}),
    gate_policy: gate,
  }
}

/** The digest a reader recomputes, which is the one `loadLocalDockerCyclePlan` enforces. */
function loadableDigest(plan: unknown): string {
  return LocalDockerCyclePlanSchema.parse(plan).content_digest
}

/** Reconstructs already-sealed 0.84.4 bytes without reopening legacy authoring. */
function sealHistoricalPiPlan(
  input: ReturnType<typeof goldenPiSpec>,
  digests: typeof resolved,
): LocalDockerCyclePlan {
  const gatePolicy = sealGateClaimPolicy(input.gate_policy)
  const schema = input.schema.replace("_authoring", "")
  const withoutSchedule = {
    ...input,
    schema,
    approved_draft: digests.approvedDraftDigest,
    proposal: digests.proposalDigest,
    gate_policy: gatePolicy,
    measurement_policy_digest: calculateMeasurementPolicyDigest(input.measurement_policy),
    gate_policy_digest: gatePolicy.content_digest,
  }
  const payload = {
    ...withoutSchedule,
    arm_schedule: createArmSchedule({
      seed: calculateArmScheduleSeed(withoutSchedule),
      repeats: input.repeats,
      stageCases: digests.stageCases,
    }),
  }
  const version = schema.slice(schema.lastIndexOf(".") + 1)
  const contentDigest = calculateLengthPrefixedSha256([
    `goppi:local-docker-cycle-plan:${version}`,
    canonicalJson(payload),
  ])
  return LocalDockerCyclePlanSchema.parse({ ...payload, content_digest: contentDigest })
}

const TRANSPORT_FIELDS = [
  "transport_wait_seconds",
  "max_consecutive_transport_failures",
  "max_transport_failures",
  "transport_wait_total_seconds",
] as const

describe("sealed local Docker cycle plan", () => {
  it("authors Pi 1.8 plans and keeps historical Pi authoring read-only", () => {
    const current = goldenPiSpec("v5", 2, "pi_0_84_4")
    const pi18 = {
      ...current,
      runner: { ...current.runner, profile: "pi_1_8_0" },
    }

    expect(LocalDockerCyclePlanAuthoringSchema.safeParse(current).success).toBe(false)
    expect(LocalDockerCyclePlanAuthoringSchema.safeParse(pi18).success).toBe(true)
    expect(createLocalDockerCyclePlan(pi18, resolved).runner.profile).toBe("pi_1_8_0")
  })

  it.each([1, 2, 3])("seals project criteria only in plan v3 with %i repeats", (repeats) => {
    const base = authoring()
    const policy = {
      ...base.measurement_policy,
      schema: "goppi.measurement_policy.v2",
      expected_repeats: repeats,
      primary_metric: {
        kind: "paired_binary_task_success_rate",
        success_source: "independent_verifier",
        analysis_unit: "case",
        contrast: "candidate_minus_baseline",
      },
      fixed_horizon: {
        ...base.measurement_policy.fixed_horizon,
        minimum_meaningful_improvement: 0.05,
      },
    }
    const spec = {
      ...base,
      schema: "goppi.local_docker_cycle_plan_authoring.v5",
      repeats,
      measurement_policy: policy,
    }
    const plan = createLocalDockerCyclePlan(spec, resolved)
    expect(plan.schema).toBe("goppi.local_docker_cycle_plan.v5")
    expect(LocalDockerCyclePlanSchema.safeParse(plan).success).toBe(true)
    for (const schema of [
      "goppi.local_docker_cycle_plan_authoring.v1",
      "goppi.local_docker_cycle_plan_authoring.v2",
      "goppi.local_docker_cycle_plan_authoring.v3",
      "goppi.local_docker_cycle_plan_authoring.v4",
    ]) {
      expect(LocalDockerCyclePlanAuthoringSchema.safeParse({ ...spec, schema }).success).toBe(false)
      expect(() => createLocalDockerCyclePlan({ ...spec, schema }, resolved)).toThrow(
        DocumentVersionError,
      )
    }
    expect(
      LocalDockerCyclePlanAuthoringSchema.safeParse({
        ...spec,
        measurement_policy: { ...base.measurement_policy, schema: "goppi.measurement_policy.v1" },
      }).success,
    ).toBe(false)
    for (const field of ["minimum_meaningful_improvement", "non_inferiority_margin"] as const) {
      const changed = createLocalDockerCyclePlan(
        {
          ...spec,
          measurement_policy: {
            ...policy,
            fixed_horizon: { ...policy.fixed_horizon, [field]: 0.2 },
          },
        },
        resolved,
      )
      expect(changed.content_digest).not.toBe(plan.content_digest)
      expect(changed.measurement_policy_digest).not.toBe(plan.measurement_policy_digest)
    }
  })

  it.each([2, 3, 100])("binds an explicit %i-repeat plan in v5", (repeats) => {
    const base = authoring()
    const spec = {
      ...base,
      schema: "goppi.local_docker_cycle_plan_authoring.v5",
      repeats,
      measurement_policy: { ...base.measurement_policy, expected_repeats: repeats },
    }
    const plan = createLocalDockerCyclePlan(spec, resolved)
    expect(plan.schema).toBe("goppi.local_docker_cycle_plan.v5")
    expect(plan.repeats).toBe(repeats)
    expect(LocalDockerCyclePlanSchema.safeParse(plan).success).toBe(true)
    expect(plan.content_digest).not.toBe(createLocalDockerCyclePlan(base, resolved).content_digest)
    expect(
      LocalDockerCyclePlanAuthoringSchema.safeParse({
        ...spec,
        measurement_policy: base.measurement_policy,
      }).success,
    ).toBe(false)
  })

  it.each([0, 1.5, 101, Number.MAX_SAFE_INTEGER])(
    "rejects invalid v5 repeat count %s",
    (repeats) => {
      const base = authoring()
      expect(
        LocalDockerCyclePlanAuthoringSchema.safeParse({
          ...base,
          schema: "goppi.local_docker_cycle_plan_authoring.v5",
          repeats,
          measurement_policy: { ...base.measurement_policy, expected_repeats: repeats },
        }).success,
      ).toBe(false)
    },
  )

  it("derives references and policy digests from meaningful authoring values", () => {
    const plan = createLocalDockerCyclePlan(authoring(), resolved)
    expect(plan.approved_draft).toBe(DIGEST)
    expect(plan.proposal).toBe(DIGEST)
    expect(plan.gate_policy_digest).toBe(plan.gate_policy.content_digest)
    expect(
      MeasurementPolicyV2Schema.parse(plan.measurement_policy).fixed_horizon.minimum_pairs,
    ).toBe(12)
    expect(LocalDockerCyclePlanSchema.safeParse(plan).success).toBe(true)
    expect(createLocalDockerCyclePlan(authoring(), resolved)).toEqual(plan)
  })

  it("binds images, resource limits, model and policy changes", () => {
    const spec = authoring()
    const first = createLocalDockerCyclePlan(spec, resolved)
    const changes = [
      { ...spec, runner: { ...spec.runner, image_repo_digest: `node@sha256:${"b".repeat(64)}` } },
      { ...spec, resources: { ...spec.resources, pids: 32 } },
      {
        ...spec,
        measurement_policy: {
          ...spec.measurement_policy,
          fixed_horizon: {
            alpha: 0.01,
            minimum_meaningful_improvement: 0.05,
            non_inferiority_margin: 0.1,
            minimum_pairs: 12,
          },
        },
      },
      {
        ...spec,
        runner: {
          ...spec.runner,
          profile: "pi_1_8_0",
          executable: "/bin/sh",
          network: "bridge",
          provider: "example-provider",
          model: "example-model-2",
          credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
        },
      },
    ]
    for (const change of changes)
      expect(createLocalDockerCyclePlan(change, resolved).content_digest).not.toBe(
        first.content_digest,
      )
    expect(
      LocalDockerCyclePlanSchema.safeParse({
        ...first,
        resources: { ...first.resources, pids: 32 },
      }).success,
    ).toBe(false)
  })

  // Neutral synthetic v5 record omits the thinking level and optional transport fields.
  it("pins the neutral v5 digest for a Pi plan that omits thinking and transport fields", () => {
    const plan = sealHistoricalPiPlan(goldenPiSpec("v5", 2, "pi_0_84_4"), resolved)
    const expected = "sha256:69050f2088bdac401acde3dfea7ab99d68f85057dd04bf9293a2b22f071c8184"

    expect(plan.content_digest).toBe(expected)
    expect("thinking_level" in plan.runner).toBe(false)
    expect(canonicalJson(plan)).not.toContain("thinking_level")
    for (const field of TRANSPORT_FIELDS) {
      expect(field in plan.runner).toBe(false)
      expect(canonicalJson(plan)).not.toContain(field)
    }
    expect(loadableDigest(plan)).toBe(expected)
  })

  it.each([
    [
      "goppi.local_docker_cycle_plan.v1",
      "Read the run with goppi 0.0.6. For a new test, write the new policy.",
    ],
    [
      "goppi.local_docker_cycle_plan.v2",
      "Read the run with goppi 0.0.6. For a new test, write the new policy.",
    ],
    [
      "goppi.local_docker_cycle_plan.v3",
      "Read the run with goppi 0.0.6. For a new test, write a new plan.",
    ],
    [
      "goppi.local_docker_cycle_plan.v4",
      "Read the run with goppi 0.0.6. For a new test, write a new plan.",
    ],
  ] as const)(
    "refuses stored removed %s with VERSION_NOT_READ on load",
    async (schema, remediation) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-removed-docker-plan-"))
      try {
        const digest = `sha256:${"e".repeat(64)}`
        const dir = join(root, ".goppi/docker-plans")
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(
          join(dir, `${digest.slice(7)}.json`),
          `${JSON.stringify({ schema, content_digest: digest })}\n`,
          { mode: 0o600 },
        )
        await expect(loadLocalDockerCyclePlan(root, digest)).rejects.toMatchObject({
          name: DocumentVersionError.name,
          code: "VERSION_NOT_READ",
          version: schema,
          remediation,
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("refuses a stored Pi 0.84 plan before reading project state or creating a workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-legacy-docker-preparation-"))
    try {
      const plan = sealHistoricalPiPlan(goldenPiSpec("v5", 2, "pi_0_84_4"), resolved)

      await expect(
        prepareLocalDockerCycle({ projectRoot: root, plan, runAlias: "legacy-refused" }),
      ).rejects.toMatchObject({ code: "LEGACY_PI_RUNTIME_UNAVAILABLE" })
      await expect(access(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(["fresh-legacy", "resume-legacy"])(
    "refuses %s execution before creating project or credential state",
    async (runAlias) => {
      const parent = await mkdtemp(join(tmpdir(), "goppi-legacy-docker-cycle-"))
      const projectRoot = join(parent, "absent-project")
      const resolveCredential = vi.fn(async () => ({
        EXAMPLE_PROVIDER_API_KEY: "must-not-be-read",
      }))
      try {
        const plan = sealHistoricalPiPlan(goldenPiSpec("v5", 2, "pi_0_84_4"), resolved)

        await expect(
          runLocalCycle({
            forSelfImprovementGate: true,
            projectRoot,
            plan,
            runAlias,
            resolveCredential,
          }),
        ).rejects.toMatchObject({ code: "LEGACY_PI_RUNTIME_UNAVAILABLE" })
        expect(resolveCredential).not.toHaveBeenCalled()
        await expect(access(projectRoot)).rejects.toMatchObject({ code: "ENOENT" })
      } finally {
        await rm(parent, { recursive: true, force: true })
      }
    },
  )

  it("refuses a new call through a built-in Pi provider before reading credentials", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "goppi-provider-refusal-"))
    const resolveCredential = vi.fn(async () => ({
      EXAMPLE_PROVIDER_API_KEY: "fake-key-for-test-only",
    }))
    try {
      const plan = createLocalDockerCyclePlan(goldenPiSpec("v5", 2), resolved)
      await storeLocalDockerCyclePlan(projectRoot, plan, resolved)
      await expect(
        runLocalCycle({
          forSelfImprovementGate: true,
          projectRoot,
          plan,
          runAlias: "provider-refused",
          resolveCredential,
        }),
      ).rejects.toMatchObject({ code: "INVALID_PROVIDER" })
      expect(resolveCredential).not.toHaveBeenCalled()
      await expect(access(join(projectRoot, ".goppi", "runs"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    } finally {
      await rm(projectRoot, { recursive: true, force: true })
    }
  })

  /**
   * A plan is resealed with the same authoring shape and a new verifier script.
   * The shape must still seal as it is; only the argv text, and through it
   * `verifier_runtime_digest` and the plan digest, may differ from a plan sealed with the old script.
   */
  it("seals a v5 companion-test plan unchanged but for the verifier script and schedule", () => {
    const spec = {
      ...goldenPiSpec("v5", 2),
      resources: { ...goldenPiSpec("v5", 2).resources, output_bytes: 67_108_864 },
    }
    const current = {
      ...spec,
      verifier: { ...spec.verifier, argv: ["-e", COMPANION_TEST_VERIFIER_SCRIPT] },
    }
    const earlier = {
      ...spec,
      verifier: {
        ...spec.verifier,
        argv: ["-e", COMPANION_TEST_VERIFIER_SCRIPT.replace(/const REJECTION = .*\n/u, "")],
      },
    }

    const sealed = createLocalDockerCyclePlan(current, resolved)
    const before = createLocalDockerCyclePlan(earlier, resolved)

    expect(LocalDockerCyclePlanAuthoringSchema.safeParse(current).success).toBe(true)
    expect(sealed.verifier.argv).toEqual(["-e", COMPANION_TEST_VERIFIER_SCRIPT])
    expect(sealed.resources.output_bytes).toBe(67_108_864)
    expect(loadableDigest(sealed)).toBe(sealed.content_digest)
    expect(sealed.content_digest).not.toBe(before.content_digest)
    const runtime = (plan: typeof sealed) =>
      calculateVerifierRuntimeDigest({
        verifierLogicDigest: DIGEST,
        imageRepoDigest: plan.verifier.image_repo_digest,
        executable: plan.verifier.executable,
        argv: plan.verifier.argv,
      })
    expect(runtime(sealed)).not.toBe(runtime(before))
    const { verifier: _a, content_digest: _b, arm_schedule: _s1, ...rest } = sealed
    const { verifier: _c, content_digest: _d, arm_schedule: _s2, ...restBefore } = before
    expect(canonicalJson(rest)).toBe(canonicalJson(restBefore))
  })

  it("means the default wait budget when the plan omits it and moves the digest when it does not", () => {
    const spec = goldenPiSpec("v5", 2)
    const omitted = createLocalDockerCyclePlan(spec, resolved)

    expect("transport_wait_seconds" in omitted.runner).toBe(false)
    expect(PI_DEFAULT_TRANSPORT_WAIT_SECONDS).toBe(1_800)

    const declared = createLocalDockerCyclePlan(
      {
        ...spec,
        runner: { ...spec.runner, transport_wait_seconds: PI_DEFAULT_TRANSPORT_WAIT_SECONDS },
      },
      resolved,
    )

    // Declaring the default explicitly still changes the bytes, which is why an omitted key
    // can never be filled in for a plan sealed before the field existed.
    expect(declared.content_digest).not.toBe(omitted.content_digest)
    expect(declared.runner).toMatchObject({
      transport_wait_seconds: PI_DEFAULT_TRANSPORT_WAIT_SECONDS,
    })
    expect(loadableDigest(declared)).toBe(declared.content_digest)
  })

  it("means the default streak limit when the plan omits it and moves the digest when it does not", () => {
    const spec = goldenPiSpec("v5", 2)
    const omitted = createLocalDockerCyclePlan(spec, resolved)

    expect("max_consecutive_transport_failures" in omitted.runner).toBe(false)
    expect(PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES).toBe(3)

    const declared = createLocalDockerCyclePlan(
      {
        ...spec,
        runner: {
          ...spec.runner,
          max_consecutive_transport_failures: PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES,
        },
      },
      resolved,
    )

    expect(declared.content_digest).not.toBe(omitted.content_digest)
    expect(loadableDigest(declared)).toBe(declared.content_digest)
  })

  it.each([
    [
      "total transport failure limit",
      "max_transport_failures",
      PI_DEFAULT_MAX_TRANSPORT_FAILURES,
      8,
    ],
    [
      "whole-run wait ceiling",
      "transport_wait_total_seconds",
      PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS,
      14_400,
    ],
  ] as const)(
    "means the default %s when the plan omits it and moves the digest when it does not",
    (_label, field, defaultValue, expectedDefault) => {
      const spec = goldenPiSpec("v5", 2)
      const omitted = createLocalDockerCyclePlan(spec, resolved)

      expect(field in omitted.runner).toBe(false)
      expect(defaultValue).toBe(expectedDefault)

      const declared = createLocalDockerCyclePlan(
        { ...spec, runner: { ...spec.runner, [field]: defaultValue } },
        resolved,
      )

      expect(declared.content_digest).not.toBe(omitted.content_digest)
      expect(declared.runner).toMatchObject({ [field]: defaultValue })
      expect(loadableDigest(declared)).toBe(declared.content_digest)
    },
  )

  it.each([
    ["max_transport_failures", [0, -1, 1.5, 1_001], [1, 1_000]],
    ["transport_wait_total_seconds", [-1, 1.5, 604_801], [0, 604_800]],
  ] as const)("rejects a present-but-undefined or out-of-range %s", (field, rejected, accepted) => {
    const spec = goldenPiSpec("v5", 2)
    const plan = createLocalDockerCyclePlan(spec, resolved)

    expect(
      LocalDockerCyclePlanSchema.safeParse({
        ...plan,
        runner: { ...plan.runner, [field]: undefined },
      }).success,
    ).toBe(false)
    for (const value of rejected) {
      expect(
        LocalDockerCyclePlanAuthoringSchema.safeParse({
          ...spec,
          runner: { ...spec.runner, [field]: value },
        }).success,
      ).toBe(false)
    }
    for (const value of accepted) {
      expect(
        LocalDockerCyclePlanAuthoringSchema.safeParse({
          ...spec,
          runner: { ...spec.runner, [field]: value },
        }).success,
      ).toBe(true)
    }
  })

  it("keeps the transport fields independent in the digest", () => {
    const spec = goldenPiSpec("v5", 2)
    const digests = new Set(
      [
        {},
        { transport_wait_seconds: 900 },
        { max_consecutive_transport_failures: 5 },
        { max_transport_failures: 5 },
        { transport_wait_total_seconds: 900 },
        {
          transport_wait_seconds: 900,
          max_consecutive_transport_failures: 5,
          max_transport_failures: 5,
          transport_wait_total_seconds: 900,
        },
      ].map(
        (extra) =>
          createLocalDockerCyclePlan({ ...spec, runner: { ...spec.runner, ...extra } }, resolved)
            .content_digest,
      ),
    )

    expect(digests.size).toBe(6)
  })

  it("rejects a present-but-undefined or out-of-range transport failure limit", () => {
    const spec = goldenPiSpec("v5", 2)
    const plan = createLocalDockerCyclePlan(spec, resolved)

    expect(
      LocalDockerCyclePlanSchema.safeParse({
        ...plan,
        runner: { ...plan.runner, max_consecutive_transport_failures: undefined },
      }).success,
    ).toBe(false)
    for (const limit of [0, -1, 1.5, 101]) {
      expect(
        LocalDockerCyclePlanAuthoringSchema.safeParse({
          ...spec,
          runner: { ...spec.runner, max_consecutive_transport_failures: limit },
        }).success,
      ).toBe(false)
    }
  })

  it("rejects a present-but-undefined or out-of-range transport wait budget", () => {
    const spec = goldenPiSpec("v5", 2)
    const plan = createLocalDockerCyclePlan(spec, resolved)

    expect(
      LocalDockerCyclePlanSchema.safeParse({
        ...plan,
        runner: { ...plan.runner, transport_wait_seconds: undefined },
      }).success,
    ).toBe(false)
    for (const seconds of [-1, 1.5, 86_401]) {
      expect(
        LocalDockerCyclePlanAuthoringSchema.safeParse({
          ...spec,
          runner: { ...spec.runner, transport_wait_seconds: seconds },
        }).success,
      ).toBe(false)
    }
    // Zero is the explicit "probe once and give up" setting, not an invalid budget.
    expect(
      LocalDockerCyclePlanAuthoringSchema.safeParse({
        ...spec,
        runner: { ...spec.runner, transport_wait_seconds: 0 },
      }).success,
    ).toBe(true)
  })

  it("moves the digest off the pre-change value as soon as a level is declared", () => {
    const spec = goldenPiSpec("v5", 2)
    const omitted = createLocalDockerCyclePlan(spec, resolved)

    for (const level of ["low", "high", "max"] as const) {
      const declared = createLocalDockerCyclePlan(
        { ...spec, runner: { ...spec.runner, thinking_level: level } },
        resolved,
      )
      expect(declared.content_digest).not.toBe(omitted.content_digest)
      expect(declared.runner).toMatchObject({ thinking_level: level })
    }
  })

  it("reports a present-but-undefined thinking level instead of throwing out of safeParse", () => {
    const plan = createLocalDockerCyclePlan(goldenPiSpec("v5", 2), resolved)
    const poisoned = { ...plan, runner: { ...plan.runner, thinking_level: undefined } }

    // `.optional()` accepts a key that is present and undefined, and the canonical encoder
    // refuses undefined. Without a guard the digest check throws a TypeError from inside
    // safeParse, which must never throw. Both the authoring and the sealed schema must
    // return an ordinary failure instead.
    const sealed = LocalDockerCyclePlanSchema.safeParse(poisoned)
    expect(sealed.success).toBe(false)

    const authoring = LocalDockerCyclePlanAuthoringSchema.safeParse({
      ...goldenPiSpec("v5", 2),
      runner: { ...goldenPiSpec("v5", 2).runner, thinking_level: undefined },
    })
    expect(authoring.success).toBe(false)
    expect(LocalDockerCyclePlanSchema.safeParse(plan).success).toBe(true)
  })

  it("binds a declared thinking level without disturbing plans that omit it", () => {
    const spec = authoring()
    const pi = {
      ...spec.runner,
      profile: "pi_1_8_0",
      executable: "/bin/sh",
      network: "bridge",
      provider: "example-provider",
      model: "example-model-1",
      credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
    }
    const omitted = createLocalDockerCyclePlan({ ...spec, runner: pi }, resolved)
    expect("thinking_level" in omitted.runner).toBe(false)
    expect(canonicalJson(omitted.runner)).not.toContain("thinking_level")

    const digests = new Set([omitted.content_digest])
    for (const level of ["low", "high", "max"] as const) {
      const declared = createLocalDockerCyclePlan(
        { ...spec, runner: { ...pi, thinking_level: level } },
        resolved,
      )
      expect(declared.runner).toMatchObject({ thinking_level: level })
      digests.add(declared.content_digest)
    }
    expect(digests.size).toBe(4)

    expect(
      LocalDockerCyclePlanSchema.safeParse({
        ...omitted,
        runner: { ...omitted.runner, thinking_level: "high" },
      }).success,
    ).toBe(false)
    expect(
      LocalDockerCyclePlanAuthoringSchema.safeParse({
        ...spec,
        runner: { ...pi, thinking_level: "medium" },
      }).success,
    ).toBe(false)
  })

  it("rejects credential/network/profile mismatches and removal of confirmation requirements", () => {
    const spec = authoring()
    const invalid = [
      {
        ...spec,
        runner: { ...spec.runner, credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] },
      },
      { ...spec, verifier: { ...spec.verifier, network: "bridge" } },
      {
        ...spec,
        runner: {
          ...spec.runner,
          profile: "pi_0_84_4",
          network: "bridge",
          credential_environment_names: ["OTHER_KEY"],
        },
      },
      {
        ...spec,
        gate_policy: {
          ...spec.gate_policy,
          required_claims: {
            ...spec.gate_policy.required_claims,
            held_out: [{ claim_id: "non_regression", effect: "validity" }],
          },
        },
      },
    ]
    for (const value of invalid)
      expect(LocalDockerCyclePlanAuthoringSchema.safeParse(value).success).toBe(false)
  })

  it("publishes immutable plans and detects tampered stored artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-sealed-plan-"))
    try {
      const plan = createLocalDockerCyclePlan(authoring(), resolved)
      await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
      await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
      expect(await loadLocalDockerCyclePlan(root, plan.content_digest)).toEqual(plan)
      await writeFile(
        join(root, ".goppi", "docker-plans", `${plan.content_digest.slice(7)}.json`),
        JSON.stringify({ ...plan, plan_id: "tampered" }),
      )
      await expect(loadLocalDockerCyclePlan(root, plan.content_digest)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("opt-in held-out exposure receipt plan", () => {
  it.each([1, 2, 100])(
    "seals an explicit plan v5 with holdout_exposure and %i repeats",
    (repeats) => {
      const spec = receiptAuthoring(repeats)
      const plan = createLocalDockerCyclePlan(spec, resolved)

      expect(plan).toMatchObject({
        schema: "goppi.local_docker_cycle_plan.v5",
        repeats,
        holdout_exposure: { mode: "local_receipt_v1" },
        measurement_policy: {
          schema: "goppi.measurement_policy.v2",
          confirmation: { mode: "disabled" },
        },
      })
      expect(requiresHoldoutExposureReceipt(plan)).toBe(true)
      expect(declaresEvaluationCriteria(plan)).toBe(true)
      expect(LocalDockerCyclePlanSchema.safeParse(plan).success).toBe(true)
      const { content_digest: digest, ...payload } = plan
      expect(digest).toBe(
        calculateLengthPrefixedSha256(["goppi:local-docker-cycle-plan:v5", canonicalJson(payload)]),
      )
      const { holdout_exposure: _mode, ...declared } = spec
      const withoutReceipt = createLocalDockerCyclePlan(declared, resolved)
      expect(requiresHoldoutExposureReceipt(withoutReceipt)).toBe(false)
      expect(plan.content_digest).not.toBe(withoutReceipt.content_digest)
    },
  )

  it("refuses removed authoring schemas v1..v4", () => {
    const spec = receiptAuthoring(1)
    for (const schema of [
      "goppi.local_docker_cycle_plan_authoring.v1",
      "goppi.local_docker_cycle_plan_authoring.v2",
      "goppi.local_docker_cycle_plan_authoring.v3",
      "goppi.local_docker_cycle_plan_authoring.v4",
    ]) {
      expect(LocalDockerCyclePlanAuthoringSchema.safeParse({ ...spec, schema }).success).toBe(false)
      expect(() => createLocalDockerCyclePlan({ ...spec, schema }, resolved)).toThrow(
        DocumentVersionError,
      )
    }
  })

  it.each([
    [
      "a default receipt mode",
      (spec: ReturnType<typeof receiptAuthoring>) => ({
        ...spec,
        holdout_exposure: { mode: "default" },
      }),
    ],
    [
      "an unknown receipt option",
      (spec: ReturnType<typeof receiptAuthoring>) => ({
        ...spec,
        holdout_exposure: { mode: "local_receipt_v1", global: true },
      }),
    ],
    [
      "a v1 measurement policy",
      (spec: ReturnType<typeof receiptAuthoring>) => ({
        ...spec,
        measurement_policy: {
          ...authoring().measurement_policy,
          schema: "goppi.measurement_policy.v1",
        },
      }),
    ],
    [
      "a repeat count that differs from the policy",
      (spec: ReturnType<typeof receiptAuthoring>) => ({ ...spec, repeats: 2 }),
    ],
    [
      "more than 100 repeats",
      (spec: ReturnType<typeof receiptAuthoring>) => ({
        ...spec,
        repeats: 101,
        measurement_policy: { ...spec.measurement_policy, expected_repeats: 101 },
      }),
    ],
  ])("rejects plan v5 with %s", (_label, change) => {
    expect(LocalDockerCyclePlanAuthoringSchema.safeParse(change(receiptAuthoring(1))).success).toBe(
      false,
    )
  })

  it("detects a tampered receipt mode or digest in a stored plan v5", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-sealed-plan-v5-"))
    try {
      const plan = createLocalDockerCyclePlan(receiptAuthoring(2), resolved)
      if (!requiresHoldoutExposureReceipt(plan)) throw new Error("expected receipt plan")
      await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
      expect(await loadLocalDockerCyclePlan(root, plan.content_digest)).toEqual(plan)
      const { holdout_exposure: _mode, ...withoutMode } = plan
      expect(LocalDockerCyclePlanSchema.safeParse(withoutMode).success).toBe(false)
      expect(
        LocalDockerCyclePlanSchema.safeParse({
          ...plan,
          schema: "goppi.local_docker_cycle_plan.v4",
        }).success,
      ).toBe(false)
      await writeFile(
        join(root, ".goppi", "docker-plans", `${plan.content_digest.slice(7)}.json`),
        JSON.stringify({ ...plan, repeats: 3, measurement_policy: plan.measurement_policy }),
      )
      await expect(loadLocalDockerCyclePlan(root, plan.content_digest)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

function receiptAuthoring(repeats: number) {
  const base = authoring()
  return {
    ...base,
    schema: "goppi.local_docker_cycle_plan_authoring.v5",
    repeats,
    measurement_policy: {
      ...base.measurement_policy,
      schema: "goppi.measurement_policy.v2",
      expected_repeats: repeats,
      primary_metric: {
        kind: "paired_binary_task_success_rate",
        success_source: "independent_verifier",
        analysis_unit: "case",
        contrast: "candidate_minus_baseline",
      },
      fixed_horizon: {
        ...base.measurement_policy.fixed_horizon,
        minimum_meaningful_improvement: 0.05,
      },
    },
    holdout_exposure: { mode: "local_receipt_v1" },
  }
}
