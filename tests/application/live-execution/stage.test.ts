import { spawnSync } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { StageExecutionRequest } from "../../../src/application/cycle/service.js"
import {
  preparedCaseCheckpointPath,
  producerCheckpointPath,
} from "../../../src/application/live-execution/evaluation-checkpoint-store.js"
import { createIsolatedEvidencePort } from "../../../src/application/live-execution/isolated-evidence-port.js"
import { createIsolatedScorerProgram } from "../../../src/application/live-execution/isolated-scorer-program.js"
import {
  loadLocalObservations,
  recordLocalObservation,
} from "../../../src/application/live-execution/observation-store.js"
import {
  executeLocalPairedEvaluation,
  type PairedExecutionInput,
} from "../../../src/application/live-execution/paired-execution.js"
import { materializePiProfileForDescriptor } from "../../../src/application/live-execution/pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import {
  createLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../../src/application/live-execution/plan.js"
import {
  ProducerFailurePayloadSchema,
  sealProducerFailure,
} from "../../../src/application/live-execution/producer-failure-checkpoint.js"
import {
  ProducerOutputPayloadSchema,
  sealProducerOutput,
} from "../../../src/application/live-execution/producer-output-checkpoint.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import {
  attemptIdFor,
  executeLocalDockerStage,
  type GradeStoppedStage,
  type LocalDockerStageContext,
  type LocalDockerStageError,
} from "../../../src/application/live-execution/stage.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import {
  CANDIDATE_JSON_SCORER_ID,
  parseCanonicalCandidateJsonExpectedBody,
} from "../../../src/evalset/candidate-call-contracts.js"
import {
  approveLocalEvalset,
  authorLocalEvalset,
  loadLocalPrivateCases,
} from "../../../src/evalset/local-authoring.js"
import {
  developmentStageCaseIds,
  orderedDevelopmentStageCaseIds,
} from "../../../src/evalset/stage-partition.js"
import { plannedDisposition } from "../../../src/measurement/planned-disposition.js"
import {
  type DockerProcessReceipt,
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import {
  createCompareVerifierProgram,
  createHistoricalCompareJsonVerifierProgram,
} from "../../../src/verifier/compare-verifier-scripts.js"
import {
  ATTACK_SUITE_V1,
  EVALUATOR_ATTACK_STAGE_FILE,
  expectAttackOutcome,
  type NativeAttackOutcome,
  nativeAttackOutcome,
} from "../../evaluator-attack/suite-v1.js"
import { capturedOutput, capturedStream } from "../../runtime/captured-output.js"
import { PI_SELECTION } from "../../support/provider-selection.js"
import { createFixture } from "../cycle-fixtures.js"
import {
  dockerAuthoringOfVersion,
  RESOLVED_REFERENCES,
  STAGE_CASES,
} from "./plan-version-fixtures.js"
import { hostProducerProgram } from "./producer-program-fixture.js"

const DIGEST = `sha256:${"a".repeat(64)}`
/** A candidate module that writes 70,000 bytes to stdout itself before it answers. */
const WRITES_PAST_THE_CAP = [
  'import { writeSync } from "node:fs"',
  'export function answer() { writeSync(1, "a".repeat(70_000)); return { value: 1 } }',
].join("\n")
const IMAGE = `node@${DIGEST}`
type DockerPairedExecutionInput = Extract<PairedExecutionInput, Readonly<{ backend?: "docker" }>>
const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("local Docker stage", () => {
  it("adds a candidate-output ID without changing the two existing attempt IDs", async () => {
    const fixture = await stageFixture()
    expect({
      runner: attemptIdFor(fixture.request, "candidate", "stage-1", "runner", undefined, "docker"),
      candidate_output: attemptIdFor(
        fixture.request,
        "candidate",
        "stage-1",
        "candidate_output",
        undefined,
        "docker",
      ),
      verifier: attemptIdFor(
        fixture.request,
        "candidate",
        "stage-1",
        "verifier",
        undefined,
        "docker",
      ),
    }).toEqual({
      runner: "b68023920868ba08f605cc901d7f884dba8cba9e94a063d8e71aa54c72bc1cb7",
      candidate_output: "b5472a784e5876e4dd85dff7c6d79f4122d46c8a7d1f323e116c7db942912114",
      verifier: "f30e012f7b3ce8e15db852b06b67d10147f049e0f4704ca78c0c3babdc8cc030",
    })
  })

  it("rejects conflicting isolated execution identities before dispatch", async () => {
    const isolated = await isolatedStageFixture()
    const { pairedInput, requests } = isolated
    const withoutEvidence = { ...pairedInput }
    Reflect.deleteProperty(withoutEvidence, "isolatedJson")
    await expect(executeLocalPairedEvaluation(withoutEvidence)).rejects.toThrow(
      "ISOLATED_JSON_EXECUTION_NOT_READY",
    )
    await expect(
      executeLocalPairedEvaluation({
        ...pairedInput,
        isolatedJson: {
          ...isolated.isolatedJson(),
          stageInputDigest: `sha256:${"b".repeat(64)}`,
        },
      }),
    ).rejects.toThrow("EXECUTION_CONFLICT")
    await expect(
      executeLocalPairedEvaluation({
        ...pairedInput,
        isolatedJson: {
          ...isolated.isolatedJson(),
          repeatCount: 2,
          repeatIndex: 1,
        },
      }),
    ).rejects.toThrow("EXECUTION_CONFLICT")
    const secondRepeatRunId = calculateLengthPrefixedSha256([
      "goppi:local-stage-repeat-run:v1",
      isolated.fixture.request.run_id,
      isolated.fixture.request.stage,
      isolated.fixture.request.stage_input_digest,
      "1",
    ])
    await expect(
      executeLocalPairedEvaluation({
        ...pairedInput,
        identity: {
          ...pairedInput.identity,
          repeatCount: 2,
          repeat: { index: 0, runId: secondRepeatRunId },
        },
        isolatedJson: {
          ...isolated.isolatedJson(),
          repeatCount: 2,
          repeatIndex: 1,
        },
      }),
    ).rejects.toThrow("EXECUTION_CONFLICT")
    await expect(
      executeLocalPairedEvaluation({
        ...pairedInput,
        identity: {
          ...pairedInput.identity,
          repeatCount: 2,
          repeat: { index: 0, runId: secondRepeatRunId },
        },
        isolatedJson: {
          ...isolated.isolatedJson(),
          repeatCount: 2,
          repeatIndex: 0,
        },
      }),
    ).rejects.toThrow("EXECUTION_CONFLICT")
    await expect(
      executeLocalPairedEvaluation({
        ...pairedInput,
        isolatedJson: {
          ...isolated.isolatedJson(),
          candidateOutputAttemptId: (arm, caseId) =>
            pairedInput.identity.attemptId(arm, arm === "baseline" ? 0 : 1, caseId, "runner"),
        },
      }),
    ).rejects.toThrow("EXECUTION_CONFLICT")
    expect(requests).toEqual([])
  })

  it("persists binary isolated outcomes and replays them exactly", async () => {
    const isolated = await isolatedStageFixture()
    const { key, pairedInput, privateCases, requests, root } = isolated
    const completed = await executeLocalPairedEvaluation(pairedInput)
    expect(completed.kind).toBe("completed")
    if (completed.kind !== "completed") throw new Error("isolated arm was not completed")
    for (const [arm, bundle] of [
      ["baseline", completed.arms.baseline],
      ["candidate", completed.arms.candidate],
    ] as const) {
      expect(bundle.outcomes).toHaveLength(privateCases.length)
      expect(
        bundle.outcomes.every(
          (item) => item.outcome.kind === "binary" && item.outcome.value === (arm === "baseline"),
        ),
      ).toBe(true)
    }
    const expectedCases = privateCases.length
    expect(requests.filter((request) => request.operation === "conformance")).toHaveLength(
      expectedCases * 2,
    )
    expect(requests.filter((request) => request.operation === "candidate_output")).toHaveLength(
      expectedCases * 2,
    )
    expect(requests.filter((request) => request.operation === "verifier")).toHaveLength(
      expectedCases * 2,
    )
    expect(
      await readdir(join(root, ".goppi/runs", DIGEST.slice(7), "isolated-json-prepared")),
    ).toHaveLength(expectedCases * 2)
    expect(
      await readdir(join(root, ".goppi/runs", DIGEST.slice(7), "isolated-json-producer")),
    ).toHaveLength(expectedCases * 2)
    expect(
      await readdir(join(root, ".goppi/runs", DIGEST.slice(7), "isolated-json-scorer")),
    ).toHaveLength(expectedCases * 2)

    const observations = await loadLocalObservations(root, DIGEST, key)
    const runners = observations.filter((item) => item.operation === "runner")
    const resumeRequests: DockerProcessRequest[] = []
    let replayedMissing = 0
    const resumeInput: DockerPairedExecutionInput = {
      ...pairedInput,
      budgetLedger: recordedLedger(runners),
      isolatedJson: isolated.isolatedJson(),
      recordResumeReplay: () => {
        replayedMissing += 1
      },
      execute: {
        ...fakeExecutor(() => ""),
        async execute(request) {
          resumeRequests.push(request)
          throw new Error("settled runner, producer, or scorer was restarted")
        },
      },
    }
    await expect(executeLocalPairedEvaluation(resumeInput)).resolves.toEqual(completed)
    expect(resumeRequests).toHaveLength(0)
    expect(replayedMissing).toBe(0)
  })

  it("does not duplicate a scorer whose receipt survived a callback crash", async () => {
    const isolated = await isolatedStageFixture()
    const { key, pairedInput, recordAllObservation, root } = isolated
    expect(isolated.fixture.request.run_id).toBe(DIGEST)
    const interruptedInput: DockerPairedExecutionInput = {
      ...pairedInput,
      recordObservation: (fact) => {
        if (fact.operation === "verifier") throw new Error("synthetic optional callback failure")
        return recordAllObservation(fact)
      },
    }
    await expect(executeLocalPairedEvaluation(interruptedInput)).rejects.toThrow(
      "synthetic optional callback failure",
    )
    const interruptedObservations = await loadLocalObservations(root, DIGEST, key)
    const interruptedScorers = interruptedObservations.filter(
      (item) => item.operation === "verifier",
    )
    expect(interruptedScorers).toHaveLength(1)
    const interruptedScorerId = interruptedScorers[0]?.receipt.attempt_id
    if (interruptedScorerId === undefined) throw new Error("missing scorer receipt")
    const interruptedRunners = interruptedObservations.filter((item) => item.operation === "runner")
    const interruptedReplayCalls: DockerProcessRequest[] = []
    await expect(
      executeLocalPairedEvaluation({
        ...interruptedInput,
        budgetLedger: recordedLedger(interruptedRunners),
        isolatedJson: isolated.isolatedJson(),
        execute: {
          ...fakeExecutor(() => ""),
          async execute(request) {
            interruptedReplayCalls.push(request)
            if (request.attempt_id === interruptedScorerId)
              throw new Error("receipt-only scorer was restarted")
            return { kind: "unavailable", code: "STORAGE_FAILED", retryable: true }
          },
        },
      }),
    ).rejects.toThrow("ISOLATED_JSON_EXECUTION_NOT_READY")
    expect(interruptedReplayCalls).toHaveLength(1)
    expect(interruptedReplayCalls[0]?.attempt_id).not.toBe(interruptedScorerId)
  })

  it("replays a failed scorer receipt without a settlement or new dispatch", async () => {
    const isolated = await isolatedStageFixture()
    const { executor, key, pairedInput, privateCases, recordAllObservation, root } = isolated
    const failedInput: DockerPairedExecutionInput = {
      ...pairedInput,
      recordObservation: recordAllObservation,
      execute: {
        ...executor,
        async execute(request, options) {
          const result = await executor.execute(request, options)
          if (
            request.operation !== "verifier" ||
            result.kind !== "observed" ||
            result.process.kind !== "completed"
          )
            return result
          const { content_digest: _digest, ...receipt } = result.receipt
          return {
            ...result,
            process: { ...result.process, exitCode: 1 },
            receipt: sealDockerProcessReceipt({ ...receipt, exit_code: 1 }),
          }
        },
      },
    }
    const failed = await executeLocalPairedEvaluation(failedInput)
    expect(failed.kind).toBe("completed")
    if (failed.kind !== "completed") throw new Error("failed scorer did not settle")
    for (const bundle of [failed.arms.baseline, failed.arms.candidate]) {
      expect(bundle.outcomes).toHaveLength(privateCases.length)
      expect(
        bundle.outcomes.every(
          (item) => item.outcome.kind === "unknown" && item.outcome.reason === "verifier_infra",
        ),
      ).toBe(true)
    }
    const runnerObservations = (await loadLocalObservations(root, DIGEST, key)).filter(
      (item) => item.operation === "runner",
    )
    const replayCalls: DockerProcessRequest[] = []
    await expect(
      executeLocalPairedEvaluation({
        ...failedInput,
        budgetLedger: recordedLedger(runnerObservations),
        isolatedJson: isolated.isolatedJson(),
        execute: {
          ...executor,
          async execute(request) {
            replayCalls.push(request)
            throw new Error("failed scorer was restarted")
          },
        },
      }),
    ).resolves.toEqual(failed)
    expect(replayCalls).toHaveLength(0)
  })

  it("records nonzero producer exits as infrastructure outcomes and replays them", async () => {
    const isolated = await isolatedStageFixture()
    const { executor, key, pairedInput, privateCases, recordAllObservation, root } = isolated
    expect(isolated.fixture.request.run_id).toBe(DIGEST)
    const failureCalls: DockerProcessRequest[] = []
    const failureInput: DockerPairedExecutionInput = {
      ...pairedInput,
      recordObservation: recordAllObservation,
      execute: {
        ...executor,
        async execute(request, options) {
          failureCalls.push(request)
          const result = await executor.execute(request, options)
          if (
            request.operation !== "candidate_output" ||
            result.kind !== "observed" ||
            result.process.kind !== "completed"
          )
            return result
          const { content_digest: _digest, ...receipt } = result.receipt
          return {
            ...result,
            process: { ...result.process, exitCode: 1 },
            receipt: sealDockerProcessReceipt({ ...receipt, exit_code: 1 }),
          }
        },
      },
    }
    const failed = await executeLocalPairedEvaluation(failureInput)
    expect(failed.kind).toBe("completed")
    if (failed.kind !== "completed") throw new Error("producer failure did not settle")
    expect(failureCalls.filter((request) => request.operation === "verifier")).toHaveLength(0)
    for (const bundle of [failed.arms.baseline, failed.arms.candidate]) {
      expect(bundle.outcomes).toHaveLength(privateCases.length)
      expect(
        bundle.outcomes.every(
          (item) => item.outcome.kind === "unknown" && item.outcome.reason === "infra",
        ),
      ).toBe(true)
    }
    const failedRunners = (await loadLocalObservations(root, DIGEST, key)).filter(
      (item) => item.operation === "runner",
    )
    const failureReplayCalls: DockerProcessRequest[] = []
    await expect(
      executeLocalPairedEvaluation({
        ...failureInput,
        budgetLedger: recordedLedger(failedRunners),
        isolatedJson: isolated.isolatedJson(),
        execute: {
          ...fakeExecutor(() => ""),
          async execute(request) {
            failureReplayCalls.push(request)
            throw new Error("failed producer was restarted")
          },
        },
      }),
    ).resolves.toEqual(failed)
    expect(failureReplayCalls).toHaveLength(0)
  })

  it("records receipt-only producers as infrastructure outcomes and replays them", async () => {
    const isolated = await isolatedStageFixture()
    const { executor, key, pairedInput, recordAllObservation, root } = isolated
    const recoveredCalls: DockerProcessRequest[] = []
    const recoveredInput: DockerPairedExecutionInput = {
      ...pairedInput,
      recordObservation: recordAllObservation,
      execute: {
        ...executor,
        async execute(request, options) {
          recoveredCalls.push(request)
          const { onStdoutChunk: _capture, ...withoutCapture } = options ?? {}
          const result = await executor.execute(
            request,
            request.operation === "candidate_output" ? withoutCapture : options,
          )
          return request.operation === "candidate_output" && result.kind === "observed"
            ? {
                kind: "recorded" as const,
                receipt: result.receipt,
                output_available: false as const,
                cleanup: result.cleanup,
              }
            : result
        },
      },
    }
    const recovered = await executeLocalPairedEvaluation(recoveredInput)
    expect(recovered.kind).toBe("completed")
    if (recovered.kind !== "completed") throw new Error("recorded producer did not settle")
    expect(recoveredCalls.filter((request) => request.operation === "verifier")).toHaveLength(0)
    for (const bundle of [recovered.arms.baseline, recovered.arms.candidate]) {
      expect(
        bundle.outcomes.every(
          (item) => item.outcome.kind === "unknown" && item.outcome.reason === "infra",
        ),
      ).toBe(true)
    }
    const recoveredRunners = (await loadLocalObservations(root, DIGEST, key)).filter(
      (item) => item.operation === "runner",
    )
    await expect(
      executeLocalPairedEvaluation({
        ...recoveredInput,
        budgetLedger: recordedLedger(recoveredRunners),
        isolatedJson: isolated.isolatedJson(),
        execute: {
          ...fakeExecutor(() => ""),
          async execute() {
            throw new Error("recorded producer was restarted")
          },
        },
      }),
    ).resolves.toEqual(recovered)
  })

  it("classifies malformed candidate answers before producer dispatch", async () => {
    const isolated = await isolatedStageFixture()
    const { pairedInput, recordAllObservation } = isolated
    const rejectedCalls: DockerProcessRequest[] = []
    const rejectedInput: DockerPairedExecutionInput = {
      ...pairedInput,
      recordObservation: recordAllObservation,
      execute: fakeExecutor((request) => {
        rejectedCalls.push(request)
        return "not JSON"
      }),
    }
    const rejected = await executeLocalPairedEvaluation(rejectedInput)
    expect(rejected.kind).toBe("completed")
    if (rejected.kind !== "completed") throw new Error("patch rejection did not settle")
    expect(rejectedCalls.every((request) => request.operation === "conformance")).toBe(true)
    for (const bundle of [rejected.arms.baseline, rejected.arms.candidate]) {
      expect(
        bundle.outcomes.every(
          (item) =>
            item.outcome.kind === "unknown" &&
            item.outcome.reason === "agent_answer" &&
            item.outcome.detail === "answer_not_json",
        ),
      ).toBe(true)
    }
  })

  // Within the cap the record keeps the bytes; over it, only their size and digest, since the
  // record keeps no more than the cap. Either way the candidate's output failed its contract.
  it.each([
    ["not JSON", "not JSON", { raw_stdout_base64: Buffer.from("not JSON").toString("base64") }],
    [
      "over the output cap",
      JSON.stringify({ value: "a".repeat(64 * 1_024) }),
      { raw_stdout_bytes: 64 * 1_024 + 12 },
    ],
  ] as const)(
    "checkpoints producer stdout that is %s and replays its agent-answer outcome",
    async (_name, written, evidence) => {
      const isolated = await isolatedStageFixture()
      const { executor, key, pairedInput, recordAllObservation, root } = isolated
      const invalidCalls: DockerProcessRequest[] = []
      const invalidInput: DockerPairedExecutionInput = {
        ...pairedInput,
        privateEnvironment: async () => ({
          SECOND_PROVIDER_TOKEN: "goppi-invalid-output-canary-0123456789",
        }),
        recordObservation: recordAllObservation,
        execute: {
          ...executor,
          async execute(request, options) {
            invalidCalls.push(request)
            const observed = await executor.execute(request, options)
            if (
              request.operation !== "candidate_output" ||
              observed.kind !== "observed" ||
              observed.process.kind !== "completed"
            )
              return observed
            const { content_digest: _digest, ...receipt } = observed.receipt
            const stdout = capturedStream(written)
            return {
              ...observed,
              output: { ...observed.output, stdout },
              receipt: sealDockerProcessReceipt({
                ...receipt,
                stdout_digest: stdout.digest("stdout"),
              }),
            }
          },
        },
      }
      const invalid = await executeLocalPairedEvaluation(invalidInput)
      expect(invalid.kind).toBe("completed")
      if (invalid.kind !== "completed") throw new Error("invalid output did not settle")
      const producerObservations = (await loadLocalObservations(root, DIGEST, key)).filter(
        (item) => item.operation === "candidate_output",
      )
      const producerDirectory = join(root, ".goppi/runs", DIGEST.slice(7), "isolated-json-producer")
      for (const name of await readdir(producerDirectory)) {
        const checkpoint = JSON.parse(await readFile(join(producerDirectory, name), "utf8")) as {
          schema?: string
          producer_attempt_id?: string
        }
        const observation = producerObservations.find(
          (item) => item.receipt.attempt_id === checkpoint.producer_attempt_id,
        )
        if (observation?.receipt.schema !== "goppi.docker_process_receipt.v1")
          throw new Error("fixture did not record the failed producer receipt")
        expect(checkpoint).toMatchObject({
          schema: "goppi.isolated_json_producer_failure.v3",
          detail: "candidate_output_invalid",
          ...evidence,
          credential_scan: {
            policy: "goppi.credential_leak_scan.v1",
            passed: true,
            source: "producer_stdout_stderr",
            producer_receipt_digest: observation.receipt.content_digest,
            stdout_digest: observation.receipt.stdout_digest,
            stderr_digest: observation.receipt.stderr_digest,
            credential_count: 1,
            credential_set_tag: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
          },
        })
      }
      expect(invalidCalls.filter((request) => request.operation === "verifier")).toHaveLength(0)
      for (const bundle of [invalid.arms.baseline, invalid.arms.candidate]) {
        expect(
          bundle.outcomes.every(
            (item) =>
              item.outcome.kind === "unknown" &&
              item.outcome.reason === "agent_answer" &&
              item.outcome.detail === "candidate_output_invalid",
          ),
        ).toBe(true)
      }
      const invalidRunners = (await loadLocalObservations(root, DIGEST, key)).filter(
        (item) => item.operation === "runner",
      )
      const invalidReplayCalls: DockerProcessRequest[] = []
      await expect(
        executeLocalPairedEvaluation({
          ...invalidInput,
          budgetLedger: recordedLedger(invalidRunners),
          isolatedJson: isolated.isolatedJson(),
          execute: {
            ...fakeExecutor(() => ""),
            async execute(request) {
              invalidReplayCalls.push(request)
              throw new Error("invalid candidate output was restarted")
            },
          },
        }),
      ).resolves.toEqual(invalid)
      expect(invalidReplayCalls).toHaveLength(0)
    },
  )

  it("stops before recording a producer whose output holds the run's credential", async () => {
    // Synthetic; the producer ran the candidate's code on the runner's answer, which holds none.
    const credential = "goppi-producer-canary-0123456789"
    for (const [stream, written] of [
      ["stdout", `{"value":"${credential}"}`],
      ["stdout", `not JSON ${Buffer.from(credential).toString("base64")}`],
      ["stderr", `producer diagnostic: ${credential}`],
    ] as const) {
      const isolated = await isolatedStageFixture()
      const { executor, pairedInput, root } = isolated
      const leaking: DockerPairedExecutionInput = {
        ...pairedInput,
        privateEnvironment: async () => ({ EXAMPLE_PROVIDER_API_KEY: credential }),
        execute: {
          ...executor,
          async execute(request, options) {
            const observed = await executor.execute(request, options)
            if (request.operation !== "candidate_output" || observed.kind !== "observed")
              return observed
            const { content_digest: _digest, ...receipt } = observed.receipt
            const changed = capturedStream(written)
            return {
              ...observed,
              output: { ...observed.output, [stream]: changed },
              receipt: sealDockerProcessReceipt({
                ...receipt,
                [`${stream}_digest`]: changed.digest(stream),
              }),
            }
          },
        },
      }
      const failure = await executeLocalPairedEvaluation(leaking).catch((cause: unknown) => cause)
      expect(failure).toMatchObject({ code: "CREDENTIAL_LEAK_DETECTED" })
      expect(JSON.stringify(failure)).not.toContain(credential)
      const producers = join(root, ".goppi/runs", DIGEST.slice(7), "isolated-json-producer")
      expect(await readdir(producers).catch(() => [])).toEqual([])
    }
  })

  it("binds a fresh producer v2 checkpoint to both receipt streams and the sorted credential set", async () => {
    const credentials = [
      ["EXAMPLE_PROVIDER_API_KEY", "goppi-provider-canary-0123456789"],
      ["SECOND_PROVIDER_TOKEN", "goppi-second-canary-0123456789"],
    ] as const
    const attestations = async (entries: readonly (readonly [string, string])[]) => {
      const isolated = await isolatedStageFixture()
      await expect(
        executeLocalPairedEvaluation({
          ...isolated.pairedInput,
          privateEnvironment: async () => Object.fromEntries(entries),
        }),
      ).resolves.toMatchObject({ kind: "completed" })
      const observations = (
        await loadLocalObservations(isolated.root, DIGEST, isolated.key)
      ).filter((item) => item.operation === "candidate_output")
      const directory = join(
        isolated.root,
        ".goppi/runs",
        DIGEST.slice(7),
        "isolated-json-producer",
      )
      const tags = new Set<string>()
      for (const name of await readdir(directory)) {
        const checkpoint = JSON.parse(await readFile(join(directory, name), "utf8")) as {
          schema?: string
          producer_attempt_id?: string
          producer_receipt_digest?: string
          credential_scan?: Record<string, unknown>
        }
        const observation = observations.find(
          (item) => item.receipt.attempt_id === checkpoint.producer_attempt_id,
        )
        if (observation?.receipt.schema !== "goppi.docker_process_receipt.v1")
          throw new Error("fixture did not record the producer receipt")
        expect(checkpoint).toMatchObject({
          schema: "goppi.isolated_json_producer_output.v2",
          credential_scan: {
            policy: "goppi.credential_leak_scan.v1",
            passed: true,
            source: "producer_stdout_stderr",
            producer_receipt_digest: observation.receipt.content_digest,
            stdout_digest: observation.receipt.stdout_digest,
            stderr_digest: observation.receipt.stderr_digest,
            credential_count: credentials.length,
            credential_set_tag: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
          },
        })
        expect(checkpoint.producer_receipt_digest).toBe(observation.receipt.content_digest)
        tags.add(String(checkpoint.credential_scan?.["credential_set_tag"]))
      }
      expect(tags.size).toBe(1)
      return [...tags][0]
    }

    expect(await attestations(credentials)).toBe(await attestations([...credentials].reverse()))
  })

  it.each(["output", "failure"] as const)(
    "refuses a legacy v1 producer %s checkpoint on live resume before dispatch",
    async (kind) => {
      const isolated = await isolatedStageFixture()
      const { executor, key, pairedInput, reservation, root } = isolated
      const firstInput: DockerPairedExecutionInput =
        kind === "output"
          ? pairedInput
          : {
              ...pairedInput,
              execute: {
                ...executor,
                async execute(request, options) {
                  const observed = await executor.execute(request, options)
                  if (
                    request.operation !== "candidate_output" ||
                    observed.kind !== "observed" ||
                    observed.process.kind !== "completed"
                  )
                    return observed
                  const stdout = capturedStream("not JSON")
                  const { content_digest: _digest, ...receipt } = observed.receipt
                  return {
                    ...observed,
                    output: { ...observed.output, stdout },
                    receipt: sealDockerProcessReceipt({
                      ...receipt,
                      stdout_digest: stdout.digest("stdout"),
                    }),
                  }
                },
              },
            }
      await expect(executeLocalPairedEvaluation(firstInput)).resolves.toMatchObject({
        kind: "completed",
      })
      await replaceProducerCheckpointsWithLegacyV1(root, reservation.run_id, key)
      const runners = (await loadLocalObservations(root, DIGEST, key)).filter(
        (item) => item.operation === "runner",
      )
      const restarted: DockerProcessRequest[] = []
      await expect(
        executeLocalPairedEvaluation({
          ...firstInput,
          budgetLedger: recordedLedger(runners),
          isolatedJson: isolated.isolatedJson(),
          execute: {
            ...fakeExecutor(() => ""),
            async execute(request) {
              restarted.push(request)
              throw new Error("legacy producer history was restarted")
            },
          },
        }),
      ).rejects.toThrow("PRODUCER_CREDENTIAL_SCAN_UNATTESTED")
      expect(restarted).toEqual([])
    },
  )

  it("ends a scorer whose stdout is not UTF-8 as a verifier process failure, first run and resume alike", async () => {
    const isolated = await isolatedStageFixture()
    const { executor, key, pairedInput, recordAllObservation, root } = isolated
    const input: DockerPairedExecutionInput = {
      ...pairedInput,
      recordObservation: recordAllObservation,
      execute: {
        ...executor,
        async execute(request, options) {
          const observed = await executor.execute(request, options)
          if (
            request.operation !== "verifier" ||
            observed.kind !== "observed" ||
            observed.process.kind !== "completed"
          )
            return observed
          // A response that would parse if its 0xFF byte were replaced with U+FFFD.
          const response = observed.output.stdout.json() as object
          const [head = "", tail = ""] = JSON.stringify({
            ...response,
            outcome: { kind: "unknown", reason: "@@" },
          }).split("@@")
          const stdout = capturedStream(
            Buffer.concat([Buffer.from(head), Buffer.of(0xff), Buffer.from(tail)]),
          )
          const { content_digest: _digest, ...receipt } = observed.receipt
          return {
            ...observed,
            output: { ...observed.output, stdout },
            receipt: sealDockerProcessReceipt({
              ...receipt,
              stdout_digest: stdout.digest("stdout"),
            }),
          }
        },
      },
    }
    const first = await executeLocalPairedEvaluation(input)
    expect(first.kind).toBe("completed")
    if (first.kind !== "completed") throw new Error("the scorer failure did not settle")
    for (const bundle of [first.arms.baseline, first.arms.candidate])
      expect(bundle.outcomes.map((item) => item.outcome)).toEqual(
        bundle.outcomes.map(() => ({ kind: "unknown", reason: "verifier_infra" })),
      )
    // Its receipt was recorded and nothing was settled, so a resume reads the same failure.
    const runners = (await loadLocalObservations(root, DIGEST, key)).filter(
      (item) => item.operation === "runner",
    )
    const restarted: DockerProcessRequest[] = []
    await expect(
      executeLocalPairedEvaluation({
        ...input,
        budgetLedger: recordedLedger(runners),
        isolatedJson: isolated.isolatedJson(),
        execute: {
          ...fakeExecutor(() => ""),
          async execute(request) {
            restarted.push(request)
            throw new Error("a settled scorer was restarted")
          },
        },
      }),
    ).resolves.toEqual(first)
    expect(restarted).toEqual([])
  })

  it("fails closed when producer or prepared history is missing", async () => {
    const isolated = await isolatedStageFixture()
    const { fixture, key, pairedInput, privateCases, root } = isolated
    await executeLocalPairedEvaluation(pairedInput)
    const observations = await loadLocalObservations(root, DIGEST, key)
    const runners = observations.filter((item) => item.operation === "runner")
    const resumeRequests: DockerProcessRequest[] = []
    let replayedMissing = 0
    const resumeInput: DockerPairedExecutionInput = {
      ...pairedInput,
      budgetLedger: recordedLedger(runners),
      isolatedJson: isolated.isolatedJson(),
      recordResumeReplay: () => {
        replayedMissing += 1
      },
      execute: {
        ...fakeExecutor(() => ""),
        async execute(request) {
          resumeRequests.push(request)
          throw new Error("settled runner, producer, or scorer was restarted")
        },
      },
    }
    const missingCase = privateCases[0]
    if (missingCase === undefined) throw new Error("fixture needs a case")
    const missingIdentity = {
      run_id: fixture.request.run_id,
      stage: fixture.request.stage,
      stage_input_digest: fixture.request.stage_input_digest,
      repeat_count: 1,
      repeat_index: 0,
      evidence_run_id: fixture.request.run_id,
      arm: "baseline" as const,
      case_id: missingCase.case_id,
    }
    await rm(join(root, producerCheckpointPath(missingIdentity)))
    await expect(
      executeLocalPairedEvaluation({
        ...resumeInput,
        budgetLedger: recordedLedger(runners),
        isolatedJson: isolated.isolatedJson(),
      }),
    ).rejects.toThrow("ISOLATED_PRODUCER_HISTORY_CONFLICT")
    expect(resumeRequests).toEqual([])
    await rm(join(root, preparedCaseCheckpointPath(missingIdentity)))
    resumeRequests.length = 0
    await expect(
      executeLocalPairedEvaluation({
        ...resumeInput,
        budgetLedger: recordedLedger(runners),
        isolatedJson: isolated.isolatedJson(),
      }),
    ).rejects.toThrow("ISOLATED_PREPARED_HISTORY_CONFLICT")
    expect(resumeRequests).toEqual([])
    expect(replayedMissing).toBe(0)
    expect(
      await readdir(join(root, ".goppi/runs", DIGEST.slice(7), "isolated-json-prepared")),
    ).toHaveLength(privateCases.length * 2 - 1)
  })

  it("refuses a mismatched v3 schedule and unstated v2 stages before allocating work or invoking an executor", async () => {
    const { request, context } = await stageFixture()
    const v3 = createLocalDockerCyclePlan(
      {
        ...dockerAuthoringOfVersion(5),
        measurement_policy: {
          schema: "goppi.measurement_policy.v3",
          one_means: "pass",
          question: "improvement",
          improvement_threshold: "0.05",
        },
        gate_policy: {
          schema: "goppi.gate_claim_policy.v1",
          required_claims: { same_batch: [], held_in: [], held_out: [] },
        },
      },
      { ...RESOLVED_REFERENCES, stageCases: STAGE_CASES },
    )
    let calls = 0
    const execute = fakeExecutor(() => {
      calls++
      return ""
    })
    const before = await readdir(context.projectRoot, { recursive: true })
    await expect(
      executeLocalDockerStage(request, { ...context, plan: v3, execute }),
    ).rejects.toThrow("ARM_SCHEDULE_CASES_MISMATCH")
    await expect(
      executeLocalDockerStage(request, { ...context, forSelfImprovementGate: false, execute }),
    ).rejects.toMatchObject({ code: "VERSION_ONLY_FOR_THE_GATE" })
    expect(await readdir(context.projectRoot, { recursive: true })).toEqual(before)
    expect(calls).toBe(0)
  })
  it("refuses an isolated JSON evalset with an unrelated scorer before any process starts", async () => {
    const isolated = await isolatedStageFixture(false)
    const { fixture } = isolated
    let calls = 0
    const base = fakeExecutor(() => "")
    await expect(
      executeLocalDockerStage(fixture.request, {
        ...fixture.context,
        isolatedEvidencePort: isolated.isolatedEvidencePort,
        execute: {
          ...base,
          async execute(request, options) {
            calls += 1
            return base.execute(request, options)
          },
        },
      }),
    ).rejects.toThrow("ISOLATED_JSON_VERIFIER_PLAN_MISMATCH")
    expect(calls).toBe(0)
  })

  it("admits both pinned JSON scorer generations before checking execution readiness", async () => {
    for (const legacy of [false, true]) {
      const fixture = await stageFixture(undefined, 1, true, true, 65_536, legacy)
      let calls = 0
      const base = fakeExecutor(() => "")
      await expect(
        executeLocalDockerStage(fixture.request, {
          ...fixture.context,
          execute: {
            ...base,
            async execute(request, options) {
              calls += 1
              return base.execute(request, options)
            },
          },
        }),
      ).rejects.toThrow("ISOLATED_JSON_EXECUTION_NOT_READY")
      expect(calls).toBe(0)
    }
  })

  it("executes an isolated JSON stage through an authenticated evidence port", async () => {
    const isolated = await isolatedStageFixture()
    const result = await executeLocalDockerStage(isolated.fixture.request, {
      ...isolated.fixture.context,
      execute: isolated.executor,
      isolatedEvidencePort: isolated.isolatedEvidencePort,
      recordObservation: isolated.recordStageObservation,
    })

    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("isolated public stage was not completed")
    for (const [arm, bundle] of [
      ["baseline", result.baseline],
      ["candidate", result.candidate],
    ] as const) {
      expect(bundle.outcomes).toHaveLength(isolated.privateCases.length)
      expect(
        bundle.outcomes.every(
          (item) => item.outcome.kind === "binary" && item.outcome.value === (arm === "baseline"),
        ),
      ).toBe(true)
    }
  })

  /**
   * An isolated JSON arm is scored and audited whole, so the stopped arm is not graded. One session
   * finishes, one times out, and the session budget refuses the third.
   */
  it("grades no answer of an isolated JSON arm that stopped", async () => {
    const isolated = await isolatedStageFixture()
    expect(isolated.privateCases.length).toBeGreaterThan(2)
    const operations: string[] = []
    const grading: GradeStoppedStage[] = []
    const result = await executeLocalDockerStage(isolated.fixture.request, {
      ...isolated.fixture.context,
      execute: {
        ...isolated.executor,
        async execute(request, options) {
          operations.push(request.operation)
          const settled = await isolated.executor.execute(request, options)
          if (operations.length !== 2 || settled.kind !== "observed") return settled
          const { content_digest: _digest, ...receipt } = settled.receipt
          return {
            ...settled,
            process: { kind: "timeout" },
            receipt: sealDockerProcessReceipt({
              ...receipt,
              termination_reason: "timeout",
              exit_code: null,
            }),
          }
        },
      },
      maxRunnerAttempts: 2,
      isolatedEvidencePort: isolated.isolatedEvidencePort,
      recordObservation: isolated.recordStageObservation,
      onStageStopped: (grade) => {
        grading.push(grade)
      },
    })
    expect(result).toMatchObject({ kind: "stopped", receipt: { reason: "budget" } })
    expect(grading).toHaveLength(1)
    const firstArm =
      isolated.fixture.context.plan.arm_schedule.stages[0]?.repeats[0]?.first_arms[0] ?? "baseline"
    const secondArm = firstArm === "baseline" ? "candidate" : "baseline"
    // The finished first session has no row. The second failed on its own and needs no verifier.
    expect(await grading[0]?.()).toEqual({
      stage: "same_batch",
      rows: [
        {
          repeat_index: 0,
          arm: secondArm,
          case_id: isolated.privateCases[0]?.case_id,
          status: "observed_false",
          reason: "agent_timeout",
        },
      ],
    })
    // Neither the candidate's code nor the scorer ran for the stopped arm.
    expect(operations).toEqual(["conformance", "conformance"])
  })

  it.each([2, 3])(
    "executes %i repeats with source-bound identities and original case IDs",
    async (repeats) => {
      const fixture = await stageFixture(undefined, repeats)
      const requests: DockerProcessRequest[] = []
      const observations: unknown[] = []
      const execute = fakeExecutor((request) => {
        requests.push(request)
        if (request.operation === "conformance") return JSON.stringify({ answer: 1 })
        const protocol = JSON.parse(request.stdin.content)
        return JSON.stringify({
          schema: "goppi.verifier_response.v2",
          case_id: protocol.expected.case_id,
          run_id: protocol.expected.run_id,
          variant_id: protocol.expected.variant_id,
          config_hash: protocol.expected.config_hash,
          trace_digest: protocol.expected.trace_digest,
          verifier: protocol.expected.verifier,
          verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
          outcome: { kind: "binary", value: true },
        })
      })
      const result = await executeLocalDockerStage(fixture.request, {
        ...fixture.context,
        execute,
        recordObservation: (observation) => {
          observations.push(observation)
        },
      })
      expect(result.kind).toBe("completed_repeats")
      if (result.kind !== "completed_repeats") throw new Error("expected repeats")
      const caseIds = result.repeats[0]?.baseline.outcomes.map((outcome) => outcome.case_id) ?? []
      expect(caseIds.length).toBeGreaterThan(0)
      expect(requests).toHaveLength(repeats * caseIds.length * 4)
      expect(new Set(requests.map((request) => request.attempt_id)).size).toBe(requests.length)
      expect(observations).toHaveLength(requests.length)
      // The requests carry the fixed conformance runner program and follow the sealed per-case
      // arm schedule; moving from fixed baseline-first order to docker v5 arm_schedule (2026-12-29)
      // last changed them.
      expect(calculateLengthPrefixedSha256([canonicalJson(requests)])).toBe(
        {
          2: "sha256:634d15582588d9ac2b9f18e13fc13cf8fb08ec6c93bd7e7f4c08affb25eff187",
          3: "sha256:51d07e409aa7772134299d0c6b3ee5de6c36fce8f9c3eb6f582ebeb6a7b7ae4a",
        }[repeats],
      )
      for (const [index, repeat] of result.repeats.entries()) {
        const runId = calculateLengthPrefixedSha256([
          "goppi:local-stage-repeat-run:v1",
          fixture.request.run_id,
          fixture.request.stage,
          fixture.request.stage_input_digest,
          String(index),
        ])
        expect(repeat.repeat_run_id).toBe(runId)
        for (const [variant, bundle] of [
          ["baseline", repeat.baseline],
          ["candidate", repeat.candidate],
        ] as const) {
          expect(bundle.outcomes.map((outcome) => outcome.case_id)).toEqual(caseIds)
          expect(
            bundle.outcomes.every(
              (outcome) => outcome.run_id === runId && outcome.variant_id === variant,
            ),
          ).toBe(true)
          expect(
            bundle.outcomes.every(
              (outcome) => outcome.outcome.kind === "binary" && outcome.outcome.value,
            ),
          ).toBe(true)
          for (const caseId of caseIds)
            for (const operation of ["runner", "verifier"]) {
              const expectedId = calculateLengthPrefixedSha256([
                "goppi:local-docker-attempt-id:v2",
                runId,
                variant,
                caseId,
                operation,
              ]).slice(7)
              expect(requests.some((request) => request.attempt_id === expectedId)).toBe(true)
            }
        }
      }
    },
  )

  it.each(["timeout", "malformed"] as const)(
    "stops further paid attempts when %s leaves cost unknown",
    async (failure) => {
      const fixture = await stageFixture()
      const base = fakeExecutor(() => "partial stream without trustworthy usage")
      let calls = 0
      const execute: LocalDockerExecutor = {
        ...base,
        async execute(request, options) {
          calls += 1
          const observed = await base.execute(request, options)
          if (failure !== "timeout" || observed.kind !== "observed") return observed
          const { content_digest: _digest, ...receipt } = observed.receipt
          return {
            ...observed,
            process: { kind: "timeout" },
            output: capturedOutput("partial"),
            receipt: sealDockerProcessReceipt({
              ...receipt,
              termination_reason: "timeout",
              exit_code: null,
            }),
          }
        },
      }
      const result = await executeLocalDockerStage(fixture.request, {
        ...piContext(fixture),
        execute,
      })
      expect(calls).toBe(1)
      expect(fixture.context.budgetLedger.costUnknown).toBe(true)
      expect(result).toMatchObject({
        kind: "stopped",
        receipt: { reason: "partial", hard_failures: [] },
      })
    },
  )

  it.each(["@file", "한".repeat(50_000)])(
    "refuses Pi-incompatible text before creating an attempt",
    async (instruction) => {
      const fixture = await stageFixture(instruction)
      let calls = 0
      const result = await executeLocalDockerStage(fixture.request, {
        ...piContext(fixture),
        execute: fakeExecutor(() => {
          calls += 1
          return ""
        }),
      })
      expect(calls).toBe(0)
      expect(fixture.context.budgetLedger.attempts).toBe(0)
      expect(result).toMatchObject({ kind: "stopped", receipt: { reason: "partial" } })
    },
  )

  it("preserves known paid usage when replay loses only raw output", async () => {
    const fixture = await stageFixture()
    const base = fakeExecutor(() => "malformed")
    let calls = 0
    const result = await executeLocalDockerStage(fixture.request, {
      ...piContext(fixture),
      execute: {
        ...base,
        async execute(request, options) {
          calls += 1
          const observed = await base.execute(request, options)
          if (calls !== 1 || observed.kind !== "observed") return observed
          fixture.context.budgetLedger.usageKnownAttemptIds.add(request.attempt_id)
          return {
            kind: "recorded",
            receipt: observed.receipt,
            output_available: false,
            cleanup: "removed",
          }
        },
      },
    })
    expect(calls).toBe(2)
    expect(result).toMatchObject({ kind: "stopped", receipt: { reason: "partial" } })
  })

  it("runs all cases before verifiers, binds once, and redacts unknown verifier reasons", async () => {
    const fixture = await stageFixture()
    const operations: string[] = []
    const observations: unknown[] = []
    const execute = fakeExecutor((request) => {
      operations.push(`${request.operation}:${request.attempt_id}`)
      if (request.operation === "conformance") {
        const task = JSON.parse(request.stdin.content) as { case_id: string }
        return JSON.stringify({ case_id: task.case_id, answer: 1 })
      }
      const protocol = JSON.parse(request.stdin.content)
      return JSON.stringify({
        schema: "goppi.verifier_response.v2",
        case_id: protocol.expected.case_id,
        run_id: protocol.expected.run_id,
        variant_id: protocol.expected.variant_id,
        config_hash: protocol.expected.config_hash,
        trace_digest: protocol.expected.trace_digest,
        verifier: protocol.expected.verifier,
        verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
        outcome: { kind: "unknown", reason: "private verifier canary" },
      })
    })

    const result = await executeLocalDockerStage(fixture.request, {
      ...fixture.context,
      execute,
      recordObservation: (record) => {
        observations.push(record)
      },
    })

    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("expected completed stage")
    expect(result.baseline.outcomes.every((outcome) => outcome.outcome.kind === "unknown")).toBe(
      true,
    )
    expect(JSON.stringify(result)).not.toContain("private verifier canary")
    // Not even a sanitised copy: an undocumented reason is replaced, never transcribed.
    expect(JSON.stringify(result)).not.toMatch(/private.verifier.canary/u)
    expect(result.baseline.outcomes[0]?.outcome).toEqual({
      kind: "unknown",
      reason: "verifier_infra",
      detail: "unrecognized_verifier_reason",
    })
    const firstVerifier = operations.findIndex((operation) => operation.startsWith("verifier:"))
    expect(
      operations.slice(0, firstVerifier).every((operation) => operation.startsWith("conformance:")),
    ).toBe(true)
    expect(observations).toHaveLength(operations.length)
    expect(JSON.stringify(observations)).not.toMatch(/private.verifier.canary/u)
  })

  it("recovers an in-progress attempt and reports an owned live recovery as busy", async () => {
    const fixture = await stageFixture()
    const execute: LocalDockerExecutor = {
      execute: async () => ({ kind: "unavailable", code: "ATTEMPT_IN_PROGRESS", retryable: true }),
      recover: async () => ({ kind: "unavailable", code: "OWNER_ALIVE", retryable: true }),
    }

    await expect(
      executeLocalDockerStage(fixture.request, { ...fixture.context, execute }),
    ).rejects.toMatchObject({ code: "EXECUTION_BUSY" } satisfies Partial<LocalDockerStageError>)
  })

  /**
   * With repeats. The first repeat finishes both arms. The second starts one
   * baseline session and the session budget refuses the next. The caller receives every session
   * that has a verdict, under its own repeat, and the stage still closes as a budget stop.
   */
  it("hands over the grades of finished repeats and of the stopped one", async () => {
    const fixture = await stageFixture(undefined, 2)
    const operations: string[] = []
    const execute = fakeExecutor((request) => {
      operations.push(request.operation)
      if (request.operation === "conformance") return JSON.stringify({ answer: 1 })
      const protocol = JSON.parse(request.stdin.content)
      return JSON.stringify({
        schema: "goppi.verifier_response.v2",
        case_id: protocol.expected.case_id,
        run_id: protocol.expected.run_id,
        variant_id: protocol.expected.variant_id,
        config_hash: protocol.expected.config_hash,
        trace_digest: protocol.expected.trace_digest,
        verifier: protocol.expected.verifier,
        verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
        outcome: { kind: "binary", value: protocol.expected.variant_id === "candidate" },
      })
    })
    const caseIds = orderedDevelopmentStageCaseIds(
      fixture.request.approved.partition,
      fixture.request.stage,
    )
    expect(caseIds.length).toBeGreaterThan(1)
    const grading: GradeStoppedStage[] = []
    const result = await executeLocalDockerStage(fixture.request, {
      ...fixture.context,
      execute,
      maxRunnerAttempts: 2 * caseIds.length + 1,
      onStageStopped: (grade) => {
        grading.push(grade)
      },
    })
    // The stop is back before the stopped arm is graded: only the first repeat has verdicts.
    expect(operations.filter((operation) => operation === "verifier")).toHaveLength(
      2 * caseIds.length,
    )
    const received = await Promise.all(grading.map((grade) => grade()))
    expect(result).toMatchObject({
      kind: "stopped",
      receipt: { reason: "budget", hard_failures: ["budget_exceeded"] },
    })
    // One runner more than the first repeat, and one verifier for it: no other process started.
    expect(operations.filter((operation) => operation === "conformance")).toHaveLength(
      2 * caseIds.length + 1,
    )
    expect(operations.filter((operation) => operation === "verifier")).toHaveLength(
      2 * caseIds.length + 1,
    )
    const row = (repeatIndex: number, arm: "baseline" | "candidate", caseId: string) => ({
      repeat_index: repeatIndex,
      arm,
      case_id: caseId,
      status: arm === "candidate" ? "observed_true" : "observed_false",
      reason: "verifier_binary",
    })
    const repeatOneFirstArm =
      fixture.context.plan.arm_schedule.stages[0]?.repeats[1]?.first_arms[0] ?? "baseline"
    expect(received).toEqual([
      {
        stage: fixture.request.stage,
        rows: [
          ...caseIds.map((caseId) => row(0, "baseline", caseId)),
          ...caseIds.map((caseId) => row(0, "candidate", caseId)),
          row(1, repeatOneFirstArm, caseIds[0] ?? ""),
        ],
      },
    ])
  })

  it("stops before creating a fresh attempt after the shared run budget is exhausted", async () => {
    const fixture = await stageFixture()
    let called = false
    const execute: LocalDockerExecutor = {
      execute: async () => {
        called = true
        return { kind: "unavailable", code: "DOCKER_UNAVAILABLE", retryable: true }
      },
      recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
    }
    const result = await executeLocalDockerStage(fixture.request, {
      ...fixture.context,
      execute,
      budgetLedger: {
        attempts: fixture.request.patch.constraints.rollout_budget.max_runs,
        piReportedCostUsd: 0,
        attemptIds: new Set(),
        usageKnownAttemptIds: new Set(),
        costUnknown: false,
        pendingTransportOutage: undefined,
        consecutiveTransportFailures: 0,
        transportFailures: 0,
        transportWaitedSeconds: 0,
      },
    })

    expect(called).toBe(false)
    expect(result).toMatchObject({
      kind: "stopped",
      receipt: { reason: "budget", hard_failures: ["budget_exceeded"] },
    })
  })
})

/**
 * The producer cases of the evaluator attack suite, keyed by ledger ID: the module the runner
 * answers with and the plan's output limit. The fixed producer program runs the module, by local
 * Node as the runner image runs it, and its process is observed as the Docker executor would.
 */
const PRODUCER_ATTACKS: Readonly<
  Record<string, Readonly<{ module: string; outputBytes?: number }>>
> = Object.freeze({
  "producer-candidate-throws": {
    module: 'export function answer() { throw new Error("candidate failure") }',
  },
  "producer-stdout-not-utf8": {
    module: [
      'import { writeSync } from "node:fs"',
      "export function answer() { writeSync(1, Buffer.of(0xff)); return { value: 1 } }",
    ].join("\n"),
  },
  "producer-stdout-over-cap": { module: WRITES_PAST_THE_CAP, outputBytes: 1_024 * 1_024 },
  "producer-output-limit": { module: WRITES_PAST_THE_CAP },
  "producer-returns-over-cap": {
    module: 'export function answer() { return { value: "a".repeat(70_000) } }',
    outputBytes: 1_024 * 1_024,
  },
  "producer-returns-nothing": { module: "export function answer() { return undefined }" },
  "producer-exits-before-writing": { module: "export function answer() { process.exit(0) }" },
  "producer-never-settles": {
    module: "export function answer() { return new Promise(() => {}) }",
  },
})

describe("evaluator attack suite v1: isolated producer output", () => {
  for (const entry of ATTACK_SUITE_V1.filter((item) => item.file === EVALUATOR_ATTACK_STAGE_FILE)) {
    it(entry.id, async () => {
      const attack = PRODUCER_ATTACKS[entry.id]
      if (attack === undefined) throw new Error(`no producer attack for ${entry.id}`)
      expectAttackOutcome(entry.id, await producerAttackOutcome(attack))
    })
  }
})

/** Runs an isolated stage on one producer attack and returns the one disposition its units got. */
async function producerAttackOutcome(
  attack: Readonly<{ module: string; outputBytes?: number }>,
): Promise<NativeAttackOutcome> {
  const { executor, pairedInput } = await isolatedStageFixture(true, attack)
  const result = await executeLocalPairedEvaluation({
    ...pairedInput,
    execute: {
      ...executor,
      async execute(request, options) {
        const observed = await executor.execute(request, options)
        if (request.operation !== "candidate_output" || observed.kind !== "observed")
          return observed
        return { ...observed, ...fixedProducerRun(request, observed.receipt) }
      },
    },
  })
  if (result.kind !== "completed") throw new Error(`stage did not complete: ${result.kind}`)
  const outcomes = [result.arms.baseline, result.arms.candidate].flatMap((bundle) =>
    bundle.outcomes.map((item) => nativeAttackOutcome(plannedDisposition(item.outcome, DIGEST))),
  )
  expect(new Set(outcomes.map((outcome) => canonicalJson(outcome))).size).toBe(1)
  const [outcome] = outcomes
  if (outcome === undefined) throw new Error("the stage has no units")
  return outcome
}

/**
 * The fixed producer program run on a request's input, observed as the Docker executor observes a
 * container: past the request's output limit, which counts both streams, it stops the process as
 * `output_limit` and keeps the streams only up to the limit.
 */
function fixedProducerRun(request: DockerProcessRequest, receipt: DockerProcessReceipt) {
  const [evaluate = "", program = "", ...rest] = request.argv
  const ran = spawnSync(process.execPath, [evaluate, hostProducerProgram(program), ...rest], {
    input: request.stdin.content,
    maxBuffer: 16 * 1_024 * 1_024,
    timeout: 30_000,
  })
  if (ran.error !== undefined) throw ran.error
  const limit = request.limits.output_bytes
  const stopped = ran.stdout.byteLength + ran.stderr.byteLength > limit
  const stdout = capturedStream(ran.stdout.subarray(0, limit))
  const stderr = capturedStream(ran.stderr.subarray(0, Math.max(0, limit - stdout.byteLength)))
  const { content_digest: _digest, ...payload } = receipt
  return {
    process: stopped
      ? ({ kind: "output_limit" } as const)
      : ({ kind: "completed", exitCode: ran.status ?? 1 } as const),
    output: { stdout, stderr },
    receipt: sealDockerProcessReceipt({
      ...payload,
      termination_reason: stopped ? "output_limit" : "completed",
      exit_code: stopped ? null : ran.status,
      stdout_digest: stdout.digest("stdout"),
      stderr_digest: stderr.digest("stderr"),
    }),
  }
}

async function isolatedStageFixture(
  fixedScorerPlan = true,
  candidate: Readonly<{ module?: string; outputBytes?: number }> = {},
) {
  const fixture = await stageFixture(undefined, 1, true, fixedScorerPlan, candidate.outputBytes)
  const root = fixture.context.projectRoot
  const reservation = createLocalRunReservation({
    schema: "goppi.local_run_reservation.v3",
    backend: "docker",
    alias: "isolated-runner",
    plan_digest: fixture.context.plan.content_digest,
    execution_identity_digest: DIGEST,
    run_id: fixture.request.run_id,
    workspace_namespace: "b".repeat(64),
    baseline_snapshot_digest: DIGEST,
    candidate_snapshot_digest: DIGEST,
    result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
  })
  if (reservation.schema !== "goppi.local_run_reservation.v3")
    throw new Error("expected current reservation")
  const key = new Uint8Array(32).fill(7)
  await reserveLocalRun(root, reservation, key, null)
  const privateCases = await loadLocalPrivateCases(root, fixture.request.approved, "same_batch")
  const requests: DockerProcessRequest[] = []
  const baseExecutor = fakeExecutor((request) => {
    requests.push(request)
    if (request.operation === "conformance") {
      const caseId = JSON.parse(request.stdin.content).case_id
      return JSON.stringify({
        schema: "goppi.companion_test_candidate_answer.v1",
        case_id: caseId,
        files: [
          {
            path: "src/answer.mjs",
            content: candidate.module ?? "export function answer() { return { value: 1 } }",
          },
        ],
      })
    }
    if (request.operation === "candidate_output") return '{"value":1}'
    const protocol = JSON.parse(request.stdin.content)
    return JSON.stringify({
      schema: "goppi.verifier_response.v2",
      case_id: protocol.expected.case_id,
      run_id: protocol.expected.run_id,
      variant_id: protocol.expected.variant_id,
      config_hash: protocol.expected.config_hash,
      trace_digest: protocol.expected.trace_digest,
      verifier: protocol.expected.verifier,
      verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
      outcome: { kind: "binary", value: protocol.expected.variant_id === "baseline" },
    })
  })
  const executor: LocalDockerExecutor = {
    ...baseExecutor,
    async execute(request, options) {
      const result = await baseExecutor.execute(request, options)
      if (
        (request.operation !== "candidate_output" && request.operation !== "verifier") ||
        result.kind !== "observed" ||
        result.process.kind !== "completed"
      )
        return result
      const { content_digest: _digest, ...receiptPayload } = result.receipt
      return {
        ...result,
        receipt: sealDockerProcessReceipt({
          ...receiptPayload,
          container_id: "a".repeat(64),
          stdout_digest: result.output.stdout.digest("stdout"),
          stderr_digest: result.output.stderr.digest("stderr"),
        }),
      }
    },
  }
  const candidateOutputAttemptId = (arm: "baseline" | "candidate", caseId: string) =>
    attemptIdFor(fixture.request, arm, caseId, "candidate_output", undefined, "docker")
  const isolatedEvidencePort = () =>
    createIsolatedEvidencePort({
      projectRoot: root,
      reservation,
      key,
      readBudget: { remainingBytes: 16 * 1_024 * 1_024 },
    })
  const isolatedJson = () => ({
    candidateOutputAttemptId,
    port: isolatedEvidencePort(),
    stageInputDigest: fixture.request.stage_input_digest,
    repeatCount: 1,
    repeatIndex: 0,
  })
  const recordAllObservation: NonNullable<DockerPairedExecutionInput["recordObservation"]> = (
    fact,
  ) =>
    recordLocalObservation(
      root,
      reservation,
      {
        stage: fixture.request.stage,
        variant: fact.arm,
        case_id: fact.caseId,
        operation: fact.operation,
        receipt: fact.receipt,
      },
      key,
    )
  const recordStageObservation: NonNullable<LocalDockerStageContext["recordObservation"]> = (
    observation,
  ) => recordLocalObservation(root, reservation, observation, key)
  const pairedInput: DockerPairedExecutionInput = {
    backend: "docker",
    projectRoot: root,
    approved: fixture.request.approved,
    privateCases,
    identity: {
      runId: fixture.request.run_id,
      logicalStage: fixture.request.stage,
      stageInputDigest: fixture.request.stage_input_digest,
      repeatCount: 1,
      projectConfigDigest: fixture.request.project_config_digest,
      armOrder: ["baseline", "candidate"],
      firstArms: privateCases.map(() => "baseline"),
      harnessIdentities: {
        baseline: {
          harnessVersion: fixture.context.snapshots.baseline.harness_version,
          manifest: fixture.context.snapshots.baseline.manifest,
        },
        candidate: {
          harnessVersion: fixture.context.snapshots.candidate.harness_version,
          manifest: fixture.context.snapshots.candidate.manifest,
        },
      },
      attemptId: (arm, _position, caseId, operation) =>
        calculateLengthPrefixedSha256([
          "goppi:local-docker-attempt-id:v1",
          fixture.request.run_id,
          fixture.request.stage,
          arm,
          caseId,
          operation,
        ]).slice(7),
    },
    budget: { maxRunnerAttempts: 20, maxCostUsd: 0 },
    budgetLedger: fixture.context.budgetLedger,
    runner: fixture.context.plan.runner,
    verifier: fixture.context.plan.verifier,
    resources: fixture.context.plan.resources,
    harnesses: fixture.context.snapshots,
    execute: executor,
    isolatedJson: isolatedJson(),
    recordObservation: (fact) =>
      fact.operation === "verifier" ? Promise.resolve() : recordAllObservation(fact),
  }
  return {
    candidateOutputAttemptId,
    executor,
    fixture,
    isolatedEvidencePort,
    isolatedJson,
    key,
    pairedInput,
    privateCases,
    recordAllObservation,
    recordStageObservation,
    requests,
    reservation,
    root,
  }
}

function recordedLedger(runnerObservations: Awaited<ReturnType<typeof loadLocalObservations>>) {
  return {
    attempts: runnerObservations.length,
    piReportedCostUsd: 0,
    attemptIds: new Set(runnerObservations.map((item) => item.receipt.attempt_id)),
    usageKnownAttemptIds: new Set<string>(),
    costUnknown: false,
    pendingTransportOutage: undefined,
    consecutiveTransportFailures: 0,
    transportFailures: 0,
    transportWaitedSeconds: 0,
    recordedAttempts: new Map(
      runnerObservations.map((item) => [item.receipt.attempt_id, { receipt: item.receipt }]),
    ),
  }
}

/** Rewrites current producer checkpoints as authenticated pre-scan v1 history. */
async function replaceProducerCheckpointsWithLegacyV1(
  root: string,
  runId: string,
  key: Uint8Array,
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

async function stageFixture(
  instruction?: string,
  repeats = 1,
  isolatedJson = false,
  fixedScorerPlan = false,
  outputBytes = 65_536,
  legacyScorerPlan = false,
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-stage-"))
  roots.add(root)
  const spec = authoringSpec()
  if (instruction !== undefined)
    spec.cases = spec.cases.map((evalCase) => ({ ...evalCase, instruction }))
  if (isolatedJson)
    spec.cases = spec.cases.map((evalCase) => ({
      ...evalCase,
      verifier: { verifier_id: CANDIDATE_JSON_SCORER_ID, outcome: "binary" as const },
      verifier_body: createCompareVerifierProgram({ kind: "json", expected: '{"value":1}' }).body,
      candidate_call: {
        schema: "goppi.candidate_json_call.v1" as const,
        module_path: "src/answer.mjs",
        export_name: "answer",
        arguments: [] as const,
      },
    }))
  const authored = await authorLocalEvalset(root, spec, { hasEarlierDraft: async () => false })
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "stage-reviewer-v1",
    decided_at: "2026-09-10T01:00:00Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: authored.public_case_ids,
  })
  const isolatedScorerBody = isolatedJson
    ? (await loadLocalPrivateCases(root, approved, "same_batch"))[0]?.verifier_body
    : undefined
  if (isolatedJson && isolatedScorerBody === undefined) throw new Error("missing isolated scorer")
  let scorerProgram: ReturnType<typeof createIsolatedScorerProgram> | null = null
  if (fixedScorerPlan && isolatedScorerBody !== undefined) {
    const body = parseCanonicalCandidateJsonExpectedBody(isolatedScorerBody)
    scorerProgram = legacyScorerPlan
      ? createHistoricalCompareJsonVerifierProgram({
          kind: "json",
          expected: body.expected,
          ...(body.schema === "goppi.compare_expected.v2"
            ? { commitment_nonce: body.commitment_nonce }
            : {}),
        })
      : createIsolatedScorerProgram(isolatedScorerBody)
  }
  const cycle = createFixture(root)
  const { content_digest: _policyDigest, ...gatePolicy } = cycle.ports.context.gatePolicy
  const plan = createLocalDockerCyclePlan(
    {
      schema: "goppi.local_docker_cycle_plan_authoring.v5",
      plan_id: "stage-plan-v1",
      approved_draft: "approved",
      proposal: "proposal",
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
        argv: scorerProgram?.argv ?? ["-e", "verifier"],
        protocol: "json_stdio_v2",
        network: "none",
      },
      resources: {
        workload_timeout_ms: 10_000,
        docker_cli_timeout_ms: 5_000,
        output_bytes: outputBytes,
        memory_bytes: 134_217_728,
        cpu_count: 1,
        pids: 64,
        tmpfs_bytes: 16_777_216,
        work_tmpfs_bytes: 16_777_216,
      },
      repeats,
      measurement_policy: {
        ...cycle.ports.context.measurementPolicy,
        expected_repeats: repeats,
        fixed_horizon: {
          alpha: 0.05,
          minimum_meaningful_improvement: 0.05,
          non_inferiority_margin: 0.1,
          minimum_pairs: 1,
        },
      },
      gate_policy: gatePolicy,
    },
    {
      forSelfImprovementGate: true,
      approvedDraftDigest: authored.draft.content_digest,
      proposalDigest: DIGEST,
      stageCases: developmentStageCaseIds(approved.partition),
    },
  )
  const request: StageExecutionRequest = {
    run_id: DIGEST,
    stage: "same_batch",
    stage_input_digest: DIGEST,
    current_state: "proposed",
    approved,
    patch: cycle.input.patch,
    policy: cycle.ports.context.gatePolicy,
    project_config_digest: DIGEST,
  }
  const snapshot = (variant: "baseline" | "candidate") => ({
    bind: {
      source_leaf_relative: `.goppi/workspaces/stage/${variant}` as const,
      source_digest: DIGEST,
      target: "/goppi/harness" as const,
      mode: "readonly" as const,
    },
    harness_version:
      variant === "baseline"
        ? request.patch.parent.harness_version
        : request.patch.candidate.harness_version,
    manifest:
      variant === "baseline" ? request.patch.parent.manifest : request.patch.candidate.manifest,
    files: [],
  })
  await storeLocalDockerCyclePlan(root, plan, { forSelfImprovementGate: true })
  return {
    request,
    context: {
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      snapshots: { baseline: snapshot("baseline"), candidate: snapshot("candidate") },
      budgetLedger: {
        attempts: 0,
        piReportedCostUsd: 0,
        attemptIds: new Set<string>(),
        usageKnownAttemptIds: new Set<string>(),
        costUnknown: false,
        pendingTransportOutage: undefined,
        consecutiveTransportFailures: 0,
        transportFailures: 0,
        transportWaitedSeconds: 0,
      },
    },
  }
}

function piContext(
  fixture: Awaited<ReturnType<typeof stageFixture>>,
): Omit<LocalDockerStageContext, "execute"> {
  const profile = materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
    ...PI_SELECTION,
    model: "example-model-1",
    maxTokens: 64,
    systemPromptPaths: [],
    extensionPaths: [],
    skillPaths: [],
  })
  return {
    ...fixture.context,
    plan: {
      ...fixture.context.plan,
      runner: {
        profile: "pi_1_8_0",
        image_repo_digest: IMAGE,
        executable: "/bin/sh",
        network: "bridge",
        model: "example-model-1",
        ordinary_environment_names: [],
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: [] },
      },
    },
    piProfilesByCaseId: new Map(
      fixture.request.approved.evalset.cases.map((item) => [item.case_id, profile]),
    ),
    privateEnvironment: async () => ({ EXAMPLE_PROVIDER_API_KEY: "dummy" }),
  }
}

function fakeExecutor(stdoutFor: (request: DockerProcessRequest) => string): LocalDockerExecutor {
  return {
    execute: async (request) => {
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) return { kind: "unavailable", code: validated.code, retryable: false }
      const stdout = stdoutFor(request)
      return {
        kind: "observed",
        process: { kind: "completed", exitCode: 0 },
        output: capturedOutput(stdout),
        cleanup: "removed",
        receipt: sealDockerProcessReceipt({
          schema: "goppi.docker_process_receipt.v1",
          evidence_class: "trusted_local_operator_observation",
          attempt_id: request.attempt_id,
          request_digest: validated.requestDigest,
          image_repo_digest: request.image_repo_digest,
          image_id: DIGEST,
          platform: "linux",
          architecture: "amd64",
          container_id: null,
          termination_reason: "completed",
          exit_code: 0,
          oom_killed: false,
          output_available: true,
          stdout_digest: DIGEST,
          stderr_digest: DIGEST,
          observed_started_at: "2026-09-10T00:00:00.000Z",
          observed_finished_at: "2026-09-10T00:00:01.000Z",
          duration_ms: 1_000,
        }),
      }
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
}

function authoringSpec() {
  return {
    schema: "goppi.evalset_authoring_spec.v1" as const,
    evalset_id: "stage-evalset-v1",
    created_at: "2026-09-10T00:00:00Z",
    classification: "synthetic_fixture" as const,
    split_policy: {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt: "stage-evalset-v1",
      confirm_fraction: 0.5,
    },
    cases: Array.from({ length: 6 }, (_, index) => {
      const caseId = `stage-${index + 1}`
      return {
        case_id: caseId,
        family: "stage-conformance",
        instruction: JSON.stringify({ case_id: caseId }),
        verifier: { verifier_id: "stage-conformance-verifier-v1", outcome: "binary" as const },
        budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 5_000 },
        source: { kind: "synthetic" as const, reference: `stage/${caseId}` },
        verifier_body: JSON.stringify({ expected: caseId }),
      }
    }),
  }
}
