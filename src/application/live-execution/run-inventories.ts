import type { DevelopmentStage } from "../../contracts/stage.js"
import { orderedDevelopmentStageCaseIds } from "../../evalset/stage-partition.js"
import type { ApprovedEvalsetBundle } from "../../evalset/storage.js"
import { calculateRepeatRunId } from "../../measurement/repeat-evidence.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
} from "../../project/artifacts.js"
import { hasDockerAttemptState } from "../../runtime/docker-store.js"
import { hasNativeAttemptState } from "../../runtime/native-store.js"
import { calculateLocalAttemptId } from "./attempt-identity.js"
import {
  createRunInventoryScanBudget,
  LocalRunInventoryReadLimitError,
  MAX_LOCAL_RUN_INVENTORY_READ_BYTES,
} from "./inventory-file-names.js"
import {
  LocalRunInventoryDirectoryUnavailableError,
  LocalRunInventoryPresenceError,
  readLocalRunInventoryPresenceMarker,
} from "./inventory-presence.js"
import { loadLocalObservations } from "./observation-store.js"
import { loadLocalResumeReplays } from "./resume-replay-store.js"
import {
  type CurrentLocalRunReservation,
  CurrentLocalRunReservationSchema,
  type LocalReceiptObservation,
} from "./run-store.js"
import { loadLocalTransportWaits } from "./transport-wait-store.js"

export type LocalRunInventories = Readonly<{
  observations: Awaited<ReturnType<typeof loadLocalObservations>>
  transportWaits: Awaited<ReturnType<typeof loadLocalTransportWaits>>
  resumeReplays: Awaited<ReturnType<typeof loadLocalResumeReplays>>
}>

export const MAX_LOCAL_RUNNER_AUDIT_UNITS = 10_000

export class LocalRunInventoryPlanLimitError extends Error {
  readonly code = "LOCAL_RUN_INVENTORY_PLAN_LIMIT"

  constructor() {
    super("LOCAL_RUN_INVENTORY_PLAN_LIMIT")
    this.name = "LocalRunInventoryPlanLimitError"
  }
}

/** Reject new work that the bounded resume audit cannot later account for. */
export function assertPlannedRunInventoryCapacity(
  input: Readonly<{
    stageCaseCounts: Readonly<Record<DevelopmentStage, number>>
    repeats: number
    reachableStages: readonly DevelopmentStage[]
  }>,
): void {
  const ordered = ["same_batch", "held_in", "held_out"] as const
  const validStages =
    input.reachableStages.length > 0 &&
    input.reachableStages.every((stage, index) => stage === ordered[index])
  const countsValid = Object.values(input.stageCaseCounts).every(
    (count) => Number.isSafeInteger(count) && count >= 0,
  )
  const planned =
    2 *
    input.repeats *
    input.reachableStages.reduce((sum, stage) => sum + input.stageCaseCounts[stage], 0)
  if (
    !validStages ||
    !countsValid ||
    !Number.isSafeInteger(input.repeats) ||
    input.repeats < 1 ||
    !Number.isSafeInteger(planned) ||
    planned < 1 ||
    planned > MAX_LOCAL_RUNNER_AUDIT_UNITS
  )
    throw new LocalRunInventoryPlanLimitError()
}

export async function loadLocalRunInventories(
  root: string,
  reservation: CurrentLocalRunReservation,
  key: Uint8Array,
  budget?: ReadProjectByteBudget,
): Promise<LocalRunInventories> {
  const parsed = CurrentLocalRunReservationSchema.parse(reservation)
  const readBudget = budget ?? { remainingBytes: MAX_LOCAL_RUN_INVENTORY_READ_BYTES }
  const scanBudget = createRunInventoryScanBudget()
  try {
    await readLocalRunInventoryPresenceMarker(root, parsed, key, readBudget)
    const observations = await loadLocalObservations(root, parsed.run_id, key, parsed.backend, {
      requiredDirectory: true,
      scanBudget,
      budget: readBudget,
    })
    const transportWaits = await loadLocalTransportWaits(root, parsed.run_id, key, {
      requiredDirectory: true,
      scanBudget,
      budget: readBudget,
    })
    const resumeReplays = await loadLocalResumeReplays(root, parsed.run_id, key, {
      requiredDirectory: true,
      scanBudget,
      budget: readBudget,
    })
    return { observations, transportWaits, resumeReplays }
  } catch (cause) {
    if (cause instanceof ProjectReadBudgetExceededError)
      throw new LocalRunInventoryReadLimitError("LOCAL_RUN_INVENTORY_BYTE_LIMIT", { cause })
    if (cause instanceof ProjectArtifactTooLargeError)
      throw new LocalRunInventoryReadLimitError("LOCAL_RUN_INVENTORY_RECORD_TOO_LARGE", { cause })
    if (cause instanceof LocalRunInventoryDirectoryUnavailableError)
      throw new LocalRunInventoryPresenceError({ cause })
    throw cause
  }
}

/** Validate runner identity and veto unaccounted paid attempts without reconstructing usage. */
export async function assertRunnerObservationClosure(
  input: Readonly<{
    projectRoot: string
    backend: "native" | "docker"
    runId: string
    stage: DevelopmentStage
    stageInputDigest: string
    approved: ApprovedEvalsetBundle
    repeatCount: number
    observationsByAttempt: ReadonlyMap<string, LocalReceiptObservation>
    audit: { remainingEntries: number }
    deadline: number
    blockUnaccountedSpend: boolean
  }>,
): Promise<void> {
  const caseIds = orderedDevelopmentStageCaseIds(input.approved.partition, input.stage)
  const planned = caseIds.length * 2 * input.repeatCount
  if (
    !Number.isSafeInteger(planned) ||
    planned < 1 ||
    planned > input.audit.remainingEntries ||
    performance.now() > input.deadline
  )
    throw new LocalRunInventoryPresenceError()
  input.audit.remainingEntries -= planned
  const hasAttemptState = input.backend === "native" ? hasNativeAttemptState : hasDockerAttemptState
  for (let index = 0; index < input.repeatCount; index += 1) {
    const repeat =
      input.repeatCount === 1
        ? undefined
        : {
            index,
            runId: calculateRepeatRunId({
              runId: input.runId,
              stage: input.stage,
              stageInputDigest: input.stageInputDigest,
              repeatIndex: index,
            }),
          }
    for (const arm of ["baseline", "candidate"] as const) {
      for (const caseId of caseIds) {
        if (performance.now() > input.deadline) throw new LocalRunInventoryPresenceError()
        const attemptId = calculateLocalAttemptId(
          { run_id: input.runId, stage: input.stage },
          arm,
          caseId,
          "runner",
          repeat,
          input.backend,
        )
        const observation = input.observationsByAttempt.get(attemptId)
        if (observation !== undefined) {
          const repeatedObservation = "repeat_index" in observation
          if (
            observation.operation !== "runner" ||
            observation.stage !== input.stage ||
            observation.variant !== arm ||
            observation.case_id !== caseId ||
            (repeatedObservation ? observation.repeat_index : 0) !== index ||
            ("repeat_run_id" in observation ? observation.repeat_run_id : undefined) !==
              repeat?.runId ||
            repeatedObservation !== input.repeatCount > 1
          )
            throw new LocalRunInventoryPresenceError()
          continue
        }
        if (input.blockUnaccountedSpend) {
          try {
            if (await hasAttemptState(input.projectRoot, attemptId))
              throw new LocalRunInventoryPresenceError()
          } catch (cause) {
            if (cause instanceof LocalRunInventoryPresenceError) throw cause
            throw new LocalRunInventoryPresenceError({ cause })
          }
        }
      }
    }
  }
}
