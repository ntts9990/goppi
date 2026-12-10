import { describe, expect, it } from "vitest"
import { assembleEvidence } from "../../src/evidence/assemble-evidence.js"
import type { EvidenceBundleV2 } from "../../src/evidence/evidence-contract.js"
import { EvidenceBundleV2Schema } from "../../src/evidence/evidence-contract.js"
import { createAssemblyInput } from "./fixtures.js"

type StructuralMutation = Readonly<{
  name: string
  apply: (evidence: EvidenceBundleV2) => unknown
}>

const MUTATIONS: readonly StructuralMutation[] = [
  { name: "schema changed", apply: (value) => ({ ...value, schema: "unknown" }) },
  { name: "top-level field omitted", apply: omitEvidencePatchId },
  { name: "nested field omitted", apply: omitBaselineVariant },
  { name: "unknown top-level field", apply: (value) => ({ ...value, unknown: true }) },
  {
    name: "unknown nested field",
    apply: (value) => ({ ...value, provenance: { ...value.provenance, unknown: true } }),
  },
  {
    name: "unknown array-entry field",
    apply: (value) => ({
      ...value,
      signals: value.signals.map((signal) => ({ ...signal, unknown: true })),
    }),
  },
  {
    name: "invalid signal discriminant",
    apply: (value) => ({
      ...value,
      signals: value.signals.map((signal) => ({ ...signal, kind: "unknown" })),
    }),
  },
]

describe("evidence structural contract", () => {
  it.each(MUTATIONS)("rejects structural mutation: $name", ({ apply }) => {
    // Given
    const evidence = assembleEvidence(createAssemblyInput())

    // When
    const result = EvidenceBundleV2Schema.safeParse(apply(evidence))

    // Then
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.every((issue) => issue.path[0] !== "content_digest")).toBe(true)
    }
  })
})

function omitEvidencePatchId(evidence: EvidenceBundleV2): unknown {
  const { patch_id: _omitted, ...remainder } = evidence
  return remainder
}

function omitBaselineVariant(evidence: EvidenceBundleV2): unknown {
  const { variant_id: _omitted, ...baseline } = evidence.baseline
  return { ...evidence, baseline }
}
