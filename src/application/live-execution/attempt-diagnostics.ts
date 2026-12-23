import { z } from "zod"
import { countProviderErrors, ProviderErrorCountsSchema } from "../../contracts/provider-error.js"
import { aggregateCounts } from "../../report/aggregation.js"
import { compareText } from "../../report/redaction.js"
import type { NativeProcessReceipt } from "../../runtime/native-contracts.js"
import { attemptProviderError } from "./attempt-accounting-contracts.js"
import type { LocalReceiptObservation, LocalRunResult } from "./run-store.js"

const countSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

const terminalCountsSchema = z
  .object({
    completed_zero: countSchema,
    completed_nonzero: countSchema,
    timeout: countSchema,
    aborted: countSchema,
    output_limit: countSchema,
    stdin_error: countSchema,
    start_failed: countSchema,
    signaled: countSchema,
    outcome_unknown_after_start: countSchema,
  })
  .strict()
  .readonly()

const TERMINAL_KEYS = [
  "completed_zero",
  "completed_nonzero",
  "timeout",
  "aborted",
  "output_limit",
  "stdin_error",
  "start_failed",
  "signaled",
  "outcome_unknown_after_start",
] as const

/** Fixed public signal vocabulary; arbitrary receipt strings are never projected. */
const RUN_ATTEMPT_POSIX_SIGNALS = [
  "SIGABRT",
  "SIGALRM",
  "SIGBUS",
  "SIGCHLD",
  "SIGCONT",
  "SIGFPE",
  "SIGHUP",
  "SIGILL",
  "SIGINT",
  "SIGKILL",
  "SIGPIPE",
  "SIGPOLL",
  "SIGPROF",
  "SIGQUIT",
  "SIGSEGV",
  "SIGSTOP",
  "SIGSYS",
  "SIGTERM",
  "SIGTRAP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGURG",
  "SIGUSR1",
  "SIGUSR2",
  "SIGVTALRM",
  "SIGXCPU",
  "SIGXFSZ",
] as const

const signalNames = new Set<string>(RUN_ATTEMPT_POSIX_SIGNALS)
const signalSchema = z.enum(RUN_ATTEMPT_POSIX_SIGNALS)

const nonzeroExitCodeHistogramSchema = z
  .array(
    z
      .object({ exit_code: z.number().int().min(1).max(255), count: countSchema })
      .strict()
      .readonly(),
  )
  .max(255)
  .readonly()
  .superRefine((entries, context) => {
    if (
      entries.some(
        (entry, index) =>
          index > 0 && entry.exit_code <= (entries[index - 1]?.exit_code ?? entry.exit_code),
      )
    )
      context.addIssue({ code: "custom", message: "exit-code histogram must be sorted and unique" })
  })

const signalHistogramSchema = z
  .array(z.object({ signal: signalSchema, count: countSchema }).strict().readonly())
  .max(RUN_ATTEMPT_POSIX_SIGNALS.length)
  .readonly()
  .superRefine((entries, context) => {
    if (
      entries.some(
        (entry, index) =>
          index > 0 && compareText(entry.signal, entries[index - 1]?.signal ?? entry.signal) <= 0,
      )
    )
      context.addIssue({ code: "custom", message: "signal histogram must be sorted and unique" })
  })

const operationDiagnosticsSchema = z
  .object({
    recorded_receipt_count: countSchema,
    terminal_counts: terminalCountsSchema,
    nonzero_exit_codes: nonzeroExitCodeHistogramSchema,
    other_nonzero_exit_code_count: countSchema,
    signals: signalHistogramSchema,
    other_or_unspecified_signal_count: countSchema,
    transport_marker_count: countSchema,
  })
  .strict()
  .readonly()
  .superRefine((operation, context) => {
    const terminalTotal = TERMINAL_KEYS.reduce(
      (total, key) => total + operation.terminal_counts[key],
      0,
    )
    const nonzeroTotal = operation.nonzero_exit_codes.reduce(
      (total, entry) => total + entry.count,
      operation.other_nonzero_exit_code_count,
    )
    const signalTotal = operation.signals.reduce(
      (total, entry) => total + entry.count,
      operation.other_or_unspecified_signal_count,
    )
    if (terminalTotal !== operation.recorded_receipt_count)
      context.addIssue({ code: "custom", message: "terminal counts must equal receipt count" })
    if (nonzeroTotal !== operation.terminal_counts.completed_nonzero)
      context.addIssue({
        code: "custom",
        message: "nonzero exit counts must equal their terminal bucket",
      })
    if (signalTotal !== operation.terminal_counts.signaled)
      context.addIssue({
        code: "custom",
        message: "signal counts must equal their terminal bucket",
      })
    if (operation.transport_marker_count > operation.recorded_receipt_count)
      context.addIssue({ code: "custom", message: "transport markers cannot exceed receipt count" })
  })

const evaluatedEvidenceSchema = z.union([
  z
    .object({ status: z.literal("unavailable") })
    .strict()
    .readonly(),
  z
    .object({
      status: z.literal("available"),
      missing_units: z
        .object({
          total: countSchema,
          by_reason: z
            .object({
              infra: countSchema,
              verifier_infra: countSchema,
              exhausted_retries: countSchema,
              not_started: countSchema,
            })
            .strict()
            .readonly(),
        })
        .strict()
        .readonly(),
      endpoint_failures: z
        .object({
          total: countSchema,
          by_reason: z
            .object({
              agent_timeout: countSchema,
              agent_budget: countSchema,
              agent_answer: countSchema,
            })
            .strict()
            .readonly(),
        })
        .strict()
        .readonly(),
    })
    .strict()
    .readonly()
    .superRefine((evidence, context) => {
      const missing = evidence.missing_units.by_reason
      const endpoint = evidence.endpoint_failures.by_reason
      if (
        evidence.missing_units.total !==
        missing.infra + missing.verifier_infra + missing.exhausted_retries + missing.not_started
      )
        context.addIssue({ code: "custom", message: "missing-unit reasons must equal total" })
      if (
        evidence.endpoint_failures.total !==
        endpoint.agent_timeout + endpoint.agent_budget + endpoint.agent_answer
      )
        context.addIssue({ code: "custom", message: "endpoint-failure reasons must equal total" })
    }),
])

const diagnosticBase = { schema: z.literal("goppi.run_attempt_diagnostics.v1") } as const

export const RunAttemptDiagnosticsSchema = z.union([
  z
    .object({ ...diagnosticBase, status: z.literal("unavailable") })
    .strict()
    .readonly(),
  z
    .object({ ...diagnosticBase, status: z.literal("not_applicable") })
    .strict()
    .readonly(),
  z
    .object({
      ...diagnosticBase,
      status: z.literal("available"),
      scope: z.literal("authenticated_retained_receipt_observations"),
      operations: z
        .object({ runner: operationDiagnosticsSchema, verifier: operationDiagnosticsSchema })
        .strict()
        .readonly(),
      /**
       * Optional and never defaulted. Absent means that no attempt record holds a provider error,
       * not that none occurred: outputs of goppi 0.0.5 and earlier and of Claude runs omit it.
       */
      provider_errors: ProviderErrorCountsSchema.optional(),
      evaluated_evidence: evaluatedEvidenceSchema,
    })
    .strict()
    .readonly()
    .superRefine(({ operations, provider_errors }, context) => {
      if (
        provider_errors !== undefined &&
        provider_errors.reduce((total, entry) => total + entry.attempts, 0) !==
          operations.runner.transport_marker_count + operations.verifier.transport_marker_count
      )
        context.addIssue({
          code: "custom",
          message: "provider errors must equal the transport markers",
        })
    }),
])

export type RunAttemptDiagnostics = z.infer<typeof RunAttemptDiagnosticsSchema>
type OperationDiagnostics = z.infer<typeof operationDiagnosticsSchema>

export function projectRunAttemptDiagnostics(
  result: LocalRunResult | undefined,
): RunAttemptDiagnostics {
  if (result === undefined)
    return { schema: "goppi.run_attempt_diagnostics.v1", status: "unavailable" }
  if (result.backend !== "native")
    return { schema: "goppi.run_attempt_diagnostics.v1", status: "not_applicable" }

  const byOperation = {
    runner: emptyOperationDiagnostics(),
    verifier: emptyOperationDiagnostics(),
  }
  for (const observation of result.observations) {
    if (
      observation.operation === "candidate_output" ||
      (observation.receipt.schema !== "goppi.native_process_receipt.v1" &&
        observation.receipt.schema !== "goppi.native_process_receipt.v2")
    )
      throw new TypeError("native attempt diagnostics require native process receipts")
    recordObservation(byOperation[observation.operation], observation, observation.receipt)
  }

  const evaluatedStages: Parameters<typeof aggregateCounts>[0][number][] = []
  for (const artifact of result.cycle.stage_artifacts)
    if (artifact.status === "evaluated") evaluatedStages.push(artifact)
  const providerErrors = countProviderErrors(
    result.observations.flatMap((observation) => attemptProviderError(observation) ?? []),
  )
  const projected = {
    schema: "goppi.run_attempt_diagnostics.v1" as const,
    status: "available" as const,
    scope: "authenticated_retained_receipt_observations" as const,
    operations: {
      runner: finalizeOperation(byOperation.runner),
      verifier: finalizeOperation(byOperation.verifier),
    },
    ...(providerErrors === undefined ? {} : { provider_errors: providerErrors }),
    evaluated_evidence:
      evaluatedStages.length === 0
        ? ({ status: "unavailable" } as const)
        : projectEvaluatedEvidence(aggregateCounts(evaluatedStages)),
  }
  return RunAttemptDiagnosticsSchema.parse(projected)
}

type MutableOperation = {
  recordedReceiptCount: number
  terminalCounts: Record<(typeof TERMINAL_KEYS)[number], number>
  nonzeroExitCodes: Map<number, number>
  otherNonzeroExitCodeCount: number
  signals: Map<(typeof RUN_ATTEMPT_POSIX_SIGNALS)[number], number>
  otherOrUnspecifiedSignalCount: number
  transportMarkerCount: number
}

function emptyOperationDiagnostics(): MutableOperation {
  return {
    recordedReceiptCount: 0,
    terminalCounts: {
      completed_zero: 0,
      completed_nonzero: 0,
      timeout: 0,
      aborted: 0,
      output_limit: 0,
      stdin_error: 0,
      start_failed: 0,
      signaled: 0,
      outcome_unknown_after_start: 0,
    },
    nonzeroExitCodes: new Map(),
    otherNonzeroExitCodeCount: 0,
    signals: new Map(),
    otherOrUnspecifiedSignalCount: 0,
    transportMarkerCount: 0,
  }
}

function recordObservation(
  operation: MutableOperation,
  observation: LocalReceiptObservation,
  receipt: NativeProcessReceipt,
): void {
  operation.recordedReceiptCount += 1
  if (receipt.termination_reason === "completed") {
    if (receipt.exit_code === 0) operation.terminalCounts.completed_zero += 1
    else {
      operation.terminalCounts.completed_nonzero += 1
      if (receipt.exit_code !== null && receipt.exit_code >= 1 && receipt.exit_code <= 255)
        increment(operation.nonzeroExitCodes, receipt.exit_code)
      else operation.otherNonzeroExitCodeCount += 1
    }
  } else {
    operation.terminalCounts[receipt.termination_reason] += 1
    if (receipt.termination_reason === "signaled") {
      if (receipt.exit_signal !== null && signalNames.has(receipt.exit_signal))
        increment(
          operation.signals,
          receipt.exit_signal as (typeof RUN_ATTEMPT_POSIX_SIGNALS)[number],
        )
      else operation.otherOrUnspecifiedSignalCount += 1
    }
  }
  if (
    observation.unknown_cost?.kind === "transport_error" ||
    observation.runner_unknown_cost?.kind === "transport_error" ||
    observation.provider_outage !== undefined
  )
    operation.transportMarkerCount += 1
}

function finalizeOperation(operation: MutableOperation): OperationDiagnostics {
  return {
    recorded_receipt_count: operation.recordedReceiptCount,
    terminal_counts: operation.terminalCounts,
    nonzero_exit_codes: [...operation.nonzeroExitCodes]
      .sort(([left], [right]) => left - right)
      .map(([exit_code, count]) => ({ exit_code, count })),
    other_nonzero_exit_code_count: operation.otherNonzeroExitCodeCount,
    signals: [...operation.signals]
      .sort(([left], [right]) => compareText(left, right))
      .map(([signal, count]) => ({ signal, count })),
    other_or_unspecified_signal_count: operation.otherOrUnspecifiedSignalCount,
    transport_marker_count: operation.transportMarkerCount,
  }
}

function projectEvaluatedEvidence(counts: ReturnType<typeof aggregateCounts>) {
  return {
    status: "available" as const,
    missing_units: {
      total: counts.missing_units.total,
      by_reason: counts.missing_units.by_reason,
    },
    endpoint_failures: {
      total: counts.endpoint_failures.total,
      by_reason: {
        agent_timeout: counts.endpoint_failures.by_reason.agent_timeout,
        agent_budget: counts.endpoint_failures.by_reason.agent_budget,
        agent_answer: counts.endpoint_failures.by_reason.agent_answer ?? 0,
      },
    },
  }
}

function increment<K>(counts: Map<K, number>, key: K): void {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}
