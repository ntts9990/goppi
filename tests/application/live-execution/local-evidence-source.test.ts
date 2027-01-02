import { createHash } from "node:crypto"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { sealCycleResult } from "../../../src/application/cycle/result.js"
import { createClosedStageArtifact } from "../../../src/application/cycle/stage-artifacts.js"
import { runLocalDockerCycle } from "../../../src/application/live-execution/cycle.js"
import { FIXED_PROGRAM_VERSION } from "../../../src/application/live-execution/fixed-program-version.js"
import { CANDIDATE_CODE_START_MARKER } from "../../../src/application/live-execution/fixed-programs.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import {
  createLocalRunInventoryPresenceMarker,
  deriveLocalRunInventoryPresencePaths,
} from "../../../src/application/live-execution/inventory-presence.js"
import { inspectLocalEvidenceSources } from "../../../src/application/live-execution/local-evidence-source.js"
import {
  loadLocalObservations,
  loadRequiredLocalObservations,
  recordLocalObservation,
} from "../../../src/application/live-execution/observation-store.js"
import { loadAuthenticatedNativePairedRun } from "../../../src/application/live-execution/paired-run-projection.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import {
  ProducerFailurePayloadSchema,
  ProducerFailurePayloadV3Schema,
  sealProducerFailure,
  sealProducerFailureV3,
} from "../../../src/application/live-execution/producer-failure-checkpoint.js"
import {
  ProducerOutputPayloadSchema,
  sealProducerOutput,
} from "../../../src/application/live-execution/producer-output-checkpoint.js"
import {
  findCandidateCodeFailureClaimInLocalRunEvidence,
  verifyLocalRepeatedEvidenceAndFindCandidateFailureClaim,
} from "../../../src/application/live-execution/repeat-replay.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { attemptIdFor } from "../../../src/application/live-execution/stage.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../../src/evalset/local-authoring.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { developmentStageCaseIds } from "../../../src/evalset/stage-partition.js"
import { sealStageStopReceipt } from "../../../src/measurement/receipts.js"
import { readProjectFile } from "../../../src/project/artifacts.js"
import { ManualCycleResultSchema } from "../../../src/report/contracts.js"
import {
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
} from "../../../src/runtime/docker-contracts.js"
import { createCompareVerifierProgram } from "../../../src/verifier/compare-verifier-scripts.js"
import { capturedStream } from "../../runtime/captured-output.js"
import { isolatedCycleProject, isolatedScriptedExecutor } from "./isolated-cycle-fixture.js"

// Lets a fixture run under version 1's fixed programs, as a run a previous goppi finished did.
const forceVersion1 = vi.hoisted(() => ({ on: false }))
vi.mock("../../../src/application/live-execution/fixed-programs.js", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("../../../src/application/live-execution/fixed-programs.js")
    >()
  const version = (requested?: 1 | 2 | 3) => requested ?? (forceVersion1.on ? 1 : undefined)
  return {
    ...original,
    candidateOutputProgram: (requested?: 1 | 2 | 3) =>
      original.candidateOutputProgram(version(requested)),
    conformanceRunnerProgram: (url: string, requested?: 1 | 2 | 3) =>
      original.conformanceRunnerProgram(url, version(requested)),
    fixedProgramOutputBytes: (requested?: 1 | 2 | 3) =>
      original.fixedProgramOutputBytes(version(requested)),
  }
})
const scripted = vi.hoisted(() => ({ executor: undefined as LocalDockerExecutor | undefined }))
vi.mock("../../../src/runtime/docker-executor.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/runtime/docker-executor.js")>()
  return {
    ...original,
    createLocalDockerExecutor: (
      ...args: Parameters<typeof original.createLocalDockerExecutor>
    ): LocalDockerExecutor => scripted.executor ?? original.createLocalDockerExecutor(...args),
  }
})

const roots = new Set<string>()

afterEach(async () => {
  scripted.executor = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

// The limits are at least three times the slowest of six release runs on GitHub's runners.
// On a busy host these tests went past 60 s and 120 s without a defect.
describe("stored local evidence source inspection", () => {
  it.each([undefined, "candidate_output_invalid"] as const)(
    "marks legacy producer history without a scan attestation unavailable offline (%s)",
    async (failure) => {
      const fixture = await completedFixture(failure)
      await replaceProducerCheckpointsWithLegacyV1(
        fixture.root,
        fixture.result.reservation.run_id,
        fixture.key,
      )

      const stages = await inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      })
      const evaluated = stages.filter((stage) => stage.stage !== "held_out")
      expect(evaluated).not.toHaveLength(0)
      // The v1 scope keeps its closed reason enum: here incomplete means the producer checkpoint
      // has no authenticated proof that its stdout/stderr passed the credential scan.
      expect(
        evaluated.every(
          (stage) =>
            stage.source_binding === "unavailable" &&
            stage.reason_codes.includes("incomplete_scored_source"),
        ),
      ).toBe(true)
    },
    180_000,
  )

  it.each([undefined, "candidate_output_invalid"] as const)(
    "stops a reused stage with legacy producer history before dispatch (%s)",
    async (failure) => {
      const fixture = await completedFixture(failure)
      const runDirectory = join(
        fixture.root,
        ".goppi/runs",
        fixture.result.reservation.run_id.slice(7),
      )
      await rm(join(runDirectory, "local-result.json"))
      await replaceProducerCheckpointsWithLegacyV1(
        fixture.root,
        fixture.result.reservation.run_id,
        fixture.key,
      )
      const producerDirectory = join(runDirectory, "isolated-json-producer")
      const before = await Promise.all(
        (await readdir(producerDirectory)).map(
          async (name) => [name, await readFile(join(producerDirectory, name), "utf8")] as const,
        ),
      )
      const dispatched: DockerProcessRequest[] = []
      scripted.executor = {
        async execute(request) {
          dispatched.push(request)
          throw new Error("legacy reused stage dispatched")
        },
        async recover() {
          throw new Error("legacy reused stage recovered")
        },
      }
      const resolveCredential = vi.fn(async () => ({
        EXAMPLE_PROVIDER_API_KEY: "not-resolved-canary-012345",
      }))
      await expect(
        runLocalDockerCycle({
          forSelfImprovementGate: true,
          projectRoot: fixture.root,
          plan: fixture.plan,
          runAlias: "local-source-inspection",
          resolveCredential,
        }),
      ).rejects.toMatchObject({ code: "PRODUCER_CREDENTIAL_SCAN_UNATTESTED" })
      expect(dispatched).toEqual([])
      expect(resolveCredential).not.toHaveBeenCalled()
      expect(
        await Promise.all(
          before.map(
            async ([name]) =>
              [name, await readFile(join(producerDirectory, name), "utf8")] as const,
          ),
        ),
      ).toEqual(before)
    },
    180_000,
  )

  it.each([
    [undefined, "goppi.isolated_json_producer_output.v2"],
    ["candidate_output_invalid", "goppi.isolated_json_producer_failure.v3"],
  ] as const)(
    "stops a reused stage whose completed producer checkpoint disappeared (%s)",
    async (failure, schema) => {
      const fixture = await completedFixture(failure)
      const runDirectory = join(
        fixture.root,
        ".goppi/runs",
        fixture.result.reservation.run_id.slice(7),
      )
      await rm(join(runDirectory, "local-result.json"))
      const producerDirectory = join(runDirectory, "isolated-json-producer")
      let removed = false
      for (const name of await readdir(producerDirectory)) {
        const path = join(producerDirectory, name)
        const checkpoint = JSON.parse(await readFile(path, "utf8")) as { schema?: string }
        if (!removed && checkpoint.schema === schema) {
          await rm(path)
          removed = true
        }
      }
      expect(removed).toBe(true)
      const dispatched: DockerProcessRequest[] = []
      scripted.executor = {
        async execute(request) {
          dispatched.push(request)
          throw new Error("missing producer checkpoint dispatched")
        },
        async recover() {
          throw new Error("missing producer checkpoint recovered")
        },
      }
      const resolveCredential = vi.fn(async () => ({
        EXAMPLE_PROVIDER_API_KEY: "not-resolved-canary-012345",
      }))
      await expect(
        runLocalDockerCycle({
          forSelfImprovementGate: true,
          projectRoot: fixture.root,
          plan: fixture.plan,
          runAlias: "local-source-inspection",
          resolveCredential,
        }),
      ).rejects.toThrow("ISOLATED_PRODUCER_SOURCE_MISSING")
      expect(dispatched).toEqual([])
      expect(resolveCredential).not.toHaveBeenCalled()
    },
    180_000,
  )

  it("stops a reused evaluated held-out stage whose producer scan is legacy", async () => {
    const fixture = await completedFixture(undefined, true, 25, true)
    expect(
      fixture.result.cycle.stage_artifacts.some(
        (artifact) => artifact.stage === "held_out" && artifact.status === "evaluated",
      ),
    ).toBe(true)
    const runDirectory = join(
      fixture.root,
      ".goppi/runs",
      fixture.result.reservation.run_id.slice(7),
    )
    await rm(join(runDirectory, "local-result.json"))
    await replaceProducerCheckpointsWithLegacyV1(
      fixture.root,
      fixture.result.reservation.run_id,
      fixture.key,
      "held_out",
    )
    scripted.executor = {
      async execute() {
        throw new Error("legacy held-out stage dispatched")
      },
      async recover() {
        throw new Error("legacy held-out stage recovered")
      },
    }
    await expect(
      runLocalDockerCycle({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        runAlias: "local-source-inspection",
        resolveCredential: async () => {
          throw new Error("legacy held-out stage resolved credentials")
        },
      }),
    ).rejects.toMatchObject({ code: "PRODUCER_CREDENTIAL_SCAN_UNATTESTED" })
  }, 180_000)

  it("checks every planned same-batch and held-in unit from stored isolated sources", async () => {
    const fixture = await completedFixture()

    const stages = await inspectLocalEvidenceSources({
      projectRoot: fixture.root,
      reservation: fixture.result.reservation,
      plan: fixture.plan,
      cycle: fixture.result.cycle,
      key: fixture.key,
    })

    const checked = stages.filter((stage) => stage.source_binding === "checked")
    expect(checked.every((stage) => stage.coverage.status === "measured")).toBe(true)
    expect(checked.map((stage) => stage.stage)).toEqual(["same_batch", "held_in"])
    expect(checked).toEqual(
      checked.map((stage) => ({
        stage: stage.stage,
        artifact_digest: fixture.result.cycle.stage_artifacts.find(
          (artifact) => artifact.stage === stage.stage,
        )?.content_digest,
        source_binding: "checked",
        evidence_kind: "isolated_json_comparison",
        coverage: {
          status: "measured",
          unit: "case_arm_repeat",
          planned: stage.coverage.status === "measured" ? stage.coverage.planned : 0,
          checked: stage.coverage.status === "measured" ? stage.coverage.planned : 0,
        },
        scorer_attempt_separation: "distinct_docker_attempts_observed",
        reason_codes: [],
      })),
    )
    expect(
      checked.every((stage) => stage.coverage.status === "measured" && stage.coverage.planned > 0),
    ).toBe(true)
    const heldOut = stages.find((stage) => stage.stage === "held_out")
    if (heldOut !== undefined) {
      expect(heldOut).toMatchObject({
        source_binding: "unavailable",
        scorer_attempt_separation: "not_established",
        reason_codes: ["unsupported_stage"],
      })
    }
    scripted.executor = {
      async execute() {
        throw new Error("completed replay must not dispatch Docker")
      },
      async recover() {
        throw new Error("completed replay must not recover Docker")
      },
    }
    const replayed = await runLocalDockerCycle({
      forSelfImprovementGate: true,
      projectRoot: fixture.root,
      plan: fixture.plan,
      runAlias: "local-source-inspection",
      resolveCredential: async () => {
        throw new Error("completed replay must not resolve credentials")
      },
    })
    expect(replayed).toEqual(fixture.result)
    if (replayed.schema !== "goppi.local_run_result.v4")
      throw new Error("replay changed the result contract")
    expect(
      await inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: replayed.reservation,
        plan: fixture.plan,
        cycle: replayed.cycle,
        key: fixture.key,
      }),
    ).toEqual(stages)

    const resourceLimited = await inspectLocalEvidenceSources({
      projectRoot: fixture.root,
      reservation: fixture.result.reservation,
      plan: fixture.plan,
      cycle: fixture.result.cycle,
      key: fixture.key,
      limits: { maxBytes: 1 },
    })
    expect(resourceLimited).toEqual(
      resourceLimited.map((stage) =>
        stage.stage === "same_batch" || stage.stage === "held_in"
          ? expect.objectContaining({
              source_binding: "unavailable",
              reason_codes: ["scope_read_budget_exceeded"],
            })
          : stage,
      ),
    )
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
        limits: { maxEntries: 5_001 },
      }),
    ).rejects.toThrow("LOCAL_EVIDENCE_LIMIT_INVALID")

    await expect(
      loadRequiredLocalObservations(
        fixture.root,
        fixture.result.reservation,
        fixture.key,
        { remainingBytes: 64 * 1_024 * 1_024 },
        { maxEntries: 1 },
      ),
    ).rejects.toMatchObject({ code: "LOCAL_OBSERVATION_ENTRY_LIMIT" })

    const now = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(6_000)
    try {
      await expect(
        loadRequiredLocalObservations(
          fixture.root,
          fixture.result.reservation,
          fixture.key,
          { remainingBytes: 64 * 1_024 * 1_024 },
          { maxMs: 5_000 },
        ),
      ).rejects.toMatchObject({ code: "LOCAL_OBSERVATION_TIME_LIMIT" })
    } finally {
      now.mockRestore()
    }
  }, 180_000)

  it("rebuilds stored requests with the fixed programs the run recorded", async () => {
    const fixture = await completedFixture()
    const inspect = inspector(fixture)

    // Version 1's programs are not the bytes this run's receipts hash.
    await recordFixedProgramVersion(fixture, 1)
    await expect(inspect()).rejects.toThrow("ISOLATED_RUNNER_SOURCE_MISMATCH")
    // A version this goppi has no programs of cannot be rebuilt, so nothing is claimed checked.
    await recordFixedProgramVersion(fixture, FIXED_PROGRAM_VERSION + 1)
    const unknown = await inspect()
    expect(unknown.filter((stage) => stage.source_binding === "checked")).toEqual([])
    expect(unknown.some((stage) => stage.reason_codes.includes("unsupported_method"))).toBe(true)
    await recordFixedProgramVersion(fixture, FIXED_PROGRAM_VERSION)
    expect((await inspect()).some((stage) => stage.source_binding === "checked")).toBe(true)
  }, 180_000)

  it("still checks a run that version 1's programs finished", async () => {
    forceVersion1.on = true
    let fixture: Awaited<ReturnType<typeof completedFixture>>
    try {
      fixture = await completedFixture()
    } finally {
      forceVersion1.on = false
    }
    const inspect = inspector(fixture)

    await recordFixedProgramVersion(fixture, 1)
    const checked = (await inspect()).filter((stage) => stage.source_binding === "checked")
    expect(checked.map((stage) => stage.stage)).toEqual(["same_batch", "held_in"])
    await recordFixedProgramVersion(fixture, FIXED_PROGRAM_VERSION)
    await expect(inspect()).rejects.toThrow("ISOLATED_RUNNER_SOURCE_MISMATCH")
  }, 360_000)

  it("does not replay a v2 failure claim after its completed result early-return", async () => {
    const fixture = await completedFixture("conformance_candidate_failure")
    await expect(
      findCandidateCodeFailureClaimInLocalRunEvidence({
        projectRoot: fixture.root,
        planDigest: fixture.result.reservation.plan_digest,
        backend: fixture.result.reservation.backend,
        cycle: fixture.result.cycle,
      }),
    ).resolves.toBe(true)

    await expect(
      runLocalDockerCycle({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        runAlias: "local-source-inspection",
        resolveCredential: async () => {
          throw new Error("sealed replay must not resolve credentials")
        },
      }),
    ).resolves.toEqual(fixture.result)

    await recordFixedProgramVersion(fixture, 2)

    const reservation = fixture.result.reservation
    await expect(
      loadLocalRunResult(fixture.root, reservation.alias, fixture.key),
    ).rejects.toMatchObject({
      code: "LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED",
    })
    const runnerPaths = (["baseline", "candidate"] as const).map((arm) =>
      join(
        fixture.root,
        ".goppi/workspaces",
        reservation.workspace_namespace,
        arm,
        "tools/task-runner.mjs",
      ),
    )
    for (const path of runnerPaths) {
      await rm(path, { force: true })
      await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
    }

    const resultPath = join(
      fixture.root,
      ".goppi/runs",
      reservation.run_id.slice(7),
      "local-result.json",
    )
    const originalResultBytes = await readFile(resultPath)
    const inspected = await inspectLocalEvidenceSources({
      projectRoot: fixture.root,
      reservation,
      plan: fixture.plan,
      cycle: fixture.result.cycle,
      key: fixture.key,
    })
    expect(inspected[0]).toMatchObject({
      source_binding: "unavailable",
      reason_codes: ["incomplete_scored_source"],
    })

    await expect(
      runLocalDockerCycle({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        runAlias: "local-source-inspection",
        resolveCredential: async () => {
          throw new Error("sealed replay must not resolve credentials")
        },
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED" })
    expect(await readFile(resultPath)).toEqual(originalResultBytes)
  }, 180_000)

  it("preserves legacy single-repeat results without candidate-failure claims", async () => {
    const singleRepeatNoClaim = await completedFixture()
    for (const version of [1, 2]) {
      await recordFixedProgramVersion(singleRepeatNoClaim, version)
      await expect(
        loadLocalRunResult(
          singleRepeatNoClaim.root,
          singleRepeatNoClaim.result.reservation.alias,
          singleRepeatNoClaim.key,
        ),
      ).resolves.toEqual(singleRepeatNoClaim.result)
    }
  }, 180_000)

  it("scans persisted non-primary repeats before replaying an old candidate-failure claim", async () => {
    const noClaim = await completedFixture(undefined, false, 6, false, 2)
    await recordFixedProgramVersion(noClaim, 2)
    await expect(
      loadLocalRunResult(noClaim.root, noClaim.result.reservation.alias, noClaim.key),
    ).resolves.toEqual(noClaim.result)

    const repeatClaim = await completedFixture(
      "conformance_candidate_failure_repeat_1",
      false,
      6,
      false,
      2,
    )
    const repeatStage = repeatClaim.result.cycle.stage_artifacts.find(
      (artifact) => artifact.status === "evaluated",
    )
    if (repeatStage === undefined || repeatStage.schema !== "goppi.cycle_stage_artifact.v2")
      throw new Error("fixture did not persist repeated execution evidence")
    if (repeatStage.execution_attestation.schema !== "goppi.stage_execution_attestation.v2")
      throw new Error("fixture did not persist repeated execution evidence")
    const secondRepeat = repeatStage.execution_attestation.repeats[1]
    if (secondRepeat === undefined) throw new Error("fixture did not persist repeat 1")
    const repeatedCandidateBundle = JSON.parse(
      await readProjectFile(
        repeatClaim.root,
        `.goppi/evidence/verifier/${secondRepeat.candidate.evidence_digest.slice(7)}.json`,
      ),
    ) as { outcomes: readonly { outcome: { detail?: string } }[] }
    expect(
      repeatedCandidateBundle.outcomes.some(
        ({ outcome }) => outcome.detail === "candidate_code_failed",
      ),
    ).toBe(true)
    await expect(
      findCandidateCodeFailureClaimInLocalRunEvidence({
        projectRoot: repeatClaim.root,
        planDigest: repeatClaim.result.reservation.plan_digest,
        backend: repeatClaim.result.reservation.backend,
        cycle: repeatClaim.result.cycle,
      }),
    ).resolves.toBe(true)
    await expect(
      verifyLocalRepeatedEvidenceAndFindCandidateFailureClaim(repeatClaim.root, repeatClaim.result),
    ).resolves.toBe(true)
    await expect(
      loadLocalRunResult(repeatClaim.root, repeatClaim.result.reservation.alias, repeatClaim.key),
    ).resolves.toEqual(repeatClaim.result)

    const resultPath = join(
      repeatClaim.root,
      ".goppi/runs",
      repeatClaim.result.reservation.run_id.slice(7),
      "local-result.json",
    )
    const originalResultBytes = await readFile(resultPath)
    await recordFixedProgramVersion(repeatClaim, 2)
    await expect(
      loadLocalRunResult(repeatClaim.root, repeatClaim.result.reservation.alias, repeatClaim.key),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED" })
    await expect(
      loadAuthenticatedNativePairedRun({
        projectRoot: repeatClaim.root,
        alias: repeatClaim.result.reservation.alias,
      }),
    ).rejects.toMatchObject({ code: "PAIRED_EXPORT_SOURCE_INVALID" })
    const query = await executeReadQuery(repeatClaim.root, {
      action: "get_run",
      run_alias: repeatClaim.result.reservation.alias,
    })
    expect(query.data).toMatchObject({
      storage_state: "invalid",
      reason_codes: ["integrity_material_unavailable"],
    })
    await expect(
      runLocalDockerCycle({
        forSelfImprovementGate: true,
        projectRoot: repeatClaim.root,
        plan: repeatClaim.plan,
        runAlias: repeatClaim.result.reservation.alias,
        resolveCredential: async () => {
          throw new Error("sealed repeat replay must not resolve credentials")
        },
      }),
    ).rejects.toMatchObject({ code: "LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED" })
    expect(await readFile(resultPath)).toEqual(originalResultBytes)
  }, 360_000)

  it("checks a producer that wrote nothing by its receipt's digest of the empty output", async () => {
    const fixture = await completedFixture("candidate_output_empty")

    const stages = await inspector(fixture)()
    // The unit is the candidate's invalid output, and the stage is still source-checked.
    expect(stages.some((stage) => stage.source_binding === "checked")).toBe(true)
  }, 180_000)

  /**
   * An empty output is bound only by the receipt's digest of it, and its observation keeps no raw
   * stdout record. Each forgery below changes one side of that binding, re-sealed with the
   * project's key as a forger holding it could, and the source check refuses every one.
   */
  it.each([
    ["an observation that keeps a raw stdout record", "candidate_output_empty", "keep_raw", ""],
    ["a record of no bytes for a receipt with bytes", "candidate_output_invalid", "drop_raw", ""],
    ["a record of no bytes beside the kept raw record", "candidate_output_invalid", "none", ""],
    ["a record of bytes for an empty receipt", "candidate_output_empty", "none", "x"],
  ] as const)(
    "refuses an empty-output source forged as %s",
    async (_name, output, observationEdit, recordText) => {
      const fixture = await completedFixture(output)
      const reservation = fixture.result.reservation
      const directory = (sub: string) =>
        join(fixture.root, ".goppi/runs", reservation.run_id.slice("sha256:".length), sub)
      const read = async (sub: string) =>
        Promise.all(
          (await readdir(directory(sub))).map(async (name) => ({
            path: join(directory(sub), name),
            json: JSON.parse(await readFile(join(directory(sub), name), "utf8")),
          })),
        )
      const checkpoints = (await read("isolated-json-producer")).filter(
        (item) => item.json.schema === "goppi.isolated_json_producer_failure.v3",
      )
      expect(checkpoints).toHaveLength(1)
      const [checkpoint] = checkpoints
      if (checkpoint === undefined) throw new Error("fixture needs one producer failure")
      const [observation] = (await read("docker-observations")).filter(
        (item) =>
          item.json.observation?.receipt?.attempt_id === checkpoint.json.producer_attempt_id,
      )
      if (observation === undefined) throw new Error("fixture needs the producer observation")
      if (observationEdit !== "none") {
        const { raw_stdout: _raw, ...rest } = observation.json.observation
        await rm(observation.path)
        await recordLocalObservation(
          fixture.root,
          reservation,
          observationEdit === "keep_raw"
            ? { ...rest, raw_stdout: { bytes: 1, sha256: sha256Of(Buffer.from("x")) } }
            : rest,
          fixture.key,
        )
      }
      const bytes = Buffer.from(recordText)
      if (output === "candidate_output_invalid" || recordText !== "") {
        const { authentication_tag: _tag, content_digest: _digest, ...payload } = checkpoint.json
        const sealed = sealProducerFailureV3(
          ProducerFailurePayloadV3Schema.parse({
            ...payload,
            raw_stdout_base64: bytes.toString("base64"),
            raw_stdout_bytes: bytes.byteLength,
            raw_stdout_sha256: sha256Of(bytes),
          }),
          fixture.key,
        )
        await writeFile(checkpoint.path, `${canonicalJson(sealed)}\n`)
      }

      await expect(inspector(fixture)()).rejects.toThrow("ISOLATED_PRODUCER_SOURCE_MISMATCH")
    },
    360_000,
  )

  it("answers for a shared-process run without its inventory marker", async () => {
    const fixture = await nonIsolatedCompletedFixture()
    const reservation = fixture.result.reservation
    if (reservation.schema !== "goppi.local_run_reservation.v3") throw new Error("expected v3")
    // The method needs no rebuilt request, so its sealed result reads without the inventory.
    await rm(join(fixture.root, deriveLocalRunInventoryPresencePaths(reservation).marker))

    const stages = await inspectLocalEvidenceSources({
      projectRoot: fixture.root,
      reservation,
      plan: fixture.plan,
      cycle: fixture.result.cycle,
      key: fixture.key,
    })
    expect(
      stages
        .filter((stage) => stage.source_binding === "unavailable")
        .every((stage) => stage.reason_codes.includes("legacy_shared_process")),
    ).toBe(true)
  }, 180_000)

  it("returns a non-positive legacy method fact for a stored deterministic shared-process run", async () => {
    const fixture = await nonIsolatedCompletedFixture()

    const stages = await inspectLocalEvidenceSources({
      projectRoot: fixture.root,
      reservation: fixture.result.reservation,
      plan: fixture.plan,
      cycle: fixture.result.cycle,
      key: fixture.key,
    })

    expect(stages).not.toHaveLength(0)
    expect(stages.every((stage) => stage.source_binding !== "checked")).toBe(true)
    expect(
      stages
        .filter((stage) => stage.source_binding === "unavailable")
        .every(
          (stage) =>
            stage.reason_codes.includes("legacy_shared_process") &&
            stage.reason_codes.includes("unsupported_method"),
        ),
    ).toBe(true)
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.originalPlan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow("LOCAL_EVIDENCE_SUBJECT_MISMATCH")
  }, 180_000)

  it("throws when an evaluated stage loses a required scorer checkpoint", async () => {
    const fixture = await completedFixture()
    const directory = join(
      fixture.root,
      ".goppi/runs",
      fixture.result.reservation.run_id.slice("sha256:".length),
      "isolated-json-scorer",
    )
    const [checkpoint] = await readdir(directory)
    if (checkpoint === undefined) throw new Error("fixture did not store a scorer checkpoint")
    await rm(join(directory, checkpoint))

    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow("LOCAL_EVIDENCE_REQUIRED_SOURCE_MISSING")
  }, 180_000)

  it.each(["artifact", "reference"] as const)(
    "refuses a current run whose report-linked stage %s copy disappeared",
    async (target) => {
      const fixture = await completedFixture()
      const alias = "local-source-inspection"
      expect(
        (await executeReadQuery(fixture.root, { action: "get_run", run_alias: alias })).data,
      ).toMatchObject({ storage_state: "complete" })
      const stage = fixture.result.cycle.stage_artifacts.find(
        (artifact) => artifact.stage === "same_batch" && artifact.status === "evaluated",
      )
      if (stage === undefined) throw new Error("fixture did not publish an evaluated stage")
      const location =
        target === "artifact"
          ? ["artifacts", `${stage.content_digest.slice(7)}.json`]
          : ["stages", stage.stage, `${stage.stage_input_digest.slice(7)}.json`]
      await rm(
        join(fixture.root, ".goppi/runs", fixture.result.reservation.run_id.slice(7), ...location),
      )
      const get = await executeReadQuery(fixture.root, { action: "get_run", run_alias: alias })
      expect(get.data).toMatchObject({
        storage_state: "invalid",
        assessment_status: "indeterminate",
        reason_codes: ["run_result_invalid"],
        next_actions: [],
      })
      expect(get.data).not.toHaveProperty("view")
      const list = await executeReadQuery(fixture.root, { action: "list_runs" })
      expect(list.data).toMatchObject({
        items: [
          {
            run_alias: alias,
            storage_state: "invalid",
            reason_codes: ["run_result_invalid"],
          },
        ],
      })
      const diagnose = await executeReadQuery(fixture.root, {
        action: "diagnose_run",
        run_alias: alias,
      })
      expect(diagnose.data).toMatchObject({
        storage_state: "invalid",
        assessment_status: "indeterminate",
        reason_codes: ["run_result_invalid"],
        next_actions: [],
      })
    },
    180_000,
  )

  it.each(["candidate_output", "verifier"] as const)(
    "keeps an observed %s process failure readable without checked source coverage",
    async (operation) => {
      const fixture = await completedFixture(operation)
      const stages = await inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      })
      expect(stages.some((stage) => stage.source_binding === "unavailable")).toBe(true)
      expect(stages.every((stage) => stage.source_binding !== "checked")).toBe(true)
    },
    180_000,
  )

  it("reports the fully audited baseline arm when the candidate scorer fails", async () => {
    const fixture = await completedFixture("candidate_verifier_failure")
    const scopes = await inspectLocalEvidenceSources({
      projectRoot: fixture.root,
      reservation: fixture.result.reservation,
      plan: fixture.plan,
      cycle: fixture.result.cycle,
      key: fixture.key,
    })
    const first = scopes.find((scope) => scope.stage === "same_batch")
    expect(first?.source_binding).toBe("unavailable")
    expect(first?.coverage.status).toBe("measured")
    if (first?.coverage.status !== "measured") throw new Error("expected measured source coverage")
    expect(first.coverage.checked).toBeGreaterThan(0)
    expect(first.coverage.checked).toBeLessThan(first.coverage.planned)
  }, 180_000)

  it("refuses an extra authenticated scorer attempt after a recorded scorer failure", async () => {
    const fixture = await completedFixture("candidate_verifier_failure")
    const before = await inspectLocalEvidenceSources({
      projectRoot: fixture.root,
      reservation: fixture.result.reservation,
      plan: fixture.plan,
      cycle: fixture.result.cycle,
      key: fixture.key,
    })
    expect(before[0]?.source_binding).toBe("unavailable")
    const observations = await loadLocalObservations(
      fixture.root,
      fixture.result.reservation.run_id,
      fixture.key,
    )
    const scorer = observations.find(
      (item) =>
        item.stage === "same_batch" &&
        item.variant === "candidate" &&
        item.operation === "verifier",
    )
    if (scorer?.receipt.schema !== "goppi.docker_process_receipt.v1")
      throw new Error("fixture did not record a candidate scorer")
    const attemptId = "f".repeat(64)
    expect(scorer.receipt.attempt_id).not.toBe(attemptId)
    const { content_digest: _digest, ...receipt } = scorer.receipt
    await recordLocalObservation(
      fixture.root,
      fixture.result.reservation,
      {
        ...scorer,
        receipt: sealDockerProcessReceipt({ ...receipt, attempt_id: attemptId }),
      },
      fixture.key,
    )

    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow("ISOLATED_ARM_INVENTORY_MISMATCH")
    const shown = await executeReadQuery(fixture.root, {
      action: "get_run",
      run_alias: "local-source-inspection",
    })
    expect(shown.data).toMatchObject({
      assessment_status: "indeterminate",
      reason_codes: ["run_result_invalid"],
      storage_state: "invalid",
      next_actions: [],
    })
  }, 180_000)

  it("refuses a repeat-tagged scorer after a single-repeat producer failure", async () => {
    const fixture = await completedFixture("candidate_output_invalid")
    const observations = await loadLocalObservations(
      fixture.root,
      fixture.result.reservation.run_id,
      fixture.key,
    )
    const failed = observations.find(
      (item) =>
        item.operation === "candidate_output" &&
        !observations.some(
          (other) =>
            other.operation === "verifier" &&
            other.stage === item.stage &&
            other.variant === item.variant &&
            other.case_id === item.case_id,
        ),
    )
    const scorer = observations.find((item) => item.operation === "verifier")
    if (failed === undefined || scorer?.receipt.schema !== "goppi.docker_process_receipt.v1")
      throw new Error("fixture did not record a producer failure and another scorer")
    const { content_digest: _digest, ...receipt } = scorer.receipt
    await recordLocalObservation(
      fixture.root,
      fixture.result.reservation,
      {
        schema: "goppi.local_process_observation.v2",
        repeat_index: 0,
        repeat_run_id: fixture.result.reservation.run_id,
        stage: failed.stage,
        variant: failed.variant,
        case_id: failed.case_id,
        operation: "verifier",
        receipt: sealDockerProcessReceipt({ ...receipt, attempt_id: "e".repeat(64) }),
      },
      fixture.key,
    )
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow("ISOLATED_ARM_INVENTORY_MISMATCH")
  }, 180_000)

  it("refuses a settled scorer whose authenticated observation was deleted", async () => {
    const fixture = await completedFixture()
    const observations = await loadLocalObservations(
      fixture.root,
      fixture.result.reservation.run_id,
      fixture.key,
    )
    const scorer = observations.find((observation) => observation.operation === "verifier")
    if (scorer === undefined) throw new Error("fixture did not record a scorer")
    await rm(
      join(
        fixture.root,
        ".goppi/runs",
        fixture.result.reservation.run_id.slice("sha256:".length),
        "docker-observations",
        `${scorer.receipt.attempt_id}.json`,
      ),
    )
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow()
  }, 180_000)

  it("refuses a missing producer checkpoint when a failed scorer was recorded downstream", async () => {
    const fixture = await completedFixture("verifier")
    const directory = join(
      fixture.root,
      ".goppi/runs",
      fixture.result.reservation.run_id.slice("sha256:".length),
      "isolated-json-producer",
    )
    const [checkpoint] = await readdir(directory)
    if (checkpoint === undefined) throw new Error("fixture did not store a producer checkpoint")
    await rm(join(directory, checkpoint))
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow("LOCAL_EVIDENCE_REQUIRED_SOURCE_MISSING")
  }, 180_000)

  it("refuses a deleted producer parse-failure checkpoint after a completed process", async () => {
    const fixture = await completedFixture("candidate_output_invalid")
    const directory = join(
      fixture.root,
      ".goppi/runs",
      fixture.result.reservation.run_id.slice("sha256:".length),
      "isolated-json-producer",
    )
    const names = await readdir(directory)
    let failurePath: string | undefined
    for (const name of names) {
      const path = join(directory, name)
      const checkpoint = JSON.parse(await readFile(path, "utf8")) as {
        schema: string
        detail?: string
        producer_attempt_id?: string
      }
      if (
        checkpoint.schema === "goppi.isolated_json_producer_failure.v1" ||
        checkpoint.schema === "goppi.isolated_json_producer_failure.v2" ||
        checkpoint.schema === "goppi.isolated_json_producer_failure.v3"
      ) {
        expect(checkpoint.detail).toBe("candidate_output_invalid")
        const observations = await loadLocalObservations(
          fixture.root,
          fixture.result.reservation.run_id,
          fixture.key,
        )
        const attempt = observations.find(
          (observation) => observation.receipt.attempt_id === checkpoint.producer_attempt_id,
        )
        expect(attempt?.receipt).toMatchObject({
          termination_reason: "completed",
          exit_code: 0,
        })
        failurePath = path
        break
      }
    }
    if (failurePath === undefined) throw new Error("fixture did not store a producer failure")
    expect(
      (
        await inspectLocalEvidenceSources({
          projectRoot: fixture.root,
          reservation: fixture.result.reservation,
          plan: fixture.plan,
          cycle: fixture.result.cycle,
          key: fixture.key,
        })
      )[0],
    ).toMatchObject({
      source_binding: "unavailable",
      reason_codes: ["incomplete_scored_source"],
    })
    await rm(failurePath)
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow("LOCAL_EVIDENCE_REQUIRED_SOURCE_MISSING")
    const shown = await executeReadQuery(fixture.root, {
      action: "get_run",
      run_alias: "local-source-inspection",
    })
    expect(shown.data).toMatchObject({
      assessment_status: "indeterminate",
      reason_codes: ["run_result_invalid"],
      storage_state: "invalid",
      next_actions: [],
    })
  }, 180_000)

  it("refuses a missing observation for a recorded failed scorer attempt", async () => {
    const fixture = await completedFixture("verifier")
    const observations = await loadLocalObservations(
      fixture.root,
      fixture.result.reservation.run_id,
      fixture.key,
    )
    const scorer = observations.find((observation) => observation.operation === "verifier")
    if (scorer === undefined) throw new Error("fixture did not record a failed scorer")
    await rm(
      join(
        fixture.root,
        ".goppi/runs",
        fixture.result.reservation.run_id.slice("sha256:".length),
        "docker-observations",
        `${scorer.receipt.attempt_id}.json`,
      ),
    )
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow("LOCAL_EVIDENCE_REQUIRED_SOURCE_MISSING")
  }, 180_000)

  it("refuses a recorded scorer failure even when its producer checkpoint and scorer receipt both disappeared", async () => {
    const fixture = await completedFixture("verifier")
    const runDirectory = join(
      fixture.root,
      ".goppi/runs",
      fixture.result.reservation.run_id.slice("sha256:".length),
    )
    const producerDirectory = join(runDirectory, "isolated-json-producer")
    const [name] = await readdir(producerDirectory)
    if (name === undefined) throw new Error("fixture did not store producer output")
    const producer = JSON.parse(await readFile(join(producerDirectory, name), "utf8")) as {
      stage: "same_batch" | "held_in" | "held_out"
      arm: "baseline" | "candidate"
      case_id: string
    }
    const scorerAttemptId = attemptIdFor(
      { run_id: fixture.result.reservation.run_id, stage: producer.stage },
      producer.arm,
      producer.case_id,
      "verifier",
      undefined,
      "docker",
    )
    await rm(join(producerDirectory, name))
    await rm(join(runDirectory, "docker-observations", `${scorerAttemptId}.json`))
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow("LOCAL_EVIDENCE_REQUIRED_SOURCE_MISSING")
  }, 180_000)

  it("refuses a prepared runner whose checkpoint and observation both disappeared", async () => {
    const fixture = await completedFixture("candidate_output")
    const runDirectory = join(
      fixture.root,
      ".goppi/runs",
      fixture.result.reservation.run_id.slice("sha256:".length),
    )
    const preparedDirectory = join(runDirectory, "isolated-json-prepared")
    const [name] = await readdir(preparedDirectory)
    if (name === undefined) throw new Error("fixture did not prepare a runner")
    const prepared = JSON.parse(await readFile(join(preparedDirectory, name), "utf8")) as {
      runner_attempt_id: string
    }
    await rm(join(preparedDirectory, name))
    await rm(join(runDirectory, "docker-observations", `${prepared.runner_attempt_id}.json`))
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: fixture.root,
        reservation: fixture.result.reservation,
        plan: fixture.plan,
        cycle: fixture.result.cycle,
        key: fixture.key,
      }),
    ).rejects.toThrow("LOCAL_EVIDENCE_REQUIRED_SOURCE_MISSING")
  }, 180_000)

  it.each(["candidate_output", "verifier"] as const)(
    "refuses a deleted producer observation after an observed %s failure",
    async (failure) => {
      const fixture = await completedFixture(failure)
      const observations = await loadLocalObservations(
        fixture.root,
        fixture.result.reservation.run_id,
        fixture.key,
      )
      const producer = observations.find(
        (observation) => observation.operation === "candidate_output",
      )
      if (producer === undefined) throw new Error("fixture did not record a producer")
      await rm(
        join(
          fixture.root,
          ".goppi/runs",
          fixture.result.reservation.run_id.slice("sha256:".length),
          "docker-observations",
          `${producer.receipt.attempt_id}.json`,
        ),
      )
      await expect(
        inspectLocalEvidenceSources({
          projectRoot: fixture.root,
          reservation: fixture.result.reservation,
          plan: fixture.plan,
          cycle: fixture.result.cycle,
          key: fixture.key,
        }),
      ).rejects.toThrow()
    },
    180_000,
  )

  it("keeps an observed binary false answer source-checked without changing its score", async () => {
    const fixture = await completedFixture("binary_false")
    const stage = fixture.result.cycle.stage_artifacts.find(
      (artifact) => artifact.stage === "same_batch" && artifact.status === "evaluated",
    )
    if (stage === undefined || stage.status !== "evaluated")
      throw new Error("fixture did not evaluate same_batch")
    const digest = stage.evidence.baseline.verifier_evidence_digest
    const bundle = JSON.parse(
      await readProjectFile(
        fixture.root,
        `.goppi/evidence/verifier/${digest.slice("sha256:".length)}.json`,
      ),
    )
    expect(
      bundle.outcomes.some(
        (outcome: { outcome: { kind: string; value?: boolean } }) =>
          outcome.outcome.kind === "binary" && outcome.outcome.value === false,
      ),
    ).toBe(true)
    const scopes = await inspectLocalEvidenceSources({
      projectRoot: fixture.root,
      reservation: fixture.result.reservation,
      plan: fixture.plan,
      cycle: fixture.result.cycle,
      key: fixture.key,
    })
    expect(scopes.filter((scope) => scope.source_binding === "checked")).toHaveLength(2)
  }, 180_000)

  it("keeps a closed repeated stage not captured instead of calling it unsupported evidence", async () => {
    const project = await isolatedCycleProject({ caseCount: 6, repeats: 2 })
    roots.add(project.root)
    scripted.executor = isolatedScriptedExecutor().executor
    const result = await runLocalDockerCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "closed-repeated-scope",
      resolveCredential: async () => ({}),
    })
    if (result.schema !== "goppi.local_run_result.v4")
      throw new Error("fixture requires the current result contract")
    const original = result.cycle.stage_artifacts[0]
    if (original === undefined) throw new Error("fixture needs a first stage")
    const receipt = sealStageStopReceipt({
      schema: "goppi.stage_stop_receipt.v1",
      run_id: result.cycle.run_id,
      stage: original.stage,
      stage_input_digest: original.stage_input_digest,
      reason: "partial",
      hard_failures: [],
      limitations: ["Synthetic closed stage for scope classification"],
    })
    const closed = createClosedStageArtifact({
      runId: result.cycle.run_id,
      stage: original.stage,
      stageInputDigest: original.stage_input_digest,
      currentState: original.from_state,
      execution: { kind: "stopped", receipt },
    })
    const cycle = ManualCycleResultSchema.parse(
      sealCycleResult(
        "stoppedOrCompleted",
        "indeterminate",
        { position: 1, lifecycle: closed.next_state, artifacts: [closed] },
        result.cycle.run_id,
        2,
      ),
    )
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    const facts = await inspectLocalEvidenceSources({
      projectRoot: project.root,
      reservation: result.reservation,
      plan: project.plan,
      cycle,
      key,
    })
    expect(facts).toMatchObject([
      { source_binding: "not_captured", reason_codes: ["closed_stage"] },
    ])
  }, 180_000)
})

async function completedFixture(
  failedOperation?:
    | DockerProcessRequest["operation"]
    | "conformance_candidate_failure"
    | "conformance_candidate_failure_repeat_1"
    | "candidate_output_invalid"
    | "candidate_output_empty"
    | "binary_false"
    | "candidate_verifier_failure",
  holdoutExposure = false,
  caseCount = 6,
  separateArms = false,
  repeats = 1,
) {
  const project = await isolatedCycleProject({ caseCount, repeats, holdoutExposure })
  roots.add(project.root)
  const scriptedExecutor = isolatedScriptedExecutor({ separateArms })
  let changedBinary = false
  let changedProducer = false
  const conformanceCallsByCase = new Map<string, number>()
  scripted.executor =
    failedOperation === undefined
      ? scriptedExecutor.executor
      : {
          ...scriptedExecutor.executor,
          async execute(request, options) {
            const invalidProducer =
              (failedOperation === "candidate_output_invalid" ||
                failedOperation === "candidate_output_empty") &&
              request.operation === "candidate_output" &&
              !changedProducer
            const result = await scriptedExecutor.executor.execute(request, options)
            if (
              invalidProducer &&
              result.kind === "observed" &&
              result.process.kind === "completed"
            ) {
              changedProducer = true
              const stdout = capturedStream(
                failedOperation === "candidate_output_empty" ? "" : "not-json",
              )
              const { content_digest: _digest, ...receipt } = result.receipt
              return {
                ...result,
                output: { ...result.output, stdout },
                receipt: sealDockerProcessReceipt({
                  ...receipt,
                  stdout_digest: stdout.digest("stdout"),
                }),
              }
            }
            if (
              failedOperation === "binary_false" &&
              request.operation === "verifier" &&
              !changedBinary &&
              result.kind === "observed" &&
              result.process.kind === "completed"
            ) {
              changedBinary = true
              const stdout = capturedStream(
                JSON.stringify({
                  ...(result.output.stdout.json() as object),
                  outcome: { kind: "binary", value: false },
                }),
              )
              const { content_digest: _digest, ...receipt } = result.receipt
              return {
                ...result,
                output: { ...result.output, stdout },
                receipt: sealDockerProcessReceipt({
                  ...receipt,
                  stdout_digest: stdout.digest("stdout"),
                }),
              }
            }
            const candidateConformanceFailure =
              failedOperation === "conformance_candidate_failure" &&
              request.operation === "conformance"
            const repeatOneCandidateConformanceFailure =
              failedOperation === "conformance_candidate_failure_repeat_1" &&
              request.operation === "conformance" &&
              (() => {
                const caseId = JSON.parse(request.stdin.content).case_id as string
                const count = conformanceCallsByCase.get(caseId) ?? 0
                conformanceCallsByCase.set(caseId, count + 1)
                return count === 3
              })()
            const candidateRunnerFailure =
              candidateConformanceFailure || repeatOneCandidateConformanceFailure
            const selectedFailure =
              request.operation === failedOperation ||
              candidateRunnerFailure ||
              (failedOperation === "candidate_verifier_failure" &&
                request.operation === "verifier" &&
                JSON.parse(request.stdin.content).expected.variant_id === "candidate")
            if (
              !selectedFailure ||
              result.kind !== "observed" ||
              result.process.kind !== "completed"
            )
              return result
            const { content_digest: _digest, ...receipt } = result.receipt
            const stderr = candidateRunnerFailure
              ? capturedStream(CANDIDATE_CODE_START_MARKER)
              : undefined
            return {
              ...result,
              process: { ...result.process, exitCode: 1 },
              ...(stderr === undefined ? {} : { output: { ...result.output, stderr } }),
              receipt: sealDockerProcessReceipt({
                ...receipt,
                exit_code: 1,
                ...(stderr === undefined ? {} : { stderr_digest: stderr.digest("stderr") }),
              }),
            }
          },
        }
  const result = await runLocalDockerCycle({
    forSelfImprovementGate: true,
    projectRoot: project.root,
    plan: project.plan,
    runAlias: "local-source-inspection",
    resolveCredential: async () => ({}),
  })
  if (result.schema !== "goppi.local_run_result.v4")
    throw new Error("fixture requires the current result contract")
  const key = await loadLocalIntegrityKey(project.root, { create: false })
  return { root: project.root, plan: project.plan, result, key }
}

/** Rewrites current producer checkpoints as authenticated pre-scan v1 history. */
async function replaceProducerCheckpointsWithLegacyV1(
  root: string,
  runId: string,
  key: Uint8Array,
  onlyStage?: "same_batch" | "held_in" | "held_out",
): Promise<void> {
  const directory = join(
    root,
    ".goppi/runs",
    runId.slice("sha256:".length),
    "isolated-json-producer",
  )
  for (const name of await readdir(directory)) {
    const path = join(directory, name)
    const current = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    if (onlyStage !== undefined && current["stage"] !== onlyStage) continue
    const {
      authentication_tag: _authenticationTag,
      content_digest: _contentDigest,
      credential_scan: _credentialScan,
      schema,
      ...payload
    } = current
    const legacy =
      schema === "goppi.isolated_json_producer_output.v1" ||
      schema === "goppi.isolated_json_producer_output.v2"
        ? sealProducerOutput(
            ProducerOutputPayloadSchema.parse({
              ...payload,
              schema: "goppi.isolated_json_producer_output.v1",
            }),
            key,
          )
        : sealProducerFailure(
            ProducerFailurePayloadSchema.parse({
              ...payload,
              schema: "goppi.isolated_json_producer_failure.v1",
            }),
            key,
          )
    await writeFile(path, `${canonicalJson(legacy)}\n`)
  }
}

async function nonIsolatedCompletedFixture() {
  const project = await isolatedCycleProject({ caseCount: 6, repeats: 1 })
  roots.add(project.root)
  const caseIds = Array.from({ length: 6 }, (_, index) => `shared-${index + 1}`)
  const splitPolicy = completeSplitPolicy(caseIds)
  const verifier = createCompareVerifierProgram({ kind: "json", expected: '{"value":1}' })
  const authored = await authorLocalEvalset(
    project.root,
    {
      schema: "goppi.evalset_authoring_spec.v1",
      evalset_id: "shared-process-evalset",
      created_at: "2026-11-08T00:00:00Z",
      classification: "synthetic_fixture",
      split_policy: splitPolicy,
      cases: caseIds.map((caseId) => ({
        case_id: caseId,
        family: "shared-process",
        instruction: '{"value":1}',
        verifier: { verifier_id: "shared-process-verifier", outcome: "binary" },
        budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 5_000 },
        source: { kind: "synthetic", reference: `shared/${caseId}` },
        verifier_body: verifier.body,
      })),
    },
    { hasEarlierDraft: async () => false },
  )
  const approved = await approveLocalEvalset(project.root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "shared-process-reviewer",
    decided_at: "2026-11-08T00:01:00Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: authored.public_case_ids,
  })
  const { content_digest: _gateDigest, ...gatePolicy } = project.plan.gate_policy
  const plan = await storeLocalDockerCyclePlan(
    project.root,
    createLocalDockerCyclePlan(
      {
        schema: "goppi.local_docker_cycle_plan_authoring.v5",
        plan_id: "shared-process-plan",
        approved_draft: "shared-process-evalset",
        proposal: "existing-proposal",
        runner: project.plan.runner,
        verifier: project.plan.verifier,
        resources: project.plan.resources,
        repeats: 1,
        measurement_policy: project.plan.measurement_policy,
        gate_policy: gatePolicy,
      },
      {
        forSelfImprovementGate: true,
        approvedDraftDigest: approved.receipt.draft_digest,
        proposalDigest: project.plan.proposal,
        stageCases: developmentStageCaseIds(approved.partition),
      },
    ),
    { forSelfImprovementGate: true },
  )
  const executor = isolatedScriptedExecutor()
  scripted.executor = executor.executor
  const result = await runLocalDockerCycle({
    forSelfImprovementGate: true,
    projectRoot: project.root,
    plan,
    runAlias: "shared-process-run",
    resolveCredential: async () => ({}),
  })
  if (result.schema !== "goppi.local_run_result.v4")
    throw new Error("fixture requires the current result contract")
  const key = await loadLocalIntegrityKey(project.root, { create: false })
  return { root: project.root, plan, originalPlan: project.plan, result, key }
}

function completeSplitPolicy(caseIds: readonly string[]) {
  for (let index = 0; index < 10_000; index += 1) {
    const policy = {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt: `shared-process-${index}`,
      confirm_fraction: 0.25,
    }
    const confirm = caseIds.filter((caseId) => assignSplit(caseId, policy) === "confirm").length
    if (confirm > 0 && confirm < caseIds.length) return policy
  }
  throw new Error("unable to create a complete split")
}

function sha256Of(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

function inspector(fixture: Awaited<ReturnType<typeof completedFixture>>) {
  return () =>
    inspectLocalEvidenceSources({
      projectRoot: fixture.root,
      reservation: fixture.result.reservation,
      plan: fixture.plan,
      cycle: fixture.result.cycle,
      key: fixture.key,
    })
}

async function recordFixedProgramVersion(
  fixture: Awaited<ReturnType<typeof completedFixture>>,
  version: number,
): Promise<void> {
  const reservation = fixture.result.reservation
  if (reservation.schema !== "goppi.local_run_reservation.v3") throw new Error("expected v3")
  await writeFile(
    join(fixture.root, deriveLocalRunInventoryPresencePaths(reservation).marker),
    `${canonicalJson(createLocalRunInventoryPresenceMarker(reservation, fixture.key, version))}\n`,
    { mode: 0o600 },
  )
}
