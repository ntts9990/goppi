import {
  type TaskWorldAttemptEvaluationRefusal,
  type TaskWorldAttemptEvaluationResult,
  taskWorldAttemptEvaluationStatus,
} from "../../contracts/task-world-attempt-evaluation.js"
import {
  type TaskWorldLiveAttempt,
  taskWorldLiveBudgetExhausted,
  taskWorldLiveModelCompletionLabel,
  taskWorldLiveProviderContactLabel,
  taskWorldLiveProviderErrorLines,
  taskWorldLiveWorkloadTimeoutReached,
} from "../../contracts/task-world-live-attempt.js"
import type { TaskWorldTaskView } from "../../contracts/task-world-task.js"
import {
  sealTaskWorldTaskPrivateResult,
  type TaskWorldTaskPrivateCandidateOutput,
  type TaskWorldTaskPrivateGatewayExchange,
  type TaskWorldTaskPrivateResult,
} from "../../contracts/task-world-task-private-result.js"
import {
  sealTaskWorldTaskResult,
  type TaskWorldTaskResult,
} from "../../contracts/task-world-task-result.js"
import { printableJsonString, printableText } from "../../project/display-text.js"
import type {
  DockerPiLiveSnapshot,
  TaskWorldPiLiveExchangeRecord,
} from "../../runtime/docker-pi-live-journal.js"
import type {
  DockerAttemptSnapshot,
  DockerReservationV5,
  TaskWorldPiCandidateOutputReading,
  TaskWorldPiExchangeRecord,
  TaskWorldPiGatewayExchangeReading,
} from "../../runtime/docker-store.js"
import { taskWorldTaskVerdictIntegrity } from "./acceptance-service.js"
import type { TaskWorldExecutionReadOptions, TaskWorldTaskDockerRead } from "./execution-attempt.js"
import {
  taskWorldLiveBudgetGuidance,
  taskWorldLiveWorkloadTimeoutGuidance,
} from "./execution-attempt-live.js"
import {
  describeTaskWorldTaskView,
  readTaskWorldTaskSnapshot,
  taskWorldEvaluateCommand,
  taskWorldResultCommand,
} from "./task-service.js"

/**
 * A text names at most this many of an attempt's paths in each list, within this many characters
 * of escaped names; the result itself holds them all.
 */
const PATHS_SHOWN = 20
const PATH_BLOCK_CHARS = 1_000
const NOT_RECORDED = { state: "not_recorded", size_bytes: null, sha256: null } as const

/**
 * One task's result from one read: its view and the attempt evidence the view does not carry come
 * from the same classification, and the candidate output's slot from the store's one reader of
 * that attempt's journal right after it. It reads stored records only: no Docker, no write, and
 * neither the source repository, the task workspace, the attempt copy nor the evaluator root is
 * needed. Null when the task does not exist.
 */
export async function readTaskWorldTaskResult(
  projectRoot: string,
  taskId: string,
  checkWorkspace = false,
  options: TaskWorldExecutionReadOptions = {},
): Promise<TaskWorldTaskResult | null> {
  return (
    (await readTaskWorldResultSnapshot(projectRoot, taskId, checkWorkspace, options))?.result ??
    null
  )
}

/**
 * Evaluator-only result from the same task snapshot and verified trace readings as its embedded
 * public result. It reads no raw journal file directly and performs no write.
 */
export async function readTaskWorldTaskPrivateResult(
  projectRoot: string,
  taskId: string,
  options: TaskWorldExecutionReadOptions = {},
): Promise<TaskWorldTaskPrivateResult | null> {
  const snapshot = await readTaskWorldResultSnapshot(projectRoot, taskId, false, options)
  return snapshot === null
    ? null
    : sealTaskWorldTaskPrivateResult({
        result: snapshot.result,
        candidate_output: privateCandidateOutput(snapshot.candidateOutput),
        gateway_exchange: privateGatewayExchange(snapshot.gatewayExchange),
      })
}

/** One classification and verified trace reads shared by both projections. */
async function readTaskWorldResultSnapshot(
  projectRoot: string,
  taskId: string,
  checkWorkspace: boolean,
  options: TaskWorldExecutionReadOptions = {},
): Promise<Readonly<{
  result: TaskWorldTaskResult
  candidateOutput: TaskWorldPiCandidateOutputReading
  gatewayExchange: TaskWorldPiGatewayExchangeReading
}> | null> {
  const read = await readTaskWorldTaskSnapshot(projectRoot, taskId, checkWorkspace, {
    ...options,
    includeTraceEvidence: true,
  })
  if (read === null) return null
  const { view, execution } = read
  const candidateOutput = candidateOutputFromDockerRead(
    read.dockerRead,
    execution.attempt_id,
    execution.gate,
    execution.provider,
  )
  const gatewayExchange = await gatewayExchangeFromDockerRead(
    read.dockerRead,
    execution.attempt_id,
    execution.provider,
  )
  const result = sealTaskWorldTaskResult({
    schema: "goppi.task_world_task_result.v1",
    view,
    attempt: {
      attempt_id: execution.attempt_id,
      evaluation_attempt_id: execution.evaluation_attempt_id,
      provider: execution.provider,
      exit_code: execution.exit_code,
      cleanup: execution.cleanup,
      binding_check: execution.binding_check,
      delta: execution.delta,
      ledger: execution.ledger,
      attribution: "unattributed",
      reason_code: execution.evaluation_reason,
      ...(execution.live === undefined ? {} : { live: execution.live }),
      ...(execution.declared_reported_cost === undefined
        ? {}
        : { declared_reported_cost: execution.declared_reported_cost }),
    },
    attempt_trace: {
      candidate_output: candidateOutputSlot(candidateOutput),
      gateway_exchange: gatewayExchangeSlot(gatewayExchange),
    },
    world_prediction: "not_bound",
    limits: {
      acceptance_authority: "local_controls_unverified",
      merge_authorized: false,
      verdict_integrity: taskWorldTaskVerdictIntegrity(view.independent_acceptance),
      producer_authenticity: "project_local_not_established",
    },
  })
  return { result, candidateOutput, gatewayExchange }
}

function candidateOutputFromDockerRead(
  dockerRead: TaskWorldTaskDockerRead | null | undefined,
  attemptId: string | null,
  executionGate: TaskWorldTaskView["execution_gate"],
  provider: TaskWorldTaskResult["attempt"]["provider"],
): TaskWorldPiCandidateOutputReading {
  if (provider === "external_submission") return { kind: "not_available" }
  if (attemptId === null)
    return executionGate === "not_prepared" ? { kind: "not_available" } : { kind: "invalid" }
  if (dockerRead === null || dockerRead === undefined)
    return executionGate === "not_prepared" ? { kind: "not_available" } : { kind: "invalid" }
  const { evidence } = dockerRead
  if (evidence.attempt_id !== attemptId) return { kind: "invalid" }
  if (evidence.kind === "absent") return { kind: "not_available" }
  const artifact = evidence.artifacts.pi_candidate_output
  if (artifact.state === "invalid" || artifact.state === "unreadable") return { kind: "invalid" }
  const snapshot = evidence.value
  if (snapshot.reservation.schema === "goppi.docker_attempt_reservation.v5") {
    const v5Snapshot = snapshot as DockerAttemptSnapshot &
      Readonly<{ reservation: DockerReservationV5 }>
    if (v5Snapshot.reservation.request.profile === "pi_socket_fixture_v1") {
      if (artifact.state === "present") return artifact.value
      return v5Snapshot.receipt?.output_available === true
        ? { kind: "not_recorded" }
        : { kind: "not_available" }
    }
    if (v5Snapshot.reservation.request.profile !== "pi_socket_v2") return { kind: "invalid" }
    const ledger = v5Snapshot.pod?.ledger
    if (ledger?.schema !== "goppi.task_world_pi_gateway_ledger.v2") {
      // Before its 46 no citation closes the record: a 25 that no receipt vouches for yet is
      // not_vouched and none kept is not_available, as the store's reader answers while the attempt
      // runs. The slot stays the stricter answer where the two differ: a 25 that fails verification
      // is invalid by the line above, while that reader opens no 25 it has no receipt to check
      // against. A vouched record stays invalid: only the ledger's citation binds it to the attempt.
      if (artifact.state === "present")
        return artifact.value.kind === "not_vouched" ? artifact.value : { kind: "invalid" }
      return v5Snapshot.receipt?.output_available === true
        ? { kind: "not_recorded" }
        : { kind: "not_available" }
    }
    const citation = ledger.candidate_output
    if (artifact.state === "present") {
      if (citation === undefined || citation.state === "missing") return { kind: "invalid" }
      if (artifact.value.kind === "recorded" || artifact.value.kind === "withheld")
        return citation.state === artifact.value.kind &&
          citation.content_digest === artifact.value.content_digest
          ? artifact.value
          : { kind: "invalid" }
      if (artifact.value.kind === "not_vouched") return artifact.value
      // Other present-file states lack the record digest needed to close them against the ledger.
      return { kind: "invalid" }
    }
    if (citation?.state !== "missing") return { kind: "invalid" }
    const justified =
      citation.reason === "candidate_not_started"
        ? !v5Snapshot.startIntended
        : v5Snapshot.startIntended &&
          v5Snapshot.terminalObserved !== null &&
          !v5Snapshot.terminalObserved.output_available
    return justified ? { kind: "not_available" } : { kind: "invalid" }
  }
  if (snapshot.reservation.schema === "goppi.docker_attempt_reservation.v6") {
    const liveSnapshot = snapshot as DockerPiLiveSnapshot
    const candidateOutput = liveSnapshot.journal.candidateOutput
    if (artifact.state === "present") {
      if (artifact.value.kind === "recorded" || artifact.value.kind === "withheld")
        return candidateOutput?.content_digest === artifact.value.content_digest &&
          (candidateOutput.withheld !== null) === (artifact.value.kind === "withheld")
          ? artifact.value
          : { kind: "invalid" }
      if (artifact.value.kind === "not_vouched" && candidateOutput !== null) return artifact.value
      return { kind: "invalid" }
    }
    if (candidateOutput !== null) return { kind: "invalid" }
    return liveSnapshot.receipt?.output_available === true
      ? { kind: "not_recorded" }
      : { kind: "not_available" }
  }
  return { kind: "invalid" }
}

async function gatewayExchangeFromDockerRead(
  dockerRead: TaskWorldTaskDockerRead | null | undefined,
  attemptId: string | null,
  provider: TaskWorldTaskResult["attempt"]["provider"],
): Promise<TaskWorldPiGatewayExchangeReading> {
  if (provider === "external_submission") return { kind: "not_recorded" }
  if (attemptId === null) return { kind: "not_recorded" }
  if (dockerRead === null || dockerRead === undefined) return { kind: "invalid" }
  const { evidence } = dockerRead
  if (evidence.attempt_id !== attemptId) return { kind: "invalid" }
  if (evidence.kind === "absent") return { kind: "not_recorded" }
  const snapshot = evidence.value
  if (snapshot.reservation.schema === "goppi.docker_attempt_reservation.v5") {
    const v5Snapshot = snapshot as DockerAttemptSnapshot &
      Readonly<{ reservation: DockerReservationV5 }>
    if (v5Snapshot.reservation.request.profile !== "pi_socket_v2") return { kind: "not_recorded" }
    const exchange = v5Snapshot.pod?.exchange
    if (exchange === null || exchange === undefined) return { kind: "pending", missing: "exchange" }
    if (v5Snapshot.pod?.ledger?.schema !== "goppi.task_world_pi_gateway_ledger.v2")
      return { kind: "pending", missing: "ledger" }
    if (v5Snapshot.receipt === null) return { kind: "pending", missing: "receipt" }
    return exchange.status === "collected"
      ? { kind: "collected", record: exchange }
      : { kind: "unavailable", record: exchange }
  }
  if (snapshot.reservation.schema !== "goppi.docker_attempt_reservation.v6")
    return { kind: "not_recorded" }
  const liveSnapshot = snapshot as DockerPiLiveSnapshot
  const exchange = liveSnapshot.journal.exchange
  if (exchange === null) return { kind: "pending", missing: "exchange" }
  if (liveSnapshot.receipt === null) return { kind: "pending", missing: "receipt" }
  return exchange.status === "collected"
    ? { kind: "collected", record: exchange }
    : { kind: "unavailable", record: exchange }
}

const GATEWAY_REASON_PRIORITY = [
  "exchange_budget_exceeded",
  "request_commit_failed",
  "response_commit_failed",
  "response_unavailable_after_recovery",
  "response_missing",
  "request_not_forwarded",
  "credential_detected",
  "gateway_not_started",
] as const

type ExchangeRecord = Extract<TaskWorldPiGatewayExchangeReading, { record: unknown }>["record"]

/**
 * An exchange record as the result reads it. A live (v6) record keeps a missing side without a
 * reason and has no empty reason: its side is `response_missing` (the ledger, not this record,
 * says whether contact is unknown), and it never claims the gateway did not start.
 */
type ReadableSide =
  | TaskWorldPiExchangeRecord["slots"][number]["request_side"]
  | Readonly<{ state: "missing"; reason: "response_missing" }>

function readableExchange(record: ExchangeRecord): Readonly<{
  reason: TaskWorldPiExchangeRecord["reason"] | "ledger_unavailable"
  empty_reason: TaskWorldPiExchangeRecord["empty_reason"]
  slots: readonly Readonly<{
    request: number
    request_side: ReadableSide
    response_side: ReadableSide
  }>[]
  content_digest: string
}> {
  if (record.schema === "goppi.task_world_pi_gateway_exchange.v2") return record
  return {
    reason: record.reason,
    empty_reason: null,
    slots: record.slots.map((entry) => ({
      request: entry.request,
      request_side: readableSide(entry.request_side),
      response_side: readableSide(entry.response_side),
    })),
    content_digest: record.content_digest,
  }
}

function readableSide(
  side: TaskWorldPiLiveExchangeRecord["slots"][number]["request_side"],
): ReadableSide {
  return side.state === "missing" && !("reason" in side)
    ? { state: "missing", reason: "response_missing" }
    : side
}

function gatewayExchangeState(record: ReturnType<typeof readableExchange>): Readonly<{
  state: "recorded" | "partial" | "withheld" | "not_recorded"
  sizeBytes: number
  reason: (typeof GATEWAY_REASON_PRIORITY)[number] | null
}> {
  let sizeBytes = 0
  let recorded = 0
  let missing = 0
  let withheld = 0
  const reasons = new Set<string>()
  for (const entry of record.slots) {
    for (const side of [entry.request_side, entry.response_side]) {
      if (side.state === "recorded") {
        sizeBytes += side.size_bytes
        recorded += 1
      } else if (side.state === "withheld") {
        withheld += 1
        reasons.add(side.reason)
      } else {
        missing += 1
        reasons.add(side.reason)
      }
    }
  }
  if (record.empty_reason !== null) reasons.add(record.empty_reason)
  return {
    state:
      withheld > 0
        ? "withheld"
        : recorded === 0
          ? "not_recorded"
          : missing > 0
            ? "partial"
            : "recorded",
    sizeBytes,
    reason: GATEWAY_REASON_PRIORITY.find((reason) => reasons.has(reason)) ?? null,
  }
}

function gatewayExchangeSlot(
  reading: TaskWorldPiGatewayExchangeReading,
): TaskWorldTaskResult["attempt_trace"]["gateway_exchange"] {
  if (reading.kind === "not_recorded") return NOT_RECORDED
  if (reading.kind === "pending")
    return { state: "not_recorded", size_bytes: null, sha256: null, reason_code: null }
  if (reading.kind === "invalid")
    return { state: "invalid", size_bytes: null, sha256: null, reason_code: null }
  if (reading.kind === "unavailable")
    return reading.record.reason === null
      ? { state: "invalid", size_bytes: null, sha256: null, reason_code: null }
      : {
          state: "unavailable",
          size_bytes: null,
          sha256: null,
          reason_code: reading.record.reason,
        }
  const state = gatewayExchangeState(readableExchange(reading.record))
  return {
    state: state.state,
    size_bytes: state.state === "recorded" || state.state === "partial" ? state.sizeBytes : null,
    sha256: state.state === "not_recorded" ? null : reading.record.content_digest,
    reason_code: state.reason,
  }
}

function privateGatewayExchange(
  reading: TaskWorldPiGatewayExchangeReading,
): TaskWorldTaskPrivateGatewayExchange {
  if (reading.kind === "not_recorded" || reading.kind === "pending")
    return { state: "not_recorded" }
  if (reading.kind === "invalid") return { state: "invalid" }
  if (reading.kind === "unavailable")
    return reading.record.reason === null
      ? { state: "invalid" }
      : { state: "unavailable", reason: reading.record.reason }
  const record = readableExchange(reading.record)
  const state = gatewayExchangeState(record)
  // A live exchange without a request kept nothing and names no reason, unlike an unstarted gateway.
  if (state.state === "not_recorded" && record.slots.length === 0 && record.empty_reason === null)
    return { state: "not_recorded" }
  const slots = record.slots.map((entry) => ({
    request: entry.request,
    request_side: entry.request_side,
    response_side: entry.response_side,
  }))
  if (state.state === "not_recorded") return { state: "not_recorded", slots }
  return {
    state: state.state,
    slots,
    record_digest: record.content_digest,
  }
}

/**
 * The public face of the reader's answer: its state, the raw bytes a recorded output keeps and the
 * content digest of the record that keeps them, or of a withheld one; never the bytes.
 */
function candidateOutputSlot(
  reading: TaskWorldPiCandidateOutputReading,
): TaskWorldTaskResult["attempt_trace"]["candidate_output"] {
  switch (reading.kind) {
    case "recorded":
      return {
        state: "recorded",
        size_bytes: reading.output.stdout.byteLength + reading.output.stderr.byteLength,
        sha256: reading.content_digest,
      }
    case "withheld":
      return { state: "withheld", size_bytes: null, sha256: reading.content_digest }
    default:
      return { state: reading.kind, size_bytes: null, sha256: null }
  }
}

/** The evaluator-only projection of the store's already verified candidate-output reading. */
function privateCandidateOutput(
  reading: TaskWorldPiCandidateOutputReading,
): TaskWorldTaskPrivateCandidateOutput {
  switch (reading.kind) {
    case "recorded":
      return {
        state: "recorded",
        stdout_base64: reading.output.stdout.base64(),
        stderr_base64: reading.output.stderr.base64(),
        stdout_arrivals: reading.stdout_arrivals.map(([end, observedAt]) => [end, observedAt]),
        arrivals: reading.arrivals,
        record_digest: reading.content_digest,
      }
    case "withheld":
      return {
        state: "withheld",
        reason: reading.reason,
        record_digest: reading.content_digest,
      }
    default:
      return { state: reading.kind }
  }
}

/**
 * The first line of a task result's text and the headline of its agent result: the evaluation
 * reading `goppi task evaluate` exits by, the verdict and the merge token, in a fixed order. It
 * says `evaluation=`, not `status=`, since an agent result's status is whether the call did its
 * job, not how far the evaluation has come.
 */
export function describeTaskWorldTaskResultHeadline(result: TaskWorldTaskResult): string {
  const evaluation = taskWorldAttemptEvaluationStatus({
    refusals: [],
    patch_receipt: result.view.patch_receipt,
    acceptance_run: result.view.acceptance_run,
    reason_code: result.attempt.reason_code,
  })
  return `evaluation=${evaluation} verdict=${result.view.acceptance_run} merge_authorized=${result.limits.merge_authorized}`
}

/**
 * The one text of a task result, which `goppi task result --human`, `goppi task show --human` and
 * `goppi task check --human` print. Every judgment, limit and next-action sentence is built from
 * Goppi values. Paths the candidate chose come last, after every Goppi sentence, each list marked
 * as candidate-chosen and unverified, escaped, and cut to its count and character budget.
 */
export function describeTaskWorldTaskResult(result: TaskWorldTaskResult, project: string): string {
  const { view, attempt, limits } = result
  const ledger = attempt.ledger.summary
  return [
    describeTaskWorldTaskResultHeadline(result),
    describeTaskWorldTaskView(view, project),
    `Attempt ${attempt.attempt_id ?? "none"}: provider ${attempt.provider ?? "none"}; outcome ${view.attempt_outcome ?? "none"}; exit ${attempt.exit_code ?? "none"}; cleanup ${attempt.cleanup}; binding check ${attempt.binding_check ?? "none"}; delta ${attempt.delta.status} (${attempt.delta.scope}), ${attempt.attribution}; gateway ledger ${attempt.ledger.status}${ledger === null ? "" : ` (admitted ${ledger.admitted}, forwarded ${ledger.forwarded}, upstream completed ${ledger.upstream_completed}, unknown after forward ${ledger.unknown_after_forward}, rejected before forward ${ledger.rejected_before_forward}, rejected after deadline ${ledger.rejected_after_deadline}, unresolved ${ledger.unresolved}, deadline ${ledger.deadline_reached ? "reached" : "not reached"})`}.`,
    ...(attempt.live === undefined
      ? []
      : [
          describeTaskWorldLiveOutcome(attempt.live),
          ...taskWorldLiveProviderErrorLines(attempt.live),
        ]),
    `Acceptance test ${attempt.evaluation_attempt_id ?? "none"}: patch ${view.patch_receipt}; run ${view.acceptance_run}; reason ${attempt.reason_code ?? "none"}.`,
    ...liveLimitGuidance(attempt.live),
    `Limits: acceptance authority ${limits.acceptance_authority}; merge_authorized=${limits.merge_authorized}; verdict integrity ${limits.verdict_integrity}; producer authenticity ${limits.producer_authenticity}; world prediction ${result.world_prediction}, so no prediction judgment exists in this build; raw trace: candidate output ${candidateOutputText(result.attempt_trace.candidate_output)}; gateway exchange ${gatewayExchangeText(result.attempt_trace.gateway_exchange)}.`,
    pathBlock("Changed paths", attempt.delta.changed_paths),
    pathBlock("Scope violations", attempt.delta.scope_violations),
  ].join("\n")
}

/** What to do about a gateway budget the live attempt spent, if it spent one. */
function liveLimitGuidance(live: TaskWorldLiveAttempt | undefined): string[] {
  const budget = live === undefined ? null : taskWorldLiveBudgetExhausted(live.model_completion)
  if (budget !== null) return [taskWorldLiveBudgetGuidance(budget)]
  return live !== undefined && taskWorldLiveWorkloadTimeoutReached(live.model_completion)
    ? [taskWorldLiveWorkloadTimeoutGuidance()]
    : []
}

/** A live attempt's outcome dimensions in one sentence; none is derived from another. */
function describeTaskWorldLiveOutcome(live: TaskWorldLiveAttempt): string {
  const evidence =
    live.evidence === "test_profile_not_live_evidence"
      ? " An internal test profile ran the gateway and relay, so this is not evidence of a live provider attempt."
      : live.evidence === "unknown"
        ? " The live records could not be verified."
        : ""
  return `Live attempt: provider contact ${taskWorldLiveProviderContactLabel(live.provider_contact)}; model completion ${taskWorldLiveModelCompletionLabel(live.model_completion)}; Q5 scan ${live.q5.state}; workspace quota ${live.workspace_quota.state}; collection ${live.collection.state}. An HTTP response alone is no model success, and this attempt measures no cost.${evidence}`
}

function gatewayExchangeText(
  slot: TaskWorldTaskResult["attempt_trace"]["gateway_exchange"],
): string {
  return slot.reason_code ? `${slot.state} (${slot.reason_code})` : slot.state
}

/**
 * The one text of an evaluation call, which `goppi task evaluate --human` prints: the evaluation
 * reading its exit status follows, one sentence per refusal, the run's limits and the next step.
 */
export function describeTaskWorldAttemptEvaluationResult(
  result: TaskWorldAttemptEvaluationResult,
  project: string,
): string {
  const status = taskWorldAttemptEvaluationStatus(result)
  const task = `Task ${printableText(result.task_id)}`
  const reason = result.reason_code ?? "none"
  const outcome =
    status === "concluded"
      ? `${task}: acceptance test run ${result.evaluation_attempt_id ?? "none"} of the sealed patch is recorded: ${result.acceptance_run} (reason ${reason}). A recorded run is final for its seal and is never rerun.`
      : result.refusals.length > 0
        ? `${task}: ${result.refusals.map((refusal) => `${refusalSentence(refusal)} (${refusal})`).join(" ")}`
        : status === "pending"
          ? `${task}: ${pendingSentence(result)}`
          : `${task}: no acceptance run can be recorded: patch ${result.patch_receipt}, run ${result.acceptance_run}, reason ${reason}.`
  const docker = result.executor_code === null ? "" : ` Docker answered ${result.executor_code}.`
  return [
    `evaluation=${status} verdict=${result.acceptance_run} merge_authorized=false`,
    `${outcome}${docker}`,
    `Limits: any delta is unattributed; an accept stays ${result.acceptance_authority} because ${result.verdict_integrity}; merge_authorized=false.`,
    `Next: ${result.next_action}. ${nextSentence(result, project)}`,
  ].join("\n")
}

/** What the attempt journal keeps of the candidate's output, in words; never its bytes. */
function candidateOutputText(slot: TaskWorldTaskResult["attempt_trace"]["candidate_output"]) {
  if (slot.state === "recorded")
    return `recorded, ${slot.size_bytes} bytes kept only in the local attempt journal`
  if (slot.state === "withheld")
    return "withheld, only its digests kept because a credential was detected or the scan could not complete"
  return slot.state
}

/**
 * One list of candidate-chosen paths, after every Goppi sentence: its label says whose choice the
 * names are, each name is an escaped JSON string, and the names shown stop at 20 or at 1,000
 * characters, whichever comes first, with the count of all of them.
 */
function pathBlock(label: string, paths: readonly string[]): string {
  const shown: string[] = []
  let characters = 0
  for (const path of paths.slice(0, PATHS_SHOWN)) {
    const escaped = printableJsonString(path)
    if (characters + escaped.length > PATH_BLOCK_CHARS) break
    shown.push(escaped)
    characters += escaped.length
  }
  const more = shown.length < paths.length ? `, first ${shown.length} shown` : ""
  return `${label} chosen by the candidate, unverified (${paths.length}${more}): [${shown.join(", ")}]`
}

function pendingSentence(result: TaskWorldAttemptEvaluationResult): string {
  if (result.patch_receipt === "not_sealed")
    return "its patch can still be sealed and run; evaluating again does it."
  if (result.reason_code === "evaluation_infrastructure_unobserved")
    return result.acceptance_run === "in_progress"
      ? "Docker did not observe the latest container's start, so no verdict is recorded yet; evaluating again tries another judge start (at most three tries, without rerunning a started test) or records an exhausted run."
      : "Docker did not observe the latest run's start, so it is no verdict; evaluating again starts the next run, at most three in all."
  if (result.acceptance_run === "in_progress")
    return "an acceptance test run is journaled without a record. It may still run under its recorded owner; evaluating again resumes it and never starts another."
  return "its patch is sealed and no acceptance test run has started; evaluating again starts it."
}

function refusalSentence(refusal: TaskWorldAttemptEvaluationRefusal): string {
  switch (refusal) {
    case "execution_evidence_invalid":
      return "The stored execution policy, claim or Docker journal could not be verified against this task and this build."
    case "policy_missing":
      return "No execution policy is stored, so there is no attempt to evaluate."
    case "attempt_not_recorded":
      return "The policy's attempt is not recorded yet; goppi task show names its next step, such as waiting or recovery."
    case "provider_profile_not_enabled":
      return "The attempt's provider profile does not match its policy, so this build cannot evaluate it."
    case "attempt_not_eligible":
      return "The attempt cannot be sealed: it needs a completed exit 0, a removed cleanup and a delta inside the allowed paths (a live attempt also a complete provider turn, its own programs and a collected workspace within quota), and its reason code says which is missing."
    case "attempt_copy_changed":
      return "The stopped attempt copy changed after the attempt, so its patch is never sealed; that refusal is recorded."
    case "unexpected_git_entry":
      return "The attempt copy's .git placeholder changed after the attempt, so its patch is never sealed; that refusal is recorded."
    case "controls_changed":
      return "The Pi controls changed after the attempt, so its patch is never sealed; that refusal is recorded."
    case "collected_workspace_changed":
      return "The live attempt's collected workspace changed after it was observed, so its patch is never sealed; that refusal is recorded."
    case "task_workspace_changed":
      return "The task workspace differs from its record, so nothing was sealed or recorded."
    case "patch_too_large":
      return "The delta exceeds the 16 MiB seal cap, so no test runs for it."
    case "evaluation_evidence_invalid":
      return "The patch seal, the acceptance record or a test journal could not be verified."
    case "evaluation_root_invalid":
      return "The evaluator root must be an existing owner-only directory apart from the project, source, task workspace and Pi attempt copy, and a journaled run resumes only under the root it started with; nothing was started."
    case "evaluation_inputs_unavailable":
      return "The sealed test or the base files could not be read now; nothing ran."
    case "patch_seal_unavailable":
      return "The stopped attempt copy could not be read now; nothing was recorded."
    case "evaluation_record_unavailable":
      return "The run's record could not be written or read now; the next evaluation reuses the same run."
    case "test_profile_retired":
      return "The policy's test is under the retired profile, whose test shares a process with the candidate's code, so no new run of it starts; only a journaled run is resumed, and a new task replaces this one."
  }
}

function nextSentence(result: TaskWorldAttemptEvaluationResult, project: string): string {
  switch (result.next_action) {
    case "evaluate_attempt":
      return `Evaluate again with ${taskWorldEvaluateCommand(result.task_id, project)}.`
    case "inspect_attempt_result":
      return `${taskWorldResultCommand(result.task_id, project)} shows its evidence and verdict without starting anything.`
    case "preserve_evidence":
      return "Preserve the project directory for diagnosis."
    case "repair_workspace":
      return "Check the task workspace with goppi task check, repair it, then evaluate again."
    case "show_task":
      return "goppi task show names the task's next step."
  }
}
