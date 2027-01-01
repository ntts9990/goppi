import type { ResolvedObservationDisposition } from "./contracts.js"

export type MissingCounts = Readonly<{
  total: number
  baseline: number
  candidate: number
  by_reason: Readonly<{
    infra: number
    verifier_infra: number
    exhausted_retries: number
    not_started: number
    unplanned_image?: number
    abstained?: number
  }>
}>

/**
 * Published endpoint-failure counts. Agent-caused failures only: a transport failure is
 * environment-caused and is counted as a missing unit under `infra` instead.
 *
 * `agent_answer` is written only once it is non-zero. Every receipt and local A/A projection
 * sealed before the reason existed has no such key, and a count that is always written would
 * change the bytes, and so the digest, of each of them on its next derivation.
 */
export type EndpointFailureReasonCounts = Readonly<{
  agent_timeout: number
  agent_budget: number
  agent_build?: number
  agent_answer?: number
}>

export type EndpointFailureCounts = Readonly<{
  total: number
  baseline: number
  candidate: number
  by_reason: EndpointFailureReasonCounts
}>

export type MutableDispositionCounts = {
  missing: {
    total: number
    baseline: number
    candidate: number
    by_reason: {
      infra: number
      verifier_infra: number
      exhausted_retries: number
      not_started: number
      unplanned_image?: number
      abstained?: number
    }
  }
  endpoint: {
    total: number
    baseline: number
    candidate: number
    by_reason: {
      agent_timeout: number
      agent_budget: number
      agent_build?: number
      agent_answer?: number
    }
  }
}

export function createDispositionCounts(): MutableDispositionCounts {
  return {
    missing: {
      total: 0,
      baseline: 0,
      candidate: 0,
      by_reason: { infra: 0, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
    },
    endpoint: {
      total: 0,
      baseline: 0,
      candidate: 0,
      by_reason: { agent_timeout: 0, agent_budget: 0 },
    },
  }
}

export function recordDisposition(
  variant: "baseline" | "candidate",
  disposition: ResolvedObservationDisposition,
  counts: MutableDispositionCounts,
): void {
  switch (disposition.kind) {
    case "observed":
      return
    case "endpoint_failure":
      counts.endpoint.total += 1
      counts.endpoint[variant] += 1
      counts.endpoint.by_reason[disposition.reason] =
        (counts.endpoint.by_reason[disposition.reason] ?? 0) + 1
      return
    case "missing":
      counts.missing.total += 1
      counts.missing[variant] += 1
      counts.missing.by_reason[disposition.reason] =
        (counts.missing.by_reason[disposition.reason] ?? 0) + 1
      return
    default:
      assertNever(disposition)
  }
}

export function recordImplicitMissing(
  variant: "baseline" | "candidate",
  counts: MutableDispositionCounts,
): void {
  counts.missing.total += 1
  counts.missing[variant] += 1
  counts.missing.by_reason.not_started += 1
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected planned unit disposition: ${String(value)}`)
}
