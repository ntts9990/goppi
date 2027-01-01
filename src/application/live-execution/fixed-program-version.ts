import type { EvalCase } from "../../evalset/types.js"
import { DocumentVersionError } from "../../measurement/document-version.js"
import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import {
  type LocalRunInventoryPresence,
  readLocalRunInventoryPresenceMarker,
} from "./inventory-presence.js"
import {
  findCandidateCodeFailureClaimInLocalRunEvidence,
  verifyLocalRepeatedEvidenceAndFindCandidateFailureClaim,
} from "./repeat-replay.js"
import type {
  CurrentLocalRunReservation,
  LocalRunReservation,
  LocalRunResult,
} from "./run-store.js"

/**
 * The version of the fixed programs goppi runs around candidate code: the isolated JSON producer
 * and the conformance runner. Their bytes are part of every request that runs them, and a resumed
 * run rebuilds its requests with the current bytes, so a run keeps the version it started with:
 * resuming a run of another version would mix two programs in one comparison (판-14). Version 3
 * reads the fixed conformance runner before marking where its code starts. Version 2's historical
 * `candidate_code_failed` claim cannot be replayed because its marker preceded that import.
 */
export const FIXED_PROGRAM_VERSION = 3
export type FixedProgramVersion = 1 | 2 | typeof FIXED_PROGRAM_VERSION

/** Whether a recorded version is one this goppi has the programs of. */
export function isFixedProgramVersion(value: number): value is FixedProgramVersion {
  return value === 1 || value === 2 || value === FIXED_PROGRAM_VERSION
}

type FixedProgramRun = Readonly<{
  backend: "native" | "docker"
  runnerProfile: string
  cases: readonly Pick<EvalCase, "candidate_call_digest">[]
}>

/** Whether a run starts any fixed program: a conformance runner, or a Docker candidate call. */
export function runUsesFixedPrograms(input: FixedProgramRun): boolean {
  return (
    input.runnerProfile === "deterministic_node_conformance" ||
    (input.backend === "docker" &&
      input.cases.some((item) => item.candidate_call_digest !== undefined))
  )
}

/** The version a new run records: the current one when it starts any fixed program, else null. */
export function fixedProgramVersionToRecord(input: FixedProgramRun): number | null {
  return runUsesFixedPrograms(input) ? FIXED_PROGRAM_VERSION : null
}

/**
 * The fixed program version a run recorded, or null when it starts none. A run reserved before
 * the version was recorded is told apart by its reservation alone: only a native Pi run, which
 * admits a trajectory, is known to start none, and every other such run is taken to be version 1.
 * Reading the plan and its evalset would tell more of them apart, but no unfinished run of that
 * age was known when this rule was chosen (maintainer decision of 2026-11-23), so the simpler
 * rule refuses them all.
 */
export function recordedFixedProgramVersion(
  marker: LocalRunInventoryPresence,
  reservation: Pick<CurrentLocalRunReservation, "backend" | "trajectory_admission">,
): number | null {
  if (marker.schema === "goppi.local_run_inventory_presence.v2") return marker.fixed_program_version
  return reservation.backend === "native" && reservation.trajectory_admission !== undefined
    ? null
    : 1
}

/**
 * Version 2 wrote its candidate-start marker before importing the conformance runner. Its marker
 * and non-zero receipt therefore cannot prove that candidate code ran; preserve those old bytes,
 * but do not replay that attribution as established evidence.
 */
export function assertFixedProgramEvidenceReplayable(
  recorded: number | null,
  candidateFailureClaim: boolean,
): void {
  if (candidateFailureClaim && recorded !== FIXED_PROGRAM_VERSION) {
    throw new LocalRunFixedProgramEvidenceUnverifiedError()
  }
}

/** Authenticates the run's program version before any reader returns a candidate-failure claim. */
export async function assertLocalRunFixedProgramEvidenceReplayable(input: {
  readonly root: string
  readonly reservation: LocalRunReservation
  readonly result: LocalRunResult
  readonly key: Uint8Array
  readonly budget?: ReadProjectByteBudget
}): Promise<void> {
  let fixedProgramVersion: number | null | undefined
  let markerFailure: unknown
  try {
    if (input.reservation.schema !== "goppi.local_run_reservation.v3")
      throw new LocalRunFixedProgramEvidenceUnverifiedError()
    const marker = await readLocalRunInventoryPresenceMarker(
      input.root,
      input.reservation,
      input.key,
      input.budget,
    )
    fixedProgramVersion = recordedFixedProgramVersion(marker, input.reservation)
  } catch (cause) {
    markerFailure = cause
  }
  if (fixedProgramVersion === FIXED_PROGRAM_VERSION) return
  let candidateFailureClaim: boolean
  try {
    candidateFailureClaim =
      input.result.cycle.schema === "goppi.manual_cycle_result.v2"
        ? await verifyLocalRepeatedEvidenceAndFindCandidateFailureClaim(
            input.root,
            input.result,
            input.budget === undefined ? {} : { budget: input.budget },
          )
        : await findCandidateCodeFailureClaimInLocalRunEvidence({
            projectRoot: input.root,
            planDigest: input.reservation.plan_digest,
            backend: input.reservation.backend ?? "docker",
            cycle: input.result.cycle,
            ...(input.budget === undefined ? {} : { readOptions: { budget: input.budget } }),
          })
  } catch (cause) {
    if (cause instanceof DocumentVersionError) throw cause
    throw new LocalRunFixedProgramEvidenceUnverifiedError({ cause: markerFailure ?? cause })
  }
  assertFixedProgramEvidenceReplayable(fixedProgramVersion ?? null, candidateFailureClaim)
}

/** Whether a run of the recorded version may resume under the current fixed programs. */
export function fixedProgramResumable(
  recorded: number | null,
  current: number = FIXED_PROGRAM_VERSION,
): boolean {
  return recorded === null || recorded === current
}

/**
 * An unfinished run that a goppi with other fixed programs started. Nothing was executed: it is
 * finished with the goppi that started it, or its plan is evaluated again under a new alias.
 */
export class LocalRunFixedProgramChangedError extends Error {
  readonly code = "LOCAL_RUN_FIXED_PROGRAM_CHANGED"

  constructor() {
    super("LOCAL_RUN_FIXED_PROGRAM_CHANGED")
    this.name = "LocalRunFixedProgramChangedError"
  }
}

/** A historical candidate failure cannot be established from its fixed-program evidence. */
export class LocalRunFixedProgramEvidenceUnverifiedError extends Error {
  readonly code = "LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED"

  constructor(options: ErrorOptions = {}) {
    super("LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED", options)
    this.name = "LocalRunFixedProgramEvidenceUnverifiedError"
  }
}

export function assertFixedProgramResumable(
  recorded: number | null,
  current: number = FIXED_PROGRAM_VERSION,
): void {
  if (!fixedProgramResumable(recorded, current)) throw new LocalRunFixedProgramChangedError()
}
