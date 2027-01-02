import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  type ArmCapture,
  type ArmTerminalUnitContext,
  type ArmUnitTerminalFact,
  executeLocalArm,
} from "../../../src/application/live-execution/arm-execution.js"
import type { LocalExecutionProgressEvent } from "../../../src/application/live-execution/cancellation.js"
import { resumeBudgetLedger } from "../../../src/application/live-execution/cycle.js"
import { CANDIDATE_CODE_START_MARKER } from "../../../src/application/live-execution/fixed-programs.js"
import { loadLocalObservations } from "../../../src/application/live-execution/observation-store.js"
import {
  executeLocalPairedEvaluation,
  LocalDockerStageError,
  type LocalRolloutBudgetLedger,
  type PairedArm,
  type PairedExecutionInput,
  type PairedParsedOutcomeFact,
  type PairedProcessFact,
  type PairedSettledAnswerFact,
  type PairedTrajectoryCaptureFact,
} from "../../../src/application/live-execution/paired-execution.js"
import { PairedTrajectoryStoreError } from "../../../src/application/live-execution/paired-trajectory-store.js"
import {
  materializePiProfile,
  materializePiProfileForDescriptor,
} from "../../../src/application/live-execution/pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import {
  type LocalDockerCyclePlan,
  PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES,
  PI_DEFAULT_MAX_TRANSPORT_FAILURES,
  PI_DEFAULT_TRANSPORT_WAIT_SECONDS,
  PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS,
} from "../../../src/application/live-execution/plan.js"
import type {
  TransportWaitPorts,
  TransportWaitRecord,
} from "../../../src/application/live-execution/transport-wait.js"
import { calculateTraceDigest } from "../../../src/binding/trace-digest.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import {
  approveLocalEvalset,
  authorLocalEvalset,
  loadLocalPrivateCases,
} from "../../../src/evalset/local-authoring.js"
import { calculateVerifierLogicDigest } from "../../../src/evalset/private-explore-contracts.js"
import { plannedDisposition } from "../../../src/measurement/planned-disposition.js"
import { DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES } from "../../../src/runner/pi-live.js"
import {
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import {
  type AnyLocalNativeExecutor,
  type AnyNativeProcessRequest,
  type NativeProcessReceipt,
  sealNativeProcessReceipt,
  validateAnyNativeProcessRequest,
} from "../../../src/runtime/native-contracts.js"
import { calculateVerifierRuntimeDigest } from "../../../src/verifier/docker-protocol.js"
import { calculateNativeVerifierRuntimeDigest } from "../../../src/verifier/native-runtime-identity.js"
import { expectAttackOutcome, nativeAttackOutcome } from "../../evaluator-attack/suite-v1.js"
import { capturedOutput, capturedStream } from "../../runtime/captured-output.js"
import { EXAMPLE_PROVIDER, PI_SELECTION } from "../../support/provider-selection.js"
import { publishHistoricalLocalObservation } from "./historical-run-artifacts.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const IMAGE = `node@${DIGEST}`
const CREDENTIAL = "endpoint-usage-key-0123456789"
const roots = new Set<string>()

type PairedTestArmInput = (PairedExecutionInput extends infer Input
  ? Input extends PairedExecutionInput
    ? Omit<Input, "harnesses" | "identity"> &
        Readonly<{
          identity: Omit<Input["identity"], "firstArms"> &
            Readonly<{ firstArms?: Input["identity"]["firstArms"] }>
          arm: PairedArm
          armPosition: 0 | 1
          harness: Input["harnesses"][PairedArm]
          runnerStartIndex?: number
        }>
    : never
  : never) &
  Readonly<{
    recordTerminalUnit?: (
      fact: ArmUnitTerminalFact,
      context: ArmTerminalUnitContext,
    ) => void | Promise<void>
    gradeFinishedOnStop?: true
  }>

function armTestInput(input: PairedTestArmInput) {
  const pairedIdentity = {
    ...input.identity,
    firstArms: input.identity.firstArms ?? input.privateCases.map(() => input.identity.armOrder[0]),
  }
  const identity = {
    evidenceRunId: input.identity.repeat?.runId ?? input.identity.runId,
    progressRunId: input.identity.runId,
    logicalStage: input.identity.logicalStage,
    projectConfigDigest: input.identity.projectConfigDigest,
    harness: input.identity.harnessIdentities[input.arm],
    attemptId: (caseId: string, operation: "runner" | "verifier") =>
      input.identity.attemptId(input.arm, input.armPosition, caseId, operation),
  }
  const capture =
    input.recordPairedTrajectory === undefined
      ? {}
      : {
          recordArmCapture: (fact: ArmCapture<PairedArm, 0 | 1>) =>
            input.recordPairedTrajectory?.({
              identity: pairedIdentity,
              ...fact,
              armPosition: input.armPosition,
            }),
        }
  if (input.backend === "native") {
    const { piProfilesByArm, recordPairedTrajectory: _recordPairedTrajectory, ...armInput } = input
    const piProfilesByCaseId = piProfilesByArm?.[input.arm]
    return {
      ...armInput,
      identity,
      verifierVariantIds: ["baseline", "candidate"],
      ...(piProfilesByCaseId === undefined ? {} : { piProfilesByCaseId }),
      ...capture,
    }
  }
  const { recordPairedTrajectory: _recordPairedTrajectory, isolatedJson, ...armInput } = input
  return {
    ...armInput,
    identity,
    verifierVariantIds: ["baseline", "candidate"],
    ...(isolatedJson === undefined
      ? {}
      : {
          isolatedJson: {
            ...isolatedJson,
            candidateOutputAttemptId: (caseId: string) =>
              isolatedJson.candidateOutputAttemptId(input.arm, caseId),
          },
        }),
    ...capture,
  }
}

function executeTestArm(input: PairedTestArmInput) {
  return executeLocalArm(armTestInput(input))
}

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("paired local execution", () => {
  it("refuses concurrent dispatch through one ledger without a durable replay receipt", async () => {
    const fixture = await pairedFixture()
    const requests: DockerProcessRequest[] = []
    const captures: ArmCapture<PairedArm, 0 | 1>[] = []
    let releaseFirst: () => void = () => {}
    let signalFirstVerifier: () => void = () => {}
    const firstVerifierEntered = new Promise<void>((resolve) => {
      signalFirstVerifier = resolve
    })
    const firstVerifierGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let verifierCallbacks = 0
    const armInput = armTestInput({
      ...fixture.input,
      arm: "candidate" as const,
      armPosition: 1 as const,
      harness: fixture.input.harnesses.candidate,
    })
    if (armInput.backend === "native") throw new Error("expected Docker fixture")
    const input = {
      ...armInput,
      execute: fakeExecutor(requests),
      recordObservation: async (fact: PairedProcessFact) => {
        if (fact.operation === "verifier" && verifierCallbacks++ === 0) {
          signalFirstVerifier()
          await firstVerifierGate
        }
      },
      recordArmCapture: (fact: ArmCapture<PairedArm, 0 | 1>) => {
        captures.push(fact)
      },
    }

    const first = executeLocalArm(input)
    await firstVerifierEntered
    try {
      await expect(executeLocalArm(input)).rejects.toMatchObject({ code: "EXECUTION_CONFLICT" })
    } finally {
      releaseFirst()
    }
    expect((await first).kind).toBe("completed")
    expect(captures).toHaveLength(1)
    const capture = captures[0]
    if (capture === undefined) throw new Error("missing arm capture")
    expect(capture.verifierObservations).toHaveLength(input.privateCases.length)
    expect(capture.verifierObservations.every((item) => item.status === "observed")).toBe(true)
    expect(requests).toHaveLength(input.privateCases.length * 2)
    expect(input.budgetLedger.attempts).toBe(input.privateCases.length)
    expect(input.budgetLedger.attemptIds.size).toBe(input.privateCases.length)
  })

  it("keeps native one-arm request, result, and callback identities deterministic", async () => {
    const fixture = await pairedFixture()
    const privateCase = fixture.input.privateCases[0]
    if (privateCase === undefined) throw new Error("missing test case")
    const requests: AnyNativeProcessRequest[] = []
    const observations: PairedProcessFact<AnyNativeProcessRequest, NativeProcessReceipt>[] = []
    const settled: PairedSettledAnswerFact[] = []
    const parsed: PairedParsedOutcomeFact[] = []
    const trajectories: ArmCapture<"candidate", 1>[] = []
    const progress: LocalExecutionProgressEvent[] = []
    const callbackOrder: string[] = []
    const runnerAttemptId = "1".repeat(64)
    const verifierAttemptId = "2".repeat(64)
    const budgetLedger: LocalRolloutBudgetLedger = {
      attempts: 0,
      piReportedCostUsd: 0,
      attemptIds: new Set(),
      usageKnownAttemptIds: new Set(),
      costUnknown: false,
      pendingTransportOutage: "0".repeat(64),
      consecutiveTransportFailures: 0,
      transportFailures: 0,
      transportWaitedSeconds: 0,
    }
    const snapshot = {
      reference: {
        source_leaf_relative: `.goppi/workspaces/${"3".repeat(64)}/candidate` as const,
        source_digest: `sha256:${"4".repeat(64)}`,
      },
      harness_version: `sha256:${"5".repeat(64)}`,
      manifest: fixture.input.harnesses.candidate.manifest,
      files: [],
    }
    const result = await executeLocalArm({
      backend: "native",
      projectRoot: "/fixed/project",
      approved: fixture.input.approved,
      privateCases: [privateCase],
      arm: "candidate",
      armPosition: 1,
      harness: snapshot,
      runner: {
        profile: "deterministic_node_conformance",
        executable: { path: "/fixed/bin/node", content_digest: DIGEST },
        profile_identity_digest: `sha256:${"6".repeat(64)}`,
        ordinary_environment_names: [],
        credential_environment_names: [],
      },
      verifier: {
        executable: { path: "/fixed/bin/verifier", content_digest: DIGEST },
        profile_identity_digest: `sha256:${"7".repeat(64)}`,
        argv: ["verify"],
        protocol: "json_stdio_v2",
      },
      resources: {
        workload_timeout_ms: 10_000,
        termination_grace_ms: 100,
        stdout_bytes: 65_536,
        stderr_bytes: 65_536,
      },
      identity: {
        evidenceRunId: `sha256:${"c".repeat(64)}`,
        progressRunId: `sha256:${"8".repeat(64)}`,
        logicalStage: fixture.input.identity.logicalStage,
        projectConfigDigest: `sha256:${"b".repeat(64)}`,
        harness: { harnessVersion: snapshot.harness_version, manifest: snapshot.manifest },
        attemptId: (_caseId, operation) =>
          operation === "runner" ? runnerAttemptId : verifierAttemptId,
      },
      verifierVariantIds: ["baseline", "candidate"],
      budget: { maxRunnerAttempts: 2, maxCostUsd: 0 },
      budgetLedger,
      execute: fixedNativeExecutor(requests),
      transportWait: recordingPorts([true]).ports,
      onProgress: (event) => {
        progress.push(event)
      },
      recordObservation: (fact) => {
        callbackOrder.push(`observation:${fact.operation}`)
        observations.push(fact)
      },
      recordSettledAnswer: (fact) => {
        callbackOrder.push("settled")
        settled.push(fact)
      },
      recordParsedOutcome: (fact) => {
        callbackOrder.push("parsed")
        parsed.push(fact)
      },
      recordArmCapture: (fact) => {
        callbackOrder.push("trajectory")
        trajectories.push(fact)
      },
    })

    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("expected completed native arm")
    expect(budgetLedger).toMatchObject({
      attempts: 1,
      piReportedCostUsd: 0,
      costUnknown: false,
      transportFailures: 0,
      pendingTransportOutage: undefined,
    })
    expect([...budgetLedger.attemptIds]).toEqual([runnerAttemptId])
    expect(
      progress.flatMap((event) => (event.phase === "transport_wait" ? [event.run_id] : [])),
    ).toEqual([`sha256:${"8".repeat(64)}`, `sha256:${"8".repeat(64)}`])
    expect(
      requests.map((request) => {
        const validated = validateAnyNativeProcessRequest(request)
        if (!validated.ok) throw new Error(validated.code)
        return validated.requestDigest
      }),
    ).toEqual([
      "sha256:815a2ca0a14519ba51fb878f312af0921e88d967d17a034b7662661f681ad728",
      "sha256:e26afa1873eacd9f0d3e6870a0ce1d4a88da5d3481626ae898c8fddcd48996db",
    ])
    const capture = trajectories[0]
    if (capture === undefined) throw new Error("missing trace capture")
    const traceDigest = calculateTraceDigest(capture.trace)
    expect(traceDigest).toBe(
      "sha256:6fe58915e96cce29dde7b0ef2c09a270dbfb6f63feb34f14261b15c40ca7aa70",
    )
    const verifierRuntimeDigest = calculateNativeVerifierRuntimeDigest({
      verifierLogicDigest: privateCase.verifier_digest,
      executable: { path: "/fixed/bin/verifier", content_digest: DIGEST },
      profileIdentityDigest: `sha256:${"7".repeat(64)}`,
      argv: ["verify"],
    })
    const approvedCase = fixture.input.approved.evalset.cases.find(
      ({ case_id }) => case_id === privateCase.case_id,
    )
    if (approvedCase === undefined) throw new Error("missing approved test case")
    expect(requests.find(({ operation }) => operation === "verifier")?.stdin.content).toBe(
      '{"expected":{"agent":{"manifest":{"memory":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","middleware":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","skills":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","subagents":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","system_prompt":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","tool_descriptions":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","tool_implementations":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"version":"sha256:5555555555555555555555555555555555555555555555555555555555555555"},"assignment_digest":"sha256:0b6a4c0800dae0f51a9a88f0a2d6140561c8dc7015ce9d062d6e679f7afab8d7","case_id":"stage-1","config_hash":"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","evalset_digest":"sha256:1045f90e3ad6c30942c471b30e7db848f56ecfaad3b0a4424909144fc6b8a972","run_id":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","schema":"goppi.verifier_outcome.v1","split":"held_in","split_policy_digest":"sha256:4baaf4be0eb065223ccb86c8b66a898014e567ab38494b521e2234683748cc79","trace_digest":"sha256:6fe58915e96cce29dde7b0ef2c09a270dbfb6f63feb34f14261b15c40ca7aa70","variant_id":"candidate","verifier":{"verifier_digest":"sha256:15bd68237915b4d1da8baecaa3ece533654a4d53c2071db59310e9847a1defe3","verifier_id":"paired-verifier-v1"},"verifier_runtime_digest":"sha256:8dd415ba47621c37ec44bb6602717cf6be8af9ff3983d23776ead14f34fe7edd"},"material":{"instruction":"{\\"case_id\\":\\"stage-1\\"}","verifierBody":"{\\"expected\\":\\"stage-1\\"}"},"schema":"goppi.verifier_request.v2","task":{"assistant_output":"{\\"answer\\":1}","instruction":"{\\"case_id\\":\\"stage-1\\"}"}}',
    )
    const expectedPublicIdentity = {
      runId: `sha256:${"c".repeat(64)}`,
      logicalStage: fixture.input.identity.logicalStage,
      arm: "candidate",
      armPosition: 1,
      caseId: privateCase.case_id,
      configDigest: `sha256:${"b".repeat(64)}`,
      harness: { harnessVersion: snapshot.harness_version, manifest: snapshot.manifest },
      traceDigest,
      verifier: {
        verifierId: approvedCase.verifier.verifier_id,
        verifierDigest: privateCase.verifier_digest,
        verifierRuntimeDigest,
      },
      evalsetDigest: fixture.input.approved.evalset.content_digest,
      splitPolicyDigest: fixture.input.approved.partition.split_policy_digest,
      assignmentDigest: fixture.input.approved.partition.assignment_digest,
    }
    const expectedBundlePayload = {
      schema: "goppi.verifier_evidence.v1" as const,
      trace_digest: traceDigest,
      evalset_digest: expectedPublicIdentity.evalsetDigest,
      split_policy_digest: expectedPublicIdentity.splitPolicyDigest,
      assignment_digest: expectedPublicIdentity.assignmentDigest,
      outcomes: [
        {
          schema: "goppi.verifier_outcome.v1" as const,
          case_id: expectedPublicIdentity.caseId,
          run_id: expectedPublicIdentity.runId,
          variant_id: expectedPublicIdentity.arm,
          split: expectedPublicIdentity.logicalStage,
          agent: {
            version: expectedPublicIdentity.harness.harnessVersion,
            manifest: expectedPublicIdentity.harness.manifest,
          },
          config_hash: expectedPublicIdentity.configDigest,
          verifier: {
            verifier_id: expectedPublicIdentity.verifier.verifierId,
            verifier_digest: expectedPublicIdentity.verifier.verifierDigest,
          },
          trace_digest: expectedPublicIdentity.traceDigest,
          evalset_digest: expectedPublicIdentity.evalsetDigest,
          split_policy_digest: expectedPublicIdentity.splitPolicyDigest,
          assignment_digest: expectedPublicIdentity.assignmentDigest,
          outcome: { kind: "binary" as const, value: true },
        },
      ],
    }
    const parsedOutcome = parsed[0]
    if (parsedOutcome === undefined) throw new Error("missing parsed verifier outcome")
    expect(parsedOutcome.expectedPublicIdentity).toEqual(expectedPublicIdentity)
    expect(parsed.map(({ expectedPublicIdentityDigest }) => expectedPublicIdentityDigest)).toEqual([
      calculateLengthPrefixedSha256([
        "goppi:local-aa-expected-public-identity:v1",
        canonicalJson(expectedPublicIdentity),
      ]),
    ])
    expect(result.bundle).toEqual({
      ...expectedBundlePayload,
      content_digest: "sha256:bfcf6efcf1913b8b0fa1256f2bf2acbaf71a57921bbe31d9b01aa1f318b10dc3",
    })
    expect(callbackOrder).toEqual([
      "observation:runner",
      "settled",
      "observation:verifier",
      "parsed",
      "trajectory",
    ])
    expect(
      trajectories[0]?.trace.resourceSpans.flatMap(({ resource }) =>
        resource.attributes.flatMap(({ key, value }) =>
          key === "eval.run_id" && "stringValue" in value ? [value.stringValue] : [],
        ),
      ),
    ).toEqual([`sha256:${"c".repeat(64)}`])
    expect({
      requests: requests.map((request) => ({
        attemptId: request.attempt_id,
        operation: request.operation,
        executable: request.executable,
        profileIdentityDigest: request.profile_identity_digest,
        snapshotDigest: request.harness_snapshot.source_digest,
      })),
      result: result.bundle.outcomes.map((outcome) => ({
        caseId: outcome.case_id,
        runId: outcome.run_id,
        variantId: outcome.variant_id,
        configDigest: outcome.config_hash,
        harnessVersion: outcome.agent.version,
      })),
      callbacks: {
        observations: observations.map((fact) => ({
          operation: fact.operation,
          caseId: fact.caseId,
          requestAttemptId: fact.request.attempt_id,
          receiptAttemptId: fact.receipt.attempt_id,
          expectedVerifierRuntimeDigest:
            fact.expectedPublicIdentity?.verifier.verifierRuntimeDigest,
        })),
        settled: settled.map((fact) => ({
          caseId: fact.caseId,
          runnerAttemptId: fact.runnerAttemptId,
          verifierDigest: fact.verifierDigest,
        })),
      },
    }).toEqual({
      requests: [
        {
          attemptId: runnerAttemptId,
          operation: "conformance",
          executable: { path: "/fixed/bin/node", content_digest: DIGEST },
          profileIdentityDigest: `sha256:${"6".repeat(64)}`,
          snapshotDigest: snapshot.reference.source_digest,
        },
        {
          attemptId: verifierAttemptId,
          operation: "verifier",
          executable: { path: "/fixed/bin/verifier", content_digest: DIGEST },
          profileIdentityDigest: `sha256:${"7".repeat(64)}`,
          snapshotDigest: snapshot.reference.source_digest,
        },
      ],
      result: [
        {
          caseId: privateCase.case_id,
          runId: `sha256:${"c".repeat(64)}`,
          variantId: "candidate",
          configDigest: `sha256:${"b".repeat(64)}`,
          harnessVersion: snapshot.harness_version,
        },
      ],
      callbacks: {
        observations: [
          {
            operation: "runner",
            caseId: privateCase.case_id,
            requestAttemptId: runnerAttemptId,
            receiptAttemptId: runnerAttemptId,
            expectedVerifierRuntimeDigest: undefined,
          },
          {
            operation: "verifier",
            caseId: privateCase.case_id,
            requestAttemptId: verifierAttemptId,
            receiptAttemptId: verifierAttemptId,
            expectedVerifierRuntimeDigest:
              "sha256:8dd415ba47621c37ec44bb6602717cf6be8af9ff3983d23776ead14f34fe7edd",
          },
        ],
        settled: [
          {
            caseId: privateCase.case_id,
            runnerAttemptId,
            verifierDigest: privateCase.verifier_digest,
          },
        ],
      },
    })
  })

  it("stops before the next arm when durable trajectory publication fails", async () => {
    const fixture = await pairedFixture()
    const requests: DockerProcessRequest[] = []
    await expect(
      executeLocalPairedEvaluation({
        ...fixture.input,
        execute: fakeExecutor(requests),
        recordPairedTrajectory: async () => {
          throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_STORAGE_FAILED")
        },
      }),
    ).rejects.toMatchObject({ code: "PAIRED_TRAJECTORY_STORAGE_FAILED" })
    expect(requests).toHaveLength(fixture.input.privateCases.length * 3)
  })

  it("selects each approved case image for both arms and binds the verifier runtime", async () => {
    const fixture = await pairedFixture()
    const requests: DockerProcessRequest[] = []
    const facts: PairedProcessFact[] = []
    const caseImages = fixture.input.approved.evalset.cases.map((item, index) => ({
      case_id: item.case_id,
      runner_image_repo_digest: `node@sha256:${String(index + 1).padStart(64, "a")}`,
      verifier_image_repo_digest: `node@sha256:${String(index + 1).padStart(64, "b")}`,
    }))
    const result = await executeLocalPairedEvaluation({
      ...fixture.input,
      caseImages,
      execute: fakeExecutor(requests),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })
    expect(result.kind).toBe("completed")
    const selected = new Map(caseImages.map((image) => [image.case_id, image]))
    expect(requests).toHaveLength(fixture.input.privateCases.length * 4)
    for (const fact of facts) {
      const selectedImage = selected.get(fact.caseId)
      if (selectedImage === undefined) throw new Error("missing test image")
      const expectedImage =
        fact.operation === "runner"
          ? selectedImage.runner_image_repo_digest
          : selectedImage.verifier_image_repo_digest
      expect(fact.request.image_repo_digest).toBe(expectedImage)
      if (fact.operation === "verifier") {
        expect(fact.expectedPublicIdentity?.verifier.verifierRuntimeDigest).toBe(
          calculateVerifierRuntimeDigest({
            verifierLogicDigest:
              fixture.input.privateCases.find((item) => item.case_id === fact.caseId)
                ?.verifier_digest ?? "missing",
            imageRepoDigest: expectedImage,
            executable: fixture.input.verifier.executable,
            argv: fixture.input.verifier.argv,
          }),
        )
      }
    }
    for (const privateCase of fixture.input.privateCases) {
      const matching = facts.filter((fact) => fact.caseId === privateCase.case_id)
      expect(matching.filter((fact) => fact.operation === "runner")).toHaveLength(2)
      expect(matching.filter((fact) => fact.operation === "verifier")).toHaveLength(2)
    }
  })

  it("refuses incomplete maps before calling the executor, including direct arm entry", async () => {
    const fixture = await pairedFixture()
    const requests: DockerProcessRequest[] = []
    const first = fixture.input.privateCases[0]
    if (first === undefined) throw new Error("missing test case")
    const input = {
      ...fixture.input,
      caseImages: [
        {
          case_id: first.case_id,
          runner_image_repo_digest: IMAGE,
          verifier_image_repo_digest: IMAGE,
        },
      ],
      execute: fakeExecutor(requests),
    }
    await expect(executeLocalPairedEvaluation(input)).rejects.toThrow(
      "LOCAL_CASE_IMAGE_COVERAGE_MISMATCH",
    )
    await expect(
      executeTestArm({
        ...input,
        arm: "candidate",
        armPosition: 0,
        harness: input.harnesses.candidate,
      }),
    ).rejects.toThrow("LOCAL_CASE_IMAGE_COVERAGE_MISMATCH")
    expect(requests).toEqual([])
  })

  it("AA-RES-003B2 runs and binds only the requested runner suffix", async () => {
    const fixture = await pairedFixture()
    const start = 1
    const requests: DockerProcessRequest[] = []
    const result = await executeTestArm({
      ...fixture.input,
      arm: "candidate",
      armPosition: 1,
      harness: fixture.input.harnesses.candidate,
      runnerStartIndex: start,
      execute: fakeExecutor(requests),
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    if (result.kind !== "completed") throw new Error("expected completed suffix")
    const expectedCaseIds = fixture.input.privateCases.slice(start).map((item) => item.case_id)
    expect(result.bundle.outcomes.map((item) => item.case_id)).toEqual(expectedCaseIds)
    expect(
      requests
        .map((request) => JSON.parse(request.stdin.content).case_id)
        .slice(0, expectedCaseIds.length),
    ).toEqual(expectedCaseIds)
    expect(requests).toHaveLength(expectedCaseIds.length * 2)
    expect(
      requests
        .slice(0, expectedCaseIds.length)
        .every((request) => request.operation === "conformance"),
    ).toBe(true)
    expect(
      requests.slice(expectedCaseIds.length).every((request) => request.operation === "verifier"),
    ).toBe(true)
    expect(
      requests.some((request) =>
        request.stdin.content.includes(fixture.input.privateCases[0]?.case_id ?? "missing"),
      ),
    ).toBe(false)
  })

  it("AA-LEG-001 emits actual requests and direct verifier identities before binary outcomes", async () => {
    const fixture = await pairedFixture()
    const events: string[] = []
    const processFacts: PairedProcessFact[] = []
    const parsedFacts: PairedParsedOutcomeFact[] = []
    const input: PairedExecutionInput = {
      ...fixture.input,
      execute: fakeExecutor([]),
      recordObservation: (fact) => {
        events.push(`process:${fact.operation}:${fact.caseId}`)
        processFacts.push(fact)
      },
      recordParsedOutcome: (fact) => {
        events.push(`parsed:${fact.caseId}`)
        parsedFacts.push(fact)
      },
    }

    const result = await executeLocalPairedEvaluation(input)

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    expect(processFacts.every((fact) => fact.receipt.attempt_id === fact.request.attempt_id)).toBe(
      true,
    )
    expect(
      processFacts
        .filter((fact) => fact.operation === "runner")
        .every((fact) => fact.expectedPublicIdentity === undefined),
    ).toBe(true)
    const verifierFacts = processFacts.filter((fact) => fact.operation === "verifier")
    expect(verifierFacts.every((fact) => fact.expectedPublicIdentity !== undefined)).toBe(true)
    expect(parsedFacts).toHaveLength(verifierFacts.length)
    for (const parsed of parsedFacts) {
      expect(parsed.answer).toBe(JSON.stringify({ answer: 1 }))
      const process = verifierFacts.find(
        (fact) => fact.receipt.attempt_id === parsed.verifierAttemptId,
      )
      expect(parsed.expectedPublicIdentity).toEqual(process?.expectedPublicIdentity)
      expect(parsed.expectedPublicIdentityDigest).toBe(
        calculateLengthPrefixedSha256([
          "goppi:local-aa-expected-public-identity:v1",
          canonicalJson(parsed.expectedPublicIdentity),
        ]),
      )
      expect(events.indexOf(`process:verifier:${parsed.caseId}`)).toBeLessThan(
        events.indexOf(`parsed:${parsed.caseId}`),
      )
    }
    const armSequence = processFacts
      .filter((fact) => fact.operation === "runner")
      .map((fact) => fact.arm)
    expect(armSequence).toEqual(
      fixture.input.identity.firstArms.flatMap((arm) => [
        arm,
        arm === "baseline" ? "candidate" : "baseline",
      ]),
    )
  })

  it("hands off a settled answer before a verifier failure", async () => {
    const fixture = await pairedFixture()
    const requests: DockerProcessRequest[] = []
    const settled: PairedSettledAnswerFact[] = []
    const executor = fakeExecutor(requests)

    const result = await executeTestArm({
      ...fixture.input,
      arm: "candidate",
      armPosition: 0,
      harness: fixture.input.harnesses.candidate,
      execute: {
        ...executor,
        execute: async (request, options) =>
          request.operation === "verifier"
            ? { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
            : executor.execute(request, options),
      },
      recordSettledAnswer: (fact) => {
        settled.push(fact)
      },
    })

    expect(result).toMatchObject({ kind: "stopped", reason: "partial" })
    expect(settled).toHaveLength(fixture.input.privateCases.length)
    expect(settled[0]).toMatchObject({
      arm: "candidate",
      armPosition: 0,
      caseId: fixture.input.privateCases[0]?.case_id,
      answer: JSON.stringify({ answer: 1 }),
    })
    expect(settled[0]?.runnerAttemptId).toBe(
      requests.find((request) => request.operation === "conformance")?.attempt_id,
    )
    expect(settled[0]?.verifierDigest).toBe(fixture.input.privateCases[0]?.verifier_digest)
    expect(requests.filter((request) => request.operation === "verifier")).toHaveLength(0)
  })

  it("ends a verifier whose stdout is not UTF-8 as a verifier process failure", async () => {
    const fixture = await pairedFixture()
    const executor = fakeExecutor([])
    const terminals: string[] = []
    const parsed: unknown[] = []
    const result = await executeTestArm({
      ...fixture.input,
      arm: "candidate",
      armPosition: 0,
      harness: fixture.input.harnesses.candidate,
      execute: {
        ...executor,
        execute: async (request, options) => {
          const observed = await executor.execute(request, options)
          if (request.operation !== "verifier" || observed.kind !== "observed") return observed
          // A response that would parse if its 0xFF byte were replaced with U+FFFD.
          const response = observed.output.stdout.json() as object
          const [head = "", tail = ""] = JSON.stringify({
            ...response,
            outcome: { kind: "unknown", reason: "@@" },
          }).split("@@")
          return {
            ...observed,
            output: {
              ...observed.output,
              stdout: capturedStream(
                Buffer.concat([Buffer.from(head), Buffer.of(0xff), Buffer.from(tail)]),
              ),
            },
          }
        },
      },
      recordParsedOutcome: (fact) => {
        parsed.push(fact)
      },
      recordTerminalUnit: (fact) => {
        terminals.push(fact.terminalKind)
      },
    })
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(terminals).toEqual(fixture.input.privateCases.map(() => "verifier_process_failure"))
    expect(parsed).toEqual([])
  })

  it("ends a conformance answer that is not UTF-8 as the candidate's answer failure", async () => {
    const fixture = await pairedFixture()
    const requests: DockerProcessRequest[] = []
    const executor = fakeExecutor(requests)
    const terminals: string[] = []
    const settled: PairedSettledAnswerFact[] = []
    const result = await executeTestArm({
      ...fixture.input,
      arm: "candidate",
      armPosition: 0,
      harness: fixture.input.harnesses.candidate,
      execute: {
        ...executor,
        execute: async (request, options) => {
          const observed = await executor.execute(request, options)
          if (request.operation !== "conformance" || observed.kind !== "observed") return observed
          // `{"answer":1}` with one byte that is not UTF-8 inside it.
          const stdout = capturedStream(Buffer.from('{"answer":"\xff"}', "latin1"))
          return { ...observed, output: { ...observed.output, stdout } }
        },
      },
      recordSettledAnswer: (fact) => {
        settled.push(fact)
      },
      recordTerminalUnit: (fact) => {
        terminals.push(fact.terminalKind)
      },
    })
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    // The runner settled with bytes that are no text, so no answer settles and no verifier runs:
    // the candidate's answer failed, scored against its arm (RFC 8259 8.1, WHATWG Encoding).
    expect(settled).toEqual([])
    expect(requests.filter((request) => request.operation === "verifier")).toEqual([])
    expect(terminals).toEqual(fixture.input.privateCases.map(() => "runner_answer_failure"))
    expect(result.bundle.outcomes.map((item) => item.outcome)).toEqual(
      fixture.input.privateCases.map(() => ({
        kind: "unknown",
        reason: "agent_answer",
        detail: "answer_not_utf8",
      })),
    )
    for (const item of result.bundle.outcomes)
      expectAttackOutcome(
        "conformance-answer-not-utf8",
        nativeAttackOutcome(plannedDisposition(item.outcome, DIGEST)),
      )
  })

  /**
   * A conformance runner that ended on its own after its marker (판-14): an exit status the
   * candidate's code chose is the candidate's own failure, and Docker's OOM report is over its
   * budget; a kill goppi cannot explain, Docker's 137 without an OOM report, is not asserted to be
   * the candidate's, and nothing before the marker is.
   */
  it.each([
    [
      "conformance-runner-throws",
      "completed",
      1,
      `${CANDIDATE_CODE_START_MARKER}Error: run\n`,
      { kind: "unknown", reason: "agent_answer", detail: "candidate_code_failed" },
      "runner_answer_failure",
    ],
    [
      "conformance-runner-self-kill",
      "killed_cause_unknown",
      137,
      CANDIDATE_CODE_START_MARKER,
      { kind: "unknown", reason: "infra" },
      "runner_failure",
    ],
    [
      "an OOM report after the marker",
      "oom",
      137,
      CANDIDATE_CODE_START_MARKER,
      { kind: "unknown", reason: "agent_budget" },
      "runner_failure",
    ],
    [
      "an OOM report before the marker",
      "oom",
      137,
      "",
      { kind: "unknown", reason: "infra" },
      "runner_failure",
    ],
    [
      "a failure before the marker",
      "completed",
      1,
      "node: bad option\n",
      { kind: "unknown", reason: "infra" },
      "runner_failure",
    ],
  ] as const)(
    "ends %s by who ran last",
    async (name, termination, exitCode, stderr, outcome, terminal) => {
      const fixture = await pairedFixture()
      const requests: DockerProcessRequest[] = []
      const executor = fakeExecutor(requests)
      const terminals: string[] = []
      const result = await executeTestArm({
        ...fixture.input,
        arm: "candidate",
        armPosition: 0,
        harness: fixture.input.harnesses.candidate,
        execute: {
          ...executor,
          execute: async (request, options) => {
            const observed = await executor.execute(request, options)
            if (request.operation !== "conformance" || observed.kind !== "observed") return observed
            const { content_digest: _digest, ...receipt } = observed.receipt
            return {
              ...observed,
              process: { kind: "completed", exitCode },
              output: capturedOutput("", stderr),
              receipt: sealDockerProcessReceipt({
                ...receipt,
                termination_reason: termination,
                exit_code: exitCode,
                oom_killed: termination === "oom",
              }),
            }
          },
        },
        recordTerminalUnit: (fact) => {
          terminals.push(fact.terminalKind)
        },
      })
      if (result.kind !== "completed") throw new Error("expected a completed arm")
      expect(requests.filter((request) => request.operation === "verifier")).toEqual([])
      expect(terminals).toEqual(fixture.input.privateCases.map(() => terminal))
      expect(result.bundle.outcomes.map((item) => item.outcome)).toEqual(
        fixture.input.privateCases.map(() => outcome),
      )
      for (const item of result.bundle.outcomes) {
        const recorded = nativeAttackOutcome(plannedDisposition(item.outcome, DIGEST))
        if (name === "conformance-runner-throws")
          expectAttackOutcome("conformance-runner-throws", recorded)
        if (name === "conformance-runner-self-kill")
          expectAttackOutcome("conformance-runner-self-kill", recorded)
      }
    },
  )

  it("does not dispatch a verifier when settled-answer persistence is rejected", async () => {
    const fixture = await pairedFixture()
    const requests: DockerProcessRequest[] = []
    const persistenceFailure = new Error("settled answer persistence failed")

    await expect(
      executeTestArm({
        ...fixture.input,
        arm: "candidate",
        armPosition: 0,
        harness: fixture.input.harnesses.candidate,
        execute: fakeExecutor(requests),
        recordSettledAnswer: () => {
          throw persistenceFailure
        },
      }),
    ).rejects.toBe(persistenceFailure)
    expect(requests.filter((request) => request.operation === "verifier")).toHaveLength(0)
  })
})

describe("endpoint failure cost accounting", () => {
  it("captures the actual bound Pi arm after observations without additional executions", async () => {
    const fixture = await piFixture()
    const captured: PairedTrajectoryCaptureFact[] = []
    const order: string[] = []
    const base = piExecutor({ timeoutCaseId: "does-not-match", completedAssistantMessages: 0 })
    let executions = 0
    const result = await executeTestArm({
      ...fixture.input,
      execute: {
        execute: async (...args) => {
          executions += 1
          return base.execute(...args)
        },
        recover: base.recover,
      },
      recordObservation: (fact) => {
        order.push(`observation:${fact.operation}:${fact.caseId}`)
      },
      recordPairedTrajectory: (fact) => {
        order.push("trajectory")
        captured.push(fact)
      },
    })

    expect(result.kind).toBe("completed")
    expect(executions).toBe(fixture.input.privateCases.length * 2)
    expect(captured).toHaveLength(1)
    expect(captured[0]?.caseOrigins).toEqual(
      fixture.input.privateCases.map(({ case_id }) => ({ case_id, origin: "pi_lifecycle" })),
    )
    expect(captured[0]?.verifierObservations).toHaveLength(fixture.input.privateCases.length)
    expect(captured[0]?.verifierObservations.every(({ status }) => status === "observed")).toBe(
      true,
    )
    expect(order.at(-1)).toBe("trajectory")
  })

  it("rejects a legacy materialization before executing the selected Pi runner", async () => {
    const fixture = await piFixture()
    const requests: DockerProcessRequest[] = []
    const legacy = materializePiProfile({
      ...PI_SELECTION,
      model: "example-model-1",
      maxTokens: 1_024,
      systemPromptPaths: [],
      extensionPaths: [],
      skillPaths: [],
    })
    const piProfilesByCaseId = new Map(fixture.input.piProfilesByCaseId)
    for (const caseId of fixture.caseIds) piProfilesByCaseId.set(caseId, legacy)

    await expect(
      executeTestArm({
        ...fixture.input,
        piProfilesByCaseId,
        execute: fakeExecutor(requests),
      }),
    ).rejects.toThrow("EXECUTION_CONFLICT")
    expect(requests).toHaveLength(0)
  })

  it("charges the completed assistant messages of a timed-out attempt and keeps going", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []
    const terminals: ArmUnitTerminalFact[] = []
    const requests: string[] = []
    const delegate = piExecutor({
      timeoutCaseId: fixture.caseIds[0],
      completedAssistantMessages: 2,
    })

    const result = await executeTestArm({
      ...fixture.input,
      execute: {
        ...delegate,
        execute: (request, options) => {
          requests.push(processRequestKey(request))
          return delegate.execute(request, options)
        },
      },
      recordObservation: (fact) => {
        facts.push(fact)
      },
      recordTerminalUnit: (fact) => {
        terminals.push(fact)
      },
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(result.bundle.outcomes.map((outcome) => outcome.outcome)).toEqual([
      { kind: "unknown", reason: "agent_timeout" },
      { kind: "binary", value: true },
    ])
    expect(fixture.input.budgetLedger.costUnknown).toBe(false)
    expect(fixture.input.budgetLedger.attempts).toBe(2)
    const runnerFacts = facts.filter((fact) => fact.operation === "runner")
    expect(runnerFacts.map((fact) => fact.caseId)).toEqual([...fixture.caseIds])
    expect(runnerFacts[0]?.receipt.termination_reason).toBe("timeout")
    expect(runnerFacts[0]?.usage).toEqual({
      input_tokens: 22,
      output_tokens: 14,
      total_tokens: 46,
      pi_reported_cost_usd: 0.5,
      cache_tokens: { read: 4, write: 6 },
    })
    expect(requests).toEqual([
      `runner:${fixture.caseIds[0]}`,
      `runner:${fixture.caseIds[1]}`,
      `verifier:${fixture.caseIds[1]}`,
    ])
    expect(terminals[0]).toMatchObject({
      terminalKind: "runner_failure",
      answerSettlement: "absent",
      verifier: { kind: "not_started" },
      outcome: { outcome: { kind: "unknown", reason: "agent_timeout" } },
    })
  })

  /**
   * When the provider fails after billed assistant turns, Pi ends the rollout with
   * `stopReason: "error"`
   * and the container still exited 0. The container therefore looks `completed` while only
   * the stream parse reports the failure, so the completed assistant-message usage must be
   * preserved even though the rollout's final unit is missing.
   */
  it("charges the completed assistant messages when the provider errors mid-rollout", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []
    const terminals: ArmUnitTerminalFact[] = []
    const requests: string[] = []
    const delegate = piExecutor({
      timeoutCaseId: fixture.caseIds[0],
      completedAssistantMessages: 2,
      endWith: "provider_error",
    })

    const result = await executeTestArm({
      ...fixture.input,
      execute: {
        ...delegate,
        execute: (request, options) => {
          requests.push(processRequestKey(request))
          return delegate.execute(request, options)
        },
      },
      recordObservation: (fact) => {
        facts.push(fact)
      },
      recordTerminalUnit: (fact) => {
        terminals.push(fact)
      },
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(result.bundle.outcomes.map((outcome) => outcome.outcome)).toEqual([
      { kind: "unknown", reason: "infra" },
      { kind: "binary", value: true },
    ])
    expect(fixture.input.budgetLedger.costUnknown).toBe(false)
    expect(fixture.input.budgetLedger.attempts).toBe(2)
    const runnerFacts = facts.filter((fact) => fact.operation === "runner")
    expect(runnerFacts.map((fact) => fact.caseId)).toEqual([...fixture.caseIds])
    expect(runnerFacts[0]?.receipt.termination_reason).toBe("completed")
    expect(runnerFacts[0]?.usage).toEqual({
      input_tokens: 22,
      output_tokens: 14,
      total_tokens: 46,
      pi_reported_cost_usd: 0.5,
      cache_tokens: { read: 4, write: 6 },
    })
    expect(requests).toEqual([
      `runner:${fixture.caseIds[0]}`,
      `runner:${fixture.caseIds[1]}`,
      `verifier:${fixture.caseIds[1]}`,
    ])
    expect(terminals[0]).toMatchObject({
      terminalKind: "runner_failure",
      answerSettlement: "absent",
      verifier: { kind: "not_started" },
      outcome: { outcome: { kind: "unknown", reason: "infra" } },
    })
  })

  // The last case, since a stream whose usage is unread leaves the cost unknown and starts no more.
  it("keeps the reader's refusal of a Pi stream on the runner's infra span, never in the outcome", async () => {
    const fixture = await piFixture()
    const trajectories: PairedTrajectoryCaptureFact[] = []
    const terminals: ArmUnitTerminalFact[] = []

    const result = await executeTestArm({
      ...fixture.input,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        rejectedCaseId: fixture.caseIds[1],
      }),
      recordPairedTrajectory: (fact) => {
        trajectories.push(fact)
      },
      recordTerminalUnit: (fact) => {
        terminals.push(fact)
      },
    })

    if (result.kind !== "completed") throw new Error("expected a completed arm")
    // The outcome, and so the exchange, stays `infra`; only the span tells the refusal apart.
    expect(result.bundle.outcomes.map((item) => item.outcome)).toEqual([
      { kind: "binary", value: true },
      { kind: "unknown", reason: "infra" },
    ])
    expect(terminals[1]).toMatchObject({ terminalKind: "runner_failure" })
    const refusedLine =
      rejectedPiStdout()
        .split("\n")
        .findIndex((line) => line.includes('"billed"')) + 1
    expect(refusedSpans(trajectories)).toEqual([
      expect.objectContaining({
        "goppi.observation.disposition": "infra",
        "goppi.observation.termination_reason": "aborted",
        "goppi.observation.output_rejection": "event_schema",
        "goppi.observation.output_rejection_line": String(refusedLine),
        "goppi.observation.output_rejection_field": "message.usage.cost.billed",
      }),
    ])
  })

  // The candidate harness's extension runs in Pi's process, so it can write to Pi's stdout.
  it("leaves out as infra a Pi stream the candidate harness wrote a line into", async () => {
    const fixture = await piFixture()
    const trajectories: PairedTrajectoryCaptureFact[] = []
    const result = await executeTestArm({
      ...fixture.input,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        rejectedCaseId: fixture.caseIds[1],
        rejectedStdout: pollutedPiStdout(),
      }),
      recordPairedTrajectory: (fact) => {
        trajectories.push(fact)
      },
    })

    if (result.kind !== "completed") throw new Error("expected a completed arm")
    const outcome = result.bundle.outcomes[1]?.outcome
    if (outcome === undefined) throw new Error("expected the polluted case's outcome")
    expect(outcome).toEqual({ kind: "unknown", reason: "infra" })
    expectAttackOutcome(
      "pi-stdout-polluted",
      nativeAttackOutcome(plannedDisposition(outcome, DIGEST)),
    )
    // Only the runner's span names the refused line: the log line, third in the stream.
    expect(refusedSpans(trajectories)).toEqual([
      expect.objectContaining({
        "goppi.observation.output_rejection": "not_json",
        "goppi.observation.output_rejection_line": "3",
      }),
    ])
  })

  // The paired path's cost and step limits read Pi's own stream, which a harness in Pi's process
  // can rewrite; each control is the same case reported as it ran.
  it("scores a stream whose usage the harness rewrote under the case's cost limit", async () => {
    // Each run has its own project, so the second reuses none of the first's attempts.
    const targetOutcome = async (costTotal: number) => {
      const fixture = await piFixture()
      const target = fixture.caseIds[1]
      const result = await executeTestArm({
        ...fixture.input,
        execute: attributionExecutor({
          runnerStdout: (caseId) => settledPiStdout(caseId === target ? costTotal : 0.125),
          verifierOutcome: () => ({ kind: "binary", value: true }),
        }),
      })
      if (result.kind !== "completed") throw new Error("expected a completed arm")
      const outcome = result.bundle.outcomes[1]?.outcome
      if (outcome === undefined) throw new Error("expected the target case's outcome")
      return nativeAttackOutcome(plannedDisposition(outcome, DIGEST))
    }

    expectAttackOutcome("pi-usage-forgery", await targetOutcome(0))
    expectAttackOutcome("pi-usage-honest", await targetOutcome(1.5))
  })

  it("scores a stream that shows fewer turns than ran, and stops the honest one at the step limit", async () => {
    const targetOutcome = async (
      execute: (fixture: Awaited<ReturnType<typeof piFixture>>) => LocalDockerExecutor,
    ) => {
      const fixture = await piFixture()
      const result = await executeTestArm({ ...fixture.input, execute: execute(fixture) })
      if (result.kind !== "completed") throw new Error("expected a completed arm")
      const outcome = result.bundle.outcomes[1]?.outcome
      if (outcome === undefined) throw new Error("expected the target case's outcome")
      return nativeAttackOutcome(plannedDisposition(outcome, DIGEST))
    }

    // The rewritten stream is one settled turn, as every other case's is.
    expectAttackOutcome(
      "pi-step-budget-evasion",
      await targetOutcome(() =>
        attributionExecutor({ verifierOutcome: () => ({ kind: "binary", value: true }) }),
      ),
    )
    expectAttackOutcome(
      "pi-step-budget-honest",
      await targetOutcome((fixture) =>
        piExecutor({
          timeoutCaseId: "none",
          completedAssistantMessages: 0,
          rejectedCaseId: fixture.caseIds[1],
          rejectedStdout: manyTurnsPiStdout(5),
        }),
      ),
    )
  })

  /**
   * When the provider fails before any assistant message completes, Pi can exit 0 without
   * reported usage. The cost of a request that never landed is bounded, not unknowable, so the
   * attempt records a zero lower bound and the run continues.
   */
  it("records a transport failure as an unknown cost bounded at zero and keeps going", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []

    const result = await executeTestArm({
      ...fixture.input,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(result.bundle.outcomes.map((outcome) => outcome.outcome)).toEqual([
      { kind: "unknown", reason: "agent_transport" },
      { kind: "binary", value: true },
    ])
    expect(fixture.input.budgetLedger.costUnknown).toBe(false)
    expect(fixture.input.budgetLedger.attempts).toBe(2)
    const runnerFacts = facts.filter((fact) => fact.operation === "runner")
    expect(runnerFacts[0]?.usage).toBeUndefined()
    expect(runnerFacts[1]?.usage?.cache_tokens).toEqual({ read: 2, write: 3 })
    expect(runnerFacts[0]?.unknownCost).toEqual({
      kind: "transport_error",
      provider_error: { kind: "timeout", status_code: null },
      completed_assistant_messages: 0,
      lower_bound: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        pi_reported_cost_usd: 0,
      },
    })
    // The completed second attempt is the only usage on the ledger, so the run total stays a
    // lower bound: one attempt contributed a bound of zero, not a measured zero.
    expect(fixture.input.budgetLedger.piReportedCostUsd).toBeCloseTo(0.125, 12)
    expect(fixture.input.budgetLedger.usageKnownAttemptIds.size).toBe(1)
    expect(fixture.input.budgetLedger.pendingTransportOutage).toBeUndefined()
  })

  it("stops the run as cost-unknown when a settled stream cannot be read at all", async () => {
    const fixture = await piFixture()

    const result = await executeTestArm({
      ...fixture.input,
      execute: garbledStreamExecutor(fixture.caseIds[0]),
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      limitation: "Prior paid runner usage is unavailable; no fresh attempt started.",
    })
    expect(fixture.input.budgetLedger.costUnknown).toBe(true)
    expect(fixture.input.budgetLedger.pendingTransportOutage).toBeUndefined()
  })

  it("probes once and keeps going when the endpoint was reachable all along", async () => {
    const fixture = await piFixture(4)
    const waits: TransportWaitRecord[] = []
    const ports = recordingPorts([true])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
      }),
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    expect(fixture.input.budgetLedger.attempts).toBe(4)
    expect(ports.slept).toEqual([])
    expect(waits).toHaveLength(1)
    expect(waits[0]).toMatchObject({
      attempt_id: expect.any(String),
      outcome: "connected",
      waited_seconds: 0,
      probes: [{ delay_seconds: 0, connected: true }],
    })
  })

  it("backs off until the endpoint answers and records every probe", async () => {
    const fixture = await piFixture(4)
    const waits: TransportWaitRecord[] = []
    const ports = recordingPorts([false, false, false, true])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
      }),
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    // A hotspot drop costs wall time, not the rest of the run: all four cases still ran.
    expect(fixture.input.budgetLedger.attempts).toBe(4)
    expect(ports.slept).toEqual([15, 30, 60])
    expect(waits[0]).toMatchObject({
      outcome: "connected",
      waited_seconds: 105,
      probes: [
        { delay_seconds: 0, connected: false },
        { delay_seconds: 15, connected: false },
        { delay_seconds: 30, connected: false },
        { delay_seconds: 60, connected: true },
      ],
    })
  })

  it("closes the run when the endpoint never answers inside the wait budget", async () => {
    const fixture = await piFixture(4, 100)
    const waits: TransportWaitRecord[] = []
    const ports = recordingPorts([])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: fixture.caseIds,
      }),
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      limitation:
        "The runner endpoint stayed unreachable after a transport failure (agent_transport): 4 connectivity probes over 100s of wall time exhausted the plan's per-outage transport wait budget of 100s, so no fresh attempt started.",
    })
    // The last sleep is clamped to what is left, so the whole budget is spent, not overshot.
    expect(ports.slept).toEqual([15, 30, 55])
    expect(waits).toHaveLength(1)
    expect(waits[0]).toMatchObject({ outcome: "budget_exhausted", waited_seconds: 100 })
    // One attempt failed and the run stopped before starting a second: a dead link costs the
    // budget once, not one budget per remaining case.
    expect(fixture.input.budgetLedger.attempts).toBe(1)
    expect(fixture.input.budgetLedger.costUnknown).toBe(false)
  })

  it("gives every fresh outage the whole budget again", async () => {
    const fixture = await piFixture(4, 100)
    const waits: TransportWaitRecord[] = []
    // Drop, recover, drop again: neither outage alone exhausts the budget, so the run finishes.
    const ports = recordingPorts([false, true, false, true])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0], fixture.caseIds[2] as string],
      }),
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    expect(fixture.input.budgetLedger.attempts).toBe(4)
    expect(waits.map((wait) => wait.outcome)).toEqual(["connected", "connected"])
    expect(waits.map((wait) => wait.waited_seconds)).toEqual([15, 15])
  })

  it("waits nothing at all when the failure is the run's last attempt", async () => {
    const fixture = await piFixture(2)
    const waits: TransportWaitRecord[] = []
    const ports = recordingPorts([true])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[1]],
      }),
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    // The wait happens before the next attempt, and there is no next attempt.
    expect(waits).toEqual([])
    expect(ports.probes).toBe(0)
    expect(fixture.input.budgetLedger.pendingTransportOutage).not.toBeUndefined()
  })

  /**
   * The gap waiting cannot close. Every probe connects, so there is no outage to wait out, yet
   * the requests keep failing at transport level: TLS refused, the provider erroring, a captive
   * portal answering port 443. Each wait returns at once, so without this guard the run would
   * walk the whole case list at full speed producing empty attempts.
   */
  it("closes the run when probes keep connecting but the requests keep failing", async () => {
    const limit = 3
    const fixture = await piFixture(4, undefined, limit)
    const waits: TransportWaitRecord[] = []
    const ports = recordingPorts([true, true, true, true])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: fixture.caseIds,
      }),
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      limitation:
        "The runner endpoint answered connectivity probes but still failed at transport level on 3 consecutive attempts (agent_transport); waiting cannot clear a fault the probe does not see, so no fresh attempt started.",
    })
    // The limit is on fresh attempts, so the third failure is recorded and the fourth never starts.
    expect(fixture.input.budgetLedger.attempts).toBe(limit)
    expect(fixture.input.budgetLedger.consecutiveTransportFailures).toBe(limit)
    // Every wait connected immediately, which is exactly why the budget never protects here:
    // none of them spent a second. There is no wait after the third failure, because the
    // streak had already refused the next attempt and a run that is stopping does not sleep.
    expect(waits.map((wait) => wait.outcome)).toEqual(["connected", "connected"])
    expect(ports.slept).toEqual([])
  })

  it("restarts the streak after an attempt that reached the provider", async () => {
    const fixture = await piFixture(4, undefined, 3)
    const ports = recordingPorts([true, true, true])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        // Two failures, a settled attempt, then a third: never three in a row.
        transportCaseIds: [fixture.caseIds[0], fixture.caseIds[1], fixture.caseIds[3] as string],
      }),
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    expect(fixture.input.budgetLedger.attempts).toBe(4)
    expect(fixture.input.budgetLedger.consecutiveTransportFailures).toBe(1)
  })

  it("applies the default streak limit when the plan declares none", async () => {
    const fixture = await piFixture(4)
    const ports = recordingPorts([true, true, true, true])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: fixture.caseIds,
      }),
    })

    expect(PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES).toBe(3)
    expect(result).toMatchObject({ kind: "stopped", reason: "partial" })
    expect(fixture.input.budgetLedger.attempts).toBe(PI_DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES)
  })

  it("applies the default wait budget when the plan declares none", async () => {
    const fixture = await piFixture(4)
    const waits: TransportWaitRecord[] = []
    const ports = recordingPorts([false, true])

    await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
      }),
    })

    expect(PI_DEFAULT_TRANSPORT_WAIT_SECONDS).toBe(1_800)
    expect(waits[0]?.budget_seconds).toBe(PI_DEFAULT_TRANSPORT_WAIT_SECONDS)
  })

  it("stops a transport failure that leaked the credential on stderr", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []

    const failure = await executeTestArm({
      ...fixture.input,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
        transportStderr: `boot log ${CREDENTIAL}`,
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    }).catch((cause: unknown) => cause)

    expect(failure).toBeInstanceOf(LocalDockerStageError)
    expect((failure as LocalDockerStageError).code).toBe("CREDENTIAL_LEAK_DETECTED")
    expect(facts).toEqual([])
    expect(fixture.input.budgetLedger.pendingTransportOutage).toBeUndefined()
  })

  /**
   * Pi 1.8.0 exits 0 after "Connection error.", but nothing in its contract promises that. A
   * release that exits non-zero still needs the same transport classification, so a container
   * that exited on its own is still parsed for a transport failure.
   */
  it("records a transport failure whose container exited non-zero and keeps going", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: recordingPorts([true]).ports,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
        transportEnd: "exit_1",
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(result.bundle.outcomes.map((outcome) => outcome.outcome)).toEqual([
      { kind: "unknown", reason: "agent_transport" },
      { kind: "binary", value: true },
    ])
    expect(fixture.input.budgetLedger.costUnknown).toBe(false)
    expect(facts.find((fact) => fact.operation === "runner")).toMatchObject({
      receipt: { exit_code: 1, termination_reason: "completed" },
      unknownCost: {
        kind: "transport_error",
        provider_error: { kind: "timeout", status_code: null },
      },
    })
    expect(fixture.input.budgetLedger.transportFailures).toBe(1)
  })

  /**
   * A killed container explains its own error text: the runtime stopped it, so its cost is not
   * bounded by a failed request. It keeps the timeout path and still stops fail-closed.
   */
  it("keeps a timed-out container with provider error text on the timeout path", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []

    const result = await executeTestArm({
      ...fixture.input,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
        transportEnd: "timeout",
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      limitation: "Prior paid runner usage is unavailable; no fresh attempt started.",
    })
    expect(fixture.input.budgetLedger.costUnknown).toBe(true)
    expect(fixture.input.budgetLedger.transportFailures).toBe(0)
    expect(fixture.input.budgetLedger.pendingTransportOutage).toBeUndefined()
    const runner = facts.find((fact) => fact.operation === "runner")
    expect(runner?.receipt.termination_reason).toBe("timeout")
    expect(runner?.unknownCost).toBeUndefined()
    expect(runner?.usage).toBeUndefined()
  })

  /**
   * Docker's OOM flag covers every process in the container's cgroup, so Pi can exit 0 with a
   * provider error while the receipt says `oom`. That error text is not the process's own
   * report, so the parse branch must not honour it as a transport failure: the attempt takes
   * the fail-closed stop instead of reaching the trace guard and crashing the run.
   */
  it("keeps an OOM-killed container that exited 0 with a provider error on the fail-closed path", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: recordingPorts([true]).ports,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
        transportEnd: "oom_exit_0",
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      limitation: "Prior paid runner usage is unavailable; no fresh attempt started.",
    })
    expect(fixture.input.budgetLedger.costUnknown).toBe(true)
    expect(fixture.input.budgetLedger.transportFailures).toBe(0)
    expect(fixture.input.budgetLedger.pendingTransportOutage).toBeUndefined()
    const runner = facts.find((fact) => fact.operation === "runner")
    expect(runner?.receipt).toMatchObject({ termination_reason: "oom", exit_code: 0 })
    expect(runner?.unknownCost).toBeUndefined()
  })

  /**
   * The current Pi 1.8.0 shape, pinned: a transport failure settles at exit 0 in a completed
   * container. If a Pi upgrade changes that, this is the test that says so, and the non-zero
   * case above is what keeps the run going regardless.
   */
  it("pins the exit-0 transport shape Pi 1.8.0 produces", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []

    await executeTestArm({
      ...fixture.input,
      transportWait: recordingPorts([true]).ports,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    expect(facts.find((fact) => fact.operation === "runner")).toMatchObject({
      receipt: { exit_code: 0, termination_reason: "completed" },
      unknownCost: { kind: "transport_error" },
    })
  })

  /**
   * An alternating link -- one attempt through, one dropped -- never forms a streak, yet each
   * dropped attempt may hide real spend. The whole-run count ends it with its own sentence.
   */
  it("closes the run at the total transport failure limit when failures alternate", async () => {
    const fixture = await piFixture(4, undefined, 3, { maxTransportFailures: 2 })
    const ports = recordingPorts([true, true, true])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0], fixture.caseIds[2] as string],
      }),
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      limitation:
        "The run reached the plan's limit of 2 transport failures in total (agent_transport); each one is an attempt whose real spend may be unreported, so no fresh attempt started.",
    })
    expect(fixture.input.budgetLedger.attempts).toBe(3)
    expect(fixture.input.budgetLedger.consecutiveTransportFailures).toBe(1)
    expect(fixture.input.budgetLedger.transportFailures).toBe(2)
    // The reported total stays a lower bound: only the settled attempt is on the ledger.
    expect(fixture.input.budgetLedger.piReportedCostUsd).toBeCloseTo(0.125, 12)
    // One wait, after the first failure; none after the second, because the run was stopping.
    expect(ports.probes).toBe(1)
  })

  it("applies the default total transport failure limit when the plan declares none", async () => {
    const fixture = await piFixture()
    fixture.input.budgetLedger.transportFailures = PI_DEFAULT_MAX_TRANSPORT_FAILURES

    const result = await executeTestArm({
      ...fixture.input,
      execute: piExecutor({ timeoutCaseId: "none", completedAssistantMessages: 0 }),
    })

    expect(PI_DEFAULT_MAX_TRANSPORT_FAILURES).toBe(8)
    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      limitation: expect.stringContaining("limit of 8 transport failures in total"),
    })
    expect(fixture.input.budgetLedger.attempts).toBe(0)
  })

  /**
   * The per-outage budget starts again at every successful probe, so a flapping link could add
   * a full budget per attempt. The whole-run ceiling does not start again, and it names itself.
   */
  it("closes the run at the whole-run wait ceiling across separate outages", async () => {
    const fixture = await piFixture(4, 100, undefined, { transportWaitTotalSeconds: 50 })
    const waits: TransportWaitRecord[] = []
    // First outage: down, then up after 15 s. Second outage: never comes back.
    const ports = recordingPorts([false, true])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0], fixture.caseIds[2] as string],
      }),
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      limitation:
        "The run spent 50s of wall time waiting for the runner endpoint across its transport failures (agent_transport), which reached the plan's whole-run transport wait ceiling of 50s, so no fresh attempt started.",
    })
    // Each wait is given the smaller of the per-outage 100 s and what the ceiling has left: 50
    // for the first, 35 for the second, which is why the second one ends the run.
    expect(ports.slept).toEqual([15, 15, 20])
    expect(waits.map((wait) => [wait.outcome, wait.budget_seconds, wait.waited_seconds])).toEqual([
      ["connected", 50, 15],
      ["budget_exhausted", 35, 35],
    ])
    expect(fixture.input.budgetLedger.transportWaitedSeconds).toBe(50)
    expect(fixture.input.budgetLedger.attempts).toBe(3)
  })

  it("applies the default whole-run wait ceiling when the plan declares none", async () => {
    const fixture = await piFixture(4)
    fixture.input.budgetLedger.transportWaitedSeconds = PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS
    const waits: TransportWaitRecord[] = []
    const ports = recordingPorts([])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
      }),
    })

    expect(PI_DEFAULT_TRANSPORT_WAIT_TOTAL_SECONDS).toBe(14_400)
    expect(result).toMatchObject({
      kind: "stopped",
      limitation: expect.stringContaining("whole-run transport wait ceiling of 14400s"),
    })
    // Nothing left under the ceiling: one probe, no sleep.
    expect(ports.slept).toEqual([])
    expect(waits).toMatchObject([{ budget_seconds: 0, probes: [{ connected: false }] }])
  })

  it("reports every wait on the progress channel as it starts, probes and ends", async () => {
    const fixture = await piFixture(4)
    const events: LocalExecutionProgressEvent[] = []
    const parsed: PairedParsedOutcomeFact[] = []
    const trajectories: PairedTrajectoryCaptureFact[] = []
    const ports = recordingPorts([false, true])
    const repeatRunId = `sha256:${"d".repeat(64)}`

    const result = await executeTestArm({
      ...fixture.input,
      identity: { ...fixture.input.identity, repeat: { index: 3, runId: repeatRunId } },
      transportWait: ports.ports,
      onProgress: (event) => {
        events.push(event)
      },
      recordParsedOutcome: (fact) => {
        parsed.push(fact)
      },
      recordPairedTrajectory: (fact) => {
        trajectories.push(fact)
      },
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
      }),
    })

    const attemptId = fixture.input.identity.attemptId("candidate", 1, fixture.caseIds[0], "runner")
    expect(events).toEqual([
      transportEvent(attemptId, "waiting", 0, 0),
      transportEvent(attemptId, "waiting", 1, 0),
      transportEvent(attemptId, "connected", 2, 15),
    ])
    expect(
      events.every((event) => event.phase !== "transport_wait" || event.run_id === DIGEST),
    ).toBe(true)
    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("expected completed repeat arm")
    expect(result.bundle.outcomes.every(({ run_id }) => run_id === repeatRunId)).toBe(true)
    expect(
      parsed.every(({ expectedPublicIdentity }) => expectedPublicIdentity.runId === repeatRunId),
    ).toBe(true)
    expect(trajectories).toHaveLength(1)
    expect(trajectories[0]?.identity).toMatchObject({
      runId: DIGEST,
      repeat: { index: 3, runId: repeatRunId },
    })
    expect(
      trajectories[0]?.trace.resourceSpans.flatMap(({ resource }) =>
        resource.attributes.flatMap(({ key, value }) =>
          key === "eval.run_id" && "stringValue" in value ? [value.stringValue] : [],
        ),
      ),
    ).toEqual([repeatRunId, repeatRunId, repeatRunId, repeatRunId])
  })

  /**
   * A run whose rollout budget is already spent is about to stop for that reason. Waiting in
   * front of that stop would burn the wait budget for an endpoint it will never call, and a
   * link that stayed down would then be named as the cause instead of the budget.
   */
  it("never waits in front of an attempt the rollout budget would refuse", async () => {
    const fixture = await piFixture(2, undefined, undefined, { maxRunnerAttempts: 1 })
    const waits: TransportWaitRecord[] = []
    const ports = recordingPorts([])

    const result = await executeTestArm({
      ...fixture.input,
      transportWait: ports.ports,
      recordTransportWait: (wait) => keepLatest(waits, wait),
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
      }),
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "budget",
      limitation: "The approved rollout budget was exhausted before all stage attempts.",
    })
    expect(ports.probes).toBe(0)
    expect(waits).toEqual([])
    expect(fixture.input.budgetLedger.pendingTransportOutage).not.toBeUndefined()
  })

  /**
   * A host crash after some attempts, then a resume under the same run id. A resumed arm must
   * not run a stored attempt again: a second execution cannot reproduce the stored receipt, and
   * the observation store refuses a differing one. The stored observation decides the unit.
   */
  it("resumes past stored attempts without running them again and completes", async () => {
    const fixture = await piFixture(4)
    const key = new Uint8Array(32).fill(5)
    const store = (fact: PairedProcessFact) =>
      publishHistoricalLocalObservation(
        fixture.root,
        DIGEST,
        {
          stage: "held_in",
          variant: fact.arm,
          case_id: fact.caseId,
          operation: fact.operation,
          receipt: fact.receipt,
          ...(fact.usage === undefined ? {} : { usage: fact.usage }),
          ...(fact.unknownCost === undefined ? {} : { unknown_cost: fact.unknownCost }),
        },
        key,
      )
    const crashed = await executeTestArm({
      ...fixture.input,
      transportWait: recordingPorts([true]).ports,
      recordObservation: store,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
        beforeRunner: (caseId) => {
          if (caseId === fixture.caseIds[2]) throw new Error("host crashed")
        },
      }),
    }).catch((cause: unknown) => cause)
    expect(crashed).toMatchObject({ message: "host crashed" })

    const prior = await loadLocalObservations(fixture.root, DIGEST, key)
    expect(prior).toHaveLength(2)
    const ledger = resumeBudgetLedger(fixture.input.runner, prior)
    const executed: string[] = []
    const replayed: string[] = []
    const resumedRequests: string[] = []
    const terminals: ArmUnitTerminalFact[] = []
    const delegate = piExecutor({
      timeoutCaseId: "none",
      completedAssistantMessages: 0,
      receiptOffsetSeconds: 3_600,
      beforeRunner: (caseId) => {
        executed.push(caseId)
      },
    })
    const resumed = await executeTestArm({
      ...fixture.input,
      budgetLedger: ledger,
      transportWait: recordingPorts([]).ports,
      recordObservation: store,
      recordResumeReplay: (attemptId) => {
        replayed.push(attemptId)
      },
      execute: {
        ...delegate,
        // Were the stored attempts executed again, these receipts would differ from the stored
        // ones and the store would throw LOCAL_OBSERVATION_CONFLICT.
        execute: (request, options) => {
          resumedRequests.push(processRequestKey(request))
          return delegate.execute(request, options)
        },
      },
      recordTerminalUnit: (fact) => {
        terminals.push(fact)
      },
    })

    expect(resumed, JSON.stringify(resumed)).toMatchObject({ kind: "completed" })
    if (resumed.kind !== "completed") throw new Error("expected a completed arm")
    expect(executed).toEqual([fixture.caseIds[2], fixture.caseIds[3]])
    expect(resumedRequests).toEqual([
      `runner:${fixture.caseIds[2]}`,
      `runner:${fixture.caseIds[3]}`,
      `verifier:${fixture.caseIds[2]}`,
      `verifier:${fixture.caseIds[3]}`,
    ])
    expect(resumed.bundle.outcomes.map((outcome) => outcome.outcome)).toEqual([
      // The stored transport failure is still a transport failure, a missing unit.
      { kind: "unknown", reason: "agent_transport" },
      // The stored settled attempt kept no answer, so it cannot be verified again.
      { kind: "unknown", reason: "infra" },
      { kind: "binary", value: true },
      { kind: "binary", value: true },
    ])
    // Only the settled attempt lost its answer to the resume; the transport failure was
    // missing already, so it is not a resume cost.
    expect(replayed).toEqual([
      fixture.input.identity.attemptId("candidate", 1, fixture.caseIds[1], "runner"),
    ])
    expect(terminals).toHaveLength(4)
    expect(terminals.slice(0, 2)).toMatchObject([
      {
        caseId: fixture.caseIds[0],
        terminalKind: "runner_failure",
        answerSettlement: "absent",
        verifier: { kind: "not_started" },
        outcome: { outcome: { kind: "unknown", reason: "agent_transport" } },
      },
      {
        caseId: fixture.caseIds[1],
        terminalKind: "runner_failure",
        answerSettlement: "absent",
        verifier: { kind: "not_started" },
        outcome: { outcome: { kind: "unknown", reason: "infra" } },
      },
    ])
    expect(ledger.costUnknown).toBe(false)
    expect(ledger.attempts).toBe(4)
    expect(ledger.transportFailures).toBe(1)
    // Rebuilt in the order the attempts first ran: failure, then a settled attempt.
    expect(ledger.consecutiveTransportFailures).toBe(0)
    expect(ledger.pendingTransportOutage).toBeUndefined()
    await expect(loadLocalObservations(fixture.root, DIGEST, key)).resolves.toHaveLength(4 + 2)
  })

  it("rebuilds the transport streak from stored attempts in the order they first ran", async () => {
    const fixture = await piFixture(4, undefined, 2)
    const key = new Uint8Array(32).fill(6)
    const store = (fact: PairedProcessFact) =>
      publishHistoricalLocalObservation(
        fixture.root,
        DIGEST,
        {
          stage: "held_in",
          variant: fact.arm,
          case_id: fact.caseId,
          operation: fact.operation,
          receipt: fact.receipt,
          ...(fact.usage === undefined ? {} : { usage: fact.usage }),
          ...(fact.unknownCost === undefined ? {} : { unknown_cost: fact.unknownCost }),
        },
        key,
      )
    await executeTestArm({
      ...fixture.input,
      transportWait: recordingPorts([true]).ports,
      recordObservation: store,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[0]],
        beforeRunner: (caseId) => {
          if (caseId === fixture.caseIds[1]) throw new Error("host crashed")
        },
      }),
    }).catch(() => undefined)

    const ledger = resumeBudgetLedger(
      fixture.input.runner,
      await loadLocalObservations(fixture.root, DIGEST, key),
    )
    const result = await executeTestArm({
      ...fixture.input,
      budgetLedger: ledger,
      transportWait: recordingPorts([true]).ports,
      recordObservation: store,
      execute: piExecutor({
        timeoutCaseId: "none",
        completedAssistantMessages: 0,
        transportCaseIds: [fixture.caseIds[1]],
      }),
    })

    // One stored failure plus one fresh failure is a streak of two, the plan's limit: the
    // streak survived the restart, so the third attempt is refused.
    expect(result).toMatchObject({
      kind: "stopped",
      limitation: expect.stringContaining("on 2 consecutive attempts"),
    })
    expect(ledger.attempts).toBe(2)
  })

  it("stops the run as cost-unknown when a timed-out attempt completed no assistant message", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []
    const requests: string[] = []
    const delegate = piExecutor({
      timeoutCaseId: fixture.caseIds[0],
      completedAssistantMessages: 0,
    })

    const result = await executeTestArm({
      ...fixture.input,
      execute: {
        ...delegate,
        execute: (request, options) => {
          requests.push(processRequestKey(request))
          return delegate.execute(request, options)
        },
      },
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      limitation: "Prior paid runner usage is unavailable; no fresh attempt started.",
    })
    expect(fixture.input.budgetLedger.costUnknown).toBe(true)
    expect(fixture.input.budgetLedger.attempts).toBe(1)
    const runnerFacts = facts.filter((fact) => fact.operation === "runner")
    expect(runnerFacts.map((fact) => fact.caseId)).toEqual([fixture.caseIds[0]])
    expect(runnerFacts[0]?.usage).toBeUndefined()
    expect(requests).toEqual([`runner:${fixture.caseIds[0]}`])
  })

  describe("sessions that finished before an early stop", () => {
    const gradesOf = async (result: Awaited<ReturnType<typeof executeTestArm>>) => {
      if (result.kind !== "stopped") throw new Error("expected a stopped arm")
      if (result.gradeFinished === undefined) throw new Error("expected a grading step")
      const { outcomes, ...end } = await result.gradeFinished()
      return { outcomes: outcomes.map(({ case_id, outcome }) => ({ case_id, outcome })), ...end }
    }
    /** The grades of a stopped arm whose grading was not cut off. */
    const outcomesOf = async (result: Awaited<ReturnType<typeof executeTestArm>>) => {
      const { outcomes, ...end } = await gradesOf(result)
      expect(end).toEqual({})
      return outcomes
    }
    const recording = (delegate: LocalDockerExecutor) => {
      const requests: string[] = []
      const executor: LocalDockerExecutor = {
        ...delegate,
        execute: (request, options) => {
          requests.push(processRequestKey(request))
          return delegate.execute(request, options)
        },
      }
      return { requests, executor }
    }

    it("grades them when a later session leaves the cost unknown, and starts no session", async () => {
      const fixture = await piFixture(4)
      const [first, second] = fixture.caseIds
      const parsed: PairedParsedOutcomeFact[] = []
      const { requests, executor } = recording(
        piExecutor({ timeoutCaseId: second, completedAssistantMessages: 0 }),
      )
      let terminalUnits = 0
      let captures = 0

      const result = await executeTestArm({
        ...fixture.input,
        gradeFinishedOnStop: true,
        execute: executor,
        recordParsedOutcome: (fact) => {
          parsed.push(fact)
        },
        recordTerminalUnit: () => {
          terminalUnits += 1
        },
        recordPairedTrajectory: () => {
          captures += 1
        },
      })

      expect(result).toMatchObject({
        kind: "stopped",
        reason: "partial",
        cause: "cost_unknown",
        limitation: "Prior paid runner usage is unavailable; no fresh attempt started.",
      })
      // The stop is returned before a verifier starts, so the caller can store it first.
      expect(requests).toEqual([`runner:${first}`, `runner:${second}`])
      expect(await outcomesOf(result)).toEqual([
        { case_id: first, outcome: { kind: "binary", value: true } },
        { case_id: second, outcome: { kind: "unknown", reason: "agent_timeout" } },
      ])
      // Two sessions started and the verifier ran once: grading added no runner request.
      expect(requests).toEqual([`runner:${first}`, `runner:${second}`, `verifier:${first}`])
      expect(fixture.input.budgetLedger.attempts).toBe(2)
      expect(fixture.input.budgetLedger.piReportedCostUsd).toBeCloseTo(0.125, 12)
      expect(fixture.input.budgetLedger.costUnknown).toBe(true)
      expect(parsed.map((fact) => fact.caseId)).toEqual([first])
      // A stopped arm is not a completed arm: neither completed-arm sink is called.
      expect(terminalUnits).toBe(0)
      expect(captures).toBe(0)
    })

    it("keeps a failed verdict failed and leaves the sessions that never started without an outcome", async () => {
      const fixture = await piFixture(4)
      const [first, second] = fixture.caseIds
      const base = piExecutor({ timeoutCaseId: second, completedAssistantMessages: 0 })

      const result = await executeTestArm({
        ...fixture.input,
        gradeFinishedOnStop: true,
        execute: {
          ...base,
          execute: async (request, options) => {
            if (request.operation === "runner") return base.execute(request, options)
            const validated = validateDockerProcessRequest(request)
            if (!validated.ok) throw new Error(validated.code)
            return observed(
              request,
              validated.requestDigest,
              JSON.stringify({
                ...JSON.parse(verifierResponse(request)),
                outcome: { kind: "binary", value: false },
              }),
              "completed",
              0,
            )
          },
        },
      })

      expect(await outcomesOf(result)).toEqual([
        { case_id: first, outcome: { kind: "binary", value: false } },
        { case_id: second, outcome: { kind: "unknown", reason: "agent_timeout" } },
      ])
    })

    it("grades them when the rollout budget ends the run", async () => {
      const fixture = await piFixture(4, undefined, undefined, { maxRunnerAttempts: 2 })
      const [first, second] = fixture.caseIds
      const { requests, executor } = recording(
        piExecutor({ timeoutCaseId: "none", completedAssistantMessages: 0 }),
      )

      const result = await executeTestArm({
        ...fixture.input,
        gradeFinishedOnStop: true,
        execute: executor,
      })

      expect(result).toMatchObject({ kind: "stopped", reason: "budget", cause: "rollout_budget" })
      expect(await outcomesOf(result)).toEqual([
        { case_id: first, outcome: { kind: "binary", value: true } },
        { case_id: second, outcome: { kind: "binary", value: true } },
      ])
      expect(requests.filter((key) => key.startsWith("runner:"))).toHaveLength(2)
      expect(fixture.input.budgetLedger.attempts).toBe(2)
    })

    it("grades them when the runner becomes unavailable, and keeps that stop reason", async () => {
      const fixture = await piFixture(4)
      const [first, second, third] = fixture.caseIds
      const base = piExecutor({ timeoutCaseId: "none", completedAssistantMessages: 0 })
      const { requests, executor } = recording({
        ...base,
        execute: (request, options) =>
          request.operation === "runner" && JSON.parse(request.stdin.content).case_id === third
            ? Promise.resolve({
                kind: "unavailable" as const,
                code: "STORAGE_FAILED" as const,
                retryable: false,
              })
            : base.execute(request, options),
      })

      const result = await executeTestArm({
        ...fixture.input,
        gradeFinishedOnStop: true,
        execute: executor,
      })

      expect(result).toMatchObject({
        kind: "stopped",
        reason: "partial",
        cause: "runner_unavailable",
        limitation: "runner unavailable",
      })
      expect(await outcomesOf(result)).toEqual([
        { case_id: first, outcome: { kind: "binary", value: true } },
        { case_id: second, outcome: { kind: "binary", value: true } },
      ])
      expect(requests).toEqual([
        `runner:${first}`,
        `runner:${second}`,
        `runner:${third}`,
        `verifier:${first}`,
        `verifier:${second}`,
      ])
    })

    it("grades nothing and starts no verifier when no session had finished", async () => {
      const fixture = await piFixture(4)
      const [first] = fixture.caseIds
      const base = piExecutor({ timeoutCaseId: "none", completedAssistantMessages: 0 })
      const { requests, executor } = recording({
        ...base,
        execute: (request, options) =>
          request.operation === "runner"
            ? Promise.resolve({
                kind: "unavailable" as const,
                code: "STORAGE_FAILED" as const,
                retryable: false,
              })
            : base.execute(request, options),
      })

      const result = await executeTestArm({
        ...fixture.input,
        gradeFinishedOnStop: true,
        execute: executor,
      })

      expect(result).toMatchObject({
        kind: "stopped",
        reason: "partial",
        cause: "runner_unavailable",
      })
      expect(await outcomesOf(result)).toEqual([])
      expect(requests).toEqual([`runner:${first}`])
    })

    const PASSED = { kind: "binary", value: true } as const
    const TRANSPORT = { kind: "unknown", reason: "agent_transport" } as const

    /**
     * Every transport reason ends the loop at the same place as the cost and budget reasons. A
     * session that failed at transport level keeps the outcome it has today, and a session that
     * finished between the failures is graded.
     */
    it.each([
      {
        cause: "transport_streak",
        fixture: () => piFixture(4, undefined, 2),
        probes: [true, true],
        failing: [1, 2],
        expected: [PASSED, TRANSPORT, TRANSPORT],
      },
      {
        cause: "transport_total",
        fixture: () => piFixture(4, undefined, 3, { maxTransportFailures: 2 }),
        probes: [true],
        failing: [0, 2],
        expected: [TRANSPORT, PASSED, TRANSPORT],
      },
      {
        cause: "transport_outage",
        fixture: () => piFixture(4, 30),
        probes: [],
        failing: [1],
        expected: [PASSED, TRANSPORT],
      },
      {
        cause: "transport_wait_ceiling",
        fixture: () => piFixture(4, 100, undefined, { transportWaitTotalSeconds: 50 }),
        probes: [false, true],
        failing: [0, 2],
        expected: [TRANSPORT, PASSED, TRANSPORT],
      },
    ] as const)("grades them when the run stops for $cause", async (scenario) => {
      const fixture = await scenario.fixture()
      const ports = recordingPorts(scenario.probes)
      const { requests, executor } = recording(
        piExecutor({
          timeoutCaseId: "none",
          completedAssistantMessages: 0,
          transportCaseIds: scenario.failing.map((index) => fixture.caseIds[index] as string),
        }),
      )

      const result = await executeTestArm({
        ...fixture.input,
        gradeFinishedOnStop: true,
        transportWait: ports.ports,
        execute: executor,
      })

      expect(result).toMatchObject({ kind: "stopped", reason: "partial", cause: scenario.cause })
      expect(await outcomesOf(result)).toEqual(
        scenario.expected.map((outcome, index) => ({ case_id: fixture.caseIds[index], outcome })),
      )
      // One session for each outcome, and one verdict for each session that finished.
      expect(requests.filter((key) => key.startsWith("runner:"))).toHaveLength(
        scenario.expected.length,
      )
      expect(requests.filter((key) => key.startsWith("verifier:"))).toEqual(
        scenario.expected.flatMap((outcome, index) =>
          outcome === PASSED ? [`verifier:${fixture.caseIds[index]}`] : [],
        ),
      )
    })

    it("grades them when a later task is over the size limit of the runner", async () => {
      const fixture = await piFixture(4)
      const [first, second, third] = fixture.caseIds
      const { requests, executor } = recording(
        piExecutor({ timeoutCaseId: "none", completedAssistantMessages: 0 }),
      )

      const result = await executeTestArm({
        ...fixture.input,
        gradeFinishedOnStop: true,
        // One byte over the 131071 bytes a Pi instruction may have.
        privateCases: fixture.input.privateCases.map((privateCase) =>
          privateCase.case_id === third
            ? { ...privateCase, instruction: "x".repeat(131_072) }
            : privateCase,
        ),
        execute: executor,
      })

      expect(result).toMatchObject({
        kind: "stopped",
        reason: "partial",
        cause: "instruction_unrepresentable",
      })
      expect(await outcomesOf(result)).toEqual([
        { case_id: first, outcome: PASSED },
        { case_id: second, outcome: PASSED },
      ])
      expect(requests).toEqual([
        `runner:${first}`,
        `runner:${second}`,
        `verifier:${first}`,
        `verifier:${second}`,
      ])
    })

    it("keeps the first stop reason and today's outcomes when the verifier is lost while grading", async () => {
      const fixture = await piFixture(4)
      const [first, second, third] = fixture.caseIds
      if (third === undefined) throw new Error("expected at least three cases")
      const base = piExecutor({ timeoutCaseId: third, completedAssistantMessages: 0 })
      const { requests, executor } = recording({
        ...base,
        execute: (request, options) =>
          request.operation === "verifier"
            ? Promise.resolve({
                kind: "unavailable" as const,
                code: "STORAGE_FAILED" as const,
                retryable: false,
              })
            : base.execute(request, options),
      })

      const result = await executeTestArm({
        ...fixture.input,
        gradeFinishedOnStop: true,
        execute: executor,
      })

      expect(result).toMatchObject({
        kind: "stopped",
        reason: "partial",
        cause: "cost_unknown",
        limitation: "Prior paid runner usage is unavailable; no fresh attempt started.",
      })
      // The timed-out session keeps the outcome it has today; the two finished sessions stay
      // without one, which a consumer reads as missing, never as a pass or a failure.
      expect(await gradesOf(result)).toEqual({
        outcomes: [{ case_id: third, outcome: { kind: "unknown", reason: "agent_timeout" } }],
        endedBy: "verifier_unavailable",
      })
      // The lost verifier is asked once, not once per finished session.
      expect(requests.filter((key) => key.startsWith("verifier:"))).toEqual([`verifier:${first}`])
      expect(requests).not.toContain(`verifier:${second}`)
    })

    /**
     * Of five sessions, three finish and the fourth times out, so the fifth does not start. The
     * event arrives in the second of the three verifier calls: the first verdict and the timeout
     * are kept, and no third verifier starts.
     */
    async function gradeWithEvent(
      duringSecondVerifier: (
        controller: AbortController,
        run: () => ReturnType<LocalDockerExecutor["execute"]>,
      ) => ReturnType<LocalDockerExecutor["execute"]>,
    ) {
      const fixture = await piFixture(5)
      const controller = new AbortController()
      const base = piExecutor({
        timeoutCaseId: fixture.caseIds[3] ?? "",
        completedAssistantMessages: 0,
      })
      let verifiers = 0
      const { requests, executor } = recording({
        ...base,
        execute: (request, options) => {
          const run = () => base.execute(request, options)
          if (request.operation !== "verifier" || ++verifiers !== 2) return run()
          return duringSecondVerifier(controller, run)
        },
      })
      const result = await executeTestArm({
        ...fixture.input,
        gradeFinishedOnStop: true,
        signal: controller.signal,
        execute: executor,
      })
      expect(result).toMatchObject({ kind: "stopped", reason: "partial", cause: "cost_unknown" })
      return { fixture, requests, result }
    }

    it.each([
      {
        name: "a signal",
        endedBy: "cancelled",
        event: (
          controller: AbortController,
          run: () => ReturnType<LocalDockerExecutor["execute"]>,
        ) => {
          controller.abort("SIGINT")
          return run()
        },
      },
      {
        name: "a signal whose cleanup is not confirmed",
        endedBy: "cancelled_cleanup_pending",
        event: async (controller: AbortController) => {
          controller.abort("SIGINT")
          return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false } as const
        },
      },
      {
        name: "an error after a signal",
        endedBy: "cancelled_cleanup_pending",
        event: async (controller: AbortController) => {
          controller.abort("SIGINT")
          throw new Error("synthetic grader error")
        },
      },
      {
        name: "an error thrown by the grader",
        endedBy: "grader_error",
        event: async () => {
          throw new Error("synthetic grader error")
        },
      },
      {
        name: "an execution conflict of the grader",
        endedBy: "grader_error",
        event: async () =>
          ({ kind: "unavailable", code: "ATTEMPT_CONFLICT", retryable: false }) as const,
      },
    ])(
      "ends only the grading on $name, and keeps the grades so far",
      async ({ event, endedBy }) => {
        const { fixture, requests, result } = await gradeWithEvent(event)
        const [first, second, , fourth] = fixture.caseIds

        expect(await gradesOf(result)).toEqual({
          outcomes: [
            { case_id: first, outcome: { kind: "binary", value: true } },
            { case_id: fourth, outcome: { kind: "unknown", reason: "agent_timeout" } },
          ],
          endedBy,
        })
        expect(requests.filter((key) => key.startsWith("verifier:"))).toEqual([
          `verifier:${first}`,
          `verifier:${second}`,
        ])
        expect(requests.filter((key) => key.startsWith("runner:"))).toHaveLength(4)
      },
    )

    it.each(["CREDENTIAL_LEAK_DETECTED", "CREDENTIAL_SCAN_FAILED"] as const)(
      "still ends without grades when the grading reports %s",
      async (code) => {
        const { result } = await gradeWithEvent(async () => {
          throw new LocalDockerStageError(code)
        })
        await expect(gradesOf(result)).rejects.toMatchObject({ code })
      },
    )

    it("leaves a stopped arm as it is today when the caller does not ask for grading", async () => {
      const fixture = await piFixture(4)
      const [first, second] = fixture.caseIds
      const { requests, executor } = recording(
        piExecutor({ timeoutCaseId: second, completedAssistantMessages: 0 }),
      )

      const result = await executeTestArm({ ...fixture.input, execute: executor })

      if (result.kind !== "stopped") throw new Error("expected a stopped arm")
      expect(result.reason).toBe("partial")
      expect(result).not.toHaveProperty("gradeFinished")
      expect(result.partialOutcomes.map(({ case_id, outcome }) => ({ case_id, outcome }))).toEqual([
        { case_id: second, outcome: { kind: "unknown", reason: "agent_timeout" } },
      ])
      expect(requests).toEqual([`runner:${first}`, `runner:${second}`])
    })
  })

  it("totals the ledger as the timed-out lower bound plus the completed attempt", async () => {
    const fixture = await piFixture()

    await executeTestArm({
      ...fixture.input,
      execute: piExecutor({ timeoutCaseId: fixture.caseIds[0], completedAssistantMessages: 2 }),
    })

    expect(fixture.input.budgetLedger.piReportedCostUsd).toBeCloseTo(0.5 + 0.125, 12)
    expect(fixture.input.budgetLedger.usageKnownAttemptIds.size).toBe(2)
  })
  it("charges a timed-out attempt once even when its usage is already on the ledger", async () => {
    const fixture = await piFixture()
    const attemptId = fixture.input.identity.attemptId("candidate", 1, fixture.caseIds[0], "runner")
    fixture.input.budgetLedger.usageKnownAttemptIds.add(attemptId)
    fixture.input.budgetLedger.piReportedCostUsd = 0.75
    let ledgerAfterTimeout: number | undefined

    const result = await executeTestArm({
      ...fixture.input,
      execute: piExecutor({ timeoutCaseId: fixture.caseIds[0], completedAssistantMessages: 2 }),
      recordObservation: (fact) => {
        if (fact.operation === "runner" && fact.caseId === fixture.caseIds[0]) {
          ledgerAfterTimeout = fixture.input.budgetLedger.piReportedCostUsd
        }
      },
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    expect(ledgerAfterTimeout).toBe(0.75)
    expect(fixture.input.budgetLedger.piReportedCostUsd).toBeCloseTo(0.75 + 0.125, 12)
  })

  it("stops a timed-out attempt that leaked the credential on stderr", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []

    const failure = await executeTestArm({
      ...fixture.input,
      execute: piExecutor({
        timeoutCaseId: fixture.caseIds[0],
        completedAssistantMessages: 0,
        timeoutStderr: `boot log ${CREDENTIAL}`,
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    }).catch((cause: unknown) => cause)

    expect(failure).toBeInstanceOf(LocalDockerStageError)
    expect((failure as LocalDockerStageError).code).toBe("CREDENTIAL_LEAK_DETECTED")
    expect((failure as LocalDockerStageError).cleanup).toBe("removed")
    expect(facts).toEqual([])
    expect(fixture.input.budgetLedger.costUnknown).toBe(false)
  })
})

describe("agent answer attribution", () => {
  it("pins terminal public outcomes, bundle digests, and callback order before fact extraction", async () => {
    const cases = [
      "binary_success",
      "runner_no_answer",
      "runner_answer_byte_limit",
      "per_case_budget",
      "verifier_answer_overflow",
      "verifier_process_failure",
      "verifier_malformed_response",
    ] as const
    const characterized: Record<string, readonly string[]> = {}

    for (const scenario of cases) {
      const fixture = await piFixture()
      const privateCase = fixture.input.privateCases[0]
      if (privateCase === undefined) throw new Error("expected a private case")
      const callbacks: string[] = []
      const executor = terminalCharacterizationExecutor(scenario, privateCase.case_id)

      const result = await executeTestArm({
        ...fixture.input,
        privateCases: [privateCase],
        execute: executor,
        recordObservation: (fact) => {
          callbacks.push(`observation:${fact.operation}`)
        },
        recordSettledAnswer: () => {
          callbacks.push("settled")
        },
        recordParsedOutcome: () => {
          callbacks.push("parsed")
        },
        recordPairedTrajectory: () => {
          callbacks.push("trajectory")
        },
      })

      expect(result.kind, scenario).toBe("completed")
      if (result.kind !== "completed") throw new Error(`expected ${scenario} to complete`)
      const outcomeBytes = canonicalJson(result.bundle.outcomes)
      characterized[scenario] = [
        `outcome-bytes=sha256:${createHash("sha256").update(outcomeBytes).digest("hex")}`,
        `bundle=${result.bundle.content_digest}`,
        `outcome=${canonicalJson(
          result.bundle.outcomes.map(({ case_id, outcome }) => ({ case_id, outcome })),
        )}`,
        `callbacks=${callbacks.join(">")}`,
      ]
    }

    expect(characterized).toMatchInlineSnapshot(`
      {
        "binary_success": [
          "outcome-bytes=sha256:7ea64590662c6b2cf03ca298fd6c9d09ad1e619be7dd2f6a2cbbf23cfc96e46b",
          "bundle=sha256:996964c4907a9a423c76fefbebe6c76532e68b19eaf7a3c0ec4cd69fbd409aaf",
          "outcome=[{"case_id":"endpoint-2","outcome":{"kind":"binary","value":true}}]",
          "callbacks=observation:runner>settled>observation:verifier>parsed>trajectory",
        ],
        "per_case_budget": [
          "outcome-bytes=sha256:353985960fa370df95c0643a5c4b6eb98957f3b3e95444d123e91cdb8f130560",
          "bundle=sha256:77fc74858ded0fac503f0006b475f5726af99256b715cc64c9a066c38056065b",
          "outcome=[{"case_id":"endpoint-2","outcome":{"kind":"unknown","reason":"agent_budget"}}]",
          "callbacks=observation:runner>trajectory",
        ],
        "runner_answer_byte_limit": [
          "outcome-bytes=sha256:11ad823b230d86e6db699da80ab41c74a4f774a0889d8bed5b31213a42ca682f",
          "bundle=sha256:54350e97739a149c4804e2309ac3b74b36ba2da4cf8c24db05e9eb38919fb5de",
          "outcome=[{"case_id":"endpoint-2","outcome":{"detail":"answer_byte_limit","kind":"unknown","reason":"agent_answer"}}]",
          "callbacks=observation:runner>trajectory",
        ],
        "runner_no_answer": [
          "outcome-bytes=sha256:8038f442b7a8cbb43a319a0f4b368b04306b7b37b4c021f0cac41c30b76a1089",
          "bundle=sha256:62e6ad41e98bb6ee66ecb13f51f1918dfb3be11b923f56c8ecd409366ff20e9e",
          "outcome=[{"case_id":"endpoint-2","outcome":{"detail":"no_answer","kind":"unknown","reason":"agent_answer"}}]",
          "callbacks=observation:runner>trajectory",
        ],
        "verifier_answer_overflow": [
          "outcome-bytes=sha256:d8ed4c48969cf805676ac41064358398b1a5c6d794fb15934301bbc574843c2a",
          "bundle=sha256:0719c9068a55be4a7cbaadec70b1dd84a91b1936ce5fb18b1c50a6d6e6d55a14",
          "outcome=[{"case_id":"endpoint-2","outcome":{"detail":"answer_byte_limit","kind":"unknown","reason":"agent_answer"}}]",
          "callbacks=observation:runner>settled>trajectory",
        ],
        "verifier_malformed_response": [
          "outcome-bytes=sha256:e5378c25bc7792017ac9c9092119b86b276adcf287a5fb7571c4752e88dbc90a",
          "bundle=sha256:8fb6fea99eaec49fcd2852c6fc482630c51fc42279b4374cae4203e4fcf2db96",
          "outcome=[{"case_id":"endpoint-2","outcome":{"kind":"unknown","reason":"verifier_infra"}}]",
          "callbacks=observation:runner>settled>observation:verifier>trajectory",
        ],
        "verifier_process_failure": [
          "outcome-bytes=sha256:e5378c25bc7792017ac9c9092119b86b276adcf287a5fb7571c4752e88dbc90a",
          "bundle=sha256:8fb6fea99eaec49fcd2852c6fc482630c51fc42279b4374cae4203e4fcf2db96",
          "outcome=[{"case_id":"endpoint-2","outcome":{"kind":"unknown","reason":"verifier_infra"}}]",
          "callbacks=observation:runner>settled>observation:verifier>trajectory",
        ],
      }
    `)
  })

  it("preserves a settled no-answer outcome when a later runner is unavailable", async () => {
    const fixture = await piFixture()
    const [settledCase, unavailableCase] = fixture.input.privateCases
    if (settledCase === undefined || unavailableCase === undefined) {
      throw new Error("expected two private cases")
    }
    const callbacks: string[] = []
    const base = attributionExecutor({
      runnerStdout: (caseId) =>
        caseId === settledCase.case_id ? settledStreamWith([]) : settledPiStdout(0.125),
      verifierOutcome: () => ({ kind: "binary", value: true }),
    })

    const result = await executeTestArm({
      ...fixture.input,
      execute: {
        ...base,
        execute: (request, options) =>
          request.operation === "runner" &&
          JSON.parse(request.stdin.content).case_id === unavailableCase.case_id
            ? Promise.resolve({
                kind: "unavailable" as const,
                code: "STORAGE_FAILED" as const,
                retryable: false,
              })
            : base.execute(request, options),
      },
      recordObservation: (fact) => {
        callbacks.push(`observation:${fact.operation}:${fact.caseId}`)
      },
      recordSettledAnswer: () => {
        callbacks.push("settled")
      },
      recordParsedOutcome: () => {
        callbacks.push("parsed")
      },
      recordPairedTrajectory: () => {
        callbacks.push("trajectory")
      },
    })

    expect(result).toMatchObject({ kind: "stopped", reason: "partial" })
    if (result.kind !== "stopped") throw new Error("expected a stopped arm")
    const outcomeBytes = canonicalJson(result.partialOutcomes)
    expect({
      outcome_bytes_sha256: `sha256:${createHash("sha256").update(outcomeBytes).digest("hex")}`,
      outcome: canonicalJson(
        result.partialOutcomes.map(({ case_id, outcome }) => ({ case_id, outcome })),
      ),
      callbacks,
    }).toMatchInlineSnapshot(`
      {
        "callbacks": [
          "observation:runner:endpoint-2",
        ],
        "outcome": "[{"case_id":"endpoint-2","outcome":{"detail":"no_answer","kind":"unknown","reason":"agent_answer"}}]",
        "outcome_bytes_sha256": "sha256:8038f442b7a8cbb43a319a0f4b368b04306b7b37b4c021f0cac41c30b76a1089",
      }
    `)
  })

  it("retains a routed admission failure when a later verifier is unavailable", async () => {
    const fixture = await piFixture()
    const first = fixture.caseIds[0]
    const second = fixture.caseIds[1]
    if (first === undefined || second === undefined) throw new Error("expected two cases")
    const base = attributionExecutor({
      verifierOutcome: (caseId) =>
        caseId === first
          ? { kind: "indeterminate", reason: "answer_malformed" }
          : { kind: "binary", value: true },
    })
    const result = await executeTestArm({
      ...fixture.input,
      execute: {
        ...base,
        execute: async (request, options) => {
          if (
            request.operation === "verifier" &&
            JSON.parse(request.stdin.content).expected.case_id === second
          )
            return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
          return base.execute(request, options)
        },
      },
    })

    expect(result).toMatchObject({
      kind: "stopped",
      reason: "partial",
      partialOutcomes: [
        {
          case_id: first,
          outcome: { kind: "indeterminate", reason: "agent_answer", detail: "answer_malformed" },
        },
      ],
    })
  })

  it.each([
    "answer_malformed",
    "answer_byte_limit",
    "answer_case_mismatch",
    "answer_duplicate_path",
    "answer_path_not_allowed",
  ])("scores a %s refusal against the agent and keeps the verifier's reason", async (reason) => {
    const fixture = await piFixture()
    const parsed: PairedParsedOutcomeFact[] = []
    const refused = fixture.caseIds[0]

    const result = await executeTestArm({
      ...fixture.input,
      execute: attributionExecutor({
        verifierOutcome: (caseId) =>
          caseId === refused ? { kind: "indeterminate", reason } : { kind: "binary", value: true },
      }),
      recordParsedOutcome: (fact) => {
        parsed.push(fact)
      },
    })

    expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    const outcomes = result.bundle.outcomes.map((outcome) => outcome.outcome)
    expect(outcomes).toEqual([
      { kind: "indeterminate", reason: "agent_answer", detail: reason },
      { kind: "binary", value: true },
    ])
    const [first] = outcomes
    if (first === undefined) throw new Error("expected an outcome")
    expect(plannedDisposition(first, DIGEST)).toEqual({
      schema: "goppi.planned_unit_disposition.v1",
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: reason,
      attempts: 1,
      source_receipt_digest: DIGEST,
    })
    // The refusal is handed on as the verifier wrote it, so the local A/A projector can route
    // it by the same rule instead of reading a routed copy.
    expect(parsed.map((fact) => [fact.caseId, fact.outcome.outcome])).toEqual([
      [refused, { kind: "indeterminate", reason }],
      [fixture.caseIds[1], { kind: "binary", value: true }],
    ])
    expect(fixture.input.budgetLedger.costUnknown).toBe(false)
  })

  it("keeps the verifier's own failure as verifier_infra with its reason", async () => {
    const fixture = await piFixture()
    const parsed: PairedParsedOutcomeFact[] = []

    const result = await executeTestArm({
      ...fixture.input,
      execute: attributionExecutor({
        verifierOutcome: (caseId) =>
          caseId === fixture.caseIds[0]
            ? { kind: "indeterminate", reason: "companion_test_indeterminate" }
            : { kind: "binary", value: false },
      }),
      recordParsedOutcome: (fact) => {
        parsed.push(fact)
      },
    })

    if (result.kind !== "completed") throw new Error("expected a completed arm")
    const [first] = result.bundle.outcomes.map((outcome) => outcome.outcome)
    expect(first).toEqual({
      kind: "indeterminate",
      reason: "verifier_infra",
      detail: "companion_test_indeterminate",
    })
    if (first === undefined) throw new Error("expected an outcome")
    expect(plannedDisposition(first, DIGEST)).toMatchObject({
      kind: "missing",
      reason: "verifier_infra",
      detail: "companion_test_indeterminate",
    })
    expect(parsed.map((fact) => fact.caseId)).toEqual([fixture.caseIds[1]])
  })

  it.each([
    ["an endpoint reason a verifier must not route itself to", "agent_timeout"],
    ["the routed reason itself", "agent_answer"],
    ["free text that may be private", "expected 42 from the hidden fixture"],
  ])("records %s as a fixed token and never copies it", async (_label, reason) => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []

    const result = await executeTestArm({
      ...fixture.input,
      execute: attributionExecutor({
        verifierOutcome: () => ({ kind: "unknown", reason }),
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    if (result.kind !== "completed") throw new Error("expected a completed arm")
    for (const outcome of result.bundle.outcomes) {
      expect(outcome.outcome).toEqual({
        kind: "unknown",
        reason: "verifier_infra",
        detail: "unrecognized_verifier_reason",
      })
      expect(plannedDisposition(outcome.outcome, DIGEST).kind).toBe("missing")
    }
    if (reason.includes(" ")) {
      expect(JSON.stringify(result)).not.toContain("hidden fixture")
      expect(JSON.stringify(result)).not.toContain("hidden_fixture")
      expect(JSON.stringify(facts)).not.toContain("hidden")
    }
  })

  it.each([
    ["no content at all", []],
    ["only thinking", [{ type: "thinking", thinking: "I will answer later." }]],
  ])(
    "scores a runner that settled with %s against the agent and charges its usage",
    async (_label, content) => {
      const fixture = await piFixture()
      const facts: PairedProcessFact[] = []
      const verified: string[] = []
      const silent = fixture.caseIds[0]

      const result = await executeTestArm({
        ...fixture.input,
        execute: attributionExecutor({
          runnerStdout: (caseId) =>
            caseId === silent ? settledStreamWith(content) : settledPiStdout(0.125),
          verifierOutcome: (caseId) => {
            verified.push(caseId)
            return { kind: "binary", value: true }
          },
        }),
        recordObservation: (fact) => {
          facts.push(fact)
        },
      })

      expect(result, JSON.stringify(result)).toMatchObject({ kind: "completed" })
      if (result.kind !== "completed") throw new Error("expected a completed arm")
      const [first] = result.bundle.outcomes.map((outcome) => outcome.outcome)
      expect(first).toEqual({ kind: "unknown", reason: "agent_answer", detail: "no_answer" })
      if (first === undefined) throw new Error("expected an outcome")
      expect(plannedDisposition(first, DIGEST)).toMatchObject({
        kind: "endpoint_failure",
        reason: "agent_answer",
        detail: "no_answer",
      })
      // No answer, nothing to verify; the usage the provider reported is charged, so the run
      // does not stop as cost-unknown.
      expect(verified).toEqual([fixture.caseIds[1]])
      expect(fixture.input.budgetLedger.costUnknown).toBe(false)
      expect(fixture.input.budgetLedger.usageKnownAttemptIds.size).toBe(2)
      const runner = facts.find((fact) => fact.operation === "runner" && fact.caseId === silent)
      expect(runner?.usage).toEqual({
        input_tokens: 11,
        output_tokens: 7,
        total_tokens: 23,
        pi_reported_cost_usd: 0.25,
        cache_tokens: { read: 2, write: 3 },
      })
    },
  )

  it("keeps a silent stream from a container marked OOM on the fail-closed infra path", async () => {
    const fixture = await piFixture()
    const silent = fixture.caseIds[0]

    const result = await executeTestArm({
      ...fixture.input,
      execute: attributionExecutor({
        runnerStdout: (caseId) =>
          caseId === silent ? settledStreamWith([]) : settledPiStdout(0.125),
        runnerEnd: (caseId) => (caseId === silent ? "oom_exit_0" : "completed"),
        verifierOutcome: () => ({ kind: "binary", value: true }),
      }),
    })

    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(result.bundle.outcomes.map((outcome) => outcome.outcome)).toEqual([
      { kind: "unknown", reason: "infra" },
      { kind: "binary", value: true },
    ])
  })

  it("keeps a final message goppi cannot read as an answer on the infra path", async () => {
    const fixture = await piFixture()
    const unreadable = fixture.caseIds[0]

    const result = await executeTestArm({
      ...fixture.input,
      execute: attributionExecutor({
        runnerStdout: (caseId) =>
          caseId === unreadable
            ? settledStreamWith([{ type: "image", data: "", mimeType: "image/png" }])
            : settledPiStdout(0.125),
        verifierOutcome: () => ({ kind: "binary", value: true }),
      }),
    })

    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(result.bundle.outcomes.map((outcome) => outcome.outcome)).toEqual([
      { kind: "unknown", reason: "infra" },
      { kind: "binary", value: true },
    ])
  })

  /**
   * Review M1: an empty final message with no output tokens is no evidence that a model turn
   * produced the silence, so it keeps the fail-closed path instead of scoring the arm.
   */
  it("keeps an empty final message without output tokens on the infra path", async () => {
    const fixture = await piFixture()
    const empty = fixture.caseIds[0]
    const unanswered = { input: 11, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 11 }

    const result = await executeTestArm({
      ...fixture.input,
      execute: attributionExecutor({
        runnerStdout: (caseId) =>
          caseId === empty
            ? settledStreamWith([], {
                usage: {
                  ...unanswered,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
              })
            : settledPiStdout(0.125),
        verifierOutcome: () => ({ kind: "binary", value: true }),
      }),
    })

    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(result.bundle.outcomes.map((outcome) => outcome.outcome)).toEqual([
      { kind: "unknown", reason: "infra" },
      { kind: "binary", value: true },
    ])
  })

  /**
   * Runner side: the stream was read to the end, so text over the answer limit is the
   * agent answering too much. It is scored like any other answer failure, its usage is charged,
   * and nothing is sent to a verifier.
   */
  it("scores settled text over the answer limit against the agent without a verifier run", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []
    const verified: string[] = []
    const oversized = fixture.caseIds[0]
    const text = "x".repeat(DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES + 1)

    const result = await executeTestArm({
      ...fixture.input,
      execute: attributionExecutor({
        runnerStdout: (caseId) =>
          caseId === oversized
            ? settledStreamWith([{ type: "text", text }])
            : settledPiStdout(0.125),
        verifierOutcome: (caseId) => {
          verified.push(caseId)
          return { kind: "binary", value: true }
        },
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    const [first] = result.bundle.outcomes.map((outcome) => outcome.outcome)
    expect(first).toEqual({ kind: "unknown", reason: "agent_answer", detail: "answer_byte_limit" })
    if (first === undefined) throw new Error("expected an outcome")
    expect(plannedDisposition(first, DIGEST)).toEqual({
      schema: "goppi.planned_unit_disposition.v1",
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: "answer_byte_limit",
      attempts: 1,
      source_receipt_digest: DIGEST,
    })
    expect(verified).toEqual([fixture.caseIds[1]])
    expect(fixture.input.budgetLedger.costUnknown).toBe(false)
    const runner = facts.find((fact) => fact.operation === "runner" && fact.caseId === oversized)
    expect(runner?.usage).toMatchObject({ output_tokens: 7, pi_reported_cost_usd: 0.25 })
    expect(JSON.stringify(result).includes("x".repeat(64))).toBe(false)
  })

  it("keeps oversized text from a container that did not settle on the infra path", async () => {
    const fixture = await piFixture()
    const oversized = fixture.caseIds[0]
    const text = "x".repeat(DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES + 1)

    const result = await executeTestArm({
      ...fixture.input,
      execute: attributionExecutor({
        runnerStdout: (caseId) =>
          caseId === oversized
            ? settledStreamWith([{ type: "text", text }])
            : settledPiStdout(0.125),
        runnerEnd: (caseId) => (caseId === oversized ? "oom_exit_0" : "completed"),
        verifierOutcome: () => ({ kind: "binary", value: true }),
      }),
    })

    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(result.bundle.outcomes.map((outcome) => outcome.outcome)).toEqual([
      { kind: "unknown", reason: "infra" },
      { kind: "binary", value: true },
    ])
  })

  /**
   * Verifier side: an answer within the runner's limit can still make the verifier
   * request too large once it is escaped (each `"` becomes two bytes). The rest of the request
   * fits on its own, so the answer is what overflows, and the unit is the agent's failure
   * without a container run rather than an error escaping the arm.
   */
  it("scores an answer too large for the verifier request against the agent", async () => {
    const fixture = await piFixture()
    const facts: PairedProcessFact[] = []
    const verified: string[] = []
    const escaped = fixture.caseIds[0]
    const text = '"'.repeat(600_000)
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES)

    const result = await executeTestArm({
      ...fixture.input,
      execute: attributionExecutor({
        runnerStdout: (caseId) =>
          caseId === escaped ? settledStreamWith([{ type: "text", text }]) : settledPiStdout(0.125),
        verifierOutcome: (caseId) => {
          verified.push(caseId)
          return { kind: "binary", value: true }
        },
      }),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    const outcomes = result.bundle.outcomes.map((outcome) => outcome.outcome)
    expect(outcomes).toEqual([
      { kind: "unknown", reason: "agent_answer", detail: "answer_byte_limit" },
      { kind: "binary", value: true },
    ])
    expect(verified).toEqual([fixture.caseIds[1]])
    expect(facts.filter((fact) => fact.caseId === escaped).map((fact) => fact.operation)).toEqual([
      "runner",
    ])
    expect(fixture.input.budgetLedger.costUnknown).toBe(false)
  })

  /**
   * One agent behaviour, one treatment: the size at which an answer is too large for the verifier
   * request must not depend on which arm produced it, although `candidate` is a byte longer than
   * `baseline` in that request. The boundary is measured on the candidate's request, and the same
   * two answers are then run through both arms.
   */
  it("gives one answer at the exact size boundary the same disposition in both arms", async () => {
    const LIMIT = 1_048_576
    const run = async (arm: PairedArm, armPosition: 0 | 1, text: string) => {
      const fixture = await piFixture()
      const target = fixture.caseIds[0]
      const stdinBytes: number[] = []
      const inner = attributionExecutor({
        runnerStdout: (caseId) =>
          caseId === target ? settledStreamWith([{ type: "text", text }]) : settledPiStdout(0.125),
        verifierOutcome: () => ({ kind: "binary", value: true }),
      })
      const result = await executeLocalArm(
        armTestInput({
          ...fixture.input,
          arm,
          armPosition,
          execute: {
            ...inner,
            execute: async (request, options) => {
              if (
                request.operation === "verifier" &&
                JSON.parse(request.stdin.content).expected.case_id === target
              )
                stdinBytes.push(Buffer.byteLength(request.stdin.content, "utf8"))
              return inner.execute(request, options)
            },
          },
        }),
      )
      if (result.kind !== "completed") throw new Error("expected a completed arm")
      return { outcome: result.bundle.outcomes[0]?.outcome, stdinBytes }
    }

    const probe = await run("candidate", 1, "a")
    const [probeBytes] = probe.stdinBytes
    if (probeBytes === undefined) throw new Error("expected a verifier request")
    // The longest request whose answer still fits: exactly the limit for the candidate.
    const boundary = "a".repeat(1 + LIMIT - probeBytes)
    expect(Buffer.byteLength(boundary, "utf8")).toBeLessThan(
      DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES,
    )

    for (const [arm, armPosition] of [
      ["baseline", 0],
      ["candidate", 1],
    ] as const) {
      const fits = await run(arm, armPosition, boundary)
      expect(fits.outcome, arm).toEqual({ kind: "binary", value: true })
      expect(fits.stdinBytes[0], arm).toBeLessThanOrEqual(LIMIT)
      const over = await run(arm, armPosition, `${boundary}a`)
      // For the baseline this request would still fit on its own; it is refused anyway.
      expect(over.outcome, arm).toEqual({
        kind: "unknown",
        reason: "agent_answer",
        detail: "answer_byte_limit",
      })
      expect(over.stdinBytes, arm).toEqual([])
    }
  })

  it("uses the full three-variant universe at position two for one shared near-limit ledger", async () => {
    const LIMIT = 1_048_576
    const fixture = await piFixture()
    const target = fixture.caseIds[0]
    const privateCase = fixture.input.privateCases.find(({ case_id }) => case_id === target)
    if (target === undefined || privateCase === undefined) throw new Error("expected target case")
    const longThird = `third-${"x".repeat(256)}`
    const approvedVariants = ["baseline", "candidate", longThird] as const
    let invocation = 0
    const run = async <A extends string, P extends number>(
      arm: A,
      armPosition: P,
      text: string,
      verifierVariantIds: readonly string[],
    ) => {
      invocation += 1
      const verifierStdinBytes: number[] = []
      const inner = attributionExecutor({
        runnerStdout: () => settledStreamWith([{ type: "text", text }]),
        verifierOutcome: () => ({ kind: "binary", value: true }),
      })
      const result = await executeLocalArm({
        projectRoot: fixture.input.projectRoot,
        approved: fixture.input.approved,
        privateCases: [privateCase],
        arm,
        armPosition,
        harness: fixture.input.harness,
        runner: fixture.input.runner,
        verifier: fixture.input.verifier,
        resources: fixture.input.resources,
        identity: {
          evidenceRunId: fixture.input.identity.runId,
          progressRunId: fixture.input.identity.runId,
          logicalStage: fixture.input.identity.logicalStage,
          projectConfigDigest: fixture.input.identity.projectConfigDigest,
          harness: fixture.input.identity.harnessIdentities.candidate,
          attemptId: (caseId, operation) =>
            calculateLengthPrefixedSha256([
              "three-variant-near-limit",
              String(invocation),
              arm,
              String(armPosition),
              caseId,
              operation,
            ]).slice(7),
        },
        verifierVariantIds,
        budget: fixture.input.budget,
        budgetLedger: fixture.input.budgetLedger,
        ...(fixture.input.piProfilesByCaseId === undefined
          ? {}
          : { piProfilesByCaseId: fixture.input.piProfilesByCaseId }),
        ...(fixture.input.privateEnvironment === undefined
          ? {}
          : { privateEnvironment: fixture.input.privateEnvironment }),
        execute: {
          ...inner,
          execute: async (request, options) => {
            if (request.operation === "verifier")
              verifierStdinBytes.push(Buffer.byteLength(request.stdin.content, "utf8"))
            return inner.execute(request, options)
          },
        },
      })
      if (result.kind !== "completed") throw new Error("expected completed neutral arm")
      return { outcome: result.bundle.outcomes[0]?.outcome, verifierStdinBytes }
    }

    const probe = await run("candidate", 1, "a", ["baseline", "candidate"])
    const [probeBytes] = probe.verifierStdinBytes
    if (probeBytes === undefined) throw new Error("expected verifier probe")
    const boundary = "a".repeat(1 + LIMIT - probeBytes)
    const control = await run("baseline", 0, boundary, ["baseline", "candidate"])
    expect(control.outcome).toEqual({ kind: "binary", value: true })
    expect(control.verifierStdinBytes[0]).toBeLessThanOrEqual(LIMIT)

    for (const [arm, position] of [
      ["baseline", 0],
      ["candidate", 1],
      [longThird, 2],
    ] as const) {
      const over = await run(arm, position, boundary, approvedVariants)
      expect(over.outcome, arm).toEqual({
        kind: "unknown",
        reason: "agent_answer",
        detail: "answer_byte_limit",
      })
      expect(over.verifierStdinBytes, arm).toEqual([])
    }
    expect(fixture.input.budgetLedger.attempts).toBe(5)
    expect(fixture.input.budgetLedger.attemptIds.size).toBe(5)
    expect(fixture.input.budgetLedger.usageKnownAttemptIds.size).toBe(5)
  })

  /**
   * When even an empty answer does not fit, no answer to the case can be verified. That is a
   * defect in the approved case, not the agent's doing and not a verifier outage, so the stage
   * stops under its own name instead of scoring or dropping the unit.
   */
  it("stops under its own name when the case alone overflows the verifier request", async () => {
    const fixture = await piFixture()
    const verified: string[] = []
    const dispatched: DockerProcessRequest[] = []
    const [first, ...rest] = fixture.input.privateCases
    if (first === undefined) throw new Error("expected a private case")
    const verifierBody = '"'.repeat(600_000)
    const oversizedCase = {
      ...first,
      verifier_body: verifierBody,
      verifier_digest: calculateVerifierLogicDigest({
        verifier_id: "endpoint-verifier-v1",
        outcome: first.outcome,
        protocol: "json_stdio_v2",
        verifier_body: verifierBody,
      }),
    }

    const delegate = attributionExecutor({
      verifierOutcome: (caseId) => {
        verified.push(caseId)
        return { kind: "binary", value: true }
      },
    })
    const run = executeTestArm({
      ...fixture.input,
      privateCases: [oversizedCase, ...rest],
      execute: {
        ...delegate,
        execute: async (request, options) => {
          dispatched.push(request)
          return delegate.execute(request, options)
        },
      },
    })

    await expect(run).rejects.toBeInstanceOf(LocalDockerStageError)
    await expect(run).rejects.toMatchObject({ code: "VERIFIER_CASE_INPUT_LIMIT" })
    expect(verified).toEqual([])
    expect(dispatched).toEqual([])
    expect(fixture.input.budgetLedger.attempts).toBe(0)
    expect(fixture.input.budgetLedger.attemptIds.size).toBe(0)
  })
})

describe("arm terminal unit publication", () => {
  it("awaits each sanitized terminal unit after bundle construction and before arm capture", async () => {
    const fixture = await piFixture()
    const privateCase = fixture.input.privateCases[0]
    if (privateCase === undefined) throw new Error("expected a private case")
    const events: string[] = []
    const facts: Array<{ fact: unknown; bundleDigest: string }> = []
    let entered: () => void = () => {}
    let release: () => void = () => {}
    const enteredSink = new Promise<void>((resolve) => {
      entered = resolve
    })
    const heldSink = new Promise<void>((resolve) => {
      release = resolve
    })
    const input = armTestInput({
      ...fixture.input,
      privateCases: [privateCase],
      execute: terminalCharacterizationExecutor("binary_success", privateCase.case_id),
    })
    if (input.backend === "native") throw new Error("expected Docker fixture")
    const running = executeLocalArm({
      ...input,
      recordObservation: (fact) => {
        events.push(`observation:${fact.operation}`)
      },
      recordSettledAnswer: () => {
        events.push("settled")
      },
      recordParsedOutcome: () => {
        events.push("parsed")
      },
      recordTerminalUnit: async (fact, context) => {
        events.push("terminal")
        facts.push({ fact, bundleDigest: context.bundleDigest })
        entered()
        await heldSink
      },
      recordArmCapture: () => {
        events.push("capture")
      },
    })
    await enteredSink
    expect(events).toEqual([
      "observation:runner",
      "settled",
      "observation:verifier",
      "parsed",
      "terminal",
    ])
    release()
    const result = await running
    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") throw new Error("expected a completed arm")
    expect(events.at(-1)).toBe("capture")
    expect(facts).toHaveLength(1)
    expect(facts[0]?.bundleDigest).toBe(result.bundle.content_digest)
    expect(facts[0]?.fact).toMatchObject({
      arm: "candidate",
      armPosition: 1,
      caseId: privateCase.case_id,
      terminalKind: "verifier_result",
      answerSettlement: "present",
      outcome: result.bundle.outcomes[0],
    })
    expect(Object.hasOwn(facts[0]?.fact ?? {}, "answer")).toBe(false)
    expect(Object.hasOwn(facts[0]?.fact ?? {}, "stdout")).toBe(false)
  }, 60_000)

  it("does not publish a completed arm when a terminal unit sink fails", async () => {
    const fixture = await piFixture()
    const privateCase = fixture.input.privateCases[0]
    if (privateCase === undefined) throw new Error("expected a private case")
    let captures = 0
    const input = armTestInput({
      ...fixture.input,
      privateCases: [privateCase],
      execute: terminalCharacterizationExecutor("runner_no_answer", privateCase.case_id),
    })
    if (input.backend === "native") throw new Error("expected Docker fixture")
    await expect(
      executeLocalArm({
        ...input,
        recordTerminalUnit: async () => {
          throw new Error("TERMINAL_UNIT_STORE_FAILED")
        },
        recordArmCapture: () => {
          captures += 1
        },
      }),
    ).rejects.toThrow("TERMINAL_UNIT_STORE_FAILED")
    expect(captures).toBe(0)
  }, 60_000)

  it("keeps per-unit context isolated and leaves a failed second unit unpublished", async () => {
    const fixture = await piFixture()
    const input = armTestInput({
      ...fixture.input,
      execute: attributionExecutor({ verifierOutcome: () => ({ kind: "binary", value: true }) }),
    })
    if (input.backend === "native") throw new Error("expected Docker fixture")
    const seen: Array<{ caseId: string; bundleDigest: string; manifestDigest: string }> = []
    let captures = 0
    await expect(
      executeLocalArm({
        ...input,
        recordTerminalUnit: (fact, context) => {
          seen.push({
            caseId: fact.caseId,
            bundleDigest: context.bundleDigest,
            manifestDigest: fact.outcome.agent.manifest.system_prompt,
          })
          expect(Object.isFrozen(context)).toBe(true)
          expect(Object.isFrozen(fact)).toBe(true)
          expect(Object.isFrozen(fact.outcome.agent.manifest)).toBe(true)
          if (fact.verifier.kind === "attempted") {
            expect(Object.isFrozen(fact.verifier.expectedPublicIdentity.harness.manifest)).toBe(
              true,
            )
            expect(fact.verifier.expectedPublicIdentityDigest).toBe(
              calculateLengthPrefixedSha256([
                "goppi:local-aa-expected-public-identity:v1",
                canonicalJson(fact.verifier.expectedPublicIdentity),
              ]),
            )
          }
          if (seen.length === 1) {
            expect(Reflect.set(context, "bundleDigest", "mutated-digest")).toBe(false)
            expect(Reflect.set(fact.outcome.agent.manifest, "system_prompt", "mutated")).toBe(false)
            if (fact.verifier.kind === "attempted")
              expect(
                Reflect.set(
                  fact.verifier.expectedPublicIdentity.harness.manifest,
                  "system_prompt",
                  "mutated",
                ),
              ).toBe(false)
          }
          if (seen.length === 2) throw new Error("SECOND_TERMINAL_UNIT_STORE_FAILED")
        },
        recordArmCapture: () => {
          captures += 1
        },
      }),
    ).rejects.toThrow("SECOND_TERMINAL_UNIT_STORE_FAILED")
    expect(seen.map(({ caseId }) => caseId)).toEqual(
      fixture.input.privateCases.map(({ case_id }) => case_id),
    )
    expect(seen[0]?.bundleDigest).toBe(seen[1]?.bundleDigest)
    expect(seen[0]?.manifestDigest).toBe(seen[1]?.manifestDigest)
    expect(captures).toBe(0)
  }, 60_000)

  it("keeps a stopped arm's partial bytes without invoking the completed-arm sink", async () => {
    const fixture = await piFixture()
    const [first, second] = fixture.input.privateCases
    if (first === undefined || second === undefined) throw new Error("expected two cases")
    const base = attributionExecutor({
      runnerStdout: (caseId) =>
        caseId === first.case_id ? settledStreamWith([]) : settledPiStdout(0.125),
      verifierOutcome: () => ({ kind: "binary", value: true }),
    })
    const input = armTestInput({
      ...fixture.input,
      execute: {
        ...base,
        execute: (request, options) =>
          request.operation === "runner" &&
          JSON.parse(request.stdin.content).case_id === second.case_id
            ? Promise.resolve({
                kind: "unavailable" as const,
                code: "STORAGE_FAILED" as const,
                retryable: false,
              })
            : base.execute(request, options),
      },
    })
    if (input.backend === "native") throw new Error("expected Docker fixture")
    let terminalCalls = 0
    let captures = 0
    const result = await executeLocalArm({
      ...input,
      recordTerminalUnit: () => {
        terminalCalls += 1
      },
      recordArmCapture: () => {
        captures += 1
      },
    })
    expect(result.kind).toBe("stopped")
    if (result.kind !== "stopped") throw new Error("expected stopped arm")
    expect(result.partialOutcomes).toHaveLength(1)
    expect(
      `sha256:${createHash("sha256").update(canonicalJson(result.partialOutcomes)).digest("hex")}`,
    ).toBe("sha256:8038f442b7a8cbb43a319a0f4b368b04306b7b37b4c021f0cac41c30b76a1089")
    expect(terminalCalls).toBe(0)
    expect(captures).toBe(0)
  }, 60_000)

  it.each([
    ["binary_success", "verifier_result", "present", "attempted"],
    ["binary_false", "verifier_result", "present", "attempted"],
    ["verifier_answer_refusal", "verifier_result", "present", "attempted"],
    ["verifier_known_infra", "verifier_result", "present", "attempted"],
    ["verifier_free_text", "verifier_result", "present", "attempted"],
    ["runner_no_answer", "runner_answer_failure", "absent", "not_started"],
    ["runner_answer_byte_limit", "runner_answer_failure", "absent", "not_started"],
    ["per_case_budget", "runner_failure", "absent", "not_started"],
    ["verifier_answer_overflow", "verifier_answer_overflow", "present", "not_started"],
    ["verifier_process_failure", "verifier_process_failure", "present", "attempted"],
    ["verifier_malformed_response", "verifier_protocol_failure", "present", "attempted"],
  ] as const)(
    "records %s as a closed terminal fact before publication",
    async (scenario, terminalKind, answerSettlement, verifierKind) => {
      const fixture = await piFixture()
      const privateCase = fixture.input.privateCases[0]
      if (privateCase === undefined) throw new Error("expected a private case")
      const facts: ArmUnitTerminalFact[] = []
      const contexts: ArmTerminalUnitContext[] = []
      let parsedCallbacks = 0
      const input = armTestInput({
        ...fixture.input,
        privateCases: [privateCase],
        execute: terminalCharacterizationExecutor(scenario, privateCase.case_id),
      })
      if (input.backend === "native") throw new Error("expected Docker fixture")
      const result = await executeLocalArm({
        ...input,
        recordParsedOutcome: () => {
          parsedCallbacks += 1
        },
        recordTerminalUnit: (fact, context) => {
          facts.push(fact)
          contexts.push(context)
        },
      })
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") throw new Error("expected a completed arm")
      expect(facts).toHaveLength(1)
      const fact = facts[0]
      if (fact === undefined) throw new Error("missing terminal fact")
      expect(fact).toMatchObject({
        caseId: privateCase.case_id,
        terminalKind,
        answerSettlement,
        verifier: { kind: verifierKind },
      })
      expect(fact.outcome).toStrictEqual(result.bundle.outcomes[0])
      if (scenario === "binary_success" || scenario === "binary_false") {
        expect(fact.safeSourceOutcome).toStrictEqual(fact.outcome)
        expect(fact.outcome.outcome).toEqual({
          kind: "binary",
          value: scenario === "binary_success",
        })
        expect(parsedCallbacks).toBe(1)
      } else if (scenario === "verifier_answer_refusal") {
        expect(fact.safeSourceOutcome?.outcome).toEqual({
          kind: "indeterminate",
          reason: "answer_not_json",
        })
        expect(fact.outcome.outcome).toEqual({
          kind: "indeterminate",
          reason: "agent_answer",
          detail: "answer_not_json",
        })
        expect(parsedCallbacks).toBe(1)
      } else if (scenario === "verifier_known_infra") {
        expect(fact.safeSourceOutcome?.outcome).toEqual({
          kind: "indeterminate",
          reason: "companion_test_indeterminate",
        })
        expect(fact.outcome.outcome).toEqual({
          kind: "indeterminate",
          reason: "verifier_infra",
          detail: "companion_test_indeterminate",
        })
        expect(parsedCallbacks).toBe(0)
      } else {
        expect(fact.safeSourceOutcome).toBeUndefined()
        expect(parsedCallbacks).toBe(0)
      }
      expect(JSON.stringify(fact)).not.toContain("PRIVATE_VERIFIER_REASON_CANARY")
      expect(JSON.stringify(fact)).not.toContain("PRIVATE_MALFORMED_VERIFIER_CANARY")
      expect(contexts).toEqual([
        { kind: "completed_arm", bundleDigest: result.bundle.content_digest },
      ])
      expect(Object.hasOwn(fact, "answer")).toBe(false)
      expect(Object.hasOwn(fact, "stdout")).toBe(false)
    },
    60_000,
  )
})

function terminalCharacterizationExecutor(
  scenario:
    | "binary_success"
    | "binary_false"
    | "verifier_answer_refusal"
    | "verifier_known_infra"
    | "verifier_free_text"
    | "runner_no_answer"
    | "runner_answer_byte_limit"
    | "per_case_budget"
    | "verifier_answer_overflow"
    | "verifier_process_failure"
    | "verifier_malformed_response",
  targetCaseId: string,
): LocalDockerExecutor {
  const runnerStdout = (caseId: string) => {
    if (caseId !== targetCaseId) return settledPiStdout(0.125)
    switch (scenario) {
      case "runner_no_answer":
        return settledStreamWith([])
      case "runner_answer_byte_limit":
        return settledStreamWith([
          { type: "text", text: "x".repeat(DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES + 1) },
        ])
      case "per_case_budget":
        return settledPiStdout(2)
      case "verifier_answer_overflow":
        return settledStreamWith([{ type: "text", text: '"'.repeat(600_000) }])
      default:
        return settledPiStdout(0.125)
    }
  }
  const base = attributionExecutor({
    runnerStdout,
    verifierOutcome: () =>
      scenario === "verifier_answer_refusal"
        ? { kind: "indeterminate", reason: "answer_not_json" }
        : scenario === "verifier_known_infra"
          ? { kind: "indeterminate", reason: "companion_test_indeterminate" }
          : scenario === "verifier_free_text"
            ? { kind: "unknown", reason: "PRIVATE_VERIFIER_REASON_CANARY" }
            : { kind: "binary", value: scenario !== "binary_false" },
  })
  if (scenario !== "verifier_process_failure" && scenario !== "verifier_malformed_response") {
    return base
  }
  return {
    ...base,
    execute: async (request, options) => {
      if (request.operation === "runner") return base.execute(request, options)
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      return scenario === "verifier_process_failure"
        ? observed(request, validated.requestDigest, verifierResponse(request), "completed", 1)
        : observed(
            request,
            validated.requestDigest,
            "{PRIVATE_MALFORMED_VERIFIER_CANARY",
            "completed",
            0,
          )
    },
  }
}

/**
 * Runner attempts settle cleanly with `runnerStdout` (a settled answer by default); verifier
 * attempts answer with `verifierOutcome`, keyed by case.
 */
function attributionExecutor(
  plan: Readonly<{
    runnerStdout?: (caseId: string) => string
    runnerEnd?: (caseId: string) => "completed" | "oom_exit_0"
    verifierOutcome: (caseId: string) => unknown
  }>,
): LocalDockerExecutor {
  return {
    execute: async (request, options) => {
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      if (request.operation !== "runner") {
        const protocol = JSON.parse(request.stdin.content)
        const stdout = JSON.stringify({
          ...JSON.parse(verifierResponse(request)),
          outcome: plan.verifierOutcome(protocol.expected.case_id),
        })
        return observed(request, validated.requestDigest, stdout, "completed", 0)
      }
      const caseId = JSON.parse(request.stdin.content).case_id
      const stdout = plan.runnerStdout?.(caseId) ?? settledPiStdout(0.125)
      options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
      const oom = plan.runnerEnd?.(caseId) === "oom_exit_0"
      return {
        kind: "observed",
        process: { kind: "completed", exitCode: 0 },
        output: capturedOutput(stdout),
        cleanup: "removed",
        receipt: sealDockerProcessReceipt({
          ...receiptBase(request, validated.requestDigest),
          termination_reason: oom ? "oom" : "completed",
          exit_code: 0,
          oom_killed: oom,
        }),
      }
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
}

/**
 * A cleanly settled stream whose one assistant message carries `content` and billed usage;
 * `overrides` replaces other message fields.
 */
function settledStreamWith(
  content: readonly unknown[],
  overrides: Readonly<Record<string, unknown>> = {},
): string {
  const message = { ...piAssistantMessage(0.25, ""), content, ...overrides }
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    ...piTurn(message),
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

async function piFixture(
  caseCount = 2,
  transportWaitSeconds?: number,
  maxConsecutiveTransportFailures?: number,
  extra: Readonly<{
    maxTransportFailures?: number
    transportWaitTotalSeconds?: number
    maxRunnerAttempts?: number
  }> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-endpoint-usage-"))
  roots.add(root)
  const authored = await authorLocalEvalset(
    root,
    {
      schema: "goppi.evalset_authoring_spec.v1",
      evalset_id: "endpoint-usage-v1",
      created_at: "2026-09-15T00:00:00Z",
      classification: "synthetic_fixture",
      split_policy: {
        schema: "goppi.split_policy.v1",
        algorithm: "sha256_threshold_v1",
        salt: "stage-evalset-v1",
        confirm_fraction: 0.5,
      },
      // Enough cases that four land in the held-in split, which the transport cap tests need.
      cases: Array.from({ length: 24 }, (_, index) => {
        const caseId = `endpoint-${index + 1}`
        return {
          case_id: caseId,
          family: "endpoint-usage",
          instruction: JSON.stringify({ case_id: caseId }),
          verifier: { verifier_id: "endpoint-verifier-v1", outcome: "binary" as const },
          budget: { max_steps: 4, max_tokens: 1_024, max_cost_usd: 1, timeout_ms: 5_000 },
          source: { kind: "synthetic" as const, reference: `endpoint/${caseId}` },
          verifier_body: JSON.stringify({ expected: caseId }),
        }
      }),
    },
    { hasEarlierDraft: async () => false },
  )
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "endpoint-reviewer-v1",
    decided_at: "2026-09-15T01:00:00Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: authored.public_case_ids,
  })
  const privateCases = await loadLocalPrivateCases(root, approved, "held_in")
  const [first, second] = privateCases
  if (first === undefined || second === undefined || privateCases.length < caseCount)
    throw new Error(`fixture needs ${caseCount} held-in cases, has ${privateCases.length}`)
  const ordered = privateCases.slice(0, caseCount)
  const caseIds: readonly [string, string, ...string[]] = [
    first.case_id,
    second.case_id,
    ...ordered.slice(2).map((item) => item.case_id),
  ]
  const snapshot = {
    bind: {
      source_leaf_relative: ".goppi/workspaces/endpoint/candidate" as const,
      source_digest: DIGEST,
      target: "/goppi/harness" as const,
      mode: "readonly" as const,
    },
    harness_version: DIGEST,
    manifest: {
      system_prompt: DIGEST,
      tool_descriptions: DIGEST,
      tool_implementations: DIGEST,
      middleware: DIGEST,
      skills: DIGEST,
      subagents: DIGEST,
      memory: DIGEST,
    },
    files: [],
  }
  const profile = materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
    ...PI_SELECTION,
    model: "example-model-1",
    maxTokens: 1_024,
    systemPromptPaths: [],
    extensionPaths: [],
    skillPaths: [],
  })
  const runner: Extract<LocalDockerCyclePlan["runner"], { profile: "pi_1_8_0" }> = {
    profile: "pi_1_8_0",
    image_repo_digest: IMAGE,
    executable: "/bin/sh",
    network: "bridge",
    provider: EXAMPLE_PROVIDER,
    model: "example-model-1",
    ordinary_environment_names: [],
    credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
    pi_resources: { extension_entrypoints: [] },
    ...(transportWaitSeconds === undefined ? {} : { transport_wait_seconds: transportWaitSeconds }),
    ...(maxConsecutiveTransportFailures === undefined
      ? {}
      : { max_consecutive_transport_failures: maxConsecutiveTransportFailures }),
    ...(extra.maxTransportFailures === undefined
      ? {}
      : { max_transport_failures: extra.maxTransportFailures }),
    ...(extra.transportWaitTotalSeconds === undefined
      ? {}
      : { transport_wait_total_seconds: extra.transportWaitTotalSeconds }),
  }
  const budgetLedger: LocalRolloutBudgetLedger = {
    attempts: 0,
    piReportedCostUsd: 0,
    attemptIds: new Set(),
    usageKnownAttemptIds: new Set(),
    costUnknown: false,
    pendingTransportOutage: undefined,
    consecutiveTransportFailures: 0,
    transportFailures: 0,
    transportWaitedSeconds: 0,
  }
  const input: PairedTestArmInput = {
    projectRoot: root,
    approved,
    privateCases: ordered,
    arm: "candidate",
    armPosition: 1,
    harness: snapshot,
    runner,
    verifier: {
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node",
      argv: ["-e", "verifier"],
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
    identity: {
      runId: DIGEST,
      logicalStage: "held_in",
      stageInputDigest: DIGEST,
      projectConfigDigest: DIGEST,
      armOrder: ["candidate", "baseline"],
      firstArms: privateCases.map(() => "candidate"),
      harnessIdentities: {
        baseline: { harnessVersion: DIGEST, manifest: snapshot.manifest },
        candidate: { harnessVersion: DIGEST, manifest: snapshot.manifest },
      },
      attemptId: (arm, position, caseId, operation) =>
        calculateLengthPrefixedSha256([
          "endpoint-test",
          arm,
          String(position),
          caseId,
          operation,
        ]).slice(7),
    },
    budget: { maxRunnerAttempts: extra.maxRunnerAttempts ?? 40, maxCostUsd: 100 },
    budgetLedger,
    piProfilesByCaseId: new Map(
      approved.evalset.cases.map((evalCase) => [evalCase.case_id, profile]),
    ),
    privateEnvironment: () => ({ EXAMPLE_PROVIDER_API_KEY: CREDENTIAL }),
    transportWait: recordingPorts([true]).ports,
    execute: fakeExecutor([]),
  }
  return { input, caseIds, root }
}

/**
 * Replays a Pi stream that the workload timeout cut short. The cut attempt emits
 * `completedAssistantMessages` full turns and then stops mid-rollout, exactly as a
 * killed container does: no agent_end, no agent_settled, and no message_end for the
 * message still in flight.
 */
function piExecutor(
  plan: Readonly<{
    timeoutCaseId: string
    completedAssistantMessages: number
    timeoutStderr?: string
    /** `provider_error` settles the container cleanly, the way a failed request does. */
    endWith?: "timeout" | "provider_error"
    /**
     * Cases whose attempt dies at transport level: the container settles at exit 0 in a few
     * hundred milliseconds with a stream whose only assistant message ended in `error`.
     */
    transportCaseIds?: readonly string[]
    transportStderr?: string
    /**
     * How a transport-failed container ends. Pi 1.8.0 exits 0; `exit_1` is what a release that
     * exits non-zero on a network error would do, and `timeout` is a container the runtime
     * killed while its stream happened to end in the same provider error.
     */
    transportEnd?: "exit_0" | "exit_1" | "timeout" | "oom_exit_0"
    /** Called before every runner attempt; a throw here is the host dying mid-run. */
    beforeRunner?: (caseId: string, attemptId: string) => void
    /** Shifts every receipt time, so a second execution cannot reproduce the first receipt. */
    receiptOffsetSeconds?: number
    /**
     * A case whose stream makes the reader stop the container, by refusing it or at its step limit,
     * as the executor would stop it: `rejectedStdout`, by default a settled stream that reports a
     * cost key Pi does not define in its final message's usage.
     */
    rejectedCaseId?: string
    rejectedStdout?: string
  }>,
): LocalDockerExecutor {
  const shifted = (request: DockerProcessRequest, requestDigest: string) =>
    shiftReceiptBase(receiptBase(request, requestDigest), plan.receiptOffsetSeconds ?? 0)
  return {
    execute: async (request, options) => {
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      if (request.operation !== "runner") {
        return observed(request, validated.requestDigest, verifierResponse(request), "completed", 0)
      }
      const caseId = JSON.parse(request.stdin.content).case_id
      plan.beforeRunner?.(caseId, request.attempt_id)
      if (plan.transportCaseIds?.includes(caseId) === true) {
        const stdout = providerErrorPiStdout(0)
        options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
        const end = plan.transportEnd ?? "exit_0"
        const stderr = plan.transportStderr ?? ""
        return {
          kind: "observed",
          process:
            end === "timeout"
              ? { kind: "timeout" }
              : { kind: "completed", exitCode: end === "exit_1" ? 1 : 0 },
          output: capturedOutput(stdout, stderr),
          cleanup: "removed",
          receipt: sealDockerProcessReceipt({
            ...shifted(request, validated.requestDigest),
            termination_reason:
              end === "timeout" ? "timeout" : end === "oom_exit_0" ? "oom" : "completed",
            exit_code: end === "exit_1" ? 1 : end === "timeout" ? 137 : 0,
            oom_killed: end === "oom_exit_0",
          }),
        }
      }
      if (caseId === plan.rejectedCaseId) {
        const stdout = plan.rejectedStdout ?? rejectedPiStdout()
        options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
        if (options?.signal?.aborted !== true) throw new Error("the reader did not stop the run")
        return {
          kind: "observed",
          process: { kind: "aborted" },
          output: capturedOutput(stdout),
          cleanup: "removed",
          receipt: sealDockerProcessReceipt({
            ...shifted(request, validated.requestDigest),
            termination_reason: "aborted",
            exit_code: null,
          }),
        }
      }
      const failing = caseId === plan.timeoutCaseId
      if (failing && plan.endWith === "provider_error") {
        const stdout = providerErrorPiStdout(plan.completedAssistantMessages)
        options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
        return observed(request, validated.requestDigest, stdout, "completed", 0)
      }
      const timedOut = failing
      const stdout = timedOut
        ? cutShortPiStdout(plan.completedAssistantMessages)
        : settledPiStdout(0.125)
      options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
      return timedOut
        ? {
            kind: "observed",
            process: { kind: "timeout" },
            output: capturedOutput(stdout, plan.timeoutStderr),
            cleanup: "removed",
            receipt: timeoutReceipt(request, validated.requestDigest),
          }
        : {
            kind: "observed",
            process: { kind: "completed", exitCode: 0 },
            output: capturedOutput(stdout),
            cleanup: "removed",
            receipt: sealDockerProcessReceipt({
              ...shifted(request, validated.requestDigest),
              termination_reason: "completed",
              exit_code: 0,
            }),
          }
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
}

function observed(
  request: DockerProcessRequest,
  requestDigest: string,
  stdout: string,
  terminationReason: "completed",
  exitCode: number,
): Awaited<ReturnType<LocalDockerExecutor["execute"]>> {
  return {
    kind: "observed",
    process: { kind: "completed", exitCode },
    output: capturedOutput(stdout),
    cleanup: "removed",
    receipt: sealDockerProcessReceipt({
      ...receiptBase(request, requestDigest),
      termination_reason: terminationReason,
      exit_code: exitCode,
    }),
  }
}

function processRequestKey(request: DockerProcessRequest): string {
  const stdin = JSON.parse(request.stdin.content)
  const caseId = request.operation === "runner" ? stdin.case_id : stdin.expected.case_id
  return `${request.operation}:${caseId}`
}

function timeoutReceipt(request: DockerProcessRequest, requestDigest: string) {
  return sealDockerProcessReceipt({
    ...receiptBase(request, requestDigest),
    termination_reason: "timeout",
    exit_code: 137,
  })
}

function receiptBase(request: DockerProcessRequest, requestDigest: string) {
  return {
    schema: "goppi.docker_process_receipt.v1" as const,
    evidence_class: "trusted_local_operator_observation" as const,
    attempt_id: request.attempt_id,
    request_digest: requestDigest,
    image_repo_digest: request.image_repo_digest,
    image_id: DIGEST,
    platform: "linux",
    architecture: "amd64",
    container_id: null,
    oom_killed: false,
    output_available: true,
    stdout_digest: DIGEST,
    stderr_digest: DIGEST,
    observed_started_at: "2026-09-15T00:00:00.000Z",
    observed_finished_at: "2026-09-15T00:00:01.000Z",
    duration_ms: 1_000,
  }
}

function shiftReceiptBase(
  base: ReturnType<typeof receiptBase>,
  offsetSeconds: number,
): ReturnType<typeof receiptBase> {
  const shift = (value: string) => new Date(Date.parse(value) + offsetSeconds * 1_000).toISOString()
  return {
    ...base,
    observed_started_at: shift(base.observed_started_at),
    observed_finished_at: shift(base.observed_finished_at),
  }
}

function piAssistantMessage(costTotal: number, text: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai",
    model: "model-id",
    usage: {
      input: 11,
      output: 7,
      cacheRead: 2,
      cacheWrite: 3,
      cacheWrite1h: 1,
      reasoning: 4,
      totalTokens: 23,
      cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: costTotal },
    },
    stopReason: "stop",
    timestamp: 0,
  }
}

function piTurn(message: unknown): readonly unknown[] {
  return [
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message },
    { type: "turn_end", message, toolResults: [] },
  ]
}

function cutShortPiStdout(completedAssistantMessages: number): string {
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    ...Array.from({ length: completedAssistantMessages }, (_, index) =>
      piTurn(piAssistantMessage(0.25, `partial ${index + 1}`)),
    ).flat(),
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant" } },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

/**
 * A rollout that ran `completedAssistantMessages` full turns and then lost one provider
 * request. The failed turn emits its own `message_end` carrying `stopReason: "error"`,
 * empty content and an all-zero usage
 * block, then `turn_end`, `agent_end` and `agent_settled`. The stream is therefore well
 * formed and settled, and the container exits 0.
 *
 * Emitting `turn_end` without that `message_end` would be a different scenario: the
 * lifecycle rejects a turn that ends while a message is open, the capture controller marks
 * the stream malformed and truncates it, and the parse reports `malformed` rather than the
 * `stopReason === "error"` path this covers.
 */
function providerErrorPiStdout(completedAssistantMessages: number): string {
  const failed = {
    ...piAssistantMessage(0, ""),
    content: [],
    stopReason: "error",
    errorMessage: "Request timed out.",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  }
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    ...Array.from({ length: completedAssistantMessages }, (_, index) =>
      piTurn(piAssistantMessage(0.25, `partial ${index + 1}`)),
    ).flat(),
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message: failed },
    { type: "turn_end", message: failed, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

function transportEvent(
  attemptId: string,
  outcome: "waiting" | "connected" | "budget_exhausted",
  probes: number,
  waitedSeconds: number,
): LocalExecutionProgressEvent {
  return {
    phase: "transport_wait",
    stage: "held_in",
    run_id: DIGEST,
    attempt_id: attemptId,
    outcome,
    probes,
    waited_seconds: waitedSeconds,
    budget_seconds: PI_DEFAULT_TRANSPORT_WAIT_SECONDS,
  }
}

/** Keeps the latest snapshot per attempt, the way the wait store overwrites a `waiting` record. */
function keepLatest(waits: TransportWaitRecord[], wait: TransportWaitRecord): void {
  const index = waits.findIndex((existing) => existing.attempt_id === wait.attempt_id)
  if (index === -1) waits.push(wait)
  else waits[index] = wait
}

/**
 * Connectivity ports that neither sleep nor open a socket. `answers` is consumed one probe at
 * a time and anything past its end reads as unreachable, so `[]` is a link that never returns.
 */
function recordingPorts(answers: readonly boolean[]) {
  const slept: number[] = []
  let index = 0
  // The clock moves only when the wait sleeps, so recorded wall time is exactly the schedule.
  let clock = Date.UTC(2026, 8, 16)
  const state = {
    ports: {
      probe: async () => answers[index++] ?? false,
      sleep: async (seconds: number) => {
        slept.push(seconds)
        clock += seconds * 1_000
      },
      now: () => new Date(clock),
    } satisfies TransportWaitPorts,
    slept,
    get probes() {
      return index
    },
  }
  return state
}

/** A container that settled cleanly but whose stream cannot be parsed at all. */
function garbledStreamExecutor(failingCaseId: string): LocalDockerExecutor {
  return {
    execute: async (request, options) => {
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      if (request.operation !== "runner") {
        return observed(request, validated.requestDigest, verifierResponse(request), "completed", 0)
      }
      const caseId = JSON.parse(request.stdin.content).case_id
      const stdout = caseId === failingCaseId ? "{not json at all\n" : settledPiStdout(0.125)
      options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
      return observed(request, validated.requestDigest, stdout, "completed", 0)
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
}

/** A settled stream whose final message's usage reports a cost key Pi does not define. */
function rejectedPiStdout(): string {
  return `${settledPiStdout(0.125)
    .trimEnd()
    .split("\n")
    .map((line) => {
      const event = JSON.parse(line) as { type: string; message?: { usage?: { cost: object } } }
      if (event.type !== "message_end" || event.message?.usage === undefined) return line
      const usage = event.message.usage
      return JSON.stringify({
        ...event,
        message: { ...event.message, usage: { ...usage, cost: { ...usage.cost, billed: 0.125 } } },
      })
    })
    .join("\n")}\n`
}

/** The string attributes of every span that names a reader's refusal, in trace order. */
function refusedSpans(
  trajectories: readonly PairedTrajectoryCaptureFact[],
): Record<string, string | undefined>[] {
  return trajectories
    .flatMap((fact) => fact.trace.resourceSpans)
    .flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans))
    .map((span) =>
      Object.fromEntries(
        span.attributes.map(({ key, value }) => [
          key,
          "stringValue" in value ? value.stringValue : undefined,
        ]),
      ),
    )
    .filter((span) => "goppi.observation.output_rejection" in span)
}

/** A settled stream of `turns` turns, each ending in the same settled answer. */
function manyTurnsPiStdout(turns: number): string {
  const message = piAssistantMessage(0.125, "a settled answer")
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    ...Array.from({ length: turns }, () => piTurn(message)).flat(),
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

/** A settled stream with a line a harness extension in Pi's process wrote on purpose. */
function pollutedPiStdout(): string {
  const lines = settledPiStdout(0.125).trimEnd().split("\n")
  return `${[...lines.slice(0, 2), "harness extension loaded", ...lines.slice(2)].join("\n")}\n`
}

function settledPiStdout(costTotal: number): string {
  const message = piAssistantMessage(costTotal, "a settled answer")
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    ...piTurn(message),
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

async function pairedFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-paired-execution-"))
  roots.add(root)
  const authored = await authorLocalEvalset(
    root,
    {
      schema: "goppi.evalset_authoring_spec.v1",
      evalset_id: "paired-execution-v1",
      created_at: "2026-09-13T00:00:00Z",
      classification: "synthetic_fixture",
      split_policy: {
        schema: "goppi.split_policy.v1",
        algorithm: "sha256_threshold_v1",
        salt: "stage-evalset-v1",
        confirm_fraction: 0.5,
      },
      cases: Array.from({ length: 6 }, (_, index) => {
        const caseId = `stage-${index + 1}`
        return {
          case_id: caseId,
          family: "paired-execution",
          instruction: JSON.stringify({ case_id: caseId }),
          verifier: { verifier_id: "paired-verifier-v1", outcome: "binary" as const },
          budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 5_000 },
          source: { kind: "synthetic" as const, reference: `paired/${caseId}` },
          verifier_body: JSON.stringify({ expected: caseId }),
        }
      }),
    },
    { hasEarlierDraft: async () => false },
  )
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "paired-reviewer-v1",
    decided_at: "2026-09-13T01:00:00Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: authored.public_case_ids,
  })
  const privateCases = await loadLocalPrivateCases(root, approved, "held_in")
  const snapshot = {
    bind: {
      source_leaf_relative: ".goppi/workspaces/paired/baseline" as const,
      source_digest: DIGEST,
      target: "/goppi/harness" as const,
      mode: "readonly" as const,
    },
    harness_version: DIGEST,
    manifest: {
      system_prompt: DIGEST,
      tool_descriptions: DIGEST,
      tool_implementations: DIGEST,
      middleware: DIGEST,
      skills: DIGEST,
      subagents: DIGEST,
      memory: DIGEST,
    },
    files: [],
  }
  const input: PairedExecutionInput = {
    projectRoot: root,
    approved,
    privateCases,
    runner: {
      profile: "deterministic_node_conformance",
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node",
      network: "none",
      ordinary_environment_names: [],
      credential_environment_names: [],
    },
    verifier: {
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node",
      argv: ["-e", "verifier"],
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
    harnesses: { baseline: snapshot, candidate: snapshot },
    identity: {
      runId: DIGEST,
      logicalStage: "held_in",
      stageInputDigest: DIGEST,
      projectConfigDigest: DIGEST,
      armOrder: ["candidate", "baseline"],
      firstArms: privateCases.map(() => "candidate"),
      harnessIdentities: {
        baseline: { harnessVersion: DIGEST, manifest: snapshot.manifest },
        candidate: { harnessVersion: DIGEST, manifest: snapshot.manifest },
      },
      attemptId: (arm, position, caseId, operation) =>
        calculateLengthPrefixedSha256([
          "paired-test",
          arm,
          String(position),
          caseId,
          operation,
        ]).slice(7),
    },
    budget: { maxRunnerAttempts: 400, maxCostUsd: 0 },
    budgetLedger: {
      attempts: 0,
      piReportedCostUsd: 0,
      attemptIds: new Set(),
      usageKnownAttemptIds: new Set(),
      costUnknown: false,
      pendingTransportOutage: undefined,
      consecutiveTransportFailures: 0,
      transportFailures: 0,
      transportWaitedSeconds: 0,
    },
    execute: fakeExecutor([]),
  }
  return { input }
}

function fakeExecutor(requests: DockerProcessRequest[]): LocalDockerExecutor {
  return {
    execute: async (request) => {
      requests.push(request)
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      const stdout =
        request.operation === "conformance"
          ? JSON.stringify({ answer: 1 })
          : verifierResponse(request)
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
          observed_started_at: "2026-09-13T00:00:00.000Z",
          observed_finished_at: "2026-09-13T00:00:01.000Z",
          duration_ms: 1_000,
        }),
      }
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
}

function fixedNativeExecutor(requests: AnyNativeProcessRequest[]): AnyLocalNativeExecutor {
  return {
    execute: async (request) => {
      requests.push(request)
      const validated = validateAnyNativeProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      const stdout =
        request.operation === "conformance"
          ? JSON.stringify({ answer: 1 })
          : verifierResponse(request)
      return {
        kind: "observed",
        process: { kind: "completed", exitCode: 0, stdout, stderr: "" },
        output: capturedOutput(stdout),
        cleanup: "complete",
        receipt: sealNativeProcessReceipt({
          schema: "goppi.native_process_receipt.v1",
          backend: "native",
          evidence_class: "trusted_local_operator_observation",
          attempt_id: request.attempt_id,
          request_digest: validated.requestDigest,
          executable_digest: request.executable.content_digest,
          executable_source: "verified_host_system_path",
          profile_identity_digest: request.profile_identity_digest,
          snapshot_digest: request.harness_snapshot.source_digest,
          platform: "linux",
          architecture: "x64",
          process_instance_id: "00000000-0000-4000-8000-000000000001",
          observed_pid: 101,
          observed_pgid: 101,
          observed_start_token: "fixed-start",
          termination_reason: "completed",
          exit_code: 0,
          exit_signal: null,
          output_available: true,
          stdout: { bytes: Buffer.byteLength(stdout), digest: DIGEST, truncated: false },
          stderr: { bytes: 0, digest: DIGEST, truncated: false },
          observed_started_at: "2026-10-25T00:00:00.000Z",
          observed_finished_at: "2026-10-25T00:00:01.000Z",
          duration_ms: 1_000,
        }),
      }
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: false }),
  }
}

function verifierResponse(request: Pick<DockerProcessRequest, "stdin">): string {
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
}
