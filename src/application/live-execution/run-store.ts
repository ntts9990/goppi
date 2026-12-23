import { createHmac, timingSafeEqual } from "node:crypto"
import { basename, dirname } from "node:path"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { ResponseModelRecordSchema } from "../../contracts/response-model.js"
import { DevelopmentStageSchema } from "../../contracts/stage.js"
import { partitionForDevelopmentStage } from "../../evalset/stage-partition.js"
import {
  projectFileContentEquals,
  projectFileExists,
  type ReadProjectByteBudget,
  type ReadProjectFileOptions,
  readProjectFile,
  resolveProjectArtifactPath,
} from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import {
  verifyPrivateDirectory,
  verifyPrivateRegularFile,
} from "../../project/private-filesystem.js"
import { ManualCycleResultV1Schema, ManualCycleResultV2Schema } from "../../report/contracts.js"
import { RunnerReportSchema, usesOneCliVersion } from "../../runner/runner-report.js"
import {
  type DockerProcessReceipt,
  verifyDockerProcessReceipt,
} from "../../runtime/docker-contracts.js"
import { NativeProcessReceiptSchema } from "../../runtime/native-contracts.js"
import { CYCLE_STAGES } from "../cycle/contracts.js"
import { AnswerStopSchema } from "./answer-stop.js"
import { hasCompletedMessage } from "./answered-attempts.js"
import {
  ClaudeObservedUsageSchema,
  ClaudeUnknownAttemptCostSchema,
  ObservedUsageSchema,
  ProviderOutageSchema,
  UnknownAttemptCostSchema,
  validateAttemptAccountingExclusivity,
} from "./attempt-accounting-contracts.js"
import { type LocalExecutionScope, loadLocalExecutionScope } from "./execution-scope.js"
import { assertLocalRunFixedProgramEvidenceReplayable } from "./fixed-program-version.js"
import { verifyHoldoutExposureBinding } from "./holdout-exposure.js"
import { HoldoutExposureBindingSchema } from "./holdout-exposure-contracts.js"
import {
  createLocalRunInventoryPresenceMarker,
  initializeLocalRunInventoryPresence,
  LocalRunInventoryPresenceError,
  verifyLocalRunInventoryPresence,
} from "./inventory-presence.js"
import { PairedTrajectoryAdmissionSchema } from "./paired-trajectory-store.js"
import {
  type LocalTransportWait,
  LocalTransportWaitSchema,
  validateTransportWaitBindings,
} from "./transport-wait-contracts.js"

const LOCAL_RUN_RESERVATION_MAX_BYTES = 64 * 1024

const ReservationCoreSchema = z
  .object({
    backend: z.literal("native").optional(),
    alias: LocalAliasSchema,
    plan_digest: DigestSchema,
    execution_identity_digest: DigestSchema,
    run_id: DigestSchema,
    workspace_namespace: z.string().regex(/^[a-f0-9]{64}$/),
    baseline_snapshot_digest: DigestSchema,
    candidate_snapshot_digest: DigestSchema,
    execution_scope_digest: DigestSchema.optional(),
  })
  .strict()
const ReservationCoreV3Schema = ReservationCoreSchema.omit({ backend: true })
  .extend({
    backend: z.enum(["native", "docker"]),
  })
  .strict()
const ReservationPayloadV1Schema = ReservationCoreSchema.extend({
  schema: z.literal("goppi.local_run_reservation.v1"),
}).strict()
const ReservationPayloadV2Schema = ReservationCoreSchema.extend({
  schema: z.literal("goppi.local_run_reservation.v2"),
  backend: z.literal("native"),
  trajectory_admission: PairedTrajectoryAdmissionSchema,
}).strict()
const ReservationPayloadV3Schema = ReservationCoreSchema.extend({
  schema: z.literal("goppi.local_run_reservation.v3"),
  backend: z.enum(["native", "docker"]),
  result_contract: z
    .object({
      schema: z.literal("goppi.local_run_result.v4"),
      holdout_exposure: z.enum(["required", "prohibited"]),
    })
    .strict(),
  trajectory_admission: PairedTrajectoryAdmissionSchema.optional(),
})
  .strict()
  .superRefine((reservation, context) => {
    if (reservation.backend === "docker" && reservation.trajectory_admission !== undefined)
      context.addIssue({ code: "custom", message: "Docker cannot claim Pi trajectory admission" })
  })
const ReservationPayloadSchema = z.discriminatedUnion("schema", [
  ReservationPayloadV1Schema,
  ReservationPayloadV2Schema,
  ReservationPayloadV3Schema,
])
const LocalRunReservationV1Schema = ReservationPayloadV1Schema.extend({
  content_digest: DigestSchema,
}).strict()
const LocalRunReservationV2Schema = ReservationPayloadV2Schema.extend({
  content_digest: DigestSchema,
}).strict()
const LocalRunReservationV3Schema = ReservationPayloadV3Schema.safeExtend({
  content_digest: DigestSchema,
}).strict()
const HistoricalLocalRunReservationSchema = z
  .discriminatedUnion("schema", [LocalRunReservationV1Schema, LocalRunReservationV2Schema])
  .readonly()
  .superRefine(validateReservationDigest)
export const CurrentLocalRunReservationSchema =
  LocalRunReservationV3Schema.readonly().superRefine(validateReservationDigest)
export const LocalRunReservationSchema = z
  .discriminatedUnion("schema", [
    LocalRunReservationV1Schema,
    LocalRunReservationV2Schema,
    LocalRunReservationV3Schema,
  ])
  .readonly()
  .superRefine(validateReservationDigest)
export type LocalRunReservation = z.infer<typeof LocalRunReservationSchema>
export type CurrentLocalRunReservation = Extract<
  LocalRunReservation,
  { readonly schema: "goppi.local_run_reservation.v3" }
>

function validateReservationDigest(
  reservation:
    | z.output<typeof LocalRunReservationV1Schema>
    | z.output<typeof LocalRunReservationV2Schema>
    | z.output<typeof LocalRunReservationV3Schema>,
  context: z.RefinementCtx,
): void {
  const { content_digest, ...payload } = reservation
  if (content_digest !== reservationDigest(payload))
    context.addIssue({ code: "custom", message: "local run reservation digest mismatch" })
}

export { type LocalTransportWait, LocalTransportWaitSchema } from "./transport-wait-contracts.js"

const DockerReceiptSchema = z.custom<DockerProcessReceipt>(
  (input) => {
    try {
      verifyDockerProcessReceipt(input)
      return true
    } catch {
      return false
    }
  },
  { message: "invalid Docker receipt" },
)

const CandidateRawStdoutSchema = z
  .object({
    bytes: z
      .number()
      .int()
      .min(1)
      .max(64 * 1_024),
    sha256: DigestSchema,
  })
  .strict()
  .readonly()

function validateLocalReceiptObservation(
  observation: Readonly<{
    operation: string
    receipt: Readonly<{ schema: string }>
    usage?: unknown
    runner_usage?: unknown
    unknown_cost?: Readonly<{ completed_assistant_messages: number }> | undefined
    runner_unknown_cost?: Readonly<{ completed_assistant_messages: number }> | undefined
    provider_outage?: unknown
    answer_stop?: unknown
    runner_report?: unknown
    response_model?: unknown
    raw_stdout?: unknown
  }>,
  context: z.RefinementCtx,
): void {
  validateAttemptAccountingExclusivity(observation, context)
  if (observation.answer_stop !== undefined && observation.operation !== "runner") {
    context.addIssue({
      code: "custom",
      path: ["answer_stop"],
      message: "only a runner attempt has a model answer",
    })
  }
  if (observation.raw_stdout !== undefined && observation.operation !== "candidate_output") {
    context.addIssue({
      code: "custom",
      path: ["raw_stdout"],
      message: "raw stdout capture belongs only to candidate output",
    })
  }
  if (observation.runner_report !== undefined && observation.operation !== "runner") {
    context.addIssue({
      code: "custom",
      path: ["runner_report"],
      message: "a runner report belongs only to a runner attempt",
    })
  }
  if (
    observation.operation === "candidate_output" &&
    (observation.receipt.schema !== "goppi.docker_process_receipt.v1" ||
      observation.usage !== undefined ||
      observation.runner_usage !== undefined ||
      observation.unknown_cost !== undefined ||
      observation.runner_unknown_cost !== undefined ||
      observation.provider_outage !== undefined)
  ) {
    context.addIssue({
      code: "custom",
      path: ["operation"],
      message: "candidate output is a Docker process without model usage",
    })
  }
  if (
    observation.response_model !== undefined &&
    (observation.operation !== "runner" || !hasCompletedMessage(observation))
  ) {
    context.addIssue({
      code: "custom",
      path: ["response_model"],
      message: "response model names need a runner attempt with a completed message",
    })
  }
}

export const LocalReceiptObservationV1Schema = z
  .object({
    stage: DevelopmentStageSchema,
    variant: z.enum(["baseline", "candidate"]),
    case_id: z.string().min(1),
    operation: z.enum(["runner", "candidate_output", "verifier"]),
    receipt: z.union([DockerReceiptSchema, NativeProcessReceiptSchema]),
    usage: ObservedUsageSchema.optional(),
    runner_usage: ClaudeObservedUsageSchema.optional(),
    /**
     * A cost that is unknown but bounded below, written instead of `usage`. It exists so a
     * resumed run can tell a transport failure, which the run continued past, from an
     * attempt whose cost is genuinely unknown, which stops the run fail-closed. The zero
     * bound is labelled with its cause and is never a measured zero. Optional and never
     * defaulted: observations sealed before it existed omit the key.
     */
    unknown_cost: UnknownAttemptCostSchema.optional(),
    runner_unknown_cost: ClaudeUnknownAttemptCostSchema.optional(),
    /**
     * Why a billed attempt ended early. Written beside `usage`, never instead of it, because
     * the cost here is measured. Optional and never defaulted: observations sealed before it
     * existed omit the key.
     */
    provider_outage: ProviderOutageSchema.optional(),
    /** How the last model message ended. Never defaulted: a record without it was not checked. */
    answer_stop: AnswerStopSchema.optional(),
    /** Optional and never defaulted: observations sealed before it existed omit the key. */
    runner_report: RunnerReportSchema.optional(),
    /** Other model names in the completed messages. Goppi 0.0.5 and earlier did not check them. */
    response_model: ResponseModelRecordSchema.optional(),
    /** Authenticated local raw-chunk capture of the stdout bytes the Docker receipt hashes. */
    raw_stdout: CandidateRawStdoutSchema.optional(),
  })
  .strict()
  .readonly()
  .superRefine(validateLocalReceiptObservation)
export const LocalReceiptObservationV2Schema = LocalReceiptObservationV1Schema.unwrap()
  .extend({
    schema: z.literal("goppi.local_process_observation.v2"),
    repeat_index: z.number().int().min(0).max(99),
    repeat_run_id: DigestSchema,
  })
  .strict()
  .readonly()
  // `.unwrap()` takes the plain object back, so the V1 refinement does not come with it and
  // the repeated shape has to state the same rule for itself.
  .superRefine(validateLocalReceiptObservation)
export const LocalReceiptObservationSchema = z.union([
  LocalReceiptObservationV1Schema,
  LocalReceiptObservationV2Schema,
])
export type LocalReceiptObservation = z.infer<typeof LocalReceiptObservationSchema>

const RunPayloadV1Schema = z
  .object({
    schema: z.literal("goppi.local_run_result.v1"),
    backend: z.literal("native").optional(),
    reservation: HistoricalLocalRunReservationSchema,
    cycle: ManualCycleResultV1Schema,
    profile: z.enum([
      "pi_0_84_4",
      "pi_1_3_0",
      "pi_1_8_0",
      "claude_code_2_1_341_native",
      "synthetic_conformance",
    ]),
    observations: z.array(LocalReceiptObservationV1Schema).readonly(),
    /**
     * Optional and never defaulted, written only when the run waited at least once: results
     * sealed before connectivity waits existed omit the key and keep their exact bytes.
     */
    transport_waits: z.array(LocalTransportWaitSchema).min(1).readonly().optional(),
    /**
     * Stored runner attempts that a resume decided as `infra` missing because their answers
     * were not stored. Optional and never defaulted, written only when a resume paid that cost,
     * so a reader can tell a resumed run's lost units from infrastructure failures.
     */
    resume_replays: z.array(z.string().min(1)).min(1).readonly().optional(),
  })
  .strict()
const RunPayloadV2Schema = RunPayloadV1Schema.extend({
  schema: z.literal("goppi.local_run_result.v2"),
  cycle: ManualCycleResultV2Schema,
  observations: z.array(LocalReceiptObservationV2Schema).readonly(),
}).strict()

const RunPayloadV3Schema = RunPayloadV1Schema.extend({
  schema: z.literal("goppi.local_run_result.v3"),
  cycle: z.union([ManualCycleResultV1Schema, ManualCycleResultV2Schema]),
  observations: z.array(LocalReceiptObservationSchema).readonly(),
  holdout_exposure: HoldoutExposureBindingSchema,
}).strict()
const RunPayloadV4Schema = RunPayloadV1Schema.extend({
  schema: z.literal("goppi.local_run_result.v4"),
  backend: z.enum(["native", "docker"]),
  reservation: CurrentLocalRunReservationSchema,
  cycle: z.union([ManualCycleResultV1Schema, ManualCycleResultV2Schema]),
  observations: z.array(LocalReceiptObservationSchema).readonly(),
  holdout_exposure: HoldoutExposureBindingSchema.optional(),
}).strict()
export const LocalRunResultV1Schema = RunPayloadV1Schema.extend({
  authentication_tag: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine(validateRunResult)
export const LocalRunResultV2Schema = RunPayloadV2Schema.extend({
  authentication_tag: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine(validateRunResult)
export const LocalRunResultV3Schema = RunPayloadV3Schema.extend({
  authentication_tag: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((result, context) => {
    validateRunResult(result, context)
    validateResultObservationGeneration(result, context)
    validateHeldoutExposureRequirement(result, context)
  })
export const LocalRunResultV4Schema = RunPayloadV4Schema.extend({
  authentication_tag: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((result, context) => {
    validateRunResult(result, context)
    validateResultObservationGeneration(result, context)
    if (result.reservation.result_contract.holdout_exposure === "required")
      validateHeldoutExposureRequirement(result, context)
    if (
      (result.reservation.result_contract.holdout_exposure === "required") !==
      (result.holdout_exposure !== undefined)
    )
      context.addIssue({ code: "custom", message: "local run holdout exposure contract mismatch" })
  })
export const LocalRunResultSchema = z.discriminatedUnion("schema", [
  LocalRunResultV1Schema,
  LocalRunResultV2Schema,
  LocalRunResultV3Schema,
  LocalRunResultV4Schema,
])
export type LocalRunResult = z.infer<typeof LocalRunResultSchema>
export type CurrentLocalRunResult = Extract<
  LocalRunResult,
  { readonly schema: "goppi.local_run_result.v4" }
>

/** Repeated results carry manual-cycle v2 evidence; result v3 may be either form. */
export function isRepeatedLocalRunResult(
  result: LocalRunResult,
): result is LocalRunResult & { readonly cycle: z.infer<typeof ManualCycleResultV2Schema> } {
  return result.cycle.schema === "goppi.manual_cycle_result.v2"
}

const AUTHENTICATION_DOMAINS = {
  "goppi.local_run_result.v1": "goppi:local-run-result:v1\0",
  "goppi.local_run_result.v2": "goppi:local-run-result:v2\0",
  "goppi.local_run_result.v3": "goppi:local-run-result:v3\0",
  "goppi.local_run_result.v4": "goppi:local-run-result:v4\0",
} as const satisfies Readonly<Record<LocalRunResult["schema"], string>>

function validateRunResult(
  result: {
    readonly cycle: LocalRunResult["cycle"]
    readonly reservation: {
      readonly run_id: string
      readonly backend?: "native" | "docker" | undefined
    }
    readonly backend?: "native" | "docker" | undefined
    readonly observations: readonly LocalReceiptObservation[]
    readonly transport_waits?: readonly LocalTransportWait[] | undefined
    readonly resume_replays?: readonly string[] | undefined
    readonly profile: string
  },
  context: z.RefinementCtx,
): void {
  if (
    result.backend !== result.reservation.backend ||
    result.observations.some(
      (item) =>
        (item.receipt.schema === "goppi.native_process_receipt.v1" ||
          item.receipt.schema === "goppi.native_process_receipt.v2") !==
        (result.backend === "native"),
    )
  )
    context.addIssue({ code: "custom", message: "local run backend mismatch" })
  if (result.cycle.run_id !== result.reservation.run_id)
    context.addIssue({ code: "custom", message: "local run result identity mismatch" })
  if (
    result.cycle.status === "completed" &&
    (result.cycle.classification !== "confirmed" ||
      result.cycle.lifecycle_state !== "confirmed" ||
      result.cycle.next_stage !== undefined ||
      result.cycle.stage_artifacts.length !== CYCLE_STAGES.length ||
      result.cycle.stage_artifacts.some(
        (artifact, index) =>
          artifact.status !== "evaluated" || artifact.stage !== CYCLE_STAGES[index],
      ))
  )
    context.addIssue({
      code: "custom",
      message: "completed local run must be confirmed with the complete evaluated stage sequence",
      path: ["cycle"],
    })
  const attempts = result.observations.map((observation) => observation.receipt.attempt_id)
  if (new Set(attempts).size !== attempts.length)
    context.addIssue({ code: "custom", message: "duplicate local attempt receipt" })
  if (
    result.profile === "synthetic_conformance" &&
    (result.observations.some(
      (observation) =>
        observation.usage !== undefined ||
        observation.runner_usage !== undefined ||
        observation.unknown_cost !== undefined ||
        observation.runner_unknown_cost !== undefined,
    ) ||
      result.transport_waits !== undefined)
  )
    context.addIssue({ code: "custom", message: "conformance cannot claim model usage" })
  if (
    result.profile === "claude_code_2_1_341_native" &&
    result.observations.some(
      (observation) => observation.usage !== undefined || observation.unknown_cost !== undefined,
    )
  )
    context.addIssue({ code: "custom", message: "Claude run cannot claim Pi usage" })
  if (
    ["pi_0_84_4", "pi_1_3_0", "pi_1_8_0"].includes(result.profile) &&
    result.observations.some(
      (observation) =>
        observation.runner_usage !== undefined || observation.runner_unknown_cost !== undefined,
    )
  )
    context.addIssue({ code: "custom", message: "Pi run cannot claim Claude usage" })
  const reports = result.observations.map((observation) => observation.runner_report)
  if (
    result.profile !== "claude_code_2_1_341_native" &&
    reports.some((report) => report !== undefined)
  )
    context.addIssue({ code: "custom", message: "only a Claude run has runner reports" })
  if (!usesOneCliVersion(reports))
    context.addIssue({
      code: "custom",
      message: "the two sides of a comparison must use one Claude Code version",
      path: ["observations"],
    })
  validateTransportWaits(result, context)
  validateResumeReplays(result, context)
}

/** A resume replays stored runner attempts only, each at most once. */
function validateResumeReplays(
  result: Readonly<{
    observations: readonly LocalReceiptObservation[]
    resume_replays?: readonly string[] | undefined
  }>,
  context: z.RefinementCtx,
): void {
  const replays = result.resume_replays ?? []
  if (replays.length === 0) return
  const runners = new Set(
    result.observations
      .filter((observation) => observation.operation === "runner")
      .map((observation) => observation.receipt.attempt_id),
  )
  if (
    new Set(replays).size !== replays.length ||
    replays.some((attemptId) => !runners.has(attemptId))
  )
    context.addIssue({
      code: "custom",
      message: "a resume replay must name a stored runner attempt, at most once",
      path: ["resume_replays"],
    })
}

/**
 * Each wait file is authenticated on its own, but the set is not. A wait can only follow an
 * attempt the provider connection cut short, and at most once, so every sealed wait has to name
 * such an attempt and there can be no more waits than such attempts. Two records qualify,
 * because two events have the same cause: a transport failure, whose request never landed, and
 * a provider outage, which ended an attempt that had already been billed. A wait whose attempt
 * record is gone, or a wait for an attempt that finished normally, is refused. A wait file
 * removed before sealing cannot be detected here: not every such attempt is followed by a
 * wait (the last attempt of a run, or one followed by a stop, is not).
 */
function validateTransportWaits(
  result: Readonly<{
    observations: readonly LocalReceiptObservation[]
    transport_waits?: readonly LocalTransportWait[] | undefined
  }>,
  context: z.RefinementCtx,
): void {
  const waits = result.transport_waits ?? []
  if (waits.length === 0) return
  const transportAttempts = new Set(
    result.observations
      .filter(
        (observation) =>
          observation.operation === "runner" &&
          (observation.unknown_cost?.kind === "transport_error" ||
            observation.runner_unknown_cost?.kind === "transport_error" ||
            observation.provider_outage !== undefined),
      )
      .map((observation) => observation.receipt.attempt_id),
  )
  validateTransportWaitBindings(waits, transportAttempts, context)
}

/** A result's observation generation must match its cycle generation and repeat set. */
function validateResultObservationGeneration(
  result: z.output<typeof RunPayloadV3Schema> | z.output<typeof RunPayloadV4Schema>,
  context: z.RefinementCtx,
): void {
  const repeated = result.cycle.schema === "goppi.manual_cycle_result.v2"
  const expectedRepeats =
    result.cycle.schema === "goppi.manual_cycle_result.v2" ? result.cycle.expected_repeats : 1
  for (const observation of result.observations) {
    const observationRepeated = "repeat_index" in observation
    if (
      observationRepeated !== repeated ||
      (observationRepeated && observation.repeat_index >= expectedRepeats)
    ) {
      context.addIssue({ code: "custom", message: "result observations must match the cycle" })
      return
    }
  }
}

function validateHeldoutExposureRequirement(
  result: z.output<typeof RunPayloadV3Schema> | z.output<typeof RunPayloadV4Schema>,
  context: z.RefinementCtx,
): void {
  if (
    result.cycle.stage_artifacts.some(
      (artifact) => partitionForDevelopmentStage(artifact.stage) === "confirm",
    ) &&
    result.holdout_exposure?.status !== "recorded"
  )
    context.addIssue({ code: "custom", message: "held-out evidence requires a recorded receipt" })
}

export function createLocalRunReservation(input: unknown): CurrentLocalRunReservation {
  const payload = ReservationPayloadV3Schema.parse(input)
  return CurrentLocalRunReservationSchema.parse({
    ...payload,
    content_digest: reservationDigest(payload),
  })
}

export function calculateLocalRunReservationCoreDigest(input: unknown): string {
  let core: z.infer<typeof ReservationCoreSchema>
  if (
    input !== null &&
    typeof input === "object" &&
    "backend" in input &&
    input.backend === "docker"
  ) {
    const parsed = ReservationCoreV3Schema.strip().parse(input)
    const { backend: _backend, ...legacyCore } = parsed
    core = ReservationCoreSchema.parse(legacyCore)
  } else {
    core = ReservationCoreSchema.strip().parse(input)
  }
  return calculateLengthPrefixedSha256(["goppi:local-run-reservation-core:v1", canonicalJson(core)])
}

/**
 * Reserves the run's alias and, for the caller that creates it, its empty inventory. The fixed
 * program version, or null for a run that starts none, is recorded with the inventory once, when
 * the alias is created; a later caller of the same alias finds it as it was.
 */
export async function reserveLocalRun(
  root: string,
  input: unknown,
  key: Uint8Array,
  fixedProgramVersion: number | null,
): Promise<
  Readonly<{ reservation: CurrentLocalRunReservation; publication: "created" | "existing" }>
> {
  const reservation = CurrentLocalRunReservationSchema.parse(input)
  createLocalRunInventoryPresenceMarker(reservation, key, fixedProgramVersion)
  if (
    Buffer.byteLength(`${canonicalJson(reservation)}\n`, "utf8") > LOCAL_RUN_RESERVATION_MAX_BYTES
  )
    throw new Error("LOCAL_RUN_RESERVATION_LIMIT_EXCEEDED")
  const publication = await writeImmutableProjectJson(
    root,
    reservationPath(reservation.alias),
    reservation,
  )
  if (publication === "created") {
    await initializeLocalRunInventoryPresence(
      root,
      reservation,
      key,
      await createCurrentAliasOwnerGuard(root, reservation),
      fixedProgramVersion,
    )
  }
  return { reservation, publication }
}

async function createCurrentAliasOwnerGuard(
  root: string,
  reservation: Extract<LocalRunReservation, { schema: "goppi.local_run_reservation.v3" }>,
) {
  const path = reservationPath(reservation.alias)
  try {
    const aliasPath = await resolveProjectArtifactPath(root, path)
    const aliasDirectory = dirname(aliasPath)
    const runsRoot = dirname(aliasDirectory)
    const runsIdentity = await verifyPrivateDirectory(runsRoot, basename(runsRoot))
    const aliasDirectoryIdentity = await verifyPrivateDirectory(
      aliasDirectory,
      basename(aliasDirectory),
    )
    const aliasIdentity = await verifyPrivateRegularFile(aliasPath, basename(aliasPath))
    const expectedBytes = Buffer.from(`${canonicalJson(reservation)}\n`, "utf8")
    const assertIdentities = async () => {
      const currentRuns = await verifyPrivateDirectory(runsRoot, basename(runsRoot))
      const currentAliasDirectory = await verifyPrivateDirectory(
        aliasDirectory,
        basename(aliasDirectory),
      )
      const currentAlias = await verifyPrivateRegularFile(aliasPath, basename(aliasPath))
      if (
        currentRuns.dev !== runsIdentity.dev ||
        currentRuns.ino !== runsIdentity.ino ||
        currentAliasDirectory.dev !== aliasDirectoryIdentity.dev ||
        currentAliasDirectory.ino !== aliasDirectoryIdentity.ino ||
        currentAlias.dev !== aliasIdentity.dev ||
        currentAlias.ino !== aliasIdentity.ino
      )
        throw new LocalRunInventoryPresenceError()
    }
    const assertAliasOwner = async () => {
      try {
        await assertIdentities()
        if (!(await projectFileContentEquals(root, path, expectedBytes)))
          throw new LocalRunInventoryPresenceError()
        await assertIdentities()
      } catch (cause) {
        if (cause instanceof LocalRunInventoryPresenceError) throw cause
        throw new LocalRunInventoryPresenceError({ cause })
      }
    }
    await assertAliasOwner()
    return { runsRoot, assertAliasOwner }
  } catch (cause) {
    if (cause instanceof LocalRunInventoryPresenceError) throw cause
    throw new LocalRunInventoryPresenceError({ cause })
  }
}

export async function loadLocalRunReservation(
  root: string,
  alias: string,
  options: ReadProjectFileOptions = {},
): Promise<LocalRunReservation> {
  const maxBytes = boundedReservationReadBytes(options.maxBytes)
  const reservation = LocalRunReservationSchema.parse(
    JSON.parse(
      await readProjectFile(root, reservationPath(alias), {
        maxBytes,
        ...(options.budget === undefined ? {} : { budget: options.budget }),
      }),
    ),
  )
  if (reservation.alias !== alias) throw new Error("LOCAL_RUN_ALIAS_MISMATCH")
  return reservation
}

/** Distinguishes a missing result file from a present result that fails authentication. */
export async function localRunResultExists(root: string, runId: string): Promise<boolean> {
  return projectFileExists(root, resultPath(runId))
}

export async function storeLocalRunResult(
  root: string,
  input: unknown,
  key: Uint8Array,
): Promise<CurrentLocalRunResult> {
  const payload = RunPayloadV4Schema.parse(input)
  const result = LocalRunResultV4Schema.parse({
    ...payload,
    authentication_tag: calculateLocalRunResultAuthenticationTag(payload, key),
  })
  const reserved = await loadLocalRunReservation(root, result.reservation.alias)
  if (reserved.content_digest !== result.reservation.content_digest)
    throw new Error("LOCAL_RUN_ALIAS_MISMATCH")
  await verifyResultExecutionScope(root, reserved, result, key)
  await verifyResultHoldoutExposure(root, result, key)
  if (reserved.schema !== "goppi.local_run_reservation.v3")
    throw new LocalRunInventoryPresenceError()
  await verifyLocalRunInventoryPresence(root, reserved, key)
  try {
    await writeImmutableProjectJson(root, resultPath(result.cycle.run_id), result, {
      parent: "require_existing",
    })
  } catch (cause) {
    // A required parent may disappear after the preflight but before publication. Identify
    // that lost live state without converting unrelated immutable or operational failures.
    try {
      await verifyLocalRunInventoryPresence(root, reserved, key)
    } catch (recheckCause) {
      if (recheckCause instanceof LocalRunInventoryPresenceError) throw recheckCause
    }
    throw cause
  }
  return result
}

/** Loads authenticated completed work only; no executor, credential resolver or write is involved. */
export async function loadLocalRunResult(
  root: string,
  alias: string,
  key: Uint8Array,
  options: Readonly<{
    readonly reservationMaxBytes?: number
    readonly resultMaxBytes?: number
    readonly readBudget?: ReadProjectByteBudget
  }> = {},
): Promise<LocalRunResult> {
  return (await loadLocalRunResultRecord(root, alias, key, options)).result
}

/** One authenticated read of the result and its exact reservation for local projections. */
export async function loadLocalRunResultRecord(
  root: string,
  alias: string,
  key: Uint8Array,
  options: Readonly<{
    readonly reservationMaxBytes?: number
    readonly resultMaxBytes?: number
    readonly readBudget?: ReadProjectByteBudget
  }> = {},
): Promise<Readonly<{ reservation: LocalRunReservation; result: LocalRunResult }>> {
  const reservation = await loadLocalRunReservation(root, alias, {
    ...(options.reservationMaxBytes === undefined ? {} : { maxBytes: options.reservationMaxBytes }),
    ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
  })
  const result = LocalRunResultSchema.parse(
    JSON.parse(
      await readProjectFile(root, resultPath(reservation.run_id), {
        ...(options.resultMaxBytes === undefined ? {} : { maxBytes: options.resultMaxBytes }),
        ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
      }),
    ),
  )
  const { authentication_tag, ...payload } = result
  if (
    result.reservation.content_digest !== reservation.content_digest ||
    !timingSafeEqual(
      Buffer.from(authentication_tag.slice(7), "hex"),
      Buffer.from(calculateLocalRunResultAuthenticationTag(payload, key).slice(7), "hex"),
    )
  )
    throw new Error("LOCAL_RUN_AUTHENTICATION_FAILED")
  await verifyResultExecutionScope(
    root,
    reservation,
    result,
    key,
    options.readBudget === undefined ? {} : { budget: options.readBudget },
  )
  await verifyResultHoldoutExposure(
    root,
    result,
    key,
    options.readBudget === undefined ? {} : { budget: options.readBudget },
  )
  await assertLocalRunFixedProgramEvidenceReplayable({
    root,
    reservation,
    result,
    key,
    ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
  })
  return { reservation, result }
}

async function verifyResultExecutionScope(
  root: string,
  reservation: LocalRunReservation,
  result: LocalRunResult,
  key: Uint8Array,
  options: Readonly<{ budget?: ReadProjectByteBudget }> = {},
): Promise<void> {
  if (reservation.execution_scope_digest === undefined) return
  const scope = await loadLocalExecutionScope(root, reservation.alias, key, options)
  if (
    scope === undefined ||
    scope.content_digest !== reservation.execution_scope_digest ||
    scope.plan_digest !== reservation.plan_digest ||
    scope.scoped_execution_identity_digest !== reservation.execution_identity_digest
  )
    throw new Error("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
  verifyLocalExecutionScopeResult(scope, reservation, result)
}

export function verifyLocalExecutionScopeResult(
  scope: LocalExecutionScope,
  reservation: LocalRunReservation,
  result: Pick<LocalRunResult, "cycle" | "observations">,
): void {
  if (
    scope.content_digest !== reservation.execution_scope_digest ||
    scope.plan_digest !== reservation.plan_digest ||
    scope.scoped_execution_identity_digest !== reservation.execution_identity_digest
  )
    throw new Error("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
  const allowedStages =
    scope.pause_after_stage === "same_batch"
      ? (["same_batch"] as const)
      : (["same_batch", "held_in"] as const)
  const allowedStageSet = new Set<string>(allowedStages)
  const artifactStages = result.cycle.stage_artifacts.map((artifact) => artifact.stage)
  const artifactStageSet = new Set(artifactStages)
  const runnerCount = result.observations.filter(
    (observation) => observation.operation === "runner",
  ).length
  if (
    reservation.backend !== "native" ||
    result.cycle.status === "completed" ||
    artifactStages.length < 1 ||
    artifactStages.length > allowedStages.length ||
    artifactStages.some((stage, index) => stage !== allowedStages[index]) ||
    result.observations.some(
      (observation) =>
        !allowedStageSet.has(observation.stage) || !artifactStageSet.has(observation.stage),
    ) ||
    runnerCount > scope.max_fresh_runner_attempts
  )
    throw new Error("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
  if (result.cycle.status === "paused") {
    const boundaryIndex = allowedStages.length - 1
    const boundary = result.cycle.stage_artifacts[boundaryIndex]
    const expectedNext = scope.pause_after_stage === "same_batch" ? "held_in" : "held_out"
    if (
      artifactStages.length !== allowedStages.length ||
      boundary?.status !== "evaluated" ||
      result.cycle.next_stage !== expectedNext ||
      runnerCount !== scope.max_fresh_runner_attempts
    )
      throw new Error("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
  } else if (result.cycle.next_stage !== undefined) {
    throw new Error("LOCAL_RUN_EXECUTION_SCOPE_INVALID")
  }
}

/** Every load and store of a plan-v4 result re-proves its receipt binding. */
async function verifyResultHoldoutExposure(
  root: string,
  result: LocalRunResult,
  key: Uint8Array,
  options: Readonly<{ budget?: ReadProjectByteBudget }> = {},
): Promise<void> {
  if (
    result.schema !== "goppi.local_run_result.v3" &&
    result.schema !== "goppi.local_run_result.v4"
  )
    return
  if (result.holdout_exposure === undefined) return
  await verifyHoldoutExposureBinding(
    root,
    {
      binding: result.holdout_exposure,
      run_id: result.cycle.run_id,
      plan_digest: result.reservation.plan_digest,
      execution_identity_digest: result.reservation.execution_identity_digest,
      baseline_snapshot_digest: result.reservation.baseline_snapshot_digest,
      candidate_snapshot_digest: result.reservation.candidate_snapshot_digest,
      planned_repeats:
        result.cycle.schema === "goppi.manual_cycle_result.v2" ? result.cycle.expected_repeats : 1,
    },
    key,
    options,
  )
}

function reservationPath(alias: string): string {
  return `.goppi/runs/by-alias/${LocalAliasSchema.parse(alias)}.json`
}
function boundedReservationReadBytes(requested: number | undefined): number {
  if (requested === undefined) return LOCAL_RUN_RESERVATION_MAX_BYTES
  if (!Number.isSafeInteger(requested) || requested < 1 || requested > 64 * 1024 * 1024)
    throw new TypeError("READ_MAX_BYTES_INVALID")
  return Math.min(requested, LOCAL_RUN_RESERVATION_MAX_BYTES)
}
function resultPath(runId: string): string {
  return `.goppi/runs/${DigestSchema.parse(runId).slice(7)}/local-result.json`
}
function reservationDigest(payload: unknown): string {
  const parsed = ReservationPayloadSchema.parse(payload)
  return calculateLengthPrefixedSha256([
    parsed.schema === "goppi.local_run_reservation.v1"
      ? "goppi:local-run-reservation:v1"
      : parsed.schema === "goppi.local_run_reservation.v2"
        ? "goppi:local-run-reservation:v2"
        : "goppi:local-run-reservation:v3",
    canonicalJson(parsed),
  ])
}
/** Domain-separated local-result authentication shared by storage and compatibility goldens. */
export function calculateLocalRunResultAuthenticationTag(
  payload: { readonly schema: LocalRunResult["schema"] },
  key: Uint8Array,
): string {
  return `sha256:${createHmac("sha256", key)
    .update(AUTHENTICATION_DOMAINS[payload.schema])
    .update(canonicalJson(payload))
    .digest("hex")}`
}
