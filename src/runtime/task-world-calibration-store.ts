import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import {
  TASK_WORLD_ISOLATED_JUDGE_PROFILE,
  type TaskWorldAcceptanceCandidate,
  type TaskWorldAcceptanceCandidateV2,
  type TaskWorldExerciseRunEvidence,
  type TaskWorldJudgeRunEvidence,
  TaskWorldTestIdSchema,
} from "../contracts/task-world-acceptance.js"
import {
  TASK_WORLD_ACCEPTANCE_GENERATIONS,
  TASK_WORLD_JUDGE_TRIES,
  type TaskWorldAttemptAcceptance,
  type TaskWorldAttemptAcceptanceV1,
  type TaskWorldAttemptAcceptanceV2,
  taskWorldAttemptAcceptanceId,
  taskWorldAttemptRawSha256,
  taskWorldIsolatedAcceptanceId,
  taskWorldIsolatedJudgeAttemptId,
  verifyTaskWorldAttemptAcceptanceAny,
} from "../contracts/task-world-attempt-evaluation.js"
import {
  parseTaskWorldCalibrationOutput,
  type TaskWorldCalibrationControlId,
  type TaskWorldCalibrationControlIdV2,
  type TaskWorldCalibrationControlRecord,
  type TaskWorldCalibrationControlRecordV2,
  type TaskWorldCalibrationControlV2,
  type TaskWorldCalibrationIntent,
  type TaskWorldCalibrationIntentV2,
  type TaskWorldCalibrationResult,
  type TaskWorldCalibrationResultV2,
  taskWorldCalibrationOutcomeV2,
  taskWorldOutputNamesVerdictProtocol,
  verifyTaskWorldCalibrationControlRecord,
  verifyTaskWorldCalibrationControlRecordV2,
  verifyTaskWorldCalibrationIntent,
  verifyTaskWorldCalibrationIntentV2,
  verifyTaskWorldCalibrationResult,
  verifyTaskWorldCalibrationResultV2,
} from "../contracts/task-world-calibration.js"
import { TaskWorldTaskIdSchema } from "../contracts/task-world-task.js"
import {
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../project/artifacts.js"
import { writeImmutableProjectJson } from "../project/immutable-artifacts.js"
import {
  canonicalProjectRoot,
  isMissing,
  type PrivateEntryIdentity,
} from "../project/private-filesystem.js"
import { CapturedStream } from "./captured-stream.js"
import {
  type DockerUnavailableResult,
  type TaskWorldDockerRequestPhase,
  type TaskWorldDockerRequestV4,
  type TaskWorldDockerRequestV4Isolated,
  taskWorldIsolatedRunLimits,
} from "./docker-contracts.js"
import {
  type DockerAttemptSnapshot,
  type DockerEvidenceRead,
  openDockerAttemptReader,
  taskWorldCalibrationOutputFromEvidence,
} from "./docker-store.js"
import {
  openTaskWorldAcceptanceStore,
  type TaskWorldAcceptanceStore,
} from "./task-world-acceptance-store.js"
import {
  taskWorldExerciseObservation,
  taskWorldForgedVerdictObservationFiles,
  taskWorldObservationInventoryDigest,
} from "./task-world-exercise-observation.js"

const INTENT_MAX_BYTES = 32 * 1024
const CONTROL_MAX_BYTES = 32 * 1024 * 1024
const RESULT_MAX_BYTES = 16 * 1024
const ATTEMPT_ACCEPTANCE_MAX_BYTES = 32 * 1024 * 1024
const CONTROL_FILES: Readonly<Record<TaskWorldCalibrationControlIdV2, string>> = {
  base: "40-base.json",
  reference: "41-reference.json",
  known_wrong: "42-known-wrong.json",
  valid_alternative: "43-valid-alternative.json",
  slow_known_wrong: "44-slow-known-wrong.json",
  exit_known_wrong: "45-exit-known-wrong.json",
  forged_verdict: "46-forged-verdict.json",
}
const V1_CONTROLS = ["base", "reference", "known_wrong", "valid_alternative"] as const
const V2_CONTROLS = [
  "base",
  "reference",
  "known_wrong",
  "valid_alternative",
  "slow_known_wrong",
  "exit_known_wrong",
  "forged_verdict",
] as const

export type TaskWorldCalibrationRepairRequired = Readonly<{
  schema: "goppi.task_world_calibration_repair_required.v1"
  task_id: string
  test_id: string
  intent_digest: string
  control_id: TaskWorldCalibrationControlIdV2
  phase: TaskWorldDockerRequestPhase
  attempt_id: string
  request_digest: string
  docker_snapshot_digest: string
  reservation_envelope_digest: string
  reservation_record_sha256: string
  owner_scope_record_sha256: string
  container_record_sha256: string
  container_id: string
  owner_instance_id: string
  code: "MOUNT_POLICY_MISMATCH"
  detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED"
  retryable: false
  content_digest: string
}>

export type HistoricalPreMountRepair = Readonly<{
  kind: "repair_required"
  request: TaskWorldDockerRequestV4Isolated
  execution: DockerUnavailableResult &
    Readonly<{
      code: "MOUNT_POLICY_MISMATCH"
      detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED"
      retryable: false
    }>
}>

const REPAIR_DOMAIN = "goppi:task-world-calibration-repair-required:v1"

/**
 * One test's calibration as stored: a retired-profile (v1) matrix or an isolated-judge (v2) one.
 * The intent's version fixes its controls' and result's, which inspect verifies; a reader that
 * needs a version's own fields narrows by `intent.schema`.
 */
export type TaskWorldCalibrationStored = Readonly<{
  intent: TaskWorldCalibrationIntent | TaskWorldCalibrationIntentV2 | null
  controls: readonly (TaskWorldCalibrationControlRecord | TaskWorldCalibrationControlRecordV2)[]
  repairRequired?: TaskWorldCalibrationRepairRequired
  result: TaskWorldCalibrationResult | TaskWorldCalibrationResultV2 | null
}>

/** Public readers may keep verified intent and controls when only the derived result is corrupt. */
export type TaskWorldCalibrationPublicStored = TaskWorldCalibrationStored &
  Readonly<{
    result_state: "absent" | "verified" | "invalid_result"
  }>

type IssuedCalibrationSnapshot = {
  root: string
  task_id: string
  test_id: string
  session: CalibrationVerificationSession
  test_namespace: PrivateEntryIdentity | undefined
  task_namespace: PrivateEntryIdentity | undefined
  acceptance_read_consumed: boolean
}

const issuedCalibrationSnapshots = new WeakMap<object, IssuedCalibrationSnapshot>()

/** Exact calibration, acceptance and Docker records validated during one read operation. */
export type VerifiedAcceptanceRead = Readonly<{
  acceptance: TaskWorldAttemptAcceptance
  calibration: TaskWorldCalibrationStored
  candidate: TaskWorldAcceptanceCandidate
  seal: NonNullable<Awaited<ReturnType<TaskWorldAcceptanceStore["inspect"]>>["seal"]>
  journals: ReadonlyMap<string, DockerEvidenceRead<DockerAttemptSnapshot>>
  namespace_identity: Readonly<{
    test: Readonly<{ dev: string; ino: string }> | null
    task: Readonly<{ dev: string; ino: string }> | null
  }>
  snapshot_digest: string
}>

export type TaskWorldCalibrationStore = Readonly<{
  inspect(): Promise<TaskWorldCalibrationStored>
  inspectPublic(): Promise<TaskWorldCalibrationPublicStored>
  /**
   * Each publication verifies its record against this test's calibration, writes it, and returns
   * the calibration as it then stands, read and verified again, so the caller need not read it.
   * Handed the calibration a caller already read, a control is checked against that read, with its
   * intent read again right before the write, instead of a new read of the whole calibration.
   */
  publishIntent(intent: TaskWorldCalibrationIntentV2): Promise<TaskWorldCalibrationStored>
  publishControl(
    record: TaskWorldCalibrationControlRecordV2,
    calibration?: TaskWorldCalibrationStored,
  ): Promise<TaskWorldCalibrationStored>
  /** Competes atomically with this pending control's ordinary record in its existing file slot. */
  publishRepairRequired(repair: HistoricalPreMountRepair): Promise<TaskWorldCalibrationStored>
  publishResult(result: TaskWorldCalibrationResultV2): Promise<TaskWorldCalibrationStored>
  /**
   * Reads and verifies one evaluator-only acceptance. With no argument it creates a fresh session;
   * within one outer task-view operation it can consume the exact store-issued calibration read
   * from that view, after checking its source and namespace identity. A later call that needs
   * current path state creates a new session.
   */
  readAttemptAcceptance(
    calibration?: TaskWorldCalibrationPublicStored,
  ): Promise<VerifiedAcceptanceRead | null>
  /** Publishes and returns the exact verified read used for the post-write check. */
  publishAttemptAcceptanceVerified(
    record: TaskWorldAttemptAcceptance,
  ): Promise<Readonly<{ state: "created" | "existing"; read: VerifiedAcceptanceRead }>>
  /** Publishes the one record: the same record again is `existing`, another a conflict. */
  publishAttemptAcceptance(record: TaskWorldAttemptAcceptance): Promise<"created" | "existing">
}>

function requiredDockerRecordSha(
  evidence: DockerEvidenceRead<DockerAttemptSnapshot>,
  attemptId: string,
  artifact: string,
): string {
  const path = `.goppi/docker-attempts/${attemptId}/${artifact}`
  const record = evidence.record_digests.find((item) => item.path === path)
  if (record?.state !== "present" || record.sha256 === null)
    throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
  return record.sha256
}

function sealRepairRequired(
  payload: Omit<TaskWorldCalibrationRepairRequired, "content_digest">,
): TaskWorldCalibrationRepairRequired {
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([REPAIR_DOMAIN, canonicalJson(payload)]),
  })
}

export async function openTaskWorldCalibrationStore(
  projectRoot: string,
  taskIdInput: string,
  testIdInput: string,
): Promise<TaskWorldCalibrationStore> {
  const root = await canonicalProjectRoot(projectRoot)
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const testId = TaskWorldTestIdSchema.parse(testIdInput)
  const base = `.goppi/task-world-tests/${taskId}/${testId}`
  const intentPath = `${base}/30-calibration-intent.json`
  const recordPath = (controlId: TaskWorldCalibrationControlIdV2) =>
    `${base}/${CONTROL_FILES[controlId]}`
  const resultPath = `${base}/50-calibration-result.json`
  const acceptancePath = `${base}/60-attempt-acceptance.json`

  /** One v2 control record is its intent's and its runs', when it is written and when it is read. */
  const verifyControlRecordV2 = async (
    intent: TaskWorldCalibrationIntentV2,
    candidate: TaskWorldAcceptanceCandidateV2,
    session: CalibrationVerificationSession,
    record: TaskWorldCalibrationControlRecordV2,
  ): Promise<void> => {
    const declared = intent.controls.find((item) => item.control_id === record.control_id)
    if (
      declared === undefined ||
      record.task_id !== taskId ||
      record.test_id !== testId ||
      record.intent_digest !== intent.content_digest ||
      record.commit_oid !== declared.commit_oid ||
      record.tree_oid !== declared.tree_oid
    )
      throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_BINDING_INVALID")
    await verifyIsolatedControlBinding(session, intent, declared, candidate, record)
  }

  const expectedRepairRequired = async (
    intent: TaskWorldCalibrationIntentV2,
    control: TaskWorldCalibrationControlV2,
    candidate: TaskWorldAcceptanceCandidateV2,
    phase: TaskWorldDockerRequestPhase,
    session: CalibrationVerificationSession,
  ): Promise<TaskWorldCalibrationRepairRequired> => {
    const attemptId = phase === "exercise" ? control.exercise_attempt_id : control.judge_attempt_id
    if (attemptId === null) throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
    const evidence = await session.inspectEvidence(attemptId)
    if (evidence.kind !== "present")
      throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
    const snapshot = evidence.value
    const reservation = snapshot.reservation
    const raw = await readOptionalJson(
      root,
      `.goppi/docker-attempts/${attemptId}/00-reserved.json`,
      1024 * 1024,
    )
    if (
      reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
      !isRecord(raw) ||
      raw["schema"] !== "goppi.docker_attempt_reservation_bound.v1" ||
      raw["content_digest"] !== snapshot.reservationEnvelopeDigest ||
      snapshot.daemonBinding === null ||
      snapshot.reservationEnvelopeDigest === null ||
      snapshot.ownerScopeVerified !== true ||
      snapshot.container === null ||
      snapshot.journalProfile !== null ||
      snapshot.mountCheck !== null ||
      snapshot.startIntended ||
      snapshot.runObserved !== null ||
      snapshot.terminalObserved !== null ||
      snapshot.receipt !== null ||
      snapshot.calibrationInputCheck !== null ||
      snapshot.cleanup !== "pending" ||
      !taskWorldIsolatedControlRequestBound(reservation.request, intent, control, phase, candidate)
    )
      throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
    return sealRepairRequired({
      schema: "goppi.task_world_calibration_repair_required.v1",
      task_id: intent.task_id,
      test_id: intent.test_id,
      intent_digest: intent.content_digest,
      control_id: control.control_id,
      phase,
      attempt_id: attemptId,
      request_digest: reservation.request_digest,
      docker_snapshot_digest: evidence.snapshot_digest,
      reservation_envelope_digest: snapshot.reservationEnvelopeDigest,
      reservation_record_sha256: requiredDockerRecordSha(evidence, attemptId, "00-reserved.json"),
      owner_scope_record_sha256: requiredDockerRecordSha(
        evidence,
        attemptId,
        "01-owner-pid-namespace.json",
      ),
      container_record_sha256: requiredDockerRecordSha(
        evidence,
        attemptId,
        "10-container-created.json",
      ),
      container_id: snapshot.container.container_id,
      owner_instance_id: reservation.owner.instance_id,
      code: "MOUNT_POLICY_MISMATCH",
      detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED",
      retryable: false,
    })
  }

  const inspectInputs = async (
    session: CalibrationVerificationSession,
    knownAcceptance?: StoredAcceptance,
  ): Promise<StoredInputs> => {
    const intentValue = await readOptionalJson(root, intentPath, INTENT_MAX_BYTES)
    const recordValues = await Promise.all(
      V2_CONTROLS.map((id) => readOptionalJson(root, recordPath(id), CONTROL_MAX_BYTES)),
    )
    if (intentValue === null) {
      if (recordValues.some((value) => value !== null))
        throw new TypeError("TASK_WORLD_CALIBRATION_ORPHAN_RECORD")
      return { intent: null, controls: [] }
    }
    const acceptance =
      knownAcceptance ??
      (await (await openTaskWorldAcceptanceStore(root, taskId, testId)).inspect())
    const candidate = acceptance.candidate
    if (
      isRecord(intentValue) &&
      intentValue["schema"] === "goppi.task_world_calibration_intent.v2"
    ) {
      const intent = verifyTaskWorldCalibrationIntentV2(intentValue)
      if (
        intent.task_id !== taskId ||
        intent.test_id !== testId ||
        candidate?.schema !== "goppi.task_world_acceptance_candidate.v2" ||
        !intentBindsCandidate(intent, candidate, acceptance.seal?.content_digest) ||
        candidate.exercise_script_sha256 !== intent.exercise_script_sha256 ||
        candidate.judge_script_sha256 !== intent.judge_script_sha256
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_ACCEPTANCE_BINDING_INVALID")
      const controls: TaskWorldCalibrationControlRecordV2[] = []
      let repairRequired: TaskWorldCalibrationRepairRequired | undefined
      let missingBeforeRepair = false
      const declared = new Set(intent.controls.map((control) => control.control_id))
      if (
        recordValues.some(
          (value, index) =>
            value !== null && !declared.has(V2_CONTROLS[index] as TaskWorldCalibrationControlIdV2),
        )
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_BINDING_INVALID")
      for (const control of intent.controls) {
        const value = recordValues[V2_CONTROLS.indexOf(control.control_id)]
        if (value === null) {
          missingBeforeRepair = true
          continue
        }
        if (repairRequired !== undefined)
          throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
        if (
          isRecord(value) &&
          value["schema"] === "goppi.task_world_calibration_repair_required.v1"
        ) {
          if (missingBeforeRepair)
            throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
          const phase = value["phase"]
          if (phase !== "exercise" && phase !== "judge")
            throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
          const expected = await expectedRepairRequired(intent, control, candidate, phase, session)
          if (canonicalJson(value) !== canonicalJson(expected))
            throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
          repairRequired = expected
          continue
        }
        const record = verifyTaskWorldCalibrationControlRecordV2(value)
        if (record.control_id !== control.control_id)
          throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_BINDING_INVALID")
        await verifyControlRecordV2(intent, candidate, session, record)
        controls.push(record)
      }
      if (repairRequired !== undefined) {
        if ((await readOptionalJson(root, acceptancePath, ATTEMPT_ACCEPTANCE_MAX_BYTES)) !== null)
          throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
        return { intent, controls, repairRequired }
      }
      return { intent, controls }
    }
    const intent = verifyTaskWorldCalibrationIntent(intentValue)
    if (
      intent.task_id !== taskId ||
      intent.test_id !== testId ||
      candidate?.schema !== "goppi.task_world_acceptance_candidate.v1" ||
      !intentBindsCandidate(intent, candidate, acceptance.seal?.content_digest) ||
      candidate.test_script_sha256 !== intent.test_script_sha256 ||
      recordValues.slice(V1_CONTROLS.length).some((value) => value !== null)
    )
      throw new TypeError("TASK_WORLD_CALIBRATION_ACCEPTANCE_BINDING_INVALID")
    const controls: TaskWorldCalibrationControlRecord[] = []
    for (const [index, value] of recordValues.slice(0, V1_CONTROLS.length).entries()) {
      if (value === null) continue
      const record = verifyTaskWorldCalibrationControlRecord(value)
      const declared = intent.controls.find((item) => item.control_id === record.control_id)
      if (
        declared === undefined ||
        record.control_id !== V1_CONTROLS[index] ||
        record.task_id !== taskId ||
        record.test_id !== testId ||
        record.intent_digest !== intent.content_digest ||
        record.commit_oid !== declared.commit_oid ||
        record.tree_oid !== declared.tree_oid ||
        record.attempt_id !== declared.attempt_id
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_BINDING_INVALID")
      await verifyDockerBinding(session, intent, record)
      controls.push(record)
    }
    return { intent, controls }
  }

  const namespaceIdentity = async (): Promise<PrivateEntryIdentity | undefined> =>
    (await resolveOptionalProjectDirectoryWithIdentity(root, base))?.identity
  const taskNamespaceIdentity = async (): Promise<PrivateEntryIdentity | undefined> =>
    (await resolveOptionalProjectDirectoryWithIdentity(root, `.goppi/task-world-tasks/${taskId}`))
      ?.identity
  const sameIdentity = (
    left: PrivateEntryIdentity | undefined,
    right: PrivateEntryIdentity | undefined,
  ): boolean => left?.dev === right?.dev && left?.ino === right?.ino

  const assertStableNamespaces = async (
    testBefore: PrivateEntryIdentity | undefined,
    taskBefore: PrivateEntryIdentity | undefined,
  ): Promise<void> => {
    if (
      !sameIdentity(testBefore, await namespaceIdentity()) ||
      !sameIdentity(taskBefore, await taskNamespaceIdentity())
    )
      throw new TypeError("TASK_WORLD_CALIBRATION_EVIDENCE_INVALID")
  }

  const issueCalibrationSnapshot = <T extends object>(
    value: T,
    session: CalibrationVerificationSession,
    testNamespace: PrivateEntryIdentity | undefined,
    taskNamespace: PrivateEntryIdentity | undefined,
  ): T => {
    issuedCalibrationSnapshots.set(value, {
      root,
      task_id: taskId,
      test_id: testId,
      session,
      test_namespace: testNamespace,
      task_namespace: taskNamespace,
      acceptance_read_consumed: false,
    })
    return value
  }

  const inspectWithSession = async (
    session: CalibrationVerificationSession,
    knownAcceptance?: StoredAcceptance,
  ): Promise<TaskWorldCalibrationStored> => {
    const testBefore = await namespaceIdentity()
    const taskBefore = await taskNamespaceIdentity()
    const stored = await inspectInputs(session, knownAcceptance)
    const resultValue = await readOptionalJson(root, resultPath, RESULT_MAX_BYTES)
    let result: TaskWorldCalibrationStored
    if (stored.intent === null) {
      if (resultValue !== null) throw new TypeError("TASK_WORLD_CALIBRATION_ORPHAN_RECORD")
      result = deepFreeze({ ...stored, result: null })
    } else {
      result = deepFreeze(withResult(stored, resultValue))
    }
    await assertStableNamespaces(testBefore, taskBefore)
    return issueCalibrationSnapshot(result, session, testBefore, taskBefore)
  }

  const inspectPublicWithSession = async (
    session: CalibrationVerificationSession,
  ): Promise<TaskWorldCalibrationPublicStored> => {
    const testBefore = await namespaceIdentity()
    const taskBefore = await taskNamespaceIdentity()
    const stored = await inspectInputs(session)
    // Filesystem authority and size failures remain read failures. Only parsing and verification of
    // the derived result are downgraded after the intent and controls have verified independently.
    const resultText = await readOptionalText(root, resultPath, RESULT_MAX_BYTES)
    if (stored.repairRequired !== undefined && resultText !== null)
      throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
    let result: TaskWorldCalibrationPublicStored
    if (stored.intent === null) {
      if (resultText !== null) throw new TypeError("TASK_WORLD_CALIBRATION_ORPHAN_RECORD")
      result = deepFreeze({ ...stored, result: null, result_state: "absent" })
    } else if (resultText === null) {
      result = deepFreeze({ ...stored, result: null, result_state: "absent" })
    } else {
      try {
        result = deepFreeze({
          ...withResult(stored, parseCanonicalJson(resultText)),
          result_state: "verified" as const,
        })
      } catch {
        result = deepFreeze({ ...stored, result: null, result_state: "invalid_result" })
      }
    }
    // Keep namespace failures outside the parse-only downgrade above.
    await assertStableNamespaces(testBefore, taskBefore)
    return issueCalibrationSnapshot(result, session, testBefore, taskBefore)
  }

  const inspect = async (): Promise<TaskWorldCalibrationStored> =>
    inspectWithSession(await openCalibrationVerificationSession(root))
  const inspectPublic = async (): Promise<TaskWorldCalibrationPublicStored> =>
    inspectPublicWithSession(await openCalibrationVerificationSession(root))

  const strictCalibration = async (
    given: TaskWorldCalibrationStored | undefined,
  ): Promise<TaskWorldCalibrationStored> => {
    // Only the exact immutable object this store issued can carry its in-operation reader session.
    // Equal copies and snapshots from another task/test/root are never an authority to reuse.
    if (given === undefined) return inspect()
    const issued = issuedCalibrationSnapshots.get(given)
    if (
      issued === undefined ||
      issued.root !== root ||
      issued.task_id !== taskId ||
      issued.test_id !== testId ||
      ("result_state" in given && given.result_state === "invalid_result")
    )
      throw new TypeError("TASK_WORLD_CALIBRATION_EVIDENCE_INVALID")
    await assertStableNamespaces(issued.test_namespace, issued.task_namespace)
    return given
  }

  const readAttemptAcceptance = async (
    givenCalibration?: TaskWorldCalibrationPublicStored,
  ): Promise<VerifiedAcceptanceRead | null> => {
    const issued =
      givenCalibration === undefined ? undefined : issuedCalibrationSnapshots.get(givenCalibration)
    if (
      givenCalibration !== undefined &&
      (issued === undefined ||
        issued.root !== root ||
        issued.task_id !== taskId ||
        issued.test_id !== testId)
    )
      throw new TypeError("TASK_WORLD_CALIBRATION_EVIDENCE_INVALID")
    const session = issued?.session ?? (await openCalibrationVerificationSession(root))
    const testBefore = await namespaceIdentity()
    const taskBefore = await taskNamespaceIdentity()
    if (issued !== undefined) {
      if (issued.acceptance_read_consumed)
        throw new TypeError("TASK_WORLD_CALIBRATION_EVIDENCE_INVALID")
      issued.acceptance_read_consumed = true
      if (
        !sameIdentity(issued.test_namespace, testBefore) ||
        !sameIdentity(issued.task_namespace, taskBefore)
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_EVIDENCE_INVALID")
    }
    const value = await readOptionalJson(root, acceptancePath, ATTEMPT_ACCEPTANCE_MAX_BYTES)
    if (value === null) {
      await assertStableNamespaces(testBefore, taskBefore)
      return null
    }
    const record = verifyTaskWorldAttemptAcceptanceAny(value)
    const acceptance = await (await openTaskWorldAcceptanceStore(root, taskId, testId)).inspect()
    if (acceptance.candidate === null || acceptance.seal === null)
      throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_BINDING_INVALID")
    const calibration = givenCalibration ?? (await inspectWithSession(session, acceptance))
    if (calibration.repairRequired !== undefined)
      throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
    const accepted = await verifyAttemptAcceptanceBinding(session, calibration, acceptance, record)
    await readAcceptanceGenerationEvidence(session, accepted, acceptance.candidate)
    await assertStableNamespaces(testBefore, taskBefore)
    const calibrationToken = issuedCalibrationSnapshots.get(calibration)
    if (calibrationToken !== undefined) calibrationToken.acceptance_read_consumed = true
    return makeVerifiedAcceptanceRead(
      accepted,
      calibration,
      acceptance,
      session.journals,
      testBefore,
      taskBefore,
      taskId,
      testId,
    )
  }

  /**
   * A read handed to a publication may be older than the record it checks (the calibration reads
   * its calibration before a control runs), so the intent that read holds, which the record binds,
   * is read again right before the write: a record written beside a removed or replaced intent
   * would leave every later read refused. On a difference the calibration is read whole, refusing as
   * a check of a new read would have.
   */
  const intentStillStored = async (intent: TaskWorldCalibrationIntentV2): Promise<void> => {
    if (
      (await readOptionalText(root, intentPath, INTENT_MAX_BYTES)) === `${canonicalJson(intent)}\n`
    )
      return
    if ((await inspect()).intent?.content_digest !== intent.content_digest)
      throw new TypeError("TASK_WORLD_CALIBRATION_INTENT_MISSING")
  }

  const publishAttemptAcceptanceVerified = async (
    input: TaskWorldAttemptAcceptance,
  ): Promise<Readonly<{ state: "created" | "existing"; read: VerifiedAcceptanceRead }>> => {
    const record = verifyTaskWorldAttemptAcceptanceAny(input)
    const testBefore = await namespaceIdentity()
    const taskBefore = await taskNamespaceIdentity()
    const session = await openCalibrationVerificationSession(root)
    const acceptance = await (await openTaskWorldAcceptanceStore(root, taskId, testId)).inspect()
    const calibration = await inspectWithSession(session, acceptance)
    if (calibration.repairRequired !== undefined)
      throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
    await verifyAttemptAcceptanceBinding(session, calibration, acceptance, record)
    if (acceptance.candidate === null || acceptance.seal === null)
      throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_BINDING_INVALID")
    await readAcceptanceGenerationEvidence(session, record, acceptance.candidate)
    const state = await writeImmutableProjectJson(root, acceptancePath, record, {
      parent: "require_existing",
    })
    await assertStableNamespaces(testBefore, taskBefore)
    const calibrationToken = issuedCalibrationSnapshots.get(calibration)
    if (calibrationToken !== undefined) calibrationToken.acceptance_read_consumed = true
    const read = makeVerifiedAcceptanceRead(
      record,
      calibration,
      acceptance,
      session.journals,
      testBefore,
      taskBefore,
      taskId,
      testId,
    )
    return Object.freeze({ state, read })
  }

  return Object.freeze({
    inspect,
    inspectPublic,
    readAttemptAcceptance,
    publishAttemptAcceptance: async (input) =>
      (await publishAttemptAcceptanceVerified(input)).state,
    publishAttemptAcceptanceVerified,
    publishIntent: async (input) => {
      const intent = verifyTaskWorldCalibrationIntentV2(input)
      if (intent.task_id !== taskId || intent.test_id !== testId)
        throw new TypeError("TASK_WORLD_CALIBRATION_ID_MISMATCH")
      const acceptance = await (await openTaskWorldAcceptanceStore(root, taskId, testId)).inspect()
      if (
        acceptance.candidate?.content_digest !== intent.candidate_digest ||
        acceptance.seal?.content_digest !== intent.seal_digest
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_ACCEPTANCE_BINDING_INVALID")
      await writeImmutableProjectJson(root, intentPath, intent, { parent: "require_existing" })
      const after = await inspect()
      if (after.intent?.content_digest !== intent.content_digest)
        throw new TypeError("TASK_WORLD_CALIBRATION_INTENT_PUBLICATION_INVALID")
      return after
    },
    publishControl: async (input, calibration) => {
      const record = verifyTaskWorldCalibrationControlRecordV2(input)
      const before = await strictCalibration(calibration)
      const issued = issuedCalibrationSnapshots.get(before)
      if (issued === undefined) throw new TypeError("TASK_WORLD_CALIBRATION_EVIDENCE_INVALID")
      if (
        before.intent?.schema !== "goppi.task_world_calibration_intent.v2" ||
        record.intent_digest !== before.intent.content_digest ||
        before.repairRequired !== undefined
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_INTENT_MISSING")
      const { candidate } = await (
        await openTaskWorldAcceptanceStore(root, taskId, testId)
      ).inspect()
      if (candidate?.schema !== "goppi.task_world_acceptance_candidate.v2")
        throw new TypeError("TASK_WORLD_CALIBRATION_ACCEPTANCE_BINDING_INVALID")
      const session = issued.session
      await verifyControlRecordV2(before.intent, candidate, session, record)
      const existing = before.controls.find((item) => item.control_id === record.control_id)
      if (existing !== undefined) {
        if (existing.content_digest !== record.content_digest)
          throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_BINDING_INVALID")
      }
      if (
        existing === undefined &&
        before.intent.controls.find(
          (control) => !before.controls.some((item) => item.control_id === control.control_id),
        )?.control_id !== record.control_id
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_BINDING_INVALID")
      // Bound before it is written: an immutable record that fails its binding would leave every
      // later read of this calibration refused.
      await intentStillStored(before.intent)
      await writeImmutableProjectJson(root, recordPath(record.control_id), record, {
        parent: "require_existing",
      })
      const after = await inspect()
      if (
        after.controls.find((item) => item.control_id === record.control_id)?.content_digest !==
        record.content_digest
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_PUBLICATION_INVALID")
      return after
    },
    publishRepairRequired: async (repair) => {
      if (
        repair.kind !== "repair_required" ||
        repair.execution.kind !== "unavailable" ||
        repair.execution.code !== "MOUNT_POLICY_MISMATCH" ||
        repair.execution.detail !== "PRE_MOUNT_START_PROFILE_UNSUPPORTED" ||
        repair.execution.retryable !== false
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
      const { request } = repair
      const before = await inspect()
      if (
        before.intent?.schema !== "goppi.task_world_calibration_intent.v2" ||
        before.result !== null
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
      const control = before.intent.controls[before.controls.length]
      if (
        control === undefined ||
        request.workspace.control_id !== control.control_id ||
        before.intent.controls.some(
          (item, index) =>
            index < before.controls.length !==
            before.controls.some((record) => record.control_id === item.control_id),
        )
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
      const acceptance = await (await openTaskWorldAcceptanceStore(root, taskId, testId)).inspect()
      if (acceptance.candidate?.schema !== "goppi.task_world_acceptance_candidate.v2")
        throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
      const session = await openCalibrationVerificationSession(root)
      const evidence = await session.inspectEvidence(request.attempt_id)
      if (
        evidence.kind !== "present" ||
        evidence.value.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
        canonicalJson(evidence.value.reservation.request) !== canonicalJson(request)
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
      const record = await expectedRepairRequired(
        before.intent,
        control,
        acceptance.candidate,
        request.phase,
        session,
      )
      if (before.repairRequired !== undefined) {
        if (before.repairRequired.content_digest !== record.content_digest)
          throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
        return before
      }
      await intentStillStored(before.intent)
      await writeImmutableProjectJson(root, recordPath(control.control_id), record, {
        parent: "require_existing",
      })
      const after = await inspect()
      if (after.repairRequired?.content_digest !== record.content_digest)
        throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
      return after
    },
    publishResult: async (input) => {
      const result = verifyTaskWorldCalibrationResultV2(input)
      const before = await inspect()
      if (
        before.intent?.schema !== "goppi.task_world_calibration_intent.v2" ||
        before.repairRequired !== undefined
      )
        throw new TypeError("TASK_WORLD_CALIBRATION_INTENT_MISSING")
      verifyResultBindingV2(
        before.intent,
        before.controls as readonly TaskWorldCalibrationControlRecordV2[],
        result,
      )
      await writeImmutableProjectJson(root, resultPath, result, { parent: "require_existing" })
      const after = await inspect()
      if (after.result?.content_digest !== result.content_digest)
        throw new TypeError("TASK_WORLD_CALIBRATION_RESULT_PUBLICATION_INVALID")
      return after
    },
  })
}

async function readAcceptanceGenerationEvidence(
  session: CalibrationVerificationSession,
  record: TaskWorldAttemptAcceptance,
  candidate: TaskWorldAcceptanceCandidate,
): Promise<void> {
  const generationId = (generation: number): string =>
    candidate.schema === "goppi.task_world_acceptance_candidate.v1"
      ? taskWorldAttemptAcceptanceId({
          policy_attempt_id: record.policy_attempt_id,
          patch_seal_digest: record.patch_seal_digest,
          acceptance_candidate_digest: record.acceptance_candidate_digest,
          generation,
        })
      : taskWorldIsolatedAcceptanceId({
          policy_attempt_id: record.policy_attempt_id,
          test_id: record.test_id,
          generation,
        })
  for (let generation = 0; generation <= record.generation; generation += 1) {
    const exerciseId = generationId(generation)
    await session.inspectEvidence(exerciseId)
    if (
      candidate.schema === "goppi.task_world_acceptance_candidate.v2" &&
      record.schema === "goppi.task_world_attempt_acceptance.v2" &&
      (generation < record.generation || record.judge === null)
    )
      await session.inspectEvidence(taskWorldIsolatedJudgeAttemptId(exerciseId, 0))
  }
  if (
    candidate.schema === "goppi.task_world_acceptance_candidate.v2" &&
    record.schema === "goppi.task_world_attempt_acceptance.v2" &&
    record.judge !== null
  ) {
    const exerciseId = generationId(record.generation)
    const lastTry = record.judge_try
    if (lastTry === null) throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_BINDING_INVALID")
    for (let judgeTry = 0; judgeTry <= lastTry; judgeTry += 1)
      await session.inspectEvidence(taskWorldIsolatedJudgeAttemptId(exerciseId, judgeTry))
    if (lastTry + 1 < TASK_WORLD_JUDGE_TRIES)
      await session.inspectEvidence(taskWorldIsolatedJudgeAttemptId(exerciseId, lastTry + 1))
  }
  if (record.generation + 1 < TASK_WORLD_ACCEPTANCE_GENERATIONS)
    await session.inspectEvidence(generationId(record.generation + 1))
}

function makeVerifiedAcceptanceRead(
  acceptance: TaskWorldAttemptAcceptance,
  calibration: TaskWorldCalibrationStored,
  storedAcceptance: StoredAcceptance,
  journals: ReadonlyMap<string, DockerEvidenceRead<DockerAttemptSnapshot>>,
  testNamespace: PrivateEntryIdentity | undefined,
  taskNamespace: PrivateEntryIdentity | undefined,
  taskId: string,
  testId: string,
): VerifiedAcceptanceRead {
  const candidate = storedAcceptance.candidate
  const seal = storedAcceptance.seal
  if (candidate === null || seal === null)
    throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_BINDING_INVALID")
  const namespace_identity = Object.freeze({
    test: identityValue(testNamespace),
    task: identityValue(taskNamespace),
  })
  const immutableJournals = immutableReadonlyMap(journals)
  const files = [
    recordEvidenceDigest(
      `.goppi/task-world-tests/${taskId}/${testId}/00-candidate.json`,
      candidate,
    ),
    recordEvidenceDigest(
      `.goppi/task-world-tests/${taskId}/${testId}/10-review.json`,
      storedAcceptance.review,
    ),
    recordEvidenceDigest(`.goppi/task-world-tests/${taskId}/${testId}/20-seal.json`, seal),
    recordEvidenceDigest(
      `.goppi/task-world-tests/${taskId}/${testId}/30-calibration-intent.json`,
      calibration.intent,
    ),
    ...V2_CONTROLS.map((controlId) => {
      const path = `.goppi/task-world-tests/${taskId}/${testId}/${CONTROL_FILES[controlId]}`
      const record =
        calibration.controls.find((item) => item.control_id === controlId) ??
        (calibration.repairRequired?.control_id === controlId ? calibration.repairRequired : null)
      return recordEvidenceDigest(path, record)
    }),
    recordEvidenceDigest(
      `.goppi/task-world-tests/${taskId}/${testId}/50-calibration-result.json`,
      calibration.result,
    ),
    recordEvidenceDigest(
      `.goppi/task-world-tests/${taskId}/${testId}/60-attempt-acceptance.json`,
      acceptance,
    ),
  ]
  const docker = [...immutableJournals.entries()]
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([attemptId, evidence]) => ({
      attempt_id: attemptId,
      kind: evidence.kind,
      snapshot_digest: evidence.snapshot_digest,
      namespace_identity: evidence.namespace_identity,
      record_digests: evidence.record_digests,
    }))
  const snapshot_digest = calculateLengthPrefixedSha256([
    "goppi:task-world-verified-acceptance-read:v1",
    canonicalJson({
      task_id: taskId,
      test_id: testId,
      namespace_identity,
      files: files.toSorted((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      ),
      docker,
    }),
  ])
  return deepFreeze({
    acceptance,
    calibration,
    candidate,
    seal,
    journals: immutableJournals,
    namespace_identity,
    snapshot_digest,
  })
}

function recordEvidenceDigest(path: string, value: unknown | null) {
  return value === null
    ? { path, state: "absent" as const, sha256: null }
    : {
        path,
        state: "present" as const,
        sha256: taskWorldAttemptRawSha256(`${canonicalJson(value)}\n`),
      }
}

function identityValue(identity: PrivateEntryIdentity | undefined) {
  return identity === undefined
    ? null
    : Object.freeze({ dev: identity.dev.toString(), ino: identity.ino.toString() })
}

function immutableReadonlyMap<K, V>(entries: Iterable<readonly [K, V]>): ReadonlyMap<K, V> {
  const map = new Map(entries)
  const view: ReadonlyMap<K, V> = {
    get size() {
      return map.size
    },
    get: (key) => map.get(key),
    has: (key) => map.has(key),
    entries: () => map.entries(),
    keys: () => map.keys(),
    values: () => map.values(),
    forEach: (callback, thisArg) => {
      map.forEach((value, key) => {
        callback.call(thisArg, value, key, view)
      })
    },
    [Symbol.iterator]: () => map[Symbol.iterator](),
  }
  Object.defineProperty(view, Symbol.toStringTag, { value: "ReadonlyMap" })
  return Object.freeze(view)
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object" || Buffer.isBuffer(value)) return value
  if (seen.has(value)) return value
  seen.add(value)
  if (ArrayBuffer.isView(value)) return value
  for (const nested of Object.values(value)) deepFreeze(nested, seen)
  return Object.freeze(value)
}

/**
 * Whether a v4 request is this intent's run of one control: its task, test, control, candidate,
 * seal, image and test script. A control record binds only such a run, and a journaled control
 * resumes only such a request.
 */
export function taskWorldCalibrationControlRequestBound(
  request: TaskWorldDockerRequestV4,
  intent: TaskWorldCalibrationIntent,
  controlId: TaskWorldCalibrationControlId,
): boolean {
  return (
    request.workspace.task_id === intent.task_id &&
    request.workspace.test_id === intent.test_id &&
    request.workspace.control_id === controlId &&
    request.test.declared_candidate_digest === intent.candidate_digest &&
    request.test.declared_seal_digest === intent.seal_digest &&
    request.image_repo_digest === intent.image_repo_digest &&
    request.test.sha256 === intent.test_script_sha256
  )
}

/**
 * Whether a v4 request is this v2 intent's run of one control's phase: its task, test, control,
 * candidate, seal, image and phase script, the control's attempt ID for that phase, the control's
 * exercise injection and the limits that injection gets. A control record binds only such runs,
 * and a journaled control resumes only such requests.
 */
export function taskWorldIsolatedControlRequestBound(
  request: TaskWorldDockerRequestV4,
  intent: TaskWorldCalibrationIntentV2,
  control: TaskWorldCalibrationControlV2,
  phase: TaskWorldDockerRequestPhase,
  candidate: Pick<TaskWorldAcceptanceCandidateV2, "timeout_ms" | "limits">,
): boolean {
  const injection = phase === "exercise" ? control.exercise_injection : "none"
  return (
    request.profile === TASK_WORLD_ISOLATED_JUDGE_PROFILE &&
    request.operation === "task_world_acceptance_calibration" &&
    request.phase === phase &&
    request.attempt_id ===
      (phase === "exercise" ? control.exercise_attempt_id : control.judge_attempt_id) &&
    request.workspace.task_id === intent.task_id &&
    request.workspace.test_id === intent.test_id &&
    request.workspace.control_id === control.control_id &&
    request.test.declared_candidate_digest === intent.candidate_digest &&
    request.test.declared_seal_digest === intent.seal_digest &&
    request.image_repo_digest === intent.image_repo_digest &&
    request.test.sha256 ===
      (phase === "exercise" ? intent.exercise_script_sha256 : intent.judge_script_sha256) &&
    request.exercise_injection === injection &&
    canonicalJson(request.exercise_injection_paths) ===
      canonicalJson(phase === "exercise" ? control.injection_paths : []) &&
    canonicalJson(request.limits) ===
      canonicalJson(taskWorldIsolatedRunLimits(candidate, injection))
  )
}

/**
 * A v2 control record's runs are its own: the exercise (none for `forged_verdict`) and the judge
 * requests bound to the intent and control, the protocol flag recomputed from the exercise's stored
 * output, and the judge's `/work` the observation that output derives, or the fixed forged one.
 */
async function verifyIsolatedControlBinding(
  session: CalibrationVerificationSession,
  intent: TaskWorldCalibrationIntentV2,
  control: TaskWorldCalibrationControlV2,
  candidate: TaskWorldAcceptanceCandidateV2,
  record: TaskWorldCalibrationControlRecordV2,
): Promise<void> {
  let observation: string | null
  if (control.exercise_attempt_id === null || record.exercise === null) {
    if (control.exercise_attempt_id !== null || record.exercise !== null)
      throw new TypeError("TASK_WORLD_CALIBRATION_DOCKER_BINDING_INVALID")
    observation = taskWorldObservationInventoryDigest(taskWorldForgedVerdictObservationFiles())
  } else {
    if (record.exercise.attempt_id !== control.exercise_attempt_id)
      throw new TypeError("TASK_WORLD_CALIBRATION_DOCKER_BINDING_INVALID")
    observation = await verifyExerciseRunBinding(
      session,
      record.exercise,
      (request) =>
        taskWorldIsolatedControlRequestBound(request, intent, control, "exercise", candidate),
      "TASK_WORLD_CALIBRATION",
      true,
    )
  }
  // A record without a judge claims its exercise established no observation, so none ran: a
  // journaled judge it leaves out is refused.
  if (record.judge === null) {
    if (
      record.observation_inventory_digest !== null ||
      observation !== null ||
      (await session.inspectEvidence(control.judge_attempt_id)).kind !== "absent"
    )
      throw new TypeError("TASK_WORLD_CALIBRATION_DOCKER_BINDING_INVALID")
    return
  }
  if (
    observation === null ||
    observation !== record.observation_inventory_digest ||
    record.judge.attempt_id !== control.judge_attempt_id
  )
    throw new TypeError("TASK_WORLD_CALIBRATION_DOCKER_BINDING_INVALID")
  await verifyAcceptanceRunBinding(
    session,
    judgeRunRecord(record.judge, record),
    (request) => taskWorldIsolatedControlRequestBound(request, intent, control, "judge", candidate),
    "TASK_WORLD_CALIBRATION",
  )
}

/**
 * An exercise run's evidence is its v4 journal's own: the request by digest and `requestMatches`,
 * the mount, input check and receipt and how it ended. Its stored output is read through the
 * receipt's vouching, and a recorded protocol flag must be that output's. Returns the inventory of
 * the observation it establishes, or null when it establishes none.
 */
async function verifyExerciseRunBinding(
  session: CalibrationVerificationSession,
  exercise: TaskWorldExerciseRunEvidence,
  requestMatches: (request: TaskWorldDockerRequestV4) => boolean,
  errorPrefix: "TASK_WORLD_CALIBRATION" | "TASK_WORLD_ATTEMPT_ACCEPTANCE",
  recordsProtocol: boolean,
): Promise<string | null> {
  const evidence = await session.inspectEvidence(exercise.attempt_id)
  const snapshot = evidence.kind === "present" ? evidence.value : null
  if (
    snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
    snapshot.reservation.request_digest !== exercise.request_digest ||
    !requestMatches(snapshot.reservation.request) ||
    snapshot.reservation.request.workspace.inventory_digest !==
      exercise.workspace_inventory_digest ||
    taskWorldAttemptRawSha256(snapshot.reservation.request.argv[2]) !==
      exercise.loader_source_sha256 ||
    (snapshot.mountCheck?.content_digest ?? null) !== exercise.mount_check_digest ||
    (snapshot.calibrationInputCheck?.content_digest ?? null) !== exercise.input_check_digest ||
    (snapshot.receipt?.content_digest ?? null) !== exercise.process_receipt_digest ||
    (snapshot.receipt?.termination_reason ?? null) !== exercise.termination_reason ||
    (snapshot.receipt?.exit_code ?? null) !== exercise.exit_code
  )
    throw new TypeError(`${errorPrefix}_DOCKER_BINDING_INVALID`)
  const output = taskWorldCalibrationOutputFromEvidence(evidence)
  // A calibration exercise's flag is its readable output's, null only without one; an attempt's is
  // always null.
  const protocol =
    !recordsProtocol || output === null || output === "unreadable"
      ? null
      : taskWorldOutputNamesVerdictProtocol({
          stdout: output.stdout.bytes(),
          stderr: output.stderr.bytes(),
        })
  if (exercise.emits_verdict_protocol !== protocol)
    throw new TypeError(`${errorPrefix}_DOCKER_BINDING_INVALID`)
  const observation = taskWorldExerciseObservation(snapshot, output)
  return observation.kind === "observed" ? observation.inventoryDigest : null
}

/** A judge run's evidence in the shape the shared run binding reads, with the record's verdict. */
function judgeRunRecord(
  judge: TaskWorldJudgeRunEvidence,
  record: Readonly<{ evidence_state: string; verdict: "accept" | "reject" | "unknown" }>,
) {
  return { ...judge, evidence_state: record.evidence_state, verdict: record.verdict }
}

async function verifyDockerBinding(
  session: CalibrationVerificationSession,
  intent: TaskWorldCalibrationIntent,
  record: TaskWorldCalibrationControlRecord,
): Promise<void> {
  await verifyAcceptanceRunBinding(
    session,
    record,
    (request) => taskWorldCalibrationControlRequestBound(request, intent, record.control_id),
    "TASK_WORLD_CALIBRATION",
  )
}

/**
 * An attempt acceptance record names this test's sealed candidate, its locally matched
 * calibration result, and runs of exactly that test and loader: one v4 run under the retired
 * profile, or an exercise and the judge on its derived observation under the isolated-judge one.
 */
async function verifyAttemptAcceptanceBinding(
  session: CalibrationVerificationSession,
  calibration: TaskWorldCalibrationStored,
  acceptance: StoredAcceptance,
  record: TaskWorldAttemptAcceptance,
): Promise<TaskWorldAttemptAcceptance> {
  const candidate = acceptance.candidate
  if (
    calibration.intent === null ||
    calibration.intent.task_id !== record.task_id ||
    calibration.intent.test_id !== record.test_id ||
    candidate === null ||
    acceptance.seal === null ||
    record.acceptance_candidate_digest !== candidate.content_digest ||
    record.acceptance_seal_digest !== acceptance.seal.content_digest ||
    calibration.result?.status !== "controls_match_local_unverified" ||
    record.calibration_result_digest !== calibration.result.content_digest
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_BINDING_INVALID")
  if (record.schema === "goppi.task_world_attempt_acceptance.v2") {
    if (candidate.schema !== "goppi.task_world_acceptance_candidate.v2")
      throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_BINDING_INVALID")
    await verifyIsolatedAttemptBinding(session, record, candidate)
    return record
  }
  if (candidate.schema !== "goppi.task_world_acceptance_candidate.v1")
    throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_BINDING_INVALID")
  await verifyRetiredAttemptBinding(session, record, candidate)
  return record
}

async function verifyRetiredAttemptBinding(
  session: CalibrationVerificationSession,
  record: TaskWorldAttemptAcceptanceV1,
  candidate: Extract<
    TaskWorldAcceptanceCandidate,
    { schema: "goppi.task_world_acceptance_candidate.v1" }
  >,
): Promise<void> {
  await verifyAcceptanceRunBinding(
    session,
    record,
    (request) =>
      request.operation === "task_world_attempt_acceptance" &&
      request.workspace.control_id === "attempt_patch" &&
      request.workspace.task_id === record.task_id &&
      request.workspace.test_id === record.test_id &&
      request.test.declared_candidate_digest === record.acceptance_candidate_digest &&
      request.test.declared_seal_digest === record.acceptance_seal_digest &&
      request.image_repo_digest === candidate.image_repo_digest &&
      request.test.sha256 === candidate.test_script_sha256 &&
      // The candidate's timeout and limits: a run under looser bounds is not its test's run.
      canonicalJson(request.limits) ===
        canonicalJson({ workload_timeout_ms: candidate.timeout_ms, ...candidate.limits }) &&
      taskWorldAttemptRawSha256(request.argv[2]) === record.loader_source_sha256,
    "TASK_WORLD_ATTEMPT_ACCEPTANCE",
  )
}

/**
 * A v2 acceptance record's two runs are its own: the exercise and judge requests match the test,
 * the generation's and the try's `acc-` IDs, and the test's limits with nothing injected; the
 * judge's `/work` is the observation derived from the exercise's stored output.
 */
async function verifyIsolatedAttemptBinding(
  session: CalibrationVerificationSession,
  record: TaskWorldAttemptAcceptanceV2,
  candidate: TaskWorldAcceptanceCandidateV2,
): Promise<void> {
  const inspect = (attemptId: string) => session.inspectEvidence(attemptId)
  const bound =
    (phase: TaskWorldDockerRequestPhase, attemptId: string) =>
    (request: TaskWorldDockerRequestV4) =>
      request.profile === TASK_WORLD_ISOLATED_JUDGE_PROFILE &&
      request.operation === "task_world_attempt_acceptance" &&
      request.phase === phase &&
      request.attempt_id === attemptId &&
      request.workspace.control_id === "attempt_patch" &&
      request.workspace.task_id === record.task_id &&
      request.workspace.test_id === record.test_id &&
      request.test.declared_candidate_digest === record.acceptance_candidate_digest &&
      request.test.declared_seal_digest === record.acceptance_seal_digest &&
      request.image_repo_digest === candidate.image_repo_digest &&
      request.test.sha256 ===
        (phase === "exercise" ? candidate.exercise_script_sha256 : candidate.judge_script_sha256) &&
      request.exercise_injection === "none" &&
      canonicalJson(request.limits) === canonicalJson(taskWorldIsolatedRunLimits(candidate, "none"))
  if (record.exercise === null) {
    if ((await inspect(record.attempt_id)).kind !== "absent")
      throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_DOCKER_BINDING_INVALID")
    return
  }
  const observed = await verifyExerciseRunBinding(
    session,
    record.exercise,
    bound("exercise", record.attempt_id),
    "TASK_WORLD_ATTEMPT_ACCEPTANCE",
    false,
  )
  // A record without a judge claims its exercise established no observation, so none ran on it:
  // tries run in order from the first.
  if (record.judge === null) {
    if (
      record.observation_inventory_digest !== null ||
      observed !== null ||
      (await inspect(taskWorldIsolatedJudgeAttemptId(record.attempt_id, 0))).kind !== "absent"
    )
      throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_DOCKER_BINDING_INVALID")
    return
  }
  if (
    observed === null ||
    observed !== record.observation_inventory_digest ||
    record.judge_try === null ||
    record.judge.attempt_id !== taskWorldIsolatedJudgeAttemptId(record.attempt_id, record.judge_try)
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_DOCKER_BINDING_INVALID")
  await verifyAcceptanceRunBinding(
    session,
    judgeRunRecord(record.judge, record),
    bound("judge", record.judge.attempt_id),
    "TASK_WORLD_ATTEMPT_ACCEPTANCE",
  )
}

/**
 * The run evidence a calibration control or an attempt acceptance record claims is its v4
 * journal's own: the request by digest and `requestMatches`, the mount, input check, receipt and
 * the text it keeps, whose bytes are those the receipt hashes. An observed verdict must have that
 * stored output and re-parse from it. A record without a request claims no journal at all.
 */
async function verifyAcceptanceRunBinding(
  session: CalibrationVerificationSession,
  record: Readonly<{
    attempt_id: string
    request_digest: string | null
    workspace_inventory_digest: string | null
    mount_check_digest: string | null
    input_check_digest: string | null
    process_receipt_digest: string | null
    stdout_text: string | null
    stderr_text: string | null
    evidence_state: string
    verdict: "accept" | "reject" | "unknown"
    termination_reason?: string | null
    exit_code?: number | null
  }>,
  requestMatches: (request: TaskWorldDockerRequestV4) => boolean,
  errorPrefix: "TASK_WORLD_CALIBRATION" | "TASK_WORLD_ATTEMPT_ACCEPTANCE",
): Promise<void> {
  const evidence = await session.inspectEvidence(record.attempt_id)
  if (record.request_digest === null) {
    if (evidence.kind !== "absent" || record.process_receipt_digest !== null)
      throw new TypeError(`${errorPrefix}_DOCKER_BINDING_INVALID`)
    return
  }
  const snapshot = evidence.kind === "present" ? evidence.value : null
  if (
    snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
    snapshot.reservation.request_digest !== record.request_digest ||
    !requestMatches(snapshot.reservation.request) ||
    snapshot.reservation.request.workspace.inventory_digest !== record.workspace_inventory_digest ||
    (record.mount_check_digest !== null &&
      snapshot.mountCheck?.content_digest !== record.mount_check_digest) ||
    (record.input_check_digest !== null &&
      snapshot.calibrationInputCheck?.content_digest !== record.input_check_digest) ||
    (record.process_receipt_digest !== null &&
      snapshot.receipt?.content_digest !== record.process_receipt_digest) ||
    (record.termination_reason !== undefined &&
      (snapshot.receipt?.termination_reason ?? null) !== record.termination_reason) ||
    (record.exit_code !== undefined &&
      (snapshot.receipt?.exit_code ?? null) !== record.exit_code) ||
    (record.stdout_text !== null &&
      !keptTextMatches(record.stdout_text, "stdout", snapshot.receipt?.stdout_digest)) ||
    (record.stderr_text !== null &&
      !keptTextMatches(record.stderr_text, "stderr", snapshot.receipt?.stderr_digest))
  )
    throw new TypeError(`${errorPrefix}_DOCKER_BINDING_INVALID`)
  if (
    record.evidence_state === "observed_verdict" ||
    record.evidence_state === "observed_unknown"
  ) {
    // The stored output and the kept text are both bound to the receipt's stream digests.
    const output = taskWorldCalibrationOutputFromEvidence(evidence)
    if (
      snapshot.mountCheck?.schema !== "goppi.task_world_calibration_mount_checked.v1" ||
      snapshot.calibrationInputCheck?.status !== "matches_request" ||
      snapshot.receipt?.termination_reason !== "completed" ||
      snapshot.receipt.exit_code !== 0 ||
      snapshot.cleanup !== "removed" ||
      record.stdout_text === null ||
      record.stderr_text === null ||
      output === null ||
      output === "unreadable"
    )
      throw new TypeError(`${errorPrefix}_DOCKER_BINDING_INVALID`)
    const parsed = parseTaskWorldCalibrationOutput(
      record.stdout_text,
      snapshot.reservation.request.workspace.inventory_digest,
      snapshot.reservation.request.test.sha256,
    )
    if (parsed.verdict !== record.verdict)
      throw new TypeError(`${errorPrefix}_VERDICT_BINDING_INVALID`)
  }
}

/** Kept text matches a stream when its bytes are those the receipt names; text not well formed has none. */
function keptTextMatches(
  text: string,
  stream: "stdout" | "stderr",
  digest: string | null | undefined,
): boolean {
  return typeof digest === "string" && CapturedStream.ofExactText(text)?.digest(stream) === digest
}

function verifyResultBinding(
  intent: TaskWorldCalibrationIntent,
  controls: readonly TaskWorldCalibrationControlRecord[],
  result: TaskWorldCalibrationResult,
): void {
  const ordered = intent.controls.map((control) =>
    controls.find((record) => record.control_id === control.control_id),
  )
  if (
    ordered.some((record) => record === undefined) ||
    result.task_id !== intent.task_id ||
    result.test_id !== intent.test_id ||
    result.intent_digest !== intent.content_digest ||
    canonicalJson(result.control_record_digests) !==
      canonicalJson(ordered.map((record) => record?.content_digest))
  )
    throw new TypeError("TASK_WORLD_CALIBRATION_RESULT_BINDING_INVALID")
  const expectedStatus = ordered.some((record) => record?.verdict === "unknown")
    ? "unknown"
    : intent.controls.every(
          (control, index) => ordered[index]?.verdict === control.expected_verdict,
        )
      ? "controls_match_local_unverified"
      : "controls_failed"
  const expectedAlternative =
    intent.alternative.kind === "not_available"
      ? "not_available_declared"
      : ordered[3]?.verdict === "accept"
        ? "observed_accept"
        : "observed_other"
  if (result.status !== expectedStatus || result.alternative_status !== expectedAlternative)
    throw new TypeError("TASK_WORLD_CALIBRATION_RESULT_BINDING_INVALID")
}

function verifyResultBindingV2(
  intent: TaskWorldCalibrationIntentV2,
  controls: readonly TaskWorldCalibrationControlRecordV2[],
  result: TaskWorldCalibrationResultV2,
): void {
  const ordered = intent.controls.map((control) =>
    controls.find((record) => record.control_id === control.control_id),
  )
  if (
    ordered.some((record) => record === undefined) ||
    result.task_id !== intent.task_id ||
    result.test_id !== intent.test_id ||
    result.intent_digest !== intent.content_digest ||
    canonicalJson(result.control_record_digests) !==
      canonicalJson(ordered.map((record) => record?.content_digest))
  )
    throw new TypeError("TASK_WORLD_CALIBRATION_RESULT_BINDING_INVALID")
  const expected = taskWorldCalibrationOutcomeV2(
    intent,
    ordered.filter((record) => record !== undefined),
  )
  if (
    result.status !== expected.status ||
    result.alternative_status !== expected.alternative_status ||
    result.exercise_emits_verdict_protocol !== expected.exercise_emits_verdict_protocol
  )
    throw new TypeError("TASK_WORLD_CALIBRATION_RESULT_BINDING_INVALID")
}

type AttemptReader = Awaited<ReturnType<typeof openDockerAttemptReader>>
type StoredAcceptance = Awaited<ReturnType<TaskWorldAcceptanceStore["inspect"]>>
type CalibrationVerificationSession = Readonly<{
  journals: Map<string, DockerEvidenceRead<DockerAttemptSnapshot>>
  inspectEvidence(attemptId: string): Promise<DockerEvidenceRead<DockerAttemptSnapshot>>
}>
type StoredInputs = Omit<TaskWorldCalibrationStored, "result">

async function openCalibrationVerificationSession(
  root: string,
): Promise<CalibrationVerificationSession> {
  let readerPromise: Promise<AttemptReader> | undefined
  const journals = new Map<string, DockerEvidenceRead<DockerAttemptSnapshot>>()
  return Object.freeze({
    journals,
    inspectEvidence: async (attemptId) => {
      const known = journals.get(attemptId)
      if (known !== undefined) return known
      if (readerPromise === undefined) readerPromise = openDockerAttemptReader(root)
      const activeReader = await readerPromise
      const evidence = await activeReader.inspectEvidence(attemptId)
      journals.set(attemptId, evidence)
      return evidence
    },
  })
}

/** Adds a stored result of the inputs' version, verified against them. */
function withResult(stored: StoredInputs, resultValue: unknown | null): TaskWorldCalibrationStored {
  if (stored.intent === null) {
    if (resultValue !== null) throw new TypeError("TASK_WORLD_CALIBRATION_ORPHAN_RECORD")
    return { intent: null, controls: [], result: null }
  }
  if (stored.intent.schema === "goppi.task_world_calibration_intent.v2") {
    if (stored.repairRequired !== undefined && resultValue !== null)
      throw new TypeError("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
    const controls = stored.controls as readonly TaskWorldCalibrationControlRecordV2[]
    const result = resultValue === null ? null : verifyTaskWorldCalibrationResultV2(resultValue)
    if (result !== null) verifyResultBindingV2(stored.intent, controls, result)
    return { ...stored, intent: stored.intent, controls, result }
  }
  const controls = stored.controls as readonly TaskWorldCalibrationControlRecord[]
  const result = resultValue === null ? null : verifyTaskWorldCalibrationResult(resultValue)
  if (result !== null) verifyResultBinding(stored.intent, controls, result)
  return { intent: stored.intent, controls, result }
}

/** The intent names the test's sealed candidate, its seal, task and image. */
function intentBindsCandidate(
  intent: TaskWorldCalibrationIntent | TaskWorldCalibrationIntentV2,
  candidate: TaskWorldAcceptanceCandidate,
  sealDigest: string | undefined,
): boolean {
  return (
    candidate.content_digest === intent.candidate_digest &&
    sealDigest === intent.seal_digest &&
    candidate.task_intent_digest === intent.task_intent_digest &&
    candidate.task_created_digest === intent.task_created_digest &&
    candidate.image_repo_digest === intent.image_repo_digest
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function readOptionalJson(
  root: string,
  path: string,
  maxBytes: number,
): Promise<unknown | null> {
  const text = await readOptionalText(root, path, maxBytes)
  return text === null ? null : parseCanonicalJson(text)
}

async function readOptionalText(
  root: string,
  path: string,
  maxBytes: number,
): Promise<string | null> {
  try {
    return await readProjectFile(root, path, { maxBytes })
  } catch (cause) {
    if (isMissing(cause)) return null
    throw cause
  }
}

function parseCanonicalJson(text: string): unknown {
  const value = JSON.parse(text) as unknown
  if (text !== `${canonicalJson(value)}\n`)
    throw new TypeError("TASK_WORLD_CALIBRATION_NOT_CANONICAL")
  return value
}
