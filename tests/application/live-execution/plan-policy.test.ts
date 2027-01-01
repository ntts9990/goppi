import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createPlanEvaluation } from "../../../src/application/agent-surface/evaluation.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { createArmSchedule } from "../../../src/application/live-execution/arm-schedule.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalCycle } from "../../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import {
  createLocalNativeCyclePlan,
  loadLocalNativeCyclePlan,
  storeLocalNativeCyclePlan,
} from "../../../src/application/live-execution/native-plan.js"
import { prepareLocalNativeCycle } from "../../../src/application/live-execution/native-preparation.js"
import {
  createLocalDockerCyclePlan,
  loadLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import {
  checkExecutionPolicy,
  comparisonCaseLimitations,
  sealedComparisonLock,
} from "../../../src/application/live-execution/plan-policy.js"
import { prepareLocalDockerCycle } from "../../../src/application/live-execution/preparation.js"
import { storeLocalReference } from "../../../src/application/live-execution/references.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import * as comparisonLock from "../../../src/measurement/comparison-question-plan-lock.js"
import {
  MeasurementPolicySchema,
  MeasurementPolicyV3Schema,
} from "../../../src/measurement/policy.js"
import { ProjectReadBudgetExceededError } from "../../../src/project/artifacts.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"
import { withServer } from "../../agent-surface/l1-harness.js"
import {
  dockerAuthoringOfVersion,
  nativeAuthoringOfVersion,
  RESOLVED_REFERENCES,
  STAGE_CASES,
} from "./plan-version-fixtures.js"

async function expectRefusedByMcp(root: string, plan: string, code: string, statement: boolean) {
  const evaluate = createPlanEvaluation({
    projectRoot: root,
    shutdownSignal: new AbortController().signal,
    environment: {},
    nodeVersion: process.versions.node,
    platform: process.platform,
  })
  await withServer(
    root,
    true,
    async (call) => {
      const result = await call("goppi_evaluate_plan", {
        plan,
        run_alias: "never",
        ...(statement ? { for_self_improvement_gate: true } : {}),
      })
      expect(result.structuredContent).toMatchObject({ status: "refused", error: { code } })
      if (statement) {
        const validation = await call("goppi_validate_plan", { plan })
        expect(validation.structuredContent).toMatchObject({ status: "refused", error: { code } })
      }
    },
    { evaluate },
  )
}

const improvement = {
  schema: "goppi.measurement_policy.v3",
  one_means: "pass",
  question: "improvement",
  improvement_threshold: "0.05",
}
const nonRegression = { ...improvement, question: "non_regression", margin: "0.2" }
const gate = { forSelfImprovementGate: true }
const resolved = { ...RESOLVED_REFERENCES, stageCases: STAGE_CASES }

function questions(held_in: string[] = [], held_out: string[] = []) {
  const claim = (claim_id: string) => ({ claim_id, effect: "validity" })
  return {
    schema: "goppi.gate_claim_policy.v1",
    required_claims: { same_batch: [], held_in: held_in.map(claim), held_out: held_out.map(claim) },
  }
}
function cases(n: number) {
  return { ...STAGE_CASES, held_out: Array.from({ length: n }, (_, i) => "out-" + i) }
}

it("keeps the old Docker image ceiling specific to v2", () => {
  const author = dockerAuthoringOfVersion(5)
  const stageCases = cases(201)
  const case_images = stageCases.held_out.map((case_id) => ({
    case_id,
    runner_image_repo_digest: author.runner.image_repo_digest,
    verifier_image_repo_digest: author.verifier.image_repo_digest,
  }))
  const options = { ...resolved, ...gate, stageCases }
  expect(() => createLocalDockerCyclePlan({ ...author, case_images }, options)).toThrow(
    /200 case images/,
  )
  expect(
    createLocalDockerCyclePlan(
      { ...author, case_images, measurement_policy: improvement, gate_policy: questions() },
      options,
    ).case_images,
  ).toHaveLength(201)
})

// Captured by creating each fixed plan with 0728d1bc and hashing the exact file including its LF.
describe.each([
  {
    backend: "native",
    author: nativeAuthoringOfVersion(2),
    create: createLocalNativeCyclePlan,
    store: storeLocalNativeCyclePlan,
    load: loadLocalNativeCyclePlan,
    digest: "2428d1308904734bd0ab3e8ee88fb1e55319fb44188a30c25dfd054e6dc4e356",
    hash: "830fb4b46eeb5f6a99be253e3c01ed93ed75c5ee6e4c94f07dd8b8820c7cefd8",
  },
  {
    backend: "docker",
    author: dockerAuthoringOfVersion(5),
    create: createLocalDockerCyclePlan,
    store: storeLocalDockerCyclePlan,
    load: loadLocalDockerCyclePlan,
    digest: "f11cccf3ae191b58b87251d834f7e09b4eb32372f56102134e9f046a36c1a453",
    hash: "a6be6e9b64384436bfbb732fb75966240ce2dd7cf4753b898a26884f3a4ff11e",
  },
])("$backend comparison policy", ({ backend, author, create, store, load, digest, hash }) => {
  const input = { ...author, measurement_policy: improvement, gate_policy: questions() }
  it("seals the independence declaration and passes it to the lock after reload", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-independence-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const validate = vi.spyOn(comparisonLock, "validateComparisonPlanLock")
    onTestFinished(() => {
      validate.mockRestore()
    })
    const digests = new Set<string>()
    for (const declaration of [true, false, null, undefined]) {
      const plan = create({ ...input, independence_declared: declaration }, resolved)
      await store(root, plan)
      const loaded = await load(root, plan.content_digest)
      expect(loaded.independence_declared).toBe(declaration ?? null)
      digests.add(loaded.content_digest)
      sealedComparisonLock(loaded)
      expect(validate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          plan: expect.objectContaining({ independence_declared: declaration ?? null }),
        }),
      )
    }
    expect(digests.size).toBe(3)
    expect(create(input, resolved).independence_declared).toBeNull()
    expect(() =>
      create({ ...author, independence_declared: true }, { ...resolved, ...gate }),
    ).toThrow(/independence_declared/)
  })
  it("preserves the version refusal and recovery advice for missing and empty policy versions", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-version-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const execute = createLocalDockerCommandPort({ resolveCredential: async () => ({}) })
    for (const policy of [{}, { schema: "" }, { schema: null }]) {
      const spec = { ...input, measurement_policy: policy }
      expect(() => create(spec, resolved)).toThrow(
        expect.objectContaining({ code: "VERSION_NOT_READ" }),
      )
      await writeFile(join(root, "plan.json"), JSON.stringify(spec), { mode: 0o600 })
      const outcome = await execute({
        schema: "goppi.command_request.v1",
        command: "config",
        args: [backend === "native" ? "plan" : "docker-plan", "seal", "--spec", "plan.json"],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: root,
          env: {},
          node_version: process.versions.node,
          platform: process.platform,
        },
      })
      expect(outcome).toMatchObject({
        status: "refused",
        exit_code: 3,
        data: {
          failure_code: "VERSION_NOT_READ",
          remediation: expect.stringContaining("Use a document version"),
        },
      })
    }
  })
  it("locks default values, derives the screen and admits a v3 comparison without a gate lock", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-v3-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const plan = create({ ...input, gate_policy: questions(["target_improvement"]) }, resolved)
    expect(plan.measurement_policy).toEqual({
      ...improvement,
      error_per_direction: "0.05",
      missing_outcomes: "count_against_candidate",
      minimum_pairs: 1,
    })
    expect(MeasurementPolicyV3Schema.safeParse(improvement).success).toBe(false)
    expect(MeasurementPolicySchema.parse(plan.measurement_policy)).toEqual(plan.measurement_policy)
    expect(sealedComparisonLock(plan)).toMatchObject({
      screen_requires: ["target_improvement"],
      planned_exchange_rows: 22,
    })
    await store(root, plan)
    expect(await load(root, plan.content_digest)).toEqual(plan)
    for (const action of ["start", "continue", "validate"] as const)
      await expect(checkExecutionPolicy(root, plan, {}, action)).resolves.toBeUndefined()
    expect(
      (await readdir(join(root, ".goppi", backend + "-plans"))).some((name) =>
        name.endsWith(".gate.json"),
      ),
    ).toBe(false)
  })
  it("offers a human-gated v3 resume without claiming a v2 gate lock", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "v3-resume-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const plan = create({ ...input, gate_policy: questions([]) }, resolved)
    await store(root, plan)
    const key = await loadLocalIntegrityKey(root, { create: true })
    const id = RESOLVED_REFERENCES.proposalDigest
    const reservation = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      backend: backend === "native" ? "native" : "docker",
      alias: "reserved",
      plan_digest: plan.content_digest,
      run_id: id,
      execution_identity_digest: id,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: id,
      candidate_snapshot_digest: id,
      result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
    })
    await reserveLocalRun(root, reservation, key, null)
    const query = await executeReadQuery(root, { action: "get_run", run_alias: reservation.alias })
    expect(query.data).toMatchObject({ storage_state: "reserved", requires_user_decision: true })
    const human = renderApplicationCommand(query)
    expect(human).toContain("goppi cycle")
    expect(human).not.toContain("--for-self-improvement-gate")
    await withServer(root, true, async (call) => {
      const read = await call("goppi_get_run", { run_alias: reservation.alias })
      const actions = JSON.stringify(read.structuredContent?.next_actions)
      expect(actions).toContain("goppi_evaluate_plan")
      expect(actions).not.toMatch(/for_self_improvement_gate|for-self-improvement-gate/)
    })
  })
  it("never resumes or offers a cycle for a 0728d1bc reservation, even if a lock record now exists", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "old-v2-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const plan = create(author, { ...resolved, ...gate })
    await store(root, plan, gate)
    const key = await loadLocalIntegrityKey(root, { create: true })
    const id = RESOLVED_REFERENCES.proposalDigest
    const reserved = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      backend: backend === "native" ? "native" : "docker",
      alias: "old-run",
      plan_digest: plan.content_digest,
      run_id: id,
      execution_identity_digest: id,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: id,
      candidate_snapshot_digest: id,
      result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
    })
    await reserveLocalRun(root, reserved, key, null)
    const resolveCredential = vi.fn()
    const advice = "Finish it with the version that started it, or start a new test"
    for (const lock of ["present", "missing"]) {
      if (lock === "missing")
        await rm(join(root, ".goppi", backend + "-plans", digest + ".gate.json"))
      await expect(
        runLocalCycle({
          ...gate,
          projectRoot: root,
          plan,
          runAlias: reserved.alias,
          resolveCredential,
        }),
      ).rejects.toMatchObject({
        code: "VERSION_ONLY_FOR_THE_GATE",
        remediation: expect.stringContaining(advice),
      })
      for (const action of ["get_run", "diagnose_run"] as const) {
        const query = await executeReadQuery(root, { action, run_alias: reserved.alias })
        expect(renderApplicationCommand(query)).toContain(advice)
        expect(renderApplicationCommand(query)).not.toContain("goppi cycle")
      }
      const state = await executeReadQuery(root, {
        action: "get_execution_state",
        run_alias: reserved.alias,
      })
      expect(state.data).toMatchObject({ resume_possible: "no" })
      await withServer(root, true, async (call) => {
        const result = await call("goppi_get_run", { run_alias: reserved.alias })
        expect(result.structuredContent).toMatchObject({ summary: expect.stringContaining(advice) })
        expect(JSON.stringify(result.structuredContent)).not.toMatch(
          /"action":"evaluate"|goppi cycle/,
        )
      })
    }
    expect(resolveCredential).not.toHaveBeenCalled()
  })
  it("validates the stored comparison before checking resources by alias and digest", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "stored-v3-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const valid = create(
      { ...input, measurement_policy: nonRegression },
      { ...resolved, stageCases: cases(4992) },
    )
    await store(root, valid)
    expect(Buffer.byteLength(canonicalJson(valid))).toBeGreaterThan(65536)
    const native = backend === "native"
    const { content_digest: _digest, arm_schedule, ...rest } = valid
    await withServer(root, true, async (call) => {
      for (const [n, code] of [
        [4992, "plan_evalset_invalid"],
        [4993, "EXCHANGE_ROW_LIMIT_EXCEEDED"],
        [3, "DECLINE_NOT_REACHABLE"],
        [6, "CASE_IN_TWO_STAGES"],
      ] as const) {
        const body = {
          ...rest,
          arm_schedule: createArmSchedule({
            seed: arm_schedule.seed,
            repeats: 1,
            stageCases:
              code === "CASE_IN_TWO_STAGES"
                ? { ...cases(n), held_out: [STAGE_CASES.held_in[0], ...cases(n).held_out.slice(1)] }
                : cases(n),
          }),
        }
        const content_digest = calculateLengthPrefixedSha256([
          native ? "goppi:local-native-cycle-plan:v2" : "goppi:local-docker-cycle-plan:v5",
          canonicalJson(body),
        ])
        if (n === 4992) expect(content_digest).toBe(valid.content_digest)
        else
          await writeImmutableProjectJson(
            root,
            `.goppi/${backend}-plans/${content_digest.slice(7)}.json`,
            { ...body, content_digest },
          )
        const alias = "stored-" + n
        await storeLocalReference(
          root,
          "plan",
          alias,
          content_digest,
          native ? { backend: "native" } : {},
        )
        for (const plan of [alias, content_digest]) {
          const validation = await call("goppi_validate_plan", { plan })
          if (n === 4992)
            expect(validation.structuredContent).toMatchObject({
              verdict: { value: "invalid", reason_codes: [code] },
            })
          else
            expect(validation.structuredContent).toMatchObject({
              status: "refused",
              error: { code },
            })
        }
      }
    })
  })
  it("locks a drop rate only with data completeness in the improvement screen", () => {
    const measurement_policy = { ...improvement, maximum_case_drop_rate: "0.1" }
    const plan = create(
      {
        ...input,
        measurement_policy,
        gate_policy: questions(["target_improvement", "data_completeness"]),
      },
      resolved,
    )
    expect(sealedComparisonLock(plan)?.screen_requires).toEqual([
      "data_completeness",
      "target_improvement",
    ])
    expect(() => create({ ...input, measurement_policy }, resolved)).toThrow(
      expect.objectContaining({ code: "RECORD_FORM_INVALID" }),
    )
  })
  it.each([
    [{ ...improvement, question: "other" }, questions(), "QUESTION_REQUIRED"],
    [{ ...improvement, one_means: "bad_event" }, questions(), "COMPARISON_NEEDS_PASS_OUTCOMES"],
    [{ ...nonRegression, margin: "0.3" }, questions(), "MARGIN_TOO_LARGE"],
    [{ ...improvement, error_per_direction: null }, questions(), "RECORD_FORM_INVALID"],
    [{ ...improvement, improvement_threshold: "0.050" }, questions(), "DECIMAL_TEXT"],
    [nonRegression, questions(), "DECLINE_NOT_REACHABLE"],
    [nonRegression, questions(["target_improvement"]), "SCREEN_CLAIM_NOT_ALLOWED"],
    [improvement, questions(["target_improvement", "target_improvement"]), "RECORD_FORM_INVALID"],
    [improvement, questions(["data_completeness"]), "CASE_DROP_RATE_INVALID"],
    [improvement, questions([], ["target_improvement"]), "REQUIRED_CLAIM_NOT_ALLOWED"],
    [improvement, questions(["confirmation_readiness"]), "REQUIRED_CLAIM_NOT_ALLOWED"],
    [improvement, questions([" target_improvement "]), "REQUIRED_CLAIM_NOT_ALLOWED"],
    [{ ...improvement, screen_requires: [] }, questions(), "RECORD_FORM_INVALID"],
  ] as const)("refuses %j under %j with %s", (measurement_policy, gate_policy, code) => {
    expect(() => create({ ...input, measurement_policy, gate_policy }, resolved)).toThrow(
      expect.objectContaining({ code }),
    )
  })
  it("uses groups above 200 cases, counts same_batch, and allows exactly 10,000 exchange rows", () => {
    const plan = create(
      { ...input, measurement_policy: nonRegression },
      { ...resolved, stageCases: cases(201) },
    )
    expect(sealedComparisonLock(plan)).toMatchObject({ notices: [], planned_exchange_rows: 418 })
    expect(
      sealedComparisonLock(
        create({ ...input, repeats: 100 }, { ...resolved, stageCases: cases(42) }),
      ),
    ).toMatchObject({ planned_exchange_rows: 10000 })
    expect(() =>
      create({ ...input, repeats: 100 }, { ...resolved, stageCases: cases(43) }),
    ).toThrow(expect.objectContaining({ code: "EXCHANGE_ROW_LIMIT_EXCEEDED" }))
    expect(
      sealedComparisonLock(
        create(
          { ...input, measurement_policy: nonRegression },
          { ...resolved, stageCases: cases(5) },
        ),
      ),
    ).toMatchObject({ notices: ["not_worse_not_reachable"] })
  })
  it("names the stage and the numbers of cases that a comparison needs", () => {
    const limitations = (policy: object, held_out: number, repeats = 1) =>
      comparisonCaseLimitations(
        create(
          { ...input, repeats, independence_declared: true, measurement_policy: policy as never },
          { ...resolved, stageCases: cases(held_out) },
        ),
      )
    const margin = (value: string) => ({ ...nonRegression, margin: value })
    const minimum =
      "This is a minimum, not a recommended number. More repeats do not replace cases."
    const improve =
      "This plan has 4 held_in cases. This number cannot give better, even if every case improves."
    const same = (held_out: number) =>
      `This plan has ${held_out} held_out cases. If no case changes, this number cannot give not_worse.`
    const noNumber = (stage: string) =>
      `With the repeats and the other cases of this plan, no number of ${stage} cases within the exchange row limit is enough.`

    for (const repeats of [1, 3])
      expect(limitations(improvement, 3, repeats)).toEqual([
        `${improve} That needs at least 5 held_in cases. ${minimum}`,
      ])
    expect(limitations(margin("0.2"), 14)).toEqual([
      `${same(14)} With no change, not_worse needs at least 15 held_out cases. ${minimum}`,
    ])
    expect(limitations(margin("0.016"), 201)).toEqual([
      `${same(201)} With no change, not_worse needs 196 to 200 held_out cases, or 230 or more. ${minimum}`,
    ])
    expect(limitations(margin("0"), 201)).toEqual([
      `${same(201)} The margin is 0, so more cases do not change this. Only improved cases can give not_worse.`,
    ])
    expect(limitations({ ...improvement, improvement_threshold: "0.999" }, 3)).toEqual([
      `${improve} ${noNumber("held_in")}`,
    ])

    // With 100 repeats, the limit is 50 cases in all: 42 for held_out if the other stages have 4 each.
    expect(limitations(margin("0.075"), 41, 100)).toEqual([
      `${same(41)} With no change, not_worse needs at least 42 held_out cases. ${minimum}`,
    ])
    expect(limitations(margin("0.075"), 42, 100)).toEqual([])
    expect(limitations(margin("0.07"), 41, 100)).toEqual([`${same(41)} ${noNumber("held_out")}`])
    // One more held_in case is one more same_batch case too.
    expect(limitations(improvement, 40, 100)).toEqual([
      `${improve} That needs at least 5 held_in cases. ${minimum}`,
    ])
    expect(limitations(improvement, 41, 100)).toEqual([`${improve} ${noNumber("held_in")}`])

    const single = comparisonCaseLimitations(
      create(
        {
          ...input,
          independence_declared: true,
          measurement_policy: { ...improvement, improvement_threshold: "0.97", minimum_pairs: 200 },
        },
        { ...resolved, stageCases: { ...cases(3), same_batch: ["one"], held_in: ["one"] } },
      ),
    )
    expect(single).toEqual([
      `This plan has 1 held_in case. This number cannot give better, even if every case improves. That needs 200 held_in cases, or 245 or more. ${minimum}`,
    ])
    expect(limitations(margin("0.2"), 15)).toEqual([])
    expect(limitations(margin("0.016"), 230)).toEqual([])
  })
  it("requires both v2 statements, preserves bytes, and refuses missing or substituted records before execution", async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "goppi-gate-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const denied = { code: "VERSION_ONLY_FOR_THE_GATE" }
    expect(() => create(author, resolved)).toThrow(expect.objectContaining(denied))
    const plan = create(author, { ...resolved, ...gate })
    expect(plan.content_digest).toBe("sha256:" + digest)
    await expect(store(root, plan)).rejects.toMatchObject(denied)
    await store(root, plan, gate)
    const base = join(root, ".goppi", backend + "-plans", digest)
    await expectRefusedByMcp(root, plan.content_digest, denied.code, false)
    await expect(
      checkExecutionPolicy(root, plan, {}, "validate", { budget: { remainingBytes: 0 } }),
    ).rejects.toBeInstanceOf(ProjectReadBudgetExceededError)
    const bytes = await readFile(base + ".json")
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(hash)
    const sidecar = base + ".gate.json"
    expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({
      plan_digest: plan.content_digest,
      stated_for_the_gate: true,
    })
    await store(root, plan, gate)
    for (const action of ["start", "continue"] as const) {
      await expect(checkExecutionPolicy(root, plan, {}, action)).rejects.toMatchObject(denied)
      await expect(checkExecutionPolicy(root, plan, gate, action)).resolves.toBeUndefined()
    }
    await writeFile(sidecar, (await readFile(sidecar, "utf8")).replace(digest, "0".repeat(64)))
    await expect(checkExecutionPolicy(root, plan, gate, "continue")).rejects.toMatchObject(denied)
    await expect(store(root, plan, gate)).rejects.toMatchObject(denied)
    await rm(sidecar)
    const request = { ...gate, projectRoot: root, runAlias: "no-lock" }
    await expect(
      plan.schema === "goppi.local_native_cycle_plan.v2"
        ? prepareLocalNativeCycle({ ...request, plan })
        : prepareLocalDockerCycle({ ...request, plan }),
    ).rejects.toMatchObject(denied)
    await expect(store(root, plan, gate)).rejects.toMatchObject({
      ...denied,
      remediation: expect.stringContaining("new plan ID"),
    })
    await expect(readFile(sidecar)).rejects.toMatchObject({ code: "ENOENT" })
    await expectRefusedByMcp(root, plan.content_digest, denied.code, true)
    expect(await load(root, plan.content_digest)).toEqual(plan)
    const resolveCredential = vi.fn()
    await expect(
      runLocalCycle({ ...gate, projectRoot: root, plan, runAlias: "old", resolveCredential }),
    ).rejects.toMatchObject({
      ...denied,
      remediation: expect.stringContaining(
        "Finish it with the version that started it, or start a new test",
      ),
    })
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(await readFile(base + ".json")).toEqual(bytes)
  })
})
