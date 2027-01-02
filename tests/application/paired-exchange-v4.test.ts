import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  comparisonStageDecision,
  verifyReusableStageArtifact,
} from "../../src/application/cycle/boundaries.js"
import { advanceCycle, initialCycleState } from "../../src/application/cycle/state-machine.js"
import {
  createArmSchedule,
  pairedSessionOrder,
} from "../../src/application/live-execution/arm-schedule.js"
import * as projection from "../../src/application/live-execution/paired-run-projection.js"
import * as trajectory from "../../src/application/live-execution/paired-trajectory-source.js"
import {
  calculatePairedManifestDigest,
  PAIRED_PLANNED_STAGES,
  pairedExchangeSchemaBytesV4,
  pairedOuterManifest,
} from "../../src/application/paired-run-exchange.js"
import { mixedOrderKept, projectPairedRunV4 } from "../../src/application/paired-run-export.js"
import {
  exportPairedRun,
  verifyPairedRunExchange,
} from "../../src/application/paired-run-handoff.js"
import {
  prepareTrajectoryExchangeV2,
  trajectoryManifestDigest,
} from "../../src/application/paired-trajectory-exchange.js"
import {
  calculatePairedTrajectoryRosterDigest,
  PairedTrajectoryResolvedUnitSchema,
} from "../../src/binding/paired-trajectory.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { eosaCheckArguments } from "../../src/contracts/eosa-result-check.js"
import { calculateMeasurementPolicyDigest } from "../../src/measurement/policy.js"
import { calculateRepeatRunId } from "../../src/measurement/repeat-evidence.js"
import { PACKAGE_VERSION } from "../../src/package-info.js"

const digest = (id: string) => "sha256:" + createHash("sha256").update(id).digest("hex")
const build = {
  package_name: "goppi",
  package_version: PACKAGE_VERSION,
  build_digest: null,
  build_digest_unavailable_reason: "source_checkout",
} as const
const runId = digest("run")
const verifier = { verifier_id: "synthetic-verifier-v1", verifier_digest: digest("verifier") }
const cases = (prefix: string) => Array.from({ length: 30 }, (_, i) => prefix + i)
const profiles = ["tie", "better", "worse", "blank", "reverse", "equal", "closed"] as const
type Profile = (typeof profiles)[number]

// Supply synthetic facts at the two authenticated read boundaries,
// then use the production exporter, both manifest writers and the portable reader.
type FixtureOptions = {
  id?: string
  stop?: {
    stage: "same_batch" | "held_in" | "held_out"
    reason: "partial" | "budget" | "hard_failure"
  }
}
function synthetic(profile: Profile, options: FixtureOptions = {}) {
  const stop =
    options.stop ??
    (profile === "closed" ? ({ stage: "held_out", reason: "budget" } as const) : undefined)
  const stageCases = {
    same_batch: cases("a"),
    held_in: cases("a"),
    held_out: [options.id ?? "b0", ...cases("b").slice(1)],
  }
  const assignments = [...stageCases.held_in, ...stageCases.held_out].map((case_id) => ({
    case_id,
    split: case_id.startsWith("a") ? "explore" : "confirm",
  }))

  const repeats = profile === "blank" ? 2 : 1
  const arm_schedule = createArmSchedule({ seed: digest("order"), repeats, stageCases })
  const improvement = profile === "better" || profile === "closed"
  const plan = {
    schema: "goppi.local_native_cycle_plan.v2",
    content_digest: digest("plan"),
    proposal: digest("proposal"),
    repeats,
    arm_schedule,
    runner: {
      profile: "deterministic_node_conformance",
      profile_identity_digest: digest("runner"),
      executable: { content_digest: digest("executable") },
    },
    verifier: {
      profile_identity_digest: digest("grader"),
      executable: { content_digest: digest("verify") },
      protocol: "json_stdio_v2",
    },
    measurement_policy: {
      schema: "goppi.measurement_policy.v3",
      one_means: "pass",
      error_per_direction: "0.05",
      improvement_threshold: "0.05",
      missing_outcomes: "count_against_candidate",
      ...(improvement
        ? { question: "improvement", minimum_pairs: 1 }
        : { question: "non_regression", margin: "0.2" }),
    },
    gate_policy: {
      content_digest: digest("gate"),
      required_claims: {
        same_batch: [],
        held_in: improvement ? [{ claim_id: "target_improvement", effect: "validity" }] : [],
        held_out: [],
      },
    },
    independence_declared: true,
  }
  const observations = arm_schedule.stages
    .flatMap(({ stage, case_ids, repeats }) =>
      pairedSessionOrder(case_ids, repeats[0]?.first_arms ?? []).map(({ caseId, arm }) => ({
        stage,
        case_id: caseId,
        variant: arm,
        operation: "runner",
        repeat_index: 0,
        ...(profile === "blank" && caseId === "b1" && arm === "candidate"
          ? { image_delivery: { images: 1, not_sent: 1, resized: 0 } }
          : {}),
      })),
    )
    .map((item, i) => ({
      ...item,
      receipt: {
        observed_started_at: new Date(
          (profile === "reverse" ? -i : profile === "equal" ? 0 : i) * 1000,
        ).toISOString(),
      },
    }))
  const units: ReturnType<typeof PairedTrajectoryResolvedUnitSchema.parse>[] = []
  const stages = []
  for (const stage of PAIRED_PLANNED_STAGES) {
    const ids = stageCases[stage]
    const stageInputDigest = digest(stage)
    const common = {
      stage,
      run_id: runId,
      stage_input_digest: stageInputDigest,
      content_digest: digest(stage + "artifact"),
    }
    const localAttestation = {
      schema: "goppi.stored_artifact_attestation.v2",
      producer_build: build,
    }
    if (stage === "held_out" && profile === "worse") break
    if (stage === stop?.stage) {
      stages.push({
        executionStatus: "closed",
        localAttestation,
        artifact: {
          ...common,
          status: "closed",
          classification: stop.reason === "partial" ? "indeterminate" : "rejected",
          stop_receipt: { content_digest: digest("stop"), reason: stop.reason },
          reason_codes: [
            { partial: "partial_stage", budget: "budget_stop", hard_failure: "hard_failure" }[
              stop.reason
            ],
          ],
        },
      })
      break
    }
    const artifact = {
      ...common,
      status: "evaluated",
      execution_attestation: { content_digest: digest(stage + "execution") },
      measurement_reference: { receipt_digest: digest(stage + "receipt") },
      decision: {
        content_digest: digest(stage + "decision"),
        classification:
          stage === "held_out" || (profile === "worse" && stage === "held_in")
            ? "indeterminate"
            : "screened",
      },
      evidence: { hard_failures: [] },
    }
    const facts = {
      stage,
      stageRunId: runId,
      stageInputDigest,
      plannedCaseIds: ids,
      repeats: Array.from({ length: repeats }, (_, repeatIndex) => {
        const repeatRunId =
          repeats === 1
            ? runId
            : calculateRepeatRunId({ runId, stage, stageInputDigest, repeatIndex })
        const bundle = (arm: "baseline" | "candidate") => {
          const content_digest = digest(stage + repeatIndex + arm)
          const trace_digest = digest(content_digest)
          const unit = {
            cycle_run_id: runId,
            stage_run_id: runId,
            stage,
            stage_input_digest: stageInputDigest,
            repeat_index: repeatIndex,
            repeat_run_id: repeatRunId,
            arm,
          }
          const { stage_input_digest: _input, ...key } = unit
          units.push(
            PairedTrajectoryResolvedUnitSchema.parse({
              schema: "goppi.paired_trajectory_resolved_unit.v1",
              unit,
              context: null,
              capture_profile: null,
              bundle_digest: content_digest,
              source_availability: "unsupported",
              unavailable_reason: "profile_not_supported",
              capture_completeness: "incomplete",
              roster_count: ids.length,
              roster_digest: calculatePairedTrajectoryRosterDigest(ids),
              cases: ids.map((case_id) => ({
                row_key: { ...key, case_id, split: stage === "held_out" ? "confirm" : "explore" },
                evidence_digest: content_digest,
                trace_digest,
                verifier,
                verifier_observation: null,
                spans: [],
              })),
            }),
          )
          return {
            content_digest,
            trace_digest,
            assignment_digest: digest("assignment"),
            evalset_digest: digest("evalset"),
            split_policy_digest: digest("split"),
            outcomes: ids.map((case_id, i) => {
              const special =
                profile === "blank" &&
                stage === "held_out" &&
                repeatIndex === 0 &&
                arm === "candidate"
              const reason = special
                ? ["agent_build", undefined, "abstained", "agent_answer"][i]
                : undefined
              const value =
                !(special && i === 1) &&
                !(improvement && arm === "baseline" && i < 12) &&
                !(profile === "worse" && arm === "candidate")
              return {
                case_id,
                config_hash: digest("config"),
                verifier,
                outcome: reason
                  ? {
                      kind: "unknown",
                      reason,
                      ...(reason === "agent_answer" ? { detail: "answer_malformed" } : {}),
                    }
                  : { kind: "binary", value },
              }
            }),
          }
        }
        return {
          repeatIndex,
          repeatRunId,
          proof: repeats === 1 ? "v1_primary_only" : "v2_attested_repeat",
          baseline: bundle("baseline"),
          candidate: bundle("candidate"),
        }
      }),
    }
    stages.push({ executionStatus: "evaluated", localAttestation, artifact, facts })
  }
  const source = {
    plan,
    stages,
    approved: {
      receipt: {},
      evalset: {
        classification: "synthetic_fixture",
        content_digest: digest("evalset"),
        cases: assignments.map(({ case_id }) => ({ case_id, verifier })),
      },
      partition: {
        assignments,
        assignment_digest: digest("assignment"),
        split_policy_digest: digest("split"),
      },
    },
    config: { content_digest: digest("config") },
    result: {
      observations,
      cycle: { run_id: runId, status: "stopped" },
      authentication_tag: digest("tag"),
      reservation: {
        execution_identity_digest: digest("execution"),
        baseline_snapshot_digest: digest("base"),
        candidate_snapshot_digest: digest("candidate"),
      },
    },
  }
  return { source: source as unknown as projection.PairedRunSource, units }
}

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function produce(profile: Profile, options: FixtureOptions = {}) {
  const { source, units } = synthetic(profile, options)
  vi.spyOn(projection, "loadAuthenticatedNativePairedRun").mockImplementation(
    async () => source as projection.AuthenticatedNativePairedRun,
  )
  vi.spyOn(trajectory, "loadPairedTrajectoryForRun").mockResolvedValue(units)
  const root = await mkdtemp(join(tmpdir(), "goppi-result-"))
  roots.push(root)
  const projectRoot = await mkdtemp(join(tmpdir(), "goppi-source-"))
  roots.push(projectRoot)
  const outputRoot = join(root, "exchange")
  const writes: string[] = []
  const result = await exportPairedRun(
    {
      alias: "sample",
      projectRoot,
      outputRoot,
      assignmentSaltOutput: join(root, "salt"),
      exchangeFormat: "v4",
    },
    {
      beforeWrite: (name) => {
        writes.push(name)
      },
    },
  )
  expect(writes.at(-1)).toBe("manifest.json")
  const read = async (path: string) => JSON.parse(await readFile(join(outputRoot, path), "utf8"))
  const manifest = await read("manifest.json")
  expect(manifest.files).toHaveLength(8)
  expect(result.manifest_digest).toBe(
    digest(await readFile(join(outputRoot, "manifest.json"), "utf8")),
  )
  expect(await verifyPairedRunExchange({ inputRoot: outputRoot })).toMatchObject({
    format: "v4",
    manifest_digest: result.manifest_digest,
  })
  return {
    outputRoot,
    execution: await read("paired/execution.json"),
    recorded: await read("paired/result.json"),
    manifest,
  }
}

// Rebind both child manifests and all eight file hashes so a stale hash cannot mask a contradiction.
async function rebind(root: string) {
  const read = async (path: string) => JSON.parse(await readFile(join(root, path), "utf8"))
  const write = async (path: string, value: unknown) =>
    writeFile(join(root, path), canonicalJson(value) + "\n")
  async function refresh(
    prefix: string,
    manifest: { files: { path: string; sha256: string; bytes: number }[] },
  ) {
    for (const item of manifest.files) {
      const text = await readFile(join(root, prefix, item.path), "utf8")
      item.sha256 = digest(text)
      item.bytes = Buffer.byteLength(text)
    }
  }
  const { content_digest: _old, ...paired } = await read("paired/manifest.json")
  await refresh("paired", paired)
  const paired_manifest_digest = calculatePairedManifestDigest(paired)
  await write("paired/manifest.json", { ...paired, content_digest: paired_manifest_digest })
  const links = {
    paired_manifest_digest,
    paired_manifest_sha256: digest(await readFile(join(root, "paired/manifest.json"), "utf8")),
  }
  await write("trajectory/trajectory.json", {
    ...(await read("trajectory/trajectory.json")),
    ...links,
  })
  const { content_digest: _before, ...trajectory } = await read("trajectory/manifest.json")
  Object.assign(trajectory, links)
  await refresh("trajectory", trajectory)
  await write("trajectory/manifest.json", {
    ...trajectory,
    content_digest: trajectoryManifestDigest(trajectory),
  })
  const outer = await read("manifest.json")
  await refresh("", outer)
  await write("manifest.json", outer)
}

describe("sealed paired result", () => {
  it.each(["b".repeat(4096), "한".repeat(1365) + "b"])(
    "limits each serialized row and trajectory string by UTF-8 bytes %#",
    async (id) => {
      expect(Buffer.byteLength(id)).toBe(4096)
      const { outputRoot } = await produce("tie", { id })
      const oversized = id + "x"
      const { source, units } = synthetic("tie", { id: oversized })
      expect(() => projectPairedRunV4(source, Buffer.alloc(32), build)).toThrow(
        "PAIRED_TEXT_LIMIT_EXCEEDED",
      )
      const paired = projectPairedRunV4(synthetic("tie", { id }).source, Buffer.alloc(32), build)
      expect(() =>
        prepareTrajectoryExchangeV2(paired, units, paired.plainAssignmentDigest),
      ).toThrow("PAIRED_TEXT_LIMIT_EXCEEDED")
      for (const path of ["trajectory/trajectory.json", "paired/rows.jsonl"]) {
        const file = join(outputRoot, path)
        const text = await readFile(file, "utf8")
        await writeFile(file, text.replaceAll(id, oversized))
        await rebind(outputRoot)
        await expect(verifyPairedRunExchange({ inputRoot: outputRoot })).rejects.toMatchObject({
          code: "PAIRED_VERIFY_LIMIT_EXCEEDED",
        })
        await writeFile(file, text)
        await rebind(outputRoot)
        await expect(verifyPairedRunExchange({ inputRoot: outputRoot })).resolves.toMatchObject({
          format: "v4",
        })
      }
    },
  )
  it.each(["same_batch", "held_in"] as const)(
    "requires unknown order when %s stops before any comparison",
    async (stage) => {
      const { outputRoot, execution, recorded } = await produce("tie", {
        stop: { stage, reason: "budget" },
      })
      expect(execution.comparison.mixed_order_kept).toBeNull()
      for (const mark of [false, true]) {
        execution.comparison.mixed_order_kept = mark
        await writeFile(join(outputRoot, "paired/execution.json"), canonicalJson(execution) + "\n")
        if (mark)
          await writeFile(
            join(outputRoot, "paired/result.json"),
            canonicalJson({ ...recorded, notices: [] }) + "\n",
          )
        await rebind(outputRoot)
        await expect(verifyPairedRunExchange({ inputRoot: outputRoot })).rejects.toMatchObject({
          code: "PAIRED_VERIFY_EXCHANGE_INVALID",
        })
      }
    },
  )
  it.each([
    ["partial", "partial_stage"],
    ["budget", "budget_stop"],
    ["hard_failure", "hard_failure"],
  ] as const)("checks each closed %s reason even after rehashing", async (reason, code) => {
    const { outputRoot, execution } = await produce("tie", { stop: { stage: "held_in", reason } })
    expect(execution.stages[1]).toMatchObject({ stop_reason: reason, reason_code: code })
    for (const other of ["partial_stage", "budget_stop", "hard_failure"]) {
      if (other === code) continue
      execution.stages[1].reason_code = other
      await writeFile(join(outputRoot, "paired/execution.json"), canonicalJson(execution) + "\n")
      await rebind(outputRoot)
      await expect(verifyPairedRunExchange({ inputRoot: outputRoot })).rejects.toMatchObject({
        code: "PAIRED_VERIFY_EXCHANGE_INVALID",
      })
    }
  })

  it.each(profiles)("publishes and recomputes %s", async (profile) => {
    const { execution, recorded } = await produce(profile)
    expect(execution.source).not.toHaveProperty("cycle_status")
    expect(execution.source).not.toHaveProperty("analysis_plan")
    expect(execution.comparison.mixed_order_kept).toBe(
      profile === "reverse" ? false : profile === "equal" ? null : true,
    )
    expect(recorded.producer).toEqual({ name: "goppi", version: PACKAGE_VERSION })
    if (profile === "tie") expect(recorded.result).toBe("not_worse")
    if (profile === "better") expect(recorded.result).toBe("better")
    if (profile === "closed") expect(recorded.result).toBe("not_available")
    if (profile === "worse") {
      expect(recorded.result).toBe("worse")
      expect(execution.stages[2]).toMatchObject({
        execution_status: "not_run",
        not_run_reason: "earlier_stage_not_passed",
      })
    }
    if (profile === "blank")
      expect(recorded.counts).toMatchObject({
        other_repeat_outcomes: 60,
        slots: {
          candidate: {
            stopped: { agent_build: 1, agent_answer: 1 },
            blanks: { unplanned_image: 1, abstained: 1 },
          },
        },
      })
  })
  it.each(["better", "worse"] as const)(
    "recalculates the %s screen before continuing or reusing a stage",
    (profile) => {
      const { source } = synthetic(profile)
      const stage = source.stages[1]
      const policy = source.plan.measurement_policy
      const gate = source.plan.gate_policy
      if (stage?.executionStatus !== "evaluated" || policy.schema !== "goppi.measurement_policy.v3")
        throw new Error()
      const primary = stage.facts.repeats[0]
      if (!primary) throw new Error()
      const comparison = {
        repeats: 1,
        independenceDeclared: true,
        primary,
        unplannedImage: () => false,
      }
      const state = initialCycleState("screened")
      const patch = { patch_id: "sample", content_digest: digest("patch") }
      const evidence = {
        ...stage.artifact.evidence,
        basis: "held_in" as const,
        patch_id: patch.patch_id,
        patch_manifest_digest: patch.content_digest,
        content_digest: digest("evidence"),
        claim_policy_digest: gate.content_digest,
        provenance: {
          ...stage.artifact.evidence.provenance,
          evalset_digest: digest("evalset"),
          split_policy_digest: digest("split"),
          assignment_digest: digest("assignment"),
          config_hash: digest("config"),
        },
        baseline: {
          ...stage.artifact.evidence.baseline,
          verifier_evidence_digest: primary.baseline.content_digest,
        },
        candidate: {
          ...stage.artifact.evidence.candidate,
          verifier_evidence_digest: primary.candidate.content_digest,
        },
      }
      const decision = comparisonStageDecision(
        policy,
        gate,
        source.approved,
        evidence,
        state.lifecycle,
        comparison,
      )
      const artifact = {
        ...stage.artifact,
        schema: "goppi.cycle_stage_artifact.v1",
        from_state: state.lifecycle,
        next_state: decision.next_state,
        evidence,
        decision,
        execution_attestation: {
          ...stage.artifact.execution_attestation,
          schema: "goppi.stage_execution_attestation.v1",
        },
        measurement_receipt: {
          schema: "goppi.measurement_receipt.v1",
          observations: { runs_per_task: 1 },
          measurement_policy_digest: calculateMeasurementPolicyDigest(policy),
        },
      } as typeof stage.artifact
      expect(advanceCycle(state, artifact).kind).toBe(
        profile === "better" ? "continue" : "terminal",
      )
      const request = { patch } as Parameters<typeof verifyReusableStageArtifact>[0]
      const expected = {
        runId,
        stage: "held_in" as const,
        stageInputDigest: digest("held_in"),
        state,
        projectConfigDigest: digest("config"),
        measurementPolicy: policy,
        comparison,
      }
      verifyReusableStageArtifact(request, source.approved, gate, artifact, expected)
      expect(() =>
        verifyReusableStageArtifact(
          request,
          source.approved,
          gate,
          {
            ...artifact,
            decision: {
              ...decision,
              classification: profile === "better" ? "indeterminate" : "screened",
            },
          },
          expected,
        ),
      ).toThrow()
      expect(() =>
        comparisonStageDecision(policy, gate, source.approved, evidence, state.lifecycle),
      ).toThrow()
    },
  )
  it("refuses missing, duplicate and substituted originals before publishing", () => {
    for (const change of ["absent", "duplicate", "assignment", "repeat", "mark"]) {
      const { source } = synthetic("tie")
      const stage = source.stages[1]
      if (stage?.executionStatus !== "evaluated") throw new Error()
      const arm = stage.facts.repeats[0]?.candidate
      if (!arm) throw new Error()
      if (change === "absent") Object.assign(arm, { outcomes: arm.outcomes.slice(1) })
      if (change === "duplicate")
        Object.assign(arm, { outcomes: [...arm.outcomes, arm.outcomes[0]] })
      if (change === "assignment") Object.assign(arm, { assignment_digest: digest("substitute") })
      if (change === "repeat") Object.assign(source.plan, { repeats: 2 })
      if (change === "mark")
        Object.assign(stage.artifact.decision, { classification: "indeterminate" })
      expect(() => projectPairedRunV4(source, Buffer.alloc(32), build)).toThrow()
    }
  })
  it("pins a single schema and sends plain hex to eosa", async () => {
    expect(digest(pairedExchangeSchemaBytesV4().toString())).toBe(
      "sha256:ad324788b915bfdf0c8b8b1e8dd2d09ed70c41ab3cd68cd4e850f2c6b13bd561",
    )
    const { source, units } = synthetic("tie")
    const paired = projectPairedRunV4(source, Buffer.alloc(32), build)
    const companion = prepareTrajectoryExchangeV2(paired, units, paired.plainAssignmentDigest)
    const outer = pairedOuterManifest(paired.bytes, companion.bytes)
    const schema = JSON.parse(
      await readFile(
        new URL(
          "../../fixtures/conformance/paired-exchange-v4/manifest.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    )
    expect(outer.format).toBe(schema.properties.schema.const)
    expect([...outer.files.keys()]).toEqual(
      schema.properties.files.prefixItems.map(
        (file: { properties: { path: { const: string } } }) => file.properties.path.const,
      ),
    )
    expect(eosaCheckArguments("/exchange", outer.manifestSha256)[4]).toMatch(/^[0-9a-f]{64}$/u)
    for (const hash of outer.files.values()) expect(hash).toMatch(/^[0-9a-f]{64}$/u)
  })
  it("rejects a replaced result even with its new outer hash, and an absent marker", async () => {
    const { outputRoot, recorded, manifest } = await produce("tie")
    const replacement = JSON.stringify({ ...recorded, result: "better" }) + "\n"
    await writeFile(join(outputRoot, "paired/result.json"), replacement)
    Object.assign(manifest.files[3], {
      sha256: digest(replacement),
      bytes: Buffer.byteLength(replacement),
    })
    await writeFile(join(outputRoot, "manifest.json"), JSON.stringify(manifest) + "\n")
    await expect(verifyPairedRunExchange({ inputRoot: outputRoot })).rejects.toThrow()
    await rm(join(outputRoot, "manifest.json"))
    await expect(verifyPairedRunExchange({ inputRoot: outputRoot })).rejects.toThrow()
  })
  it("refuses an outer marker changed while checking the exchange", async () => {
    const { outputRoot } = await produce("better")
    await expect(
      verifyPairedRunExchange(
        { inputRoot: outputRoot },
        {
          afterRead: async (name) => {
            if (name === "manifest.json") await writeFile(join(outputRoot, name), "{}")
          },
        },
      ),
    ).rejects.toThrow()
  })
  it("keeps first session times, ignores repeat one and skips only blanks", () => {
    const { source } = synthetic("blank")
    const { rows } = projectPairedRunV4(source, Buffer.alloc(32), build)
    const order = (index: number) =>
      mixedOrderKept(
        source.plan.arm_schedule,
        rows,
        source.result.observations.filter(
          (item) => !(item.case_id === "b" + index && item.variant === "candidate"),
        ),
      )
    expect(order(1)).toBe(true)
    expect(order(0)).toBeNull()
    expect(mixedOrderKept(source.plan.arm_schedule, [], [])).toBeNull()
    const first = source.result.observations[61]
    if (!first) throw new Error()
    expect(
      mixedOrderKept(source.plan.arm_schedule, rows, [
        { ...first, repeat_index: 1, receipt: { observed_started_at: null } },
        ...source.result.observations,
        { ...first, receipt: { observed_started_at: null } },
      ]),
    ).toBe(true)
  })
})
