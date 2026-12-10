import { z } from "zod"

import type { ResolvedObservationDisposition, RunObservation } from "./contracts.js"
import { RunObservationSchema, resolveObservationDisposition } from "./contracts.js"
import {
  createDispositionCounts,
  recordDisposition,
  recordImplicitMissing,
} from "./pairing-accounting.js"
import type { ProviderAccounting } from "./provider-result.js"

export type RecoveredFailClosedAccounting = Readonly<{
  runs_per_task: number
  accounting: ProviderAccounting
}>

const RawAccountingInputSchema = z
  .object({
    profile: z.literal("stable"),
    expected_repeats: z.number().int().positive(),
    observations: z.array(RunObservationSchema).readonly(),
  })
  .passthrough()

export function recoverFailClosedAccounting(
  request: unknown,
  expectedCaseIds: readonly string[],
): RecoveredFailClosedAccounting | undefined {
  const inputProbe = RawAccountingInputSchema.safeParse(readInput(request))
  if (!inputProbe.success) return undefined
  const expectedCases = new Set(expectedCaseIds)
  const units = new Map<string, RunObservation>()
  for (const observation of inputProbe.data.observations) {
    if (
      !expectedCases.has(observation.case_id) ||
      observation.repeat_index >= inputProbe.data.expected_repeats
    ) {
      continue
    }
    const key = unitKey(observation)
    if (units.has(key)) return undefined
    units.set(key, observation)
  }

  const counts = createDispositionCounts()
  let variantAttempts = 0
  let primaryCompletePairs = 0
  let allCompletePairs = 0
  for (const caseId of expectedCaseIds) {
    for (let repeatIndex = 0; repeatIndex < inputProbe.data.expected_repeats; repeatIndex += 1) {
      const baseline = units.get(unitKeyFor(caseId, repeatIndex, "baseline"))
      const candidate = units.get(unitKeyFor(caseId, repeatIndex, "candidate"))
      const baselineDisposition = accountUnit("baseline", baseline, counts)
      const candidateDisposition = accountUnit("candidate", candidate, counts)
      variantAttempts +=
        (baselineDisposition?.attempts ?? 0) + (candidateDisposition?.attempts ?? 0)
      if (
        baselineDisposition === undefined ||
        candidateDisposition === undefined ||
        !isBinaryEndpoint(baselineDisposition) ||
        !isBinaryEndpoint(candidateDisposition)
      ) {
        continue
      }
      allCompletePairs += 1
      if (repeatIndex === 0) primaryCompletePairs += 1
    }
  }
  return {
    runs_per_task: inputProbe.data.expected_repeats,
    accounting: {
      unique_cases: expectedCaseIds.length,
      planned_primary_pairs: expectedCaseIds.length,
      primary_complete_pairs: primaryCompletePairs,
      all_complete_pairs: allCompletePairs,
      variant_attempts: variantAttempts,
      missing_units: counts.missing,
      endpoint_failures: counts.endpoint,
    },
  }
}

function accountUnit(
  variant: "baseline" | "candidate",
  observation: RunObservation | undefined,
  counts: ReturnType<typeof createDispositionCounts>,
): ResolvedObservationDisposition | undefined {
  if (observation === undefined) {
    recordImplicitMissing(variant, counts)
    return undefined
  }
  const disposition = resolveObservationDisposition(observation)
  recordDisposition(variant, disposition, counts)
  return disposition
}

function isBinaryEndpoint(disposition: ResolvedObservationDisposition): boolean {
  switch (disposition.kind) {
    case "observed":
      return disposition.outcome.kind === "binary"
    case "endpoint_failure":
      return true
    case "missing":
      return false
    default:
      return assertNever(disposition)
  }
}

function unitKey(observation: RunObservation): string {
  return unitKeyFor(observation.case_id, observation.repeat_index, observation.variant)
}

function unitKeyFor(
  caseId: string,
  repeatIndex: number,
  variant: "baseline" | "candidate",
): string {
  return `${caseId}\u0000${repeatIndex}\u0000${variant}`
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected observation disposition: ${String(value)}`)
}

function readInput(request: unknown): unknown {
  if (typeof request !== "object" || request === null || !("input" in request)) return undefined
  return request.input
}
