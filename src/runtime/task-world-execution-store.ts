import { join } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { TaskWorldAcceptanceStored } from "../contracts/task-world-acceptance.js"
import {
  isTaskWorldPatchRefusal,
  type TaskWorldEvaluationNotRun,
  type TaskWorldExternalPatchSeal,
  type TaskWorldPatchSealOutcome,
  taskWorldAttemptRawSha256,
  taskWorldPatchTooLarge,
  verifyTaskWorldEvaluationNotRun,
  verifyTaskWorldExternalPatchSeal,
  verifyTaskWorldPatchSealOutcome,
} from "../contracts/task-world-attempt-evaluation.js"
import {
  checkTaskWorldExecutionGrant,
  sealTaskWorldExecutionClaim,
  type TaskWorldExecutionClaim,
  type TaskWorldExecutionGrant,
  type TaskWorldExecutionGrantRefusal,
  type TaskWorldExecutionPolicy,
  taskWorldExecutionGrantMatchesPolicy,
  taskWorldExecutionInstructionDigest,
  verifyTaskWorldExecutionClaim,
  verifyTaskWorldExecutionGrant,
  verifyTaskWorldExecutionPolicy,
} from "../contracts/task-world-execution.js"
import {
  checkTaskWorldExecutionGrantV2,
  sealTaskWorldExecutionClaimV2,
  type TaskWorldExecutionClaimV2,
  type TaskWorldExecutionGrantV2,
  type TaskWorldExecutionGrantV2Refusal,
  type TaskWorldExecutionPolicyV4,
  type TaskWorldLiveExecutionPolicy,
  taskWorldExecutionGrantV2MatchesPolicy,
  verifyTaskWorldExecutionClaimV2,
  verifyTaskWorldExecutionGrantV2,
  verifyTaskWorldExecutionPolicyV4,
  verifyTaskWorldLiveExecutionPolicy,
} from "../contracts/task-world-execution-v2.js"
import {
  type TaskWorldExternalSubmission,
  verifyTaskWorldExternalSubmission,
} from "../contracts/task-world-external-submission.js"
import {
  TASK_WORLD_HOST_AUTHORIZATION_MAX_BYTES,
  type TaskWorldHostAuthorizationReceipt,
  type TaskWorldHostBinding,
} from "../contracts/task-world-host-authorization.js"
import { isHeldTaskWorldPath, isSupportedTaskWorldPath } from "../contracts/task-world-path.js"
import {
  createTaskWorldTaskFileManifest,
  TaskWorldTaskIdSchema,
} from "../contracts/task-world-task.js"
import {
  ensureIgnoreFile,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../project/artifacts.js"
import { writeImmutableProjectJson } from "../project/immutable-artifacts.js"
import {
  atomicReplaceCanonicalJson,
  canonicalProjectRoot,
  isMissing,
  type PrivateEntryIdentity,
} from "../project/private-filesystem.js"
import { taskWorldPiLiveRequestBindsPolicy } from "./docker-pi-live-contracts.js"
import {
  type DockerPiLiveSnapshot,
  taskWorldPiLiveAttemptOutcome,
  taskWorldPiLiveProgramEvidence,
} from "./docker-pi-live-journal.js"
import {
  consumeIssuedPatchSealEvidence,
  type DockerAttemptSnapshot,
  type DockerEvidenceRead,
  openDockerAttemptReader,
  type TaskWorldPiAttemptObservation,
} from "./docker-store.js"
import { openTaskWorldAcceptanceStore } from "./task-world-acceptance-store.js"
import {
  openTaskWorldCalibrationStore,
  type TaskWorldCalibrationStored,
} from "./task-world-calibration-store.js"
import {
  taskWorldPiGatewaySource,
  taskWorldPiGatewaySourceDigest,
} from "./task-world-pi-gateway-source.js"
import {
  type TaskWorldPiLiveAttemptObservation,
  verifyTaskWorldPiLiveAttemptObservation,
} from "./task-world-pi-live-observation.js"
import { openTaskWorldTaskStore, type TaskWorldStoredTask } from "./task-world-task-store.js"

const POLICY_MAX_BYTES = 4 * 1024 * 1024
const GRANT_MAX_BYTES = 8 * 1024
const CLAIM_MAX_BYTES = 4 * 1024
// A live grant is a v1 grant plus a host binding and its MAC; a host record holds both and more.
/** The largest live grant this store, and the operator's grant file, may hold. */
export const TASK_WORLD_EXECUTION_GRANT_V2_MAX_BYTES =
  GRANT_MAX_BYTES + TASK_WORLD_HOST_AUTHORIZATION_MAX_BYTES
// 16 MiB of after bytes in base64 plus at most 5,100 change entries.
const PATCH_SEAL_MAX_BYTES = 32 * 1024 * 1024
// A collected workspace holds at most 10,000 entries; each change is a few hundred bytes.
const LIVE_OBSERVATION_MAX_BYTES = 16 * 1024 * 1024
const EVALUATION_NOT_RUN_MAX_BYTES = 4 * 1024
// The error a store-level grant refusal throws, for v1 and live claims alike.
const GRANT_REFUSAL_ERRORS: Readonly<
  Record<Exclude<TaskWorldExecutionGrantV2Refusal, "grant_already_claimed">, string>
> = {
  grant_invalid: "TASK_WORLD_EXECUTION_GRANT_INVALID",
  grant_conflict: "TASK_WORLD_EXECUTION_GRANT_CONFLICT",
  grant_not_yet_valid: "TASK_WORLD_EXECUTION_GRANT_NOT_YET_VALID",
  grant_expired: "TASK_WORLD_EXECUTION_GRANT_EXPIRED",
  candidate_identity_unsupported: "TASK_WORLD_EXECUTION_CANDIDATE_IDENTITY_UNSUPPORTED",
  host_binding_mismatch: "TASK_WORLD_EXECUTION_HOST_BINDING_MISMATCH",
  policy_model_retired: "TASK_WORLD_EXECUTION_POLICY_MODEL_RETIRED",
}
const POLICY_CONFLICT_ERROR = "TASK_WORLD_EXECUTION_POLICY_CONFLICT"

export type TaskWorldExternalSubmissionStored = Readonly<{
  submission: TaskWorldExternalSubmission | null
  seal: TaskWorldExternalPatchSeal | null
}>

export type TaskWorldExecutionStored = Readonly<{
  policy: TaskWorldExecutionPolicy | null
  grant: TaskWorldExecutionGrant | null
  claim: TaskWorldExecutionClaim | null
}>

export type TaskWorldExecutionStoredV2 = Readonly<{
  policy: TaskWorldLiveExecutionPolicy | null
  grant: TaskWorldExecutionGrantV2 | null
  claim: TaskWorldExecutionClaimV2 | null
}>

/** Exact task, acceptance and Docker evidence consumed by one seal read operation. */
export type VerifiedPatchSealRead = Readonly<{
  outcome: TaskWorldPatchSealOutcome
  records: TaskWorldExecutionStored | TaskWorldExecutionStoredV2
  binding: TaskWorldPolicyBindingRead
  docker: DockerEvidenceRead<DockerAttemptSnapshot> | DockerEvidenceRead<DockerPiLiveSnapshot>
  observation: TaskWorldPiAttemptObservation | TaskWorldPiLiveAttemptObservation | null
  namespace_identity: TaskWorldPolicyBindingRead["namespace_identity"]
  snapshot_digest: string
}>

/** Opaque task-world store-issued read of the v6 observation bound to one Docker snapshot. */
export type TaskWorldLiveObservationReadSession = Readonly<{
  observation: TaskWorldPiLiveAttemptObservation | null
}>

/** @internal Docker evidence and live observation pinned by the enclosing task-world operation. */
export type TaskWorldPatchSealReadSession = Readonly<{
  docker: DockerEvidenceRead<DockerAttemptSnapshot> | DockerEvidenceRead<DockerPiLiveSnapshot>
  liveObservationSession?: TaskWorldLiveObservationReadSession
}>

type PresentDockerPiLiveEvidence = Extract<
  DockerEvidenceRead<DockerPiLiveSnapshot>,
  { kind: "present" }
>

function isPresentDockerPiLiveEvidence(
  evidence: DockerEvidenceRead<DockerAttemptSnapshot> | DockerEvidenceRead<DockerPiLiveSnapshot>,
): evidence is PresentDockerPiLiveEvidence {
  return (
    evidence.kind === "present" &&
    evidence.value.reservation.schema === "goppi.docker_attempt_reservation.v6"
  )
}

type TaskWorldPolicyBindingRead = Readonly<{
  task: TaskWorldStoredTask
  acceptance: TaskWorldAcceptanceStored
  calibration: TaskWorldCalibrationStored
  namespace_identity: Readonly<{
    task: Readonly<{ dev: string; ino: string }> | null
    test: Readonly<{ dev: string; ino: string }> | null
  }>
}>

type TaskWorldExecutionPolicyBinding = Pick<
  TaskWorldExecutionPolicy,
  | "task_id"
  | "test_id"
  | "task_intent_digest"
  | "task_created_digest"
  | "file_review_digest"
  | "selected_file_manifest_digest"
  | "workspace_content_digest"
  | "workspace_binding_digest"
  | "instruction_digest"
  | "allowed_write_paths"
  | "allowed_new_paths"
  | "acceptance_candidate_digest"
  | "acceptance_seal_digest"
  | "calibration_result_digest"
>

/** What a live claim rechecks before writing: the decision's observed host facts and its time. */
export type TaskWorldExecutionClaimV2Input = Readonly<{
  grant: TaskWorldExecutionGrantV2
  /** The receipt of the host authorization this caller acquired for the grant. */
  hostAuthorization: TaskWorldHostAuthorizationReceipt
  observed: TaskWorldHostBinding
  verifyHostBindingMac: (message: string, mac: string) => boolean
  /** The instant the caller decided at, so the recheck cannot expire a grant already consumed. */
  nowMs: number
}>

export type TaskWorldExecutionStore = Readonly<{
  /** Records plus their binding to the current task, acceptance and this build's templates. */
  inspect(): Promise<TaskWorldExecutionStored>
  /**
   * The same records checked only against their own digests and each other. It does not depend on
   * this build's templates, so evidence written by another build stays readable.
   */
  inspectRecords(): Promise<TaskWorldExecutionStored>
  /** The policy record alone (digest and task), enough to name the attempt it reserved. */
  readPolicyRecord(): Promise<TaskWorldExecutionPolicy | null>
  /** Refuses beside a live policy: a task reserves at most one attempt. */
  publishPolicy(policy: TaskWorldExecutionPolicy): Promise<"created" | "existing">
  claimGrant(grant: TaskWorldExecutionGrant): Promise<"claimed" | "already_claimed">
  /**
   * The live policy, grant and claim, each at its own path beside the v1 records, plus the policy's
   * binding to the current task and acceptance. Its gateway and relay source digests are not yet
   * checked against this build: their sources are not part of it.
   */
  inspectV2(): Promise<TaskWorldExecutionStoredV2>
  /**
   * Refuses beside a v1 policy, as `publishPolicy` refuses beside this one. Only a v4 policy is
   * published; stored v2 and v3 records are read where an earlier build sealed them.
   */
  publishLivePolicy(policy: TaskWorldExecutionPolicyV4): Promise<"created" | "existing">
  /** Writes the live grant, then its claim citing the host receipt, after the same decision. */
  claimGrantV2(input: TaskWorldExecutionClaimV2Input): Promise<"claimed" | "already_claimed">
  /**
   * The live attempt's observation of its collected workspace, verified against the live policy and
   * claim and the v6 journal they bind; null when none is stored.
   */
  readLiveObservation(
    knownSnapshot?: DockerPiLiveSnapshot,
  ): Promise<TaskWorldPiLiveAttemptObservation | null>
  /** Reads and pins the live observation bytes against this exact v6 Docker snapshot. */
  readLiveObservationSession(
    snapshot: DockerPiLiveSnapshot,
  ): Promise<TaskWorldLiveObservationReadSession>
  /** Publishes the live observation once; the same observation again is `existing`. */
  publishLiveObservation(
    observation: TaskWorldPiLiveAttemptObservation,
  ): Promise<"created" | "existing">
  /**
   * The policy attempt's one outcome and the exact task/Docker evidence snapshot used to verify it.
   * The frozen result is historical evidence for this call; a later current-state decision starts
   * a fresh read instead of reusing caller-supplied records.
   * @internal `session` is passed only from the fresh evidence read in the enclosing operation.
   */
  readPatchSeal(session?: TaskWorldPatchSealReadSession): Promise<VerifiedPatchSealRead | null>
  /**
   * Publishes the one outcome at one path, so a seal and a refusal never coexist: the same outcome
   * again is `existing`, any other an `IMMUTABLE_CONFLICT`.
   */
  publishPatchSeal(outcome: TaskWorldPatchSealOutcome): Promise<"created" | "existing">
  publishPatchSealVerified(
    outcome: TaskWorldPatchSealOutcome,
  ): Promise<Readonly<{ state: "created" | "existing"; read: VerifiedPatchSealRead }>>
  /**
   * The last evaluation call the executor refused before it reserved a generation of the sealed
   * patch, or null. It is verified alone; a reader judges whether it still applies.
   */
  readEvaluationNotRun(): Promise<TaskWorldEvaluationNotRun | null>
  /**
   * Replaces that record with this call's refusal, beside the stored seal it names. It is the one
   * record here that a later call replaces, since it holds no verdict.
   */
  recordEvaluationNotRun(record: TaskWorldEvaluationNotRun): Promise<void>
  /**
   * The external local patch submission and its sealed patch, checked against the task and
   * calibrated acceptance test; null fields when none is stored.
   */
  inspectExternalSubmission(): Promise<TaskWorldExternalSubmissionStored>
  /** A verified seal prefix may be completed only by the same submission bytes. */
  inspectExternalSubmissionForRetry(): Promise<TaskWorldExternalSubmissionStored>
  /**
   * Publishes an immutable external submission and its sealed patch; refuses beside any Pi
   * execution policy so a task holds at most one attempt or submission.
   */
  publishExternalSubmission(
    submission: TaskWorldExternalSubmission,
    seal: TaskWorldExternalPatchSeal,
  ): Promise<"created" | "existing">
}>

/** Task-owned policy and one-use claim; DockerAttemptStore remains the process lifecycle owner. */
export async function openTaskWorldExecutionStore(
  projectRoot: string,
  taskIdInput: string,
): Promise<TaskWorldExecutionStore> {
  const root = await canonicalProjectRoot(projectRoot)
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const base = `.goppi/task-world-tasks/${taskId}`
  const policyPath = `${base}/30-execution-policy.json`
  const grantPath = `${base}/35-execution-grant.json`
  const claimPath = `${base}/40-execution-claim.json`
  const sealPath = `${base}/50-patch-seal.json`
  const livePolicyPath = `${base}/31-live-execution-policy.json`
  const externalSubmissionPath = `${base}/32-external-submission.json`
  const grantV2Path = `${base}/36-live-execution-grant.json`
  const claimV2Path = `${base}/41-live-execution-claim.json`
  const liveObservationPath = `${base}/45-live-attempt-observation.json`
  const livePatchSealPath = `${base}/51-live-patch-seal.json`
  const evaluationNotRunPath = `${base}/52-evaluation-not-run.json`
  const externalPatchSealPath = `${base}/53-external-patch-seal.json`
  const namespaceIdentity = async (): Promise<PrivateEntryIdentity | undefined> =>
    (await resolveOptionalProjectDirectoryWithIdentity(root, base))?.identity
  const liveObservationSessionStore = Object.freeze({})
  const issuedLiveObservationSessions = new WeakMap<
    object,
    Readonly<{
      store: object
      snapshot: DockerPiLiveSnapshot
      observation: TaskWorldPiLiveAttemptObservation | null
      namespaceIdentity: PrivateEntryIdentity | undefined
    }>
  >()
  const consumedLiveObservationSessions = new WeakSet<object>()
  const sameIdentity = (
    left: PrivateEntryIdentity | undefined,
    right: PrivateEntryIdentity | undefined,
  ): boolean => left?.dev === right?.dev && left?.ino === right?.ino

  const readPolicyRecord = async (): Promise<TaskWorldExecutionPolicy | null> => {
    const policyValue = await readOptionalJson(root, policyPath, POLICY_MAX_BYTES)
    if (policyValue === null) return null
    const policy = verifyTaskWorldExecutionPolicy(policyValue)
    if (policy.task_id !== taskId) throw new TypeError("TASK_WORLD_EXECUTION_TASK_MISMATCH")
    return policy
  }

  /** `bindToTask` checks the policy against the task and this build before its grant and claim. */
  const readStored = async (
    bindToTask: boolean,
    onBinding?: (binding: TaskWorldPolicyBindingRead) => void,
  ): Promise<TaskWorldExecutionStored> => {
    const policy = await readPolicyRecord()
    const grantValue = await readOptionalJson(root, grantPath, GRANT_MAX_BYTES)
    const claimValue = await readOptionalJson(root, claimPath, CLAIM_MAX_BYTES)
    if (policy === null) {
      if (grantValue !== null || claimValue !== null)
        throw new TypeError("TASK_WORLD_EXECUTION_ORPHAN_CLAIM")
      // A sealing outcome is never written before its policy; one left alone is unverifiable.
      if ((await readOptionalJson(root, sealPath, PATCH_SEAL_MAX_BYTES)) !== null)
        throw new TypeError("TASK_WORLD_EXECUTION_ORPHAN_SEAL")
      return { policy: null, grant: null, claim: null }
    }
    // The binding verifies the test's calibration; the orphan check below reads against it.
    if (bindToTask) {
      const binding = await verifyPolicyBinding(root, policy)
      onBinding?.(binding)
    }
    const grant = grantValue === null ? null : verifyTaskWorldExecutionGrant(grantValue)
    if (grant !== null && !taskWorldExecutionGrantMatchesPolicy(policy, grant))
      throw new TypeError("TASK_WORLD_EXECUTION_GRANT_INVALID")
    const claim = claimValue === null ? null : verifyTaskWorldExecutionClaim(claimValue)
    if (claim !== null && !claimBindsGrant(claim, grant, policy))
      throw new TypeError("TASK_WORLD_EXECUTION_CLAIM_BINDING_INVALID")
    // A sealing outcome and its acceptance record follow the claimed attempt. Either one stored
    // before the claim is unverifiable, and no attempt may start beside it.
    if (
      claim === null &&
      ((await readOptionalJson(root, sealPath, PATCH_SEAL_MAX_BYTES)) !== null ||
        (await (
          await openTaskWorldCalibrationStore(root, policy.task_id, policy.test_id)
        )
          .readAttemptAcceptance()
          .then(
            (read) => read !== null,
            () => true,
          )))
    )
      throw new TypeError("TASK_WORLD_EXECUTION_ORPHAN_EVALUATION")
    return { policy, grant, claim }
  }

  const readStoredV2 = async (
    onBinding?: (binding: TaskWorldPolicyBindingRead) => void,
  ): Promise<TaskWorldExecutionStoredV2> => {
    const policyValue = await readOptionalJson(root, livePolicyPath, POLICY_MAX_BYTES)
    const grantValue = await readOptionalJson(
      root,
      grantV2Path,
      TASK_WORLD_EXECUTION_GRANT_V2_MAX_BYTES,
    )
    const claimValue = await readOptionalJson(root, claimV2Path, CLAIM_MAX_BYTES)
    if (policyValue === null) {
      if (grantValue !== null || claimValue !== null)
        throw new TypeError("TASK_WORLD_EXECUTION_ORPHAN_CLAIM")
      return { policy: null, grant: null, claim: null }
    }
    const policy = verifyTaskWorldLiveExecutionPolicy(policyValue)
    if (policy.task_id !== taskId) throw new TypeError("TASK_WORLD_EXECUTION_TASK_MISMATCH")
    const binding = await taskPolicyBinding(root, policy)
    if (!binding.bound) throw new TypeError("TASK_WORLD_EXECUTION_POLICY_BINDING_INVALID")
    onBinding?.(binding)
    const grant = grantValue === null ? null : verifyTaskWorldExecutionGrantV2(grantValue)
    if (grant !== null && !taskWorldExecutionGrantV2MatchesPolicy(policy, grant))
      throw new TypeError("TASK_WORLD_EXECUTION_GRANT_INVALID")
    const claim = claimValue === null ? null : verifyTaskWorldExecutionClaimV2(claimValue)
    if (claim !== null && !claimBindsGrant(claim, grant, policy))
      throw new TypeError("TASK_WORLD_EXECUTION_CLAIM_BINDING_INVALID")
    return { policy, grant, claim }
  }

  /**
   * A task reserves at most one attempt, so a fixture (v1) and a live (v2, v3 or v4) policy never stand
   * together: each publication refuses while the other version's policy exists. Two concurrent
   * publications of different versions can both pass this check before either writes. That race
   * can add at most one fixture attempt, which contacts no provider and spends nothing; the live
   * attempt's single dispatch stays bound by its host authorization, not by this check.
   */
  const readExternalSubmission = async (
    allowSealPrefix = false,
  ): Promise<TaskWorldExternalSubmissionStored> => {
    const submissionValue = await readOptionalJson(root, externalSubmissionPath, POLICY_MAX_BYTES)
    const sealValue = await readOptionalJson(root, externalPatchSealPath, PATCH_SEAL_MAX_BYTES)
    if (submissionValue === null) {
      if (sealValue !== null) {
        if (!allowSealPrefix) throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_ORPHAN_SEAL")
        const seal = verifyTaskWorldExternalPatchSeal(sealValue)
        if (seal.task_id !== taskId)
          throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_BINDING_INVALID")
        return { submission: null, seal: deepFreeze(seal) }
      }
      return { submission: null, seal: null }
    }
    if (sealValue === null) throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_SEAL_MISSING")
    const submission = verifyTaskWorldExternalSubmission(submissionValue)
    const seal = verifyTaskWorldExternalPatchSeal(sealValue)
    if (
      submission.task_id !== taskId ||
      seal.task_id !== taskId ||
      seal.attempt_id !== submission.attempt_id ||
      seal.submission_digest !== submission.content_digest ||
      seal.base_inventory_digest !== submission.base_inventory_digest ||
      seal.producer_label !== submission.producer_label ||
      canonicalJson(seal.changes.map((change) => change.path)) !==
        canonicalJson(submission.changed_paths)
    )
      throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_BINDING_INVALID")
    const binding = await taskPolicyBinding(root, submission)
    if (!binding.bound) throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_BINDING_INVALID")
    return Object.freeze({ submission: deepFreeze(submission), seal: deepFreeze(seal) })
  }

  const refuseOtherPolicyVersion = async (...otherPaths: readonly string[]): Promise<void> => {
    for (const otherPath of otherPaths) {
      if ((await readOptionalJson(root, otherPath, POLICY_MAX_BYTES)) !== null)
        throw new TypeError(POLICY_CONFLICT_ERROR)
    }
  }

  /** The live claim's v6 journal, or a refusal: an observation follows only a claimed journal. */
  const liveSnapshot = async () => {
    const { policy, claim } = await readStoredV2()
    const snapshot =
      policy === null
        ? null
        : await (await openDockerAttemptReader(root)).inspectTaskWorldPiLive(policy.attempt_id)
    if (
      policy === null ||
      claim === null ||
      snapshot === null ||
      !taskWorldPiLiveRequestBindsPolicy(snapshot.reservation.request, policy) ||
      snapshot.reservation.request.claim_digest !== claim.content_digest
    )
      throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
    return snapshot
  }
  const readLiveObservation = async (
    knownSnapshot?: DockerPiLiveSnapshot,
  ): Promise<TaskWorldPiLiveAttemptObservation | null> => {
    const value = await readOptionalJson(root, liveObservationPath, LIVE_OBSERVATION_MAX_BYTES)
    if (value === null) return null
    return verifyTaskWorldPiLiveAttemptObservation(value, knownSnapshot ?? (await liveSnapshot()))
  }
  const readLiveObservationSession = async (
    snapshot: DockerPiLiveSnapshot,
  ): Promise<TaskWorldLiveObservationReadSession> => {
    const identityBefore = await namespaceIdentity()
    const observation = await readLiveObservation(snapshot)
    await assertNamespaceIdentity(identityBefore)
    const session = Object.freeze({ observation })
    issuedLiveObservationSessions.set(session, {
      store: liveObservationSessionStore,
      snapshot,
      observation,
      namespaceIdentity: identityBefore,
    })
    return session
  }

  const readAndCheckNamespace = async (
    bindToTask: boolean,
    onBinding?: (binding: TaskWorldPolicyBindingRead) => void,
  ): Promise<TaskWorldExecutionStored> => {
    const identityBefore = await namespaceIdentity()
    const stored = await readStored(bindToTask, onBinding)
    if (!sameIdentity(identityBefore, await namespaceIdentity()))
      throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_INVALID")
    return deepFreeze(stored)
  }
  const inspect = (): Promise<TaskWorldExecutionStored> => readAndCheckNamespace(true)
  const inspectRecords = (): Promise<TaskWorldExecutionStored> => readAndCheckNamespace(false)
  const inspectWithBinding = async (): Promise<
    Readonly<{ records: TaskWorldExecutionStored; binding: TaskWorldPolicyBindingRead }>
  > => {
    let binding: TaskWorldPolicyBindingRead | undefined
    const records = await readAndCheckNamespace(true, (read) => {
      binding = read
    })
    if (binding === undefined) throw new TypeError("TASK_WORLD_EXECUTION_POLICY_BINDING_INVALID")
    return Object.freeze({ records, binding })
  }

  const assertNamespaceIdentity = async (
    expected: PrivateEntryIdentity | undefined,
  ): Promise<void> => {
    if (!sameIdentity(expected, await namespaceIdentity()))
      throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_INVALID")
  }
  const consumeLiveObservationSession = async (
    session: TaskWorldLiveObservationReadSession,
    snapshot: DockerPiLiveSnapshot,
    taskNamespace: PrivateEntryIdentity | undefined,
  ): Promise<TaskWorldPiLiveAttemptObservation | null> => {
    const origin = issuedLiveObservationSessions.get(session)
    if (
      origin === undefined ||
      origin.store !== liveObservationSessionStore ||
      origin.snapshot !== snapshot ||
      origin.observation !== session.observation ||
      !sameIdentity(origin.namespaceIdentity, taskNamespace) ||
      consumedLiveObservationSessions.has(session)
    )
      throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
    consumedLiveObservationSessions.add(session)
    await assertNamespaceIdentity(taskNamespace)
    return origin.observation
  }
  const readLivePatchSeal = async (
    session?: TaskWorldPatchSealReadSession,
    sessionObservation?: TaskWorldPiLiveAttemptObservation | null,
    taskNamespace?: PrivateEntryIdentity,
  ): Promise<VerifiedPatchSealRead | null> => {
    const value = await readOptionalJson(root, livePatchSealPath, PATCH_SEAL_MAX_BYTES)
    if (value === null) return null
    let binding: TaskWorldPolicyBindingRead | undefined
    const records = await readStoredV2((read) => {
      binding = read
    })
    if (records.policy === null || records.claim === null)
      throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
    if (binding === undefined) throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
    const reader = session === undefined ? await openDockerAttemptReader(root) : undefined
    const dockerEvidence =
      session?.docker ?? (await reader?.inspectPiLiveEvidence(records.policy.attempt_id))
    if (dockerEvidence === undefined)
      throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
    if (
      !isPresentDockerPiLiveEvidence(dockerEvidence) ||
      dockerEvidence.attempt_id !== records.policy.attempt_id
    )
      throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
    if (session === undefined)
      await consumeIssuedPatchSealEvidence(root, records.policy.attempt_id, dockerEvidence)
    const docker = dockerEvidence
    if (
      !taskWorldPiLiveRequestBindsPolicy(docker.value.reservation.request, records.policy) ||
      docker.value.reservation.request.claim_digest !== records.claim.content_digest
    )
      throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
    const observation =
      session === undefined
        ? await consumeLiveObservationSession(
            await readLiveObservationSession(docker.value),
            docker.value,
            taskNamespace,
          )
        : sessionObservation
    if (observation === undefined)
      throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
    const outcome = verifyLivePatchSealBinding(
      records,
      docker.value,
      observation,
      verifyTaskWorldPatchSealOutcome(value),
    )
    return makeVerifiedPatchSealRead(
      outcome,
      records,
      binding,
      docker,
      observation,
      await namespaceIdentity(),
      livePatchSealPath,
    )
  }
  const readPatchSeal = async (
    session?: TaskWorldPatchSealReadSession,
  ): Promise<VerifiedPatchSealRead | null> => {
    const identityBefore = await namespaceIdentity()
    let sessionObservation: TaskWorldPiLiveAttemptObservation | null | undefined
    if (session !== undefined) {
      await consumeIssuedPatchSealEvidence(root, session.docker.attempt_id, session.docker)
      if (isPresentDockerPiLiveEvidence(session.docker)) {
        if (session.liveObservationSession === undefined)
          throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
        sessionObservation = await consumeLiveObservationSession(
          session.liveObservationSession,
          session.docker.value,
          identityBefore,
        )
      } else if (session.liveObservationSession !== undefined) {
        throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
      }
    }
    const value = await readOptionalJson(root, sealPath, PATCH_SEAL_MAX_BYTES)
    // A task reserves its attempt under one policy version, so at most one of the two is stored.
    if (value === null) {
      const live = await readLivePatchSeal(session, sessionObservation, identityBefore)
      await assertNamespaceIdentity(identityBefore)
      return live
    }
    const { records: stored, binding } = await inspectWithBinding()
    const policy = stored.policy
    if (policy === null) throw new TypeError("TASK_WORLD_EXECUTION_POLICY_MISSING")
    const reader = session === undefined ? await openDockerAttemptReader(root) : undefined
    const dockerEvidence = session?.docker ?? (await reader?.inspectEvidence(policy.attempt_id))
    if (dockerEvidence === undefined) throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_INVALID")
    if (
      dockerEvidence.kind !== "present" ||
      dockerEvidence.attempt_id !== policy.attempt_id ||
      dockerEvidence.value.reservation.schema !== "goppi.docker_attempt_reservation.v5"
    )
      throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_INVALID")
    if (session === undefined)
      await consumeIssuedPatchSealEvidence(root, policy.attempt_id, dockerEvidence)
    const docker = dockerEvidence as DockerEvidenceRead<DockerAttemptSnapshot>
    const observationRead = docker.artifacts.task_world_pi_observation
    const observation = observationRead.state === "present" ? observationRead.value : null
    if (observationRead.state === "invalid" || observationRead.state === "unreadable")
      throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_INVALID")
    const outcomeValue = verifyTaskWorldPatchSealOutcome(value)
    const outcome = await verifyPatchSealBinding(stored, outcomeValue, docker, observation)
    await assertNamespaceIdentity(identityBefore)
    return makeVerifiedPatchSealRead(
      outcome,
      stored,
      binding,
      docker,
      observation,
      identityBefore,
      sealPath,
    )
  }

  const publishPatchSealVerified = async (
    input: TaskWorldPatchSealOutcome,
  ): Promise<Readonly<{ state: "created" | "existing"; read: VerifiedPatchSealRead }>> => {
    const identityBefore = await namespaceIdentity()
    const verified = verifyTaskWorldPatchSealOutcome(input)
    const live =
      verified.schema === "goppi.task_world_patch_seal.v2" ||
      verified.schema === "goppi.task_world_patch_refusal.v2"
    let outcome: TaskWorldPatchSealOutcome
    let records: TaskWorldExecutionStored | TaskWorldExecutionStoredV2
    let docker: DockerEvidenceRead<DockerAttemptSnapshot> | DockerEvidenceRead<DockerPiLiveSnapshot>
    let observation: TaskWorldPiAttemptObservation | TaskWorldPiLiveAttemptObservation | null
    let binding: TaskWorldPolicyBindingRead
    if (live) {
      let liveBinding: TaskWorldPolicyBindingRead | undefined
      const stored = await readStoredV2((read) => {
        liveBinding = read
      })
      if (stored.policy === null) throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
      if (liveBinding === undefined)
        throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
      binding = liveBinding
      const reader = await openDockerAttemptReader(root)
      const evidence = await reader.inspectPiLiveEvidence(stored.policy.attempt_id)
      if (evidence.kind !== "present")
        throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
      await consumeIssuedPatchSealEvidence(root, stored.policy.attempt_id, evidence)
      records = stored
      docker = evidence
      observation = await consumeLiveObservationSession(
        await readLiveObservationSession(evidence.value),
        evidence.value,
        identityBefore,
      )
      outcome = verifyLivePatchSealBinding(stored, evidence.value, observation, verified)
    } else {
      const { records: stored, binding: storedBinding } = await inspectWithBinding()
      binding = storedBinding
      if (stored.policy === null) throw new TypeError("TASK_WORLD_EXECUTION_POLICY_MISSING")
      const reader = await openDockerAttemptReader(root)
      const evidence = await reader.inspectEvidence(stored.policy.attempt_id)
      const observationRead = evidence.artifacts.task_world_pi_observation
      const capturedObservation = observationRead.state === "present" ? observationRead.value : null
      if (
        evidence.kind !== "present" ||
        observationRead.state === "invalid" ||
        observationRead.state === "unreadable"
      )
        throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_INVALID")
      await consumeIssuedPatchSealEvidence(root, stored.policy.attempt_id, evidence)
      records = stored
      docker = evidence
      observation = capturedObservation
      outcome = await verifyPatchSealBinding(stored, verified, evidence, observation)
    }
    const state = await writeImmutableProjectJson(
      root,
      live ? livePatchSealPath : sealPath,
      outcome,
      { parent: "require_existing" },
    )
    await assertNamespaceIdentity(identityBefore)
    const read = makeVerifiedPatchSealRead(
      outcome,
      records,
      binding,
      docker,
      observation,
      identityBefore,
      live ? livePatchSealPath : sealPath,
    )
    if (read.outcome.content_digest !== outcome.content_digest)
      throw new TypeError("TASK_WORLD_PATCH_SEAL_PUBLICATION_INVALID")
    return Object.freeze({ state, read })
  }

  return Object.freeze({
    inspect,
    inspectRecords,
    readPolicyRecord,
    readPatchSeal,
    readEvaluationNotRun: async () => {
      const value = await readOptionalJson(root, evaluationNotRunPath, EVALUATION_NOT_RUN_MAX_BYTES)
      return value === null ? null : verifyTaskWorldEvaluationNotRun(value)
    },
    recordEvaluationNotRun: async (input) => {
      const record = verifyTaskWorldEvaluationNotRun(input)
      if (record.task_id !== taskId) throw new TypeError("TASK_WORLD_EXECUTION_TASK_MISMATCH")
      const piSeal = (await readPatchSeal())?.outcome ?? null
      const externalSeal = piSeal === null ? (await readExternalSubmission()).seal : null
      const seal = piSeal ?? externalSeal
      if (
        seal === null ||
        isTaskWorldPatchRefusal(seal) ||
        seal.content_digest !== record.patch_seal_digest
      )
        throw new TypeError("TASK_WORLD_EVALUATION_NOT_RUN_UNBOUND")
      await ensureIgnoreFile(root, evaluationNotRunPath)
      await atomicReplaceCanonicalJson({
        target: join(root, evaluationNotRunPath),
        value: record,
        parent: "require_existing",
      })
    },
    inspectExternalSubmission: readExternalSubmission,
    inspectExternalSubmissionForRetry: () => readExternalSubmission(true),
    publishExternalSubmission: async (submissionInput, sealInput) => {
      const submission = verifyTaskWorldExternalSubmission(submissionInput)
      const seal = verifyTaskWorldExternalPatchSeal(sealInput)
      if (
        submission.task_id !== taskId ||
        seal.task_id !== taskId ||
        seal.attempt_id !== submission.attempt_id ||
        seal.submission_digest !== submission.content_digest ||
        seal.base_inventory_digest !== submission.base_inventory_digest ||
        seal.producer_label !== submission.producer_label ||
        canonicalJson(seal.changes.map((change) => change.path)) !==
          canonicalJson(submission.changed_paths)
      )
        throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_BINDING_INVALID")
      await refuseOtherPolicyVersion(policyPath, livePolicyPath)
      if (!(await policyBindsTask(root, submission)))
        throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_BINDING_INVALID")
      if (Buffer.byteLength(`${canonicalJson(submission)}\n`, "utf8") > POLICY_MAX_BYTES)
        throw new TypeError("TASK_WORLD_EXECUTION_POLICY_TOO_LARGE")
      if (Buffer.byteLength(`${canonicalJson(seal)}\n`, "utf8") > PATCH_SEAL_MAX_BYTES)
        throw new TypeError("TASK_WORLD_PATCH_SEAL_TOO_LARGE")
      const sealState = await writeImmutableProjectJson(root, externalPatchSealPath, seal, {
        parent: "require_existing",
      })
      const submissionState = await writeImmutableProjectJson(
        root,
        externalSubmissionPath,
        submission,
        { parent: "require_existing" },
      )
      const stored = await readExternalSubmission()
      if (
        stored.submission?.content_digest !== submission.content_digest ||
        stored.seal?.content_digest !== seal.content_digest
      )
        throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_PUBLICATION_INVALID")
      return submissionState === "existing" && sealState === "existing" ? "existing" : "created"
    },
    publishPatchSeal: async (input) => (await publishPatchSealVerified(input)).state,
    publishPatchSealVerified,
    publishPolicy: async (input) => {
      const policy = verifyTaskWorldExecutionPolicy(input)
      if (policy.task_id !== taskId) throw new TypeError("TASK_WORLD_EXECUTION_TASK_MISMATCH")
      await refuseOtherPolicyVersion(livePolicyPath, externalSubmissionPath)
      await verifyPolicyBinding(root, policy)
      if (Buffer.byteLength(`${canonicalJson(policy)}\n`, "utf8") > POLICY_MAX_BYTES)
        throw new TypeError("TASK_WORLD_EXECUTION_POLICY_TOO_LARGE")
      const state = await writeImmutableProjectJson(root, policyPath, policy, {
        parent: "require_existing",
      })
      const stored = await inspect()
      if (stored.policy?.content_digest !== policy.content_digest)
        throw new TypeError("TASK_WORLD_EXECUTION_POLICY_PUBLICATION_INVALID")
      return state
    },
    claimGrant: async (input) => {
      const grant = verifyTaskWorldExecutionGrant(input)
      return publishGrantThenClaim({
        root,
        grantPath,
        claimPath,
        grant,
        inspect,
        decide: ({ policy, grant: storedGrant, claim: storedClaim }, now) =>
          checkTaskWorldExecutionGrant({
            policy,
            grant,
            storedGrant,
            storedClaim,
            nowMs: now.getTime(),
          }),
        refusalError: (refusal) => GRANT_REFUSAL_ERRORS[refusal],
        sealClaim: (policy, now) =>
          sealTaskWorldExecutionClaim({
            schema: "goppi.task_world_execution_claim.v1",
            ...claimFields(policy, grant, now),
          }),
      })
    },
    inspectV2: readStoredV2,
    readLiveObservation,
    readLiveObservationSession,
    publishLiveObservation: async (input) => {
      const observation = verifyTaskWorldPiLiveAttemptObservation(input, await liveSnapshot())
      const state = await writeImmutableProjectJson(root, liveObservationPath, observation, {
        parent: "require_existing",
      })
      if ((await readLiveObservation())?.content_digest !== observation.content_digest)
        throw new TypeError("TASK_WORLD_LIVE_OBSERVATION_PUBLICATION_INVALID")
      return state
    },
    publishLivePolicy: async (input) => {
      const policy = verifyTaskWorldExecutionPolicyV4(input)
      if (policy.task_id !== taskId) throw new TypeError("TASK_WORLD_EXECUTION_TASK_MISMATCH")
      await refuseOtherPolicyVersion(policyPath, externalSubmissionPath)
      if (!(await policyBindsTask(root, policy)))
        throw new TypeError("TASK_WORLD_EXECUTION_POLICY_BINDING_INVALID")
      if (Buffer.byteLength(`${canonicalJson(policy)}\n`, "utf8") > POLICY_MAX_BYTES)
        throw new TypeError("TASK_WORLD_EXECUTION_POLICY_TOO_LARGE")
      const state = await writeImmutableProjectJson(root, livePolicyPath, policy, {
        parent: "require_existing",
      })
      if ((await readStoredV2()).policy?.content_digest !== policy.content_digest)
        throw new TypeError("TASK_WORLD_EXECUTION_POLICY_PUBLICATION_INVALID")
      return state
    },
    claimGrantV2: async (input) => {
      const grant = verifyTaskWorldExecutionGrantV2(input.grant)
      return publishGrantThenClaim({
        root,
        grantPath: grantV2Path,
        claimPath: claimV2Path,
        grant,
        inspect: readStoredV2,
        decide: ({ policy, grant: storedGrant, claim: storedClaim }) =>
          checkTaskWorldExecutionGrantV2({
            policy,
            grant,
            observed: input.observed,
            verifyHostBindingMac: input.verifyHostBindingMac,
            storedGrant,
            storedClaim,
            nowMs: input.nowMs,
          }),
        refusalError: (refusal) => GRANT_REFUSAL_ERRORS[refusal],
        sealClaim: (policy, now) =>
          sealTaskWorldExecutionClaimV2({
            schema: "goppi.task_world_execution_claim.v2",
            ...claimFields(policy, grant, now),
            host_authorization: input.hostAuthorization,
          }),
      })
    },
  })
}

/** The claim fields v1 and v2 share, for one policy attempt's grant claimed at `now`. */
function claimFields(
  policy: Readonly<{ task_id: string; attempt_id: string; content_digest: string }>,
  grant: Readonly<{ content_digest: string }>,
  now: Date,
) {
  return {
    task_id: policy.task_id,
    attempt_id: policy.attempt_id,
    policy_digest: policy.content_digest,
    grant_digest: grant.content_digest,
    claimed_at: now.toISOString(),
    state: "consumed_before_dispatch",
    provider_contact: "unknown_until_process_receipt",
    authorization_source: "operator_declared_unverified",
    dispatch_authority: "not_granted_by_claim",
    producer_authenticity: "project_local_not_established",
  } as const
}

/**
 * Writes the grant, then the claim, each once, after the store's own decision over the stored
 * records. A concurrent writer's identical grant or claim is accepted as already there; any other
 * record at either path is a conflict.
 */
async function publishGrantThenClaim<
  P,
  G extends Readonly<{ content_digest: string }>,
  C extends Readonly<{ content_digest: string; grant_digest: string }>,
  R extends string,
>(
  input: Readonly<{
    root: string
    grantPath: string
    claimPath: string
    grant: G
    inspect: () => Promise<Readonly<{ policy: P | null; grant: G | null; claim: C | null }>>
    decide: (
      stored: Readonly<{ policy: P; grant: G | null; claim: C | null }>,
      now: Date,
    ) => R | "grant_already_claimed" | null
    refusalError: (refusal: R) => string
    sealClaim: (policy: P, now: Date) => C
  }>,
): Promise<"claimed" | "already_claimed"> {
  const { root, grant, inspect } = input
  const before = await inspect()
  const policy = before.policy
  if (policy === null) throw new TypeError("TASK_WORLD_EXECUTION_POLICY_MISSING")
  const now = new Date()
  const refusal = input.decide({ policy, grant: before.grant, claim: before.claim }, now)
  if (refusal === "grant_already_claimed") return "already_claimed"
  if (refusal !== null) throw new TypeError(input.refusalError(refusal))
  if (before.grant === null) {
    try {
      await writeImmutableProjectJson(root, input.grantPath, grant, { parent: "require_existing" })
    } catch (cause) {
      const after = await inspect()
      if (after.grant?.content_digest !== grant.content_digest) {
        if (after.grant !== null) throw new TypeError("TASK_WORLD_EXECUTION_GRANT_CONFLICT")
        throw cause
      }
    }
  }
  if ((await inspect()).grant?.content_digest !== grant.content_digest)
    throw new TypeError("TASK_WORLD_EXECUTION_GRANT_PUBLICATION_INVALID")
  const claim = input.sealClaim(policy, now)
  try {
    const state = await writeImmutableProjectJson(root, input.claimPath, claim, {
      parent: "require_existing",
    })
    if (state === "existing") return existingClaimResult((await inspect()).claim, grant)
  } catch (cause) {
    const after = await inspect()
    if (after.claim !== null) return existingClaimResult(after.claim, grant)
    throw cause
  }
  if ((await inspect()).claim?.content_digest !== claim.content_digest)
    throw new TypeError("TASK_WORLD_EXECUTION_CLAIM_PUBLICATION_INVALID")
  return "claimed"
}

/** The grant refusal an error from this store names, so a claim refuses for the store's reason. */
export function taskWorldExecutionGrantErrorRefusal(
  cause: unknown,
): TaskWorldExecutionGrantRefusal | undefined {
  if (!(cause instanceof TypeError)) return undefined
  const refusal = (Object.keys(GRANT_REFUSAL_ERRORS) as (keyof typeof GRANT_REFUSAL_ERRORS)[]).find(
    (key) => GRANT_REFUSAL_ERRORS[key] === cause.message,
  )
  // A v1 claim decides no host binding, so only the shared refusals come from it.
  return refusal === "candidate_identity_unsupported" ||
    refusal === "host_binding_mismatch" ||
    refusal === "policy_model_retired"
    ? undefined
    : refusal
}

/** Whether a policy publication refused because the task already reserved another policy. */
export function isTaskWorldExecutionPolicyConflict(cause: unknown): boolean {
  return cause instanceof TypeError && cause.message === POLICY_CONFLICT_ERROR
}

function existingClaimResult(
  claim: Readonly<{ grant_digest: string }> | null,
  grant: Readonly<{ content_digest: string }>,
): "already_claimed" {
  if (claim?.grant_digest !== grant.content_digest)
    throw new TypeError("TASK_WORLD_EXECUTION_GRANT_CONFLICT")
  return "already_claimed"
}

/** A claim names the stored grant and the policy attempt, and so its task. */
function claimBindsGrant(
  claim: Pick<TaskWorldExecutionClaim, "grant_digest" | "task_id" | "attempt_id" | "policy_digest">,
  grant: Readonly<{ content_digest: string }> | null,
  policy: Pick<TaskWorldExecutionPolicy, "task_id" | "attempt_id" | "content_digest">,
): boolean {
  return (
    grant !== null &&
    claim.grant_digest === grant.content_digest &&
    claim.task_id === policy.task_id &&
    claim.attempt_id === policy.attempt_id &&
    claim.policy_digest === policy.content_digest
  )
}

/**
 * A sealing outcome names the stored policy and claim, and its journaled attempt is the eligible
 * one it records: the same v5 request, a completed exit-0 receipt, removed cleanup, and a `60`
 * observation with an unchanged workspace identity and a derived delta inside the allowed paths and
 * the seal's size cap. A seal also holds exactly the observed change states.
 */
async function verifyPatchSealBinding(
  stored: TaskWorldExecutionStored,
  outcome: TaskWorldPatchSealOutcome,
  evidence: DockerEvidenceRead<DockerAttemptSnapshot>,
  observation: TaskWorldPiAttemptObservation | null,
): Promise<TaskWorldPatchSealOutcome> {
  const { policy, claim } = stored
  const capturedObservation = evidence.artifacts.task_world_pi_observation
  if (
    policy === null ||
    claim === null ||
    (outcome.schema !== "goppi.task_world_patch_seal.v1" &&
      outcome.schema !== "goppi.task_world_patch_refusal.v1") ||
    outcome.task_id !== policy.task_id ||
    outcome.attempt_id !== policy.attempt_id ||
    outcome.policy_digest !== policy.content_digest ||
    outcome.claim_digest !== claim.content_digest
  )
    throw new TypeError("TASK_WORLD_PATCH_SEAL_BINDING_INVALID")
  const snapshot = evidence.kind === "present" ? evidence.value : null
  const reservation = snapshot?.reservation
  if (
    snapshot === null ||
    evidence.attempt_id !== policy.attempt_id ||
    capturedObservation.state !== "present" ||
    observation === null ||
    capturedObservation.value.content_digest !== observation.content_digest ||
    reservation?.schema !== "goppi.docker_attempt_reservation.v5" ||
    reservation.request_digest !== outcome.request_digest ||
    reservation.request.policy_digest !== policy.content_digest ||
    reservation.request.claim_digest !== claim.content_digest ||
    reservation.request.workspace.base_inventory_digest !== outcome.base_inventory_digest ||
    snapshot.receipt?.content_digest !== outcome.receipt_digest ||
    snapshot.receipt.termination_reason !== "completed" ||
    snapshot.receipt.exit_code !== 0 ||
    snapshot.cleanup !== "removed" ||
    observation?.content_digest !== outcome.observation_digest ||
    observation.workspace_identity !== "unchanged" ||
    observation.delta_status === "unavailable" ||
    observation.scope !== "within_allowed_paths" ||
    taskWorldPatchTooLarge(observation.changes) ||
    (outcome.schema === "goppi.task_world_patch_seal.v1" &&
      canonicalJson(observation.changes) !==
        canonicalJson(
          outcome.changes.map(({ path, operation, before, after }) => ({
            path,
            operation,
            before,
            after,
          })),
        ))
  )
    throw new TypeError("TASK_WORLD_PATCH_SEAL_BINDING_INVALID")
  return outcome
}

/**
 * A live sealing outcome names the stored live policy and claim, and its journaled attempt is the
 * eligible one it records: the same v6 request, a completed exit-0 receipt, removed cleanup, and the
 * stored live observation of an unchanged collected workspace inside the allowed paths and the
 * seal's size cap. A seal also holds exactly the observed change states. Whether the provider turn
 * completed and which programs ran are the evaluation's own rules, which it applies before sealing.
 */
function verifyLivePatchSealBinding<T extends TaskWorldPatchSealOutcome>(
  stored: TaskWorldExecutionStoredV2,
  snapshot: DockerPiLiveSnapshot,
  observation: TaskWorldPiLiveAttemptObservation | null,
  outcome: T,
): T {
  const { policy, claim } = stored
  const receipt = snapshot.receipt
  if (
    (outcome.schema !== "goppi.task_world_patch_seal.v2" &&
      outcome.schema !== "goppi.task_world_patch_refusal.v2") ||
    policy === null ||
    claim === null ||
    observation === null ||
    receipt === null ||
    outcome.task_id !== policy.task_id ||
    outcome.attempt_id !== policy.attempt_id ||
    outcome.policy_digest !== policy.content_digest ||
    outcome.claim_digest !== claim.content_digest ||
    snapshot.reservation.request_digest !== outcome.request_digest ||
    snapshot.reservation.request.workspace.base_inventory_digest !==
      outcome.base_inventory_digest ||
    receipt.content_digest !== outcome.receipt_digest ||
    receipt.termination_reason !== "completed" ||
    receipt.exit_code !== 0 ||
    snapshot.cleanup !== "removed" ||
    observation.content_digest !== outcome.observation_digest ||
    observation.delta_status === "unavailable" ||
    observation.scope !== "within_allowed_paths" ||
    taskWorldPatchTooLarge(observation.changes) ||
    (outcome.schema === "goppi.task_world_patch_seal.v2" &&
      (!liveSealDimensionsMatch(outcome, snapshot) ||
        canonicalJson(observation.changes) !==
          canonicalJson(
            outcome.changes.map(({ path, operation, before, after }) => ({
              path,
              operation,
              before,
              after,
            })),
          )))
  )
    throw new TypeError("TASK_WORLD_PATCH_SEAL_BINDING_INVALID")
  return outcome
}

function makeVerifiedPatchSealRead(
  outcome: TaskWorldPatchSealOutcome,
  records: TaskWorldExecutionStored | TaskWorldExecutionStoredV2,
  binding: TaskWorldPolicyBindingRead,
  docker: DockerEvidenceRead<DockerAttemptSnapshot> | DockerEvidenceRead<DockerPiLiveSnapshot>,
  observation: TaskWorldPiAttemptObservation | TaskWorldPiLiveAttemptObservation | null,
  taskNamespace: PrivateEntryIdentity | undefined,
  outcomePath: string,
): VerifiedPatchSealRead {
  const base = `.goppi/task-world-tasks/${outcome.task_id}`
  const live = records.policy?.schema !== "goppi.task_world_execution_policy.v1"
  const testId = binding.calibration.intent?.test_id ?? binding.acceptance.candidate?.test_id ?? ""
  const testBase = `.goppi/task-world-tests/${outcome.task_id}/${testId}`
  const namespace_identity = binding.namespace_identity
  if (canonicalJson(identityValue(taskNamespace)) !== canonicalJson(namespace_identity.task))
    throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_INVALID")
  const recordFiles = [
    recordEvidenceDigest(
      `${base}/${live ? "31-live-execution-policy.json" : "30-execution-policy.json"}`,
      records.policy,
    ),
    recordEvidenceDigest(
      `${base}/${live ? "36-live-execution-grant.json" : "35-execution-grant.json"}`,
      records.grant,
    ),
    recordEvidenceDigest(
      `${base}/${live ? "41-live-execution-claim.json" : "40-execution-claim.json"}`,
      records.claim,
    ),
  ]
  const files = [
    recordEvidenceDigest(`${base}/00-intent.json`, binding.task.intent),
    recordEvidenceDigest(`${base}/10-created.json`, binding.task.created),
    recordEvidenceDigest(`${base}/20-file-review.json`, binding.task.fileReview),
    recordEvidenceDigest(`${testBase}/00-candidate.json`, binding.acceptance.candidate),
    recordEvidenceDigest(`${testBase}/10-review.json`, binding.acceptance.review),
    recordEvidenceDigest(`${testBase}/20-seal.json`, binding.acceptance.seal),
    recordEvidenceDigest(`${testBase}/30-calibration-intent.json`, binding.calibration.intent),
    ...binding.calibration.controls.map((control) =>
      recordEvidenceDigest(
        `${testBase}/${calibrationControlFilename(control.control_id)}`,
        control,
      ),
    ),
    recordEvidenceDigest(`${testBase}/50-calibration-result.json`, binding.calibration.result),
    ...recordFiles,
    recordEvidenceDigest(outcomePath, outcome),
    ...(live
      ? [recordEvidenceDigest(`${base}/45-live-attempt-observation.json`, observation)]
      : []),
  ]
  const snapshot_digest = calculateLengthPrefixedSha256([
    "goppi:task-world-verified-patch-seal-read:v1",
    canonicalJson({
      task_id: outcome.task_id,
      namespace_identity,
      files: files.toSorted((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      ),
      docker: {
        attempt_id: docker.attempt_id,
        kind: docker.kind,
        snapshot_digest: docker.snapshot_digest,
        namespace_identity: docker.namespace_identity,
        record_digests: docker.record_digests,
        artifacts: {
          task_world_observation: docker.artifacts.task_world_observation,
          task_world_pi_observation: docker.artifacts.task_world_pi_observation,
        },
      },
    }),
  ])
  return Object.freeze({
    outcome: deepFreeze(outcome),
    records: deepFreeze(records),
    binding: deepFreeze(binding),
    docker,
    observation: observation === null ? null : deepFreeze(observation),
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

function calibrationControlFilename(controlId: string): string {
  const names: Readonly<Record<string, string>> = {
    base: "40-base.json",
    reference: "41-reference.json",
    known_wrong: "42-known-wrong.json",
    valid_alternative: "43-valid-alternative.json",
    slow_known_wrong: "44-slow-known-wrong.json",
    exit_known_wrong: "45-exit-known-wrong.json",
    forged_verdict: "46-forged-verdict.json",
  }
  const name = names[controlId]
  if (name === undefined) throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_ID_INVALID")
  return name
}

function identityValue(identity: PrivateEntryIdentity | undefined) {
  return identity === undefined
    ? null
    : Object.freeze({ dev: identity.dev.toString(), ino: identity.ino.toString() })
}

function sameEntryIdentity(
  left: PrivateEntryIdentity | undefined,
  right: PrivateEntryIdentity | undefined,
): boolean {
  return left?.dev === right?.dev && left?.ino === right?.ino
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
 * A live seal's provider turn and program evidence are the ones its journal sealed: a complete
 * turn (HTTP 2xx, a complete model turn, a clean Q5 scan), and `live` only when both programs were
 * the request's own, `test_profile_not_live_evidence` when either was the test profile.
 */
function liveSealDimensionsMatch(
  seal: Readonly<{ provider_turn: "complete"; program_evidence: string }>,
  snapshot: DockerPiLiveSnapshot,
): boolean {
  const outcome = taskWorldPiLiveAttemptOutcome(snapshot.journal)
  const contact = outcome.provider_contact
  return (
    seal.program_evidence === taskWorldPiLiveProgramEvidence(outcome.programs) &&
    contact.state === "http_response_received" &&
    contact.status >= 200 &&
    contact.status < 300 &&
    outcome.model_completion.state === "complete" &&
    outcome.q5.state === "clean"
  )
}

/** Refuses a policy that does not bind the task and this build; returns the calibration it read. */
async function verifyPolicyBinding(
  root: string,
  policy: TaskWorldExecutionPolicy,
): Promise<TaskWorldPolicyBindingRead> {
  const binding = await taskPolicyBinding(root, policy)
  if (
    !binding.bound ||
    policy.gateway_source_digest !==
      taskWorldPiGatewaySourceDigest(
        taskWorldPiGatewaySource({
          taskId: policy.task_id,
          attemptId: policy.attempt_id,
          model: policy.model,
          candidateUid: policy.candidate_uid,
          maxRequests: policy.max_gateway_requests,
          maxRequestBytes: policy.max_gateway_request_bytes,
          maxOutputTokens: policy.max_output_tokens,
        }),
      )
  )
    throw new TypeError("TASK_WORLD_EXECUTION_POLICY_BINDING_INVALID")
  return {
    task: binding.task,
    acceptance: binding.acceptance,
    calibration: binding.calibration,
    namespace_identity: binding.namespace_identity,
  }
}

/** The boolean stored live policy check retains the original call and result shape. */
async function policyBindsTask(
  root: string,
  policy: TaskWorldExecutionPolicyBinding,
): Promise<boolean> {
  return (await taskPolicyBinding(root, policy)).bound
}

async function taskPolicyBinding(
  root: string,
  policy: TaskWorldExecutionPolicyBinding,
): Promise<Readonly<TaskWorldPolicyBindingRead & { bound: boolean }>> {
  const testPath = `.goppi/task-world-tests/${policy.task_id}/${policy.test_id}`
  const taskIdentityBefore = await resolveOptionalProjectDirectoryWithIdentity(
    root,
    `.goppi/task-world-tasks/${policy.task_id}`,
  )
  const testIdentityBefore = await resolveOptionalProjectDirectoryWithIdentity(root, testPath)
  const task = await (await openTaskWorldTaskStore(root, policy.task_id)).inspect()
  if (task === null || task.created === null || task.fileReview?.decision !== "acceptable")
    throw new TypeError("TASK_WORLD_EXECUTION_TASK_NOT_REVIEWED")
  const manifest = createTaskWorldTaskFileManifest(task.intent, task.created)
  const selectedPaths = task.intent.selected_files.map((file) => file.path).sort()
  const acceptance = await (
    await openTaskWorldAcceptanceStore(root, policy.task_id, policy.test_id)
  ).inspect()
  const calibration = await (
    await openTaskWorldCalibrationStore(root, policy.task_id, policy.test_id)
  ).inspect()
  const bound = !(
    policy.task_intent_digest !== task.intent.content_digest ||
    policy.task_created_digest !== task.created.content_digest ||
    policy.file_review_digest !== task.fileReview.content_digest ||
    policy.selected_file_manifest_digest !== manifest.content_digest ||
    policy.workspace_content_digest !== task.created.workspace.content_digest ||
    policy.workspace_binding_digest !== task.created.workspace.workspace_binding_digest ||
    policy.instruction_digest !== taskWorldExecutionInstructionDigest(task.intent) ||
    canonicalJson(policy.allowed_write_paths) !== canonicalJson(selectedPaths) ||
    policy.allowed_new_paths.some(
      (path) => !isSupportedTaskWorldPath(path) || isHeldTaskWorldPath(path),
    ) ||
    acceptance.candidate === null ||
    acceptance.seal === null ||
    policy.acceptance_candidate_digest !== acceptance.candidate.content_digest ||
    policy.acceptance_seal_digest !== acceptance.seal.content_digest ||
    calibration.result?.status !== "controls_match_local_unverified" ||
    policy.calibration_result_digest !== calibration.result.content_digest
  )
  const taskIdentityAfter = await resolveOptionalProjectDirectoryWithIdentity(
    root,
    `.goppi/task-world-tasks/${policy.task_id}`,
  )
  const testIdentityAfter = await resolveOptionalProjectDirectoryWithIdentity(root, testPath)
  if (
    !sameEntryIdentity(taskIdentityBefore?.identity, taskIdentityAfter?.identity) ||
    !sameEntryIdentity(testIdentityBefore?.identity, testIdentityAfter?.identity)
  )
    throw new TypeError("TASK_WORLD_EXECUTION_EVIDENCE_INVALID")
  return {
    bound,
    task,
    acceptance,
    calibration,
    namespace_identity: {
      task: identityValue(taskIdentityAfter?.identity),
      test: identityValue(testIdentityAfter?.identity),
    },
  }
}

async function readOptionalJson(
  root: string,
  path: string,
  maxBytes: number,
): Promise<unknown | null> {
  try {
    const text = await readProjectFile(root, path, { maxBytes })
    const value = JSON.parse(text) as unknown
    if (text !== `${canonicalJson(value)}\n`)
      throw new TypeError("TASK_WORLD_EXECUTION_NOT_CANONICAL")
    return value
  } catch (cause) {
    if (isMissing(cause)) return null
    throw cause
  }
}
