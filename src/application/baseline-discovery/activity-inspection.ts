import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import {
  type ReadProjectByteBudget,
  readObservedProjectDirectory,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import { NativeStorageError, openNativeAttemptReader } from "../../runtime/native-store.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import {
  type BaselineActivityTestHooks,
  scanBaselineActivity,
} from "./baseline-activity-admission.js"
import {
  type BaselineActivityInspectionData,
  BaselineActivityInspectionDataSchema,
} from "./baseline-activity-contracts.js"
import { createBaselineActivityStore } from "./baseline-activity-store.js"
import { BaselineDiscoveryError } from "./errors.js"
import { readAuthenticatedBaselineDiscoveryControlRecords } from "./service.js"
import {
  BASELINE_VERIFIER_CONTROL_LIMITS,
  type BaselineVerifierControlIntent,
} from "./verifier-control-contracts.js"
import { createBaselineVerifierControlStore } from "./verifier-control-store.js"

export async function inspectBaselineActivity(input: {
  projectRoot: string
  alias: string
  suiteId?: string
  testHooks?: Pick<BaselineActivityTestHooks, "hostname" | "isProcessAlive">
  /** @internal Reuses one cumulative read budget inside a command. */
  readContext?: { key: Uint8Array; budget: ReadProjectByteBudget }
}): Promise<BaselineActivityInspectionData> {
  const budget = input.readContext?.budget ?? {
    remainingBytes: BASELINE_VERIFIER_CONTROL_LIMITS.maxMetadataBytes,
  }
  const key =
    input.readContext?.key ??
    (await loadLocalIntegrityKey(input.projectRoot, { create: false, budget }))
  const records = await readAuthenticatedBaselineDiscoveryControlRecords({
    projectRoot: input.projectRoot,
    alias: input.alias,
    budget,
  })
  const activity = await scanBaselineActivity({
    projectRoot: input.projectRoot,
    alias: input.alias,
    key,
    budget,
    preparationDigest: records.preparation.content_digest,
    inputBindingDigest: records.preparation.input_binding_digest,
    ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
  })
  const controlStore = createBaselineVerifierControlStore({
    projectRoot: input.projectRoot,
    alias: input.alias,
    key,
    budget,
  })
  const suiteId = input.suiteId ?? activity.active?.suite_id ?? undefined
  if (activity.active?.operation === "execute_baseline" && input.suiteId !== undefined)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  if (
    activity.active?.operation === "check_verifier" &&
    input.suiteId !== undefined &&
    input.suiteId !== activity.active.suite_id
  )
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_INPUT_INVALID")
  const intent = suiteId === undefined ? undefined : await controlStore.readIntent(suiteId)
  const summary = suiteId === undefined ? undefined : await controlStore.readSummary(suiteId)
  const expectedAttemptIds =
    intent?.controls.map((row) => row.attempt_id) ?? activity.active?.attempt_ids ?? []
  const attempts = await readAttemptStates(input.projectRoot, expectedAttemptIds, budget)
  const counts = attemptCounts(expectedAttemptIds.length, attempts)
  const release =
    activity.active === undefined
      ? activity.releases.find(
          (candidate) =>
            summary !== undefined && candidate.closure_digest === summary.content_digest,
        )
      : activity.releases.find((candidate) => candidate.generation === activity.active?.generation)
  const targetDigest =
    activity.active === undefined
      ? null
      : reconciliationTargetDigest(records.preparation, activity.active, intent, attempts, records)
  const reconciliationDigests: string[] = []
  const reconciliationGeneration = activity.active?.generation ?? release?.generation
  if (reconciliationGeneration !== undefined) {
    const activityStore = createBaselineActivityStore({
      projectRoot: input.projectRoot,
      alias: input.alias,
      key,
      budget,
    })
    const names = await activityStore.listReconciliationNames(reconciliationGeneration)
    for (const name of names) {
      const generation = Number(name.slice(0, 4))
      const value = name.endsWith("-attestation.json")
        ? await activityStore.readAttestation(reconciliationGeneration, generation)
        : await activityStore.readReconciliationResult(reconciliationGeneration, generation)
      if (value === undefined)
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
      reconciliationDigests.push(value.content_digest)
    }
  }
  const activityDigest = calculateLengthPrefixedSha256([
    "goppi:baseline-activity-state:v1",
    records.preparation.content_digest,
    canonicalJson(activity.active ?? null),
    canonicalJson(intent ?? null),
    canonicalJson(attempts),
    summary?.content_digest ?? "none",
    release?.content_digest ?? "none",
    ...reconciliationDigests,
  ])
  const state =
    summary !== undefined && release === undefined
      ? "closure_pending"
      : (summary?.execution_status ??
        (activity.active === undefined ? "available" : "activity_unknown"))
  const pending =
    activity.active === undefined ||
    targetDigest === null ||
    activity.activeOwnerStatus === "same_host_live" ||
    (activity.active.operation === "execute_baseline" &&
      activity.activeOwnerStatus === "same_host_not_live")
      ? null
      : {
          schema: "goppi.baseline_activity_reconciliation.v1",
          attestation_id: "<unique-id>",
          run_alias: input.alias,
          operation: activity.active.operation,
          suite_id: activity.active.suite_id,
          preparation_digest: records.preparation.content_digest,
          intent_digest: intent?.content_digest ?? activity.active.intent_digest,
          admission_reservation_digest: activity.active.content_digest,
          admission_generation: activity.active.generation,
          activity_state_digest: activityDigest,
          reconciliation_target_digest: targetDigest,
          operator_id: "<operator-id>",
          attested_at: "<ISO-8601>",
          decision: "pending",
          statement: "<required exact attestation statement>",
        }
  return BaselineActivityInspectionDataSchema.parse({
    schema: "goppi.baseline_activity_inspection.v1",
    action: "baseline_inspect_activity",
    alias: input.alias,
    operation: activity.active?.operation ?? (suiteId === undefined ? null : "check_verifier"),
    suite_id: suiteId ?? null,
    state,
    activity_state_digest: activityDigest,
    reconciliation_target_digest: targetDigest,
    owner_status: activity.activeOwnerStatus ?? "none",
    attempt_counts: counts,
    next_command:
      activity.active === undefined
        ? `goppi baseline inspect --run ${input.alias}`
        : activity.active.operation === "execute_baseline" &&
            activity.activeOwnerStatus === "same_host_not_live"
          ? `goppi baseline execute --run ${input.alias} --authorization '<original-private-grant.json>'`
          : `goppi baseline reconcile-activity --run ${input.alias} --attestation '<private-attestation.json>'`,
    pending_attestation_template: pending,
  })
}

export type AttemptState = Readonly<{
  attempt_id: string
  state: "absent" | "reserved" | "receipted"
  cleanup: "none" | "complete" | "pending"
  snapshot_digest: string
  receipt_digest: string | null
}>

export async function readAttemptStates(
  projectRoot: string,
  attemptIds: readonly string[],
  budget: ReadProjectByteBudget,
): Promise<readonly AttemptState[]> {
  if (attemptIds.length === 0) return Object.freeze([])
  let reader: Awaited<ReturnType<typeof openNativeAttemptReader>>
  try {
    reader = await openNativeAttemptReader(projectRoot, { budget })
  } catch (cause) {
    if (cause instanceof NativeStorageError && cause.code === "AUTHENTICATION_KEY_MISSING") {
      let absentOrEmpty: boolean
      try {
        absentOrEmpty = await nativeAttemptStoreIsAbsentOrEmpty(projectRoot)
      } catch (directoryCause) {
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", {
          cause: directoryCause,
        })
      }
      if (absentOrEmpty)
        return Object.freeze(
          attemptIds.map((attemptId) => ({
            attempt_id: attemptId,
            state: "absent" as const,
            cleanup: "none" as const,
            snapshot_digest: calculateLengthPrefixedSha256([
              "goppi:baseline-verifier-control-attempt-state:v1",
              attemptId,
              "absent",
            ]),
            receipt_digest: null,
          })),
        )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID", { cause })
    }
    throw cause
  }
  return Object.freeze(
    await Promise.all(
      attemptIds.map(async (attemptId) => {
        const snapshot = await reader.inspect(attemptId)
        if (snapshot === null)
          return {
            attempt_id: attemptId,
            state: "absent" as const,
            cleanup: "none" as const,
            snapshot_digest: calculateLengthPrefixedSha256([
              "goppi:baseline-verifier-control-attempt-state:v1",
              attemptId,
              "absent",
            ]),
            receipt_digest: null,
          }
        return {
          attempt_id: attemptId,
          state: snapshot.receipt === null ? ("reserved" as const) : ("receipted" as const),
          cleanup: snapshot.cleanup,
          snapshot_digest: calculateLengthPrefixedSha256([
            "goppi:baseline-verifier-control-attempt-state:v1",
            canonicalJson(snapshot),
          ]),
          receipt_digest: snapshot.receipt?.content_digest ?? null,
        }
      }),
    ),
  )
}

async function nativeAttemptStoreIsAbsentOrEmpty(projectRoot: string): Promise<boolean> {
  const artifact = ".goppi/native-attempts"
  const observed = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, artifact)
  if (observed === undefined) return true
  return await readObservedProjectDirectory(observed, artifact, async (entries) => {
    for await (const _entry of entries) return false
    return true
  })
}

function attemptCounts(expected: number, attempts: readonly AttemptState[]) {
  return {
    expected,
    absent: attempts.filter(({ state }) => state === "absent").length,
    reserved: attempts.filter(({ state }) => state === "reserved").length,
    receipted: attempts.filter(({ state }) => state === "receipted").length,
    cleanup_complete: attempts.filter(({ cleanup }) => cleanup === "complete").length,
    cleanup_pending: attempts.filter(({ cleanup }) => cleanup === "pending").length,
  }
}

function reconciliationTargetDigest(
  preparation: { content_digest: string; input_binding_digest: string },
  reservation: { content_digest: string; operation: string },
  intent: BaselineVerifierControlIntent | undefined,
  attempts: readonly AttemptState[],
  records: {
    consumption: { content_digest: string } | undefined
    result: { content_digest: string } | undefined
  },
): string {
  return calculateLengthPrefixedSha256([
    "goppi:baseline-activity-reconciliation-target:v1",
    preparation.content_digest,
    preparation.input_binding_digest,
    reservation.content_digest,
    reservation.operation,
    intent?.content_digest ?? "none",
    canonicalJson(attempts),
    records.consumption?.content_digest ?? "none",
    records.result?.content_digest ?? "none",
  ])
}
