export type CostCoverageEntry = Readonly<{
  operation: string
  hasUsage: boolean
  terminationReason: string
  exitCode: number | null
}>

/** Coverage of reported usage; verifier attempts count only when a verifier reports usage. */
export function summarizeCostCoverage(entries: readonly CostCoverageEntry[]) {
  let runnerAttempts = 0
  let runnerAttemptsWithUsage = 0
  let verifierAttempts = 0
  let verifierAttemptsWithUsage = 0
  let partialUsageAttempts = 0
  for (const entry of entries) {
    if (entry.operation === "runner") {
      runnerAttempts += 1
      if (entry.hasUsage) runnerAttemptsWithUsage += 1
    } else if (entry.operation === "verifier") {
      verifierAttempts += 1
      if (entry.hasUsage) verifierAttemptsWithUsage += 1
    }
    if (entry.hasUsage && (entry.terminationReason !== "completed" || entry.exitCode !== 0)) {
      partialUsageAttempts += 1
    }
  }
  return {
    runnerAttempts,
    runnerAttemptsWithUsage,
    verifierAttempts,
    verifierAttemptsWithUsage,
    partialUsageAttempts,
    lowerBound:
      runnerAttemptsWithUsage < runnerAttempts ||
      (verifierAttemptsWithUsage > 0 && verifierAttemptsWithUsage < verifierAttempts) ||
      partialUsageAttempts > 0,
  }
}
