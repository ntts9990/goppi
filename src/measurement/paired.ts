import {
  type MeasurementInput,
  type RunObservation,
  resolveObservationDisposition,
} from "./contracts.js"
import {
  createDispositionCounts,
  type EndpointFailureCounts,
  type MissingCounts,
  recordDisposition,
  recordImplicitMissing,
} from "./pairing-accounting.js"
import { PRIMARY_INFERENCE_REPEAT_INDEX } from "./policy.js"

export type PairedBinaryCounts = Readonly<{
  fail_fail: number
  fail_pass: number
  pass_fail: number
  pass_pass: number
}>

export type PairedBinarySample = Readonly<{
  counts: PairedBinaryCounts
  expected_pairs: number
  observed_pairs: number
  missing_pairs: number
  unique_cases: number
  planned_primary_pairs: number
  primary_complete_pairs: number
  all_complete_pairs: number
  variant_runs: number
  missing_units: MissingCounts
  endpoint_failures: EndpointFailureCounts
  primary_tasks: readonly PrimaryPairedBinaryTask[]
}>

export type PrimaryPairedBinaryTask = Readonly<{
  case_id: string
  baseline: PrimaryBinaryDisposition
  candidate: PrimaryBinaryDisposition
}>

type Reason = Exclude<BinaryUnit["disposition"], { kind: "observed" }>["reason"]
type PrimaryBinaryDisposition =
  | Readonly<{ kind: "observed"; value: boolean; reason?: Reason }>
  | Readonly<{ kind: "missing"; reason?: Reason }>

export type PairingResult =
  | Readonly<{ kind: "complete"; sample: PairedBinarySample; limitations: readonly string[] }>
  | Readonly<{
      kind: "not_measured"
      expected_pairs: number
      observed_pairs: number
      missing_pairs: number
      limitations: readonly string[]
    }>

type BinaryUnit = Readonly<{
  value?: boolean
  disposition: ReturnType<typeof resolveObservationDisposition>
}>

export function countPairedBinary(
  pairs: readonly (readonly [baseline: boolean, candidate: boolean])[],
): PairedBinaryCounts {
  const counts = { fail_fail: 0, fail_pass: 0, pass_fail: 0, pass_pass: 0 }
  for (const [baseline, candidate] of pairs) {
    if (baseline && candidate) counts.pass_pass += 1
    else if (baseline) counts.pass_fail += 1
    else if (candidate) counts.fail_pass += 1
    else counts.fail_fail += 1
  }
  return counts
}

export function pairStableBinary(
  input: MeasurementInput,
  expectedCaseIds: readonly string[],
): PairingResult {
  const result = countBinaryPairs(input, expectedCaseIds)
  if (result.kind === "complete" && result.sample.primary_complete_pairs === 0)
    return {
      kind: "not_measured",
      expected_pairs: result.sample.expected_pairs,
      observed_pairs: 0,
      missing_pairs: result.sample.missing_pairs,
      limitations: result.limitations,
    }
  return result
}

/** Descriptive inventory, including tests where every primary pair has a blank. */
export function countBinaryPairs(
  input: Pick<MeasurementInput, "expected_repeats" | "observations">,
  expectedCaseIds: readonly string[],
): PairingResult {
  const caseIds = [...new Set(expectedCaseIds)].sort()
  const expectedKeys = caseIds.flatMap((caseId) =>
    Array.from({ length: input.expected_repeats }, (_, repeatIndex) =>
      pairKey(caseId, repeatIndex),
    ),
  )
  const expectedKeySet = new Set(expectedKeys)
  const observed = new Map<string, Partial<Record<"baseline" | "candidate", BinaryUnit>>>()
  const limitations: string[] = []
  const dispositionCounts = createDispositionCounts()
  let variantRuns = 0

  for (const observation of input.observations) {
    const key = pairKey(observation.case_id, observation.repeat_index)
    if (!expectedKeySet.has(key)) {
      limitations.push("an observation is outside the predeclared case inventory")
      continue
    }
    const unit = binaryUnit(observation, limitations)
    if (unit === undefined) continue
    recordDisposition(observation.variant, unit.disposition, dispositionCounts)
    variantRuns += unit.disposition.attempts
    const pair = observed.get(key) ?? {}
    observed.set(key, { ...pair, [observation.variant]: unit })
  }

  const primaryPairs: (readonly [boolean, boolean])[] = []
  const primaryTasks: PrimaryPairedBinaryTask[] = []
  let allCompletePairs = 0
  for (const caseId of caseIds) {
    for (let repeatIndex = 0; repeatIndex < input.expected_repeats; repeatIndex += 1) {
      const pair = observed.get(pairKey(caseId, repeatIndex))
      if (pair?.baseline === undefined) recordImplicitMissing("baseline", dispositionCounts)
      if (pair?.candidate === undefined) recordImplicitMissing("candidate", dispositionCounts)
      const values = pairValues(pair)
      if (repeatIndex === PRIMARY_INFERENCE_REPEAT_INDEX) {
        primaryTasks.push({
          case_id: caseId,
          baseline: primaryDisposition(pair?.baseline),
          candidate: primaryDisposition(pair?.candidate),
        })
      }
      if (values === undefined) continue
      allCompletePairs += 1
      if (repeatIndex === PRIMARY_INFERENCE_REPEAT_INDEX) primaryPairs.push(values)
    }
  }

  const plannedPrimaryPairs = caseIds.length
  const missingPairs = plannedPrimaryPairs - primaryPairs.length
  if (dispositionCounts.missing.total > 0) limitations.push("one or more planned units are missing")
  if (missingPairs > 0) limitations.push("one or more predeclared primary pairs are missing")
  const fatal = limitations.some(
    (limitation) =>
      limitation === "an observation is outside the predeclared case inventory" ||
      limitation === "stable binary measurement does not accept scalar outcomes",
  )
  if (fatal) {
    return {
      kind: "not_measured",
      expected_pairs: plannedPrimaryPairs,
      observed_pairs: primaryPairs.length,
      missing_pairs: missingPairs,
      limitations: uniqueSorted(limitations),
    }
  }
  return {
    kind: "complete",
    sample: {
      counts: countPairedBinary(primaryPairs),
      expected_pairs: plannedPrimaryPairs,
      observed_pairs: primaryPairs.length,
      missing_pairs: missingPairs,
      unique_cases: caseIds.length,
      planned_primary_pairs: plannedPrimaryPairs,
      primary_complete_pairs: primaryPairs.length,
      all_complete_pairs: allCompletePairs,
      variant_runs: variantRuns,
      missing_units: dispositionCounts.missing,
      endpoint_failures: dispositionCounts.endpoint,
      primary_tasks: primaryTasks,
    },
    limitations: uniqueSorted(limitations),
  }
}

function primaryDisposition(unit: BinaryUnit | undefined): PrimaryBinaryDisposition {
  if (!unit) return { kind: "missing", reason: "not_started" }
  const { disposition } = unit
  if (disposition.kind === "missing") return { kind: "missing", reason: disposition.reason }
  if (disposition.kind === "endpoint_failure")
    return { kind: "observed", value: false, reason: disposition.reason }
  return { kind: "observed", value: unit.value === true }
}

function binaryUnit(observation: RunObservation, limitations: string[]): BinaryUnit | undefined {
  const disposition = resolveObservationDisposition(observation)
  switch (disposition.kind) {
    case "observed":
      if (disposition.outcome.kind === "scalar") {
        limitations.push("stable binary measurement does not accept scalar outcomes")
        return undefined
      }
      return { disposition, value: disposition.outcome.value }
    case "endpoint_failure":
      return { disposition, value: false }
    case "missing":
      return { disposition }
    default:
      return assertNever(disposition)
  }
}

function pairValues(
  pair: Partial<Record<"baseline" | "candidate", BinaryUnit>> | undefined,
): readonly [boolean, boolean] | undefined {
  if (pair?.baseline?.value === undefined || pair.candidate?.value === undefined) return undefined
  return [pair.baseline.value, pair.candidate.value]
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort()
}

function pairKey(caseId: string, repeatIndex: number): string {
  return `${caseId}\u0000${repeatIndex}`
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected planned unit disposition: ${String(value)}`)
}
