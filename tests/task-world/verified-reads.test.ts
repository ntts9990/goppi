import { cp, mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { isMissing } from "../../src/project/private-filesystem.js"

const reads = vi.hoisted(() => ({
  counting: false,
  paths: [] as string[],
  missingPaths: [] as string[],
  afterRead: undefined as ((path: string, text: string) => Promise<void>) | undefined,
  afterMissingRead: undefined as ((path: string) => Promise<void>) | undefined,
  afterDockerEvidenceInspect: undefined as ((attemptId: string) => Promise<void>) | undefined,
  dockerEvidenceInspectCalls: 0,
  dockerAttemptReaderOpenCalls: 0,
  namespaceOverridePath: null as string | null,
  namespaceOverrideCount: 0,
}))
vi.mock("../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/artifacts.js")>()
  return {
    ...actual,
    resolveOptionalProjectDirectoryWithIdentity: async (
      ...args: Parameters<typeof actual.resolveOptionalProjectDirectoryWithIdentity>
    ) => {
      const observed = await actual.resolveOptionalProjectDirectoryWithIdentity(...args)
      if (args[1] === reads.namespaceOverridePath && observed !== undefined) {
        reads.namespaceOverrideCount += 1
        if (reads.namespaceOverrideCount === 2)
          return {
            ...observed,
            identity: { ...observed.identity, ino: observed.identity.ino + 1n },
          }
      }
      return observed
    },
    readProjectFile: async (...args: Parameters<typeof actual.readProjectFile>) => {
      let text: string
      try {
        text = await actual.readProjectFile(...args)
      } catch (cause) {
        if (typeof args[1] === "string") {
          if (reads.counting && isMissing(cause)) reads.missingPaths.push(args[1])
          await reads.afterMissingRead?.(args[1])
        }
        throw cause
      }
      if (reads.counting && typeof args[1] === "string") reads.paths.push(args[1])
      if (typeof args[1] === "string") await reads.afterRead?.(args[1], text)
      return text
    },
  }
})
vi.mock("../../src/runtime/docker-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/runtime/docker-store.js")>()
  return {
    ...actual,
    openDockerAttemptReader: async (...args: Parameters<typeof actual.openDockerAttemptReader>) => {
      reads.dockerAttemptReaderOpenCalls += 1
      const reader = await actual.openDockerAttemptReader(...args)
      return {
        ...reader,
        inspectEvidence: async (attemptId: string) => {
          reads.dockerEvidenceInspectCalls += 1
          const evidence = await reader.inspectEvidence(attemptId)
          const afterInspect = reads.afterDockerEvidenceInspect
          if (afterInspect !== undefined) await afterInspect(attemptId)
          return evidence
        },
      }
    },
  }
})

import { readTaskWorldAcceptanceState } from "../../src/application/task-world/acceptance-service.js"
import { readTaskWorldTaskPrivateResult } from "../../src/application/task-world/task-result.js"
import { readTaskWorldTaskSnapshot } from "../../src/application/task-world/task-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { sealTaskWorldPatchSeal } from "../../src/contracts/task-world-attempt-evaluation.js"
import {
  type DockerAttemptSnapshot,
  openDockerAttemptReader,
  sealTaskWorldPiAttemptObservation,
} from "../../src/runtime/docker-store.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import {
  createTaskWorldTaskFixture,
  expectCalibratedTaskWorldFixture,
} from "../integration/task-world-task-fixture.js"
import { createFakeDockerPi } from "../runtime/fake-docker-pi.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { attemptConfig, PENDING, ranAttempt } from "./attempt-evaluation-fixture.js"
import {
  CALIBRATION_IMAGE,
  cleanupExecutionFixtures,
  disposeExecutionSnapshot,
  FIXTURE_PROVIDER,
  freshDirectory,
  IMAGES,
  preparePolicy,
  registerExecutionRoot,
} from "./execution-run-fixture.js"

const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  reads.afterRead = undefined
  reads.afterMissingRead = undefined
  reads.missingPaths = []
  reads.afterDockerEvidenceInspect = undefined
  reads.dockerEvidenceInspectCalls = 0
  reads.dockerAttemptReaderOpenCalls = 0
  reads.namespaceOverridePath = null
  reads.namespaceOverrideCount = 0
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

async function filesRead(operation: () => Promise<unknown>): Promise<Map<string, number>> {
  reads.paths = []
  reads.missingPaths = []
  reads.counting = true
  try {
    await operation()
  } finally {
    reads.counting = false
  }
  const counts = new Map<string, number>()
  for (const path of reads.paths) counts.set(path, (counts.get(path) ?? 0) + 1)
  return counts
}

function readTwice(counts: ReadonlyMap<string, number>, filter: RegExp): Record<string, number> {
  return Object.fromEntries([...counts].filter(([path, count]) => filter.test(path) && count > 1))
}

const JOURNAL = /^\.goppi\/docker-attempts\//u
const CALIBRATION =
  /^\.goppi\/task-world-tests\/[^/]+\/[^/]+\/(?:00-candidate|10-review|20-seal|30-calibration-intent|4\d-[a-z-]+|50-calibration-result|60-attempt-acceptance)\.json$/u
const CALIBRATION_INPUT =
  /^\.goppi\/task-world-tests\/[^/]+\/[^/]+\/(?:30-calibration-intent|4\d-[a-z-]+|50-calibration-result)\.json$/u
const CALIBRATION_CONTROL_FILES = {
  base: "40-base.json",
  reference: "41-reference.json",
  known_wrong: "42-known-wrong.json",
  valid_alternative: "43-valid-alternative.json",
  slow_known_wrong: "44-slow-known-wrong.json",
  exit_known_wrong: "45-exit-known-wrong.json",
  forged_verdict: "46-forged-verdict.json",
} as const

describeFlow("operation-scoped verified reads (fake Docker)", () => {
  it("pins acceptance and seal evidence to one immutable read and refreshes on the next call", async () => {
    const fixture = await createTaskWorldTaskFixture({
      rootPrefix: join(HOST_TEMPORARY_ROOT, "goppi-verified-session-"),
      register: registerExecutionRoot,
      image: CALIBRATION_IMAGE,
    })
    const fake = await createFakeDockerPi(fixture.root, IMAGES, {
      journal: join(fixture.projectRoot, ".goppi/docker-attempts"),
      calibrationAccept: { path: "src/state.js", includes: "'pending'" },
    })
    const calibrationStore = await openTaskWorldCalibrationStore(
      fixture.projectRoot,
      fixture.taskId,
      fixture.testId,
    )
    const acceptancePath = `.goppi/task-world-tests/${fixture.taskId}/${fixture.testId}/60-attempt-acceptance.json`
    const testNamespace = join(
      fixture.projectRoot,
      ".goppi/task-world-tests",
      fixture.taskId,
      fixture.testId,
    )

    // Replacing the namespace during an absent-record read fails closed.
    const beforeMissing = await stat(testNamespace)
    let replacedNamespace = false
    reads.afterMissingRead = async (path) => {
      if (path !== acceptancePath || replacedNamespace) return
      replacedNamespace = true
      reads.afterMissingRead = undefined
      const retired = join(fixture.root, "retired-empty-test-namespace")
      await rename(testNamespace, retired)
      await cp(retired, testNamespace, { recursive: true })
    }
    await expect(calibrationStore.readAttemptAcceptance()).rejects.toThrow(
      "TASK_WORLD_CALIBRATION_EVIDENCE_INVALID",
    )
    expect(replacedNamespace).toBe(true)
    expect({
      dev: (await stat(testNamespace)).dev,
      ino: (await stat(testNamespace)).ino,
    }).not.toEqual({
      dev: beforeMissing.dev,
      ino: beforeMissing.ino,
    })

    await expectCalibratedTaskWorldFixture(fixture, fake.executable)
    reads.namespaceOverridePath = `.goppi/task-world-tests/${fixture.taskId}/${fixture.testId}`
    reads.namespaceOverrideCount = 0
    await expect(calibrationStore.inspectPublic()).rejects.toThrow(
      "TASK_WORLD_CALIBRATION_EVIDENCE_INVALID",
    )
    expect(reads.namespaceOverrideCount).toBe(2)
    reads.namespaceOverridePath = null

    const policy = await preparePolicy(fixture)
    const attemptRoot = await freshDirectory(fixture.root, "attempts")
    await fake.configure(attemptConfig({ "src/state.js": PENDING }))
    const attempt = await ranAttempt({
      fixture,
      fake,
      journal: join(fixture.projectRoot, ".goppi/docker-attempts"),
      policy,
      attemptRoot,
      request: (grant: unknown) => ({
        project_root: fixture.projectRoot,
        task_id: fixture.taskId,
        workspace_root: attemptRoot,
        grant,
        provider: FIXTURE_PROVIDER,
        docker_executable: fake.executable,
      }),
    })
    expect(await attempt.evaluate()).toMatchObject({
      acceptance_run: "observed_accept_local_unverified",
    })
    const persisted = await attempt.record()
    if (persisted === null) throw new Error("the acceptance record is readable")

    const taskViewCounts = await filesRead(() =>
      readTaskWorldTaskSnapshot(fixture.projectRoot, fixture.taskId),
    )
    const calibrationInputCounts = [...taskViewCounts].filter(([path]) =>
      CALIBRATION_INPUT.test(path),
    )
    const calibrationNamespacePath = join(
      fixture.projectRoot,
      ".goppi/task-world-tests",
      fixture.taskId,
      fixture.testId,
    )
    const calibrationIntent = JSON.parse(
      await readFile(join(calibrationNamespacePath, "30-calibration-intent.json"), "utf8"),
    ) as Readonly<{
      controls: readonly Readonly<{ control_id: keyof typeof CALIBRATION_CONTROL_FILES }>[]
    }>
    const calibrationPrefix = `.goppi/task-world-tests/${fixture.taskId}/${fixture.testId}/`
    const expectedCalibrationInputs = [
      `${calibrationPrefix}30-calibration-intent.json`,
      ...calibrationIntent.controls.map(
        ({ control_id }) => `${calibrationPrefix}${CALIBRATION_CONTROL_FILES[control_id]}`,
      ),
      `${calibrationPrefix}50-calibration-result.json`,
    ].sort()
    expect(calibrationInputCounts.map(([path]) => path).sort()).toEqual(expectedCalibrationInputs)
    expect(Object.fromEntries(calibrationInputCounts)).toEqual(
      Object.fromEntries(expectedCalibrationInputs.map((path) => [path, 2])),
    )
    const missingCalibrationInputCounts = new Map<string, number>()
    for (const path of reads.missingPaths) {
      if (CALIBRATION_INPUT.test(path))
        missingCalibrationInputCounts.set(path, (missingCalibrationInputCounts.get(path) ?? 0) + 1)
    }
    expect(Object.fromEntries(missingCalibrationInputCounts)).toEqual({
      [`${calibrationPrefix}43-valid-alternative.json`]: 2,
    })
    const taskAttemptJournalPrefix = `.goppi/docker-attempts/${policy.attempt_id}/`
    const taskAttemptJournalCounts = [...taskViewCounts].filter(
      ([path]) => JOURNAL.test(path) && path.startsWith(taskAttemptJournalPrefix),
    )
    expect(taskAttemptJournalCounts.length).toBeGreaterThan(0)
    expect(taskAttemptJournalCounts.map(([, count]) => count)).toEqual(
      Array(taskAttemptJournalCounts.length).fill(1),
    )

    const executionStore = await openTaskWorldExecutionStore(fixture.projectRoot, fixture.taskId)
    const sealReadA = await executionStore.readPatchSeal()
    if (
      sealReadA === null ||
      sealReadA.outcome.schema !== "goppi.task_world_patch_seal.v1" ||
      sealReadA.docker.kind !== "present" ||
      sealReadA.docker.value.reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
      sealReadA.observation === null ||
      !("workspace_identity" in sealReadA.observation)
    )
      throw new Error("the baseline read pins a fixture seal and observation")
    const snapshotA = sealReadA.docker.value as DockerAttemptSnapshot
    const reservationA = snapshotA.reservation
    if (reservationA.schema !== "goppi.docker_attempt_reservation.v5")
      throw new Error("the fixture reservation is v5")
    const writableBase = reservationA.request.workspace.base_files.find((file) =>
      reservationA.request.workspace.allowed_write_paths.includes(file.path),
    )
    if (writableBase === undefined) throw new Error("the fixture permits a base file write")
    const workspacePath = reservationA.request.workspace.canonical_path
    const changedPath = join(workspacePath, writableBase.path)
    const originalWorkspaceBytes = await readFile(changedPath)
    const observationPath = join(
      fixture.projectRoot,
      ".goppi/docker-attempts",
      policy.attempt_id,
      "60-task-world-pi-observation.json",
    )
    const sealPath = join(
      fixture.projectRoot,
      ".goppi/task-world-tasks",
      fixture.taskId,
      "50-patch-seal.json",
    )
    const sealRelativePath = `.goppi/task-world-tasks/${fixture.taskId}/50-patch-seal.json`
    const observationBytesA = await readFile(observationPath)
    const sealBytesA = await readFile(sealPath)
    const baselinePrivateResult = await readTaskWorldTaskPrivateResult(
      fixture.projectRoot,
      fixture.taskId,
    )
    if (baselinePrivateResult === null) throw new Error("the baseline result is readable")

    let replacedWithB = false
    try {
      await writeFile(changedPath, Buffer.concat([originalWorkspaceBytes, Buffer.from("\n// B\n")]))
      const identityAfter = await stat(workspacePath, { bigint: true })
      const observationB = sealTaskWorldPiAttemptObservation(snapshotA, {
        identity: { dev: identityAfter.dev.toString(), ino: identityAfter.ino.toString() },
        scan: scanTaskWorldWorkspace(workspacePath).files,
      })
      if (
        observationB.schema !== "goppi.task_world_pi_attempt_observation.v1" ||
        observationB.workspace_identity !== "unchanged" ||
        observationB.scope !== "within_allowed_paths" ||
        observationB.changes.length === 0
      )
        throw new Error("the replacement observation is a valid changed fixture generation")
      const { content_digest: oldDigest, ...sealPayloadA } = sealReadA.outcome
      void oldDigest
      const sealB = sealTaskWorldPatchSeal({
        ...sealPayloadA,
        observation_digest: observationB.content_digest,
        changes: await Promise.all(
          observationB.changes.map(async (change) => ({
            ...change,
            after_base64:
              change.after === null
                ? null
                : (await readFile(join(workspacePath, change.path))).toString("base64"),
          })),
        ),
      })
      reads.afterRead = async (path) => {
        if (path !== sealRelativePath) return
        reads.afterRead = undefined
        replacedWithB = true
        await writeFile(observationPath, `${canonicalJson(observationB)}\n`, { mode: 0o600 })
        await writeFile(sealPath, `${canonicalJson(sealB)}\n`, { mode: 0o600 })
      }
      const pinnedPrivateResults: NonNullable<
        Awaited<ReturnType<typeof readTaskWorldTaskPrivateResult>>
      >[] = []
      const pinnedCounts = await filesRead(async () => {
        const result = await readTaskWorldTaskPrivateResult(fixture.projectRoot, fixture.taskId)
        if (result !== null) pinnedPrivateResults.push(result)
      })
      expect(replacedWithB).toBe(true)
      const pinnedPrivateResult = pinnedPrivateResults[0]
      if (pinnedPrivateResult === undefined) throw new Error("the pinned result is readable")
      expect(pinnedPrivateResult.result.content_digest).toBe(
        baselinePrivateResult.result.content_digest,
      )
      expect(pinnedPrivateResult.result.attempt_trace).toEqual(
        baselinePrivateResult.result.attempt_trace,
      )
      expect(pinnedPrivateResult.private_trace).toEqual(baselinePrivateResult.private_trace)
      const pinnedJournalCounts = [...pinnedCounts].filter(
        ([path]) => JOURNAL.test(path) && path.startsWith(taskAttemptJournalPrefix),
      )
      expect(pinnedJournalCounts.length).toBeGreaterThan(0)
      expect(pinnedJournalCounts.map(([, count]) => count)).toEqual(
        Array(pinnedJournalCounts.length).fill(1),
      )
      await expect(executionStore.readPatchSeal()).resolves.toMatchObject({
        outcome: { content_digest: sealB.content_digest },
        observation: { content_digest: observationB.content_digest },
      })
      expect(sealB.content_digest).not.toBe(sealReadA.outcome.content_digest)
      expect(observationB.content_digest).not.toBe(sealReadA.observation.content_digest)
    } finally {
      reads.afterRead = undefined
      await writeFile(changedPath, originalWorkspaceBytes, { mode: 0o600 })
      await writeFile(observationPath, observationBytesA, { mode: 0o600 })
      await writeFile(sealPath, sealBytesA, { mode: 0o600 })
    }

    const status = await readTaskWorldAcceptanceState(fixture.projectRoot, fixture.taskId)
    const issuedCalibration = status.calibrations.get(fixture.testId)
    if (issuedCalibration === undefined) throw new Error("the status issued this calibration")
    const acceptanceReadCounts = await filesRead(async () => {
      const read = await calibrationStore.readAttemptAcceptance(issuedCalibration)
      if (read === null) throw new Error("the acceptance record is readable")
      expect(read.calibration).toBe(issuedCalibration)
    })
    expect([...acceptanceReadCounts.keys()].filter((path) => CALIBRATION_INPUT.test(path))).toEqual(
      [],
    )
    await expect(calibrationStore.readAttemptAcceptance(issuedCalibration)).rejects.toThrow(
      "TASK_WORLD_CALIBRATION_EVIDENCE_INVALID",
    )

    const staleStatus = await readTaskWorldAcceptanceState(fixture.projectRoot, fixture.taskId)
    const staleCalibration = staleStatus.calibrations.get(fixture.testId)
    if (staleCalibration === undefined) throw new Error("the status issued its calibration read")
    const retiredTestNamespace = join(fixture.root, "retired-issued-test-namespace")
    await rename(testNamespace, retiredTestNamespace)
    await cp(retiredTestNamespace, testNamespace, { recursive: true })
    await expect(calibrationStore.readAttemptAcceptance(staleCalibration)).rejects.toThrow(
      "TASK_WORLD_CALIBRATION_EVIDENCE_INVALID",
    )
    await rm(testNamespace, { recursive: true })
    await rename(retiredTestNamespace, testNamespace)
    await expect(calibrationStore.readAttemptAcceptance(staleCalibration)).rejects.toThrow(
      "TASK_WORLD_CALIBRATION_EVIDENCE_INVALID",
    )

    const captured: Awaited<ReturnType<typeof calibrationStore.readAttemptAcceptance>>[] = []
    const counts = await filesRead(async () => {
      captured.push(await calibrationStore.readAttemptAcceptance())
    })
    const verified = captured[0]
    if (verified === null || verified === undefined)
      throw new Error("the operation returns a verified acceptance read")
    expect(verified.acceptance.content_digest).toBe(persisted.content_digest)
    expect(verified.snapshot_digest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(Object.isFrozen(verified)).toBe(true)
    expect(Object.isFrozen(verified.calibration)).toBe(true)
    expect("set" in verified.journals).toBe(false)
    expect(readTwice(counts, CALIBRATION)).toEqual({})
    expect(readTwice(counts, JOURNAL)).toEqual({})

    // A same-directory replacement after the calibration bytes were captured does not mutate this
    // operation's pinned read. A new operation reads the missing control and refuses the verdict.
    const controlPath = join(testNamespace, "40-base.json")
    const controlBytes = await readFile(controlPath)
    let replacedAfterCapture = false
    reads.afterRead = async (path) => {
      if (
        path !==
          `.goppi/task-world-tests/${fixture.taskId}/${fixture.testId}/50-calibration-result.json` ||
        replacedAfterCapture
      )
        return
      replacedAfterCapture = true
      reads.afterRead = undefined
      await unlink(controlPath)
    }
    const pinned = await calibrationStore.readAttemptAcceptance()
    expect(replacedAfterCapture).toBe(true)
    if (pinned === null) throw new Error("the captured read remains pinned for this operation")
    expect(pinned.snapshot_digest).toBe(verified.snapshot_digest)
    expect(pinned.calibration.controls.some((record) => record.control_id === "base")).toBe(true)
    await expect(calibrationStore.readAttemptAcceptance()).rejects.toThrow()
    await writeFile(controlPath, controlBytes, { mode: 0o600 })
    const freshRead = await calibrationStore.readAttemptAcceptance()
    if (freshRead === null) throw new Error("a fresh read finds the restored evidence")
    expect(freshRead).not.toBe(verified)
    expect(freshRead.snapshot_digest).toBe(verified.snapshot_digest)

    const sealRead = sealReadA
    if (sealRead === null || sealRead.outcome.schema !== "goppi.task_world_patch_seal.v1")
      throw new Error("the operation returns a verified fixture seal read")
    if (sealRead.docker.kind !== "present")
      throw new Error("the verified fixture seal retains its Docker snapshot")
    expect(sealRead.snapshot_digest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(Object.isFrozen(sealRead)).toBe(true)
    const reservationPath = join(
      fixture.projectRoot,
      ".goppi/docker-attempts",
      policy.attempt_id,
      "00-reserved.json",
    )
    const reservationBytes = await readFile(reservationPath)
    await unlink(reservationPath)
    expect(sealRead.docker.value.reservation.attempt_id).toBe(policy.attempt_id)
    expect(sealRead.outcome.content_digest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    await expect(executionStore.readPatchSeal()).rejects.toThrow()
    await writeFile(reservationPath, reservationBytes, { mode: 0o600 })
    await expect(executionStore.readPatchSeal()).resolves.toMatchObject({
      outcome: { content_digest: sealRead.outcome.content_digest },
    })

    const issuingReader = await openDockerAttemptReader(fixture.projectRoot)
    const evidence = await issuingReader.inspectEvidence(policy.attempt_id)
    if (evidence.kind !== "present") throw new Error("the fixture attempt is journaled")
    const sameReaderExchange = await issuingReader.readTaskWorldPiGatewayExchange(
      policy.attempt_id,
      evidence.value,
    )
    expect(sameReaderExchange.kind).not.toBe("invalid")
    const otherReader = await openDockerAttemptReader(fixture.projectRoot)
    await expect(
      otherReader.readTaskWorldPiGatewayExchange(policy.attempt_id, evidence.value),
    ).resolves.toEqual({ kind: "invalid" })

    const copiedEvidence = Object.freeze({ ...evidence })
    await expect(executionStore.readPatchSeal({ docker: copiedEvidence })).rejects.toThrow(
      "DOCKER_PATCH_SEAL_EVIDENCE_INVALID",
    )
    const foreignRoot = join(fixture.root, "foreign-project")
    await mkdir(foreignRoot, { mode: 0o700 })
    const foreignReader = await openDockerAttemptReader(foreignRoot)
    const foreignEvidence = await foreignReader.inspectEvidence(policy.attempt_id)
    const noOpValidator = { validateAndConsumePatchSealEvidence: () => {} }
    await expect(
      executionStore.readPatchSeal({ docker: foreignEvidence, reader: noOpValidator } as never),
    ).rejects.toThrow("DOCKER_PATCH_SEAL_EVIDENCE_INVALID")

    const absentThenPublishedEvidence = await issuingReader.inspectEvidence(policy.attempt_id)
    const originalSealBytes = await readFile(sealPath)
    await unlink(sealPath)
    await expect(
      executionStore.readPatchSeal({ docker: absentThenPublishedEvidence }),
    ).resolves.toBeNull()
    await writeFile(sealPath, originalSealBytes, { mode: 0o600 })
    await expect(
      executionStore.readPatchSeal({ docker: absentThenPublishedEvidence }),
    ).rejects.toThrow("DOCKER_PATCH_SEAL_EVIDENCE_INVALID")

    const consumedSealEvidence = await issuingReader.inspectEvidence(policy.attempt_id)
    const sameReaderSealRead = await executionStore.readPatchSeal({ docker: consumedSealEvidence })
    expect(sameReaderSealRead?.outcome.content_digest).toBe(sealReadA?.outcome.content_digest)
    await expect(executionStore.readPatchSeal({ docker: consumedSealEvidence })).rejects.toThrow(
      "DOCKER_PATCH_SEAL_EVIDENCE_INVALID",
    )

    const privateResult = await readTaskWorldTaskPrivateResult(fixture.projectRoot, fixture.taskId)
    if (privateResult === null) throw new Error("the task result is readable")
    expect(privateResult.result.attempt.attempt_id).toBe(policy.attempt_id)
    expect(privateResult.private_trace.candidate_output.state).not.toBe("invalid")
    expect(privateResult.private_trace.gateway_exchange.state).not.toBe("invalid")

    const taskNamespace = join(fixture.projectRoot, ".goppi/task-world-tasks", fixture.taskId)
    let replacedTaskNamespace = false
    reads.afterRead = async (path) => {
      if (path !== sealRelativePath || replacedTaskNamespace) return
      replacedTaskNamespace = true
      reads.afterRead = undefined
      const retired = join(fixture.root, "retired-task-namespace")
      await rename(taskNamespace, retired)
      await cp(retired, taskNamespace, { recursive: true })
    }
    await expect(executionStore.readPatchSeal()).rejects.toThrow(
      "TASK_WORLD_EXECUTION_EVIDENCE_INVALID",
    )
    expect(replacedTaskNamespace).toBe(true)

    const dockerNamespace = join(fixture.projectRoot, ".goppi/docker-attempts")
    const retiredDockerNamespace = join(fixture.root, "retired-docker-attempts")
    const namespaceReader = await openDockerAttemptReader(fixture.projectRoot)
    await expect(namespaceReader.inspectEvidence(policy.attempt_id)).resolves.toMatchObject({
      kind: "present",
      attempt_id: policy.attempt_id,
    })
    // Once its first inspect binds the namespace, the same reader must refuse a replacement.
    await rename(dockerNamespace, retiredDockerNamespace)
    await mkdir(dockerNamespace, { mode: 0o700 })
    try {
      await expect(namespaceReader.inspectEvidence(policy.attempt_id)).rejects.toThrow(
        "DOCKER_ATTEMPT_NAMESPACE_CHANGED",
      )
    } finally {
      await rm(dockerNamespace, { recursive: true, force: true })
      await rename(retiredDockerNamespace, dockerNamespace)
    }

    const retiredCalibrationNamespace = join(fixture.root, "retired-calibration-docker-attempts")
    let namespaceReplacedBetweenReads = false
    reads.dockerEvidenceInspectCalls = 0
    reads.dockerAttemptReaderOpenCalls = 0
    reads.afterDockerEvidenceInspect = async () => {
      reads.afterDockerEvidenceInspect = undefined
      namespaceReplacedBetweenReads = true
      await rename(dockerNamespace, retiredCalibrationNamespace)
      await mkdir(dockerNamespace, { mode: 0o700 })
    }
    try {
      await expect(calibrationStore.inspect()).rejects.toThrow("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
      expect(namespaceReplacedBetweenReads).toBe(true)
      expect(reads.dockerEvidenceInspectCalls).toBeGreaterThanOrEqual(2)
      expect(reads.dockerAttemptReaderOpenCalls).toBe(1)
    } finally {
      reads.afterDockerEvidenceInspect = undefined
      if (namespaceReplacedBetweenReads) {
        await rm(dockerNamespace, { recursive: true, force: true })
        await rename(retiredCalibrationNamespace, dockerNamespace)
      }
    }
  }, 300_000)
})
