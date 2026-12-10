import { describe, it } from "vitest"

import type { EvidenceBundleV2 } from "../../src/evidence/evidence-contract.js"
import { EvidenceBundleV2Schema } from "../../src/evidence/evidence-contract.js"
import type { EvidenceSignal } from "../../src/evidence/measurement.js"
import { assertNever, expectDigestFailure } from "./digest-test-assertions.js"
import { createSequentialEvidence } from "./fixtures.js"

type SequentialSignal = Extract<EvidenceSignal, Readonly<{ kind: "sequential" }>>

type SequentialMutation = Readonly<{
  name: string
  apply: (signal: SequentialSignal) => SequentialSignal
}>

const MUTATIONS: readonly SequentialMutation[] = [
  { name: "claim_id", apply: (signal) => ({ ...signal, claim_id: "changed" }) },
  { name: "read", apply: (signal) => ({ ...signal, read: "warn" }) },
  { name: "method", apply: (signal) => ({ ...signal, method: "changed" }) },
  { name: "e_value", apply: (signal) => ({ ...signal, e_value: 5 }) },
  { name: "null_id", apply: (signal) => ({ ...signal, null_id: "changed" }) },
  {
    name: "stop_reason",
    apply: (signal) => ({ ...signal, stop_reason: "boundary_crossed" }),
  },
  {
    name: "observations_used",
    apply: (signal) => ({ ...signal, observations_used: 1 }),
  },
  { name: "cost_used", apply: (signal) => ({ ...signal, cost_used: 2 }) },
]

describe("sequential signal digest coverage", () => {
  it.each(MUTATIONS)("rejects semantic mutation: $name", ({ apply }) => {
    // Given
    const evidence = createSequentialEvidence()

    // When
    const result = EvidenceBundleV2Schema.safeParse(changeSequentialSignal(evidence, apply))

    // Then
    expectDigestFailure(result)
  })
})

function changeSequentialSignal(
  evidence: EvidenceBundleV2,
  apply: (signal: SequentialSignal) => SequentialSignal,
): unknown {
  return {
    ...evidence,
    signals: evidence.signals.map((signal) => {
      switch (signal.kind) {
        case "sequential":
          return apply(signal)
        case "interval":
        case "reliability":
        case "advisory":
          return signal
        default:
          return assertNever(signal)
      }
    }),
  }
}
