import { describe, expect, it } from "vitest"
import { assembleEvidence } from "../../src/evidence/assemble-evidence.js"
import type { EvidenceBundleV2 } from "../../src/evidence/evidence-contract.js"
import { EvidenceBundleV2Schema } from "../../src/evidence/evidence-contract.js"
import {
  AdvisoryEvidenceSignalSchema,
  type EvidenceSignal,
  EvidenceSignalSchema,
} from "../../src/evidence/measurement.js"
import { assertNever, expectDigestFailure } from "./digest-test-assertions.js"
import { createAssemblyInput, fixtureDigests } from "./fixtures.js"

type EvidenceMutation = Readonly<{
  name: string
  apply: (evidence: EvidenceBundleV2) => unknown
}>

type IntervalSignal = Extract<EvidenceSignal, Readonly<{ kind: "interval" }>>

const TOP_LEVEL_MUTATIONS: readonly EvidenceMutation[] = [
  {
    name: "content_digest",
    apply: (value) => ({ ...value, content_digest: fixtureDigests.DIGEST_F }),
  },
  { name: "patch_id", apply: (value) => ({ ...value, patch_id: "changed" }) },
  {
    name: "patch_manifest_digest",
    apply: (value) => ({ ...value, patch_manifest_digest: fixtureDigests.DIGEST_F }),
  },
  {
    name: "claim_policy_digest",
    apply: (value) => ({ ...value, claim_policy_digest: fixtureDigests.DIGEST_F }),
  },
  {
    name: "baseline variant",
    apply: (value) => ({ ...value, baseline: { ...value.baseline, variant_id: "changed" } }),
  },
  {
    name: "baseline verifier digest",
    apply: (value) => ({
      ...value,
      baseline: { ...value.baseline, verifier_evidence_digest: fixtureDigests.DIGEST_F },
    }),
  },
  {
    name: "candidate variant",
    apply: (value) => ({ ...value, candidate: { ...value.candidate, variant_id: "changed" } }),
  },
  {
    name: "candidate verifier digest",
    apply: (value) => ({
      ...value,
      candidate: { ...value.candidate, verifier_evidence_digest: fixtureDigests.DIGEST_F },
    }),
  },
  { name: "basis", apply: (value) => ({ ...value, basis: "held_in" }) },
  ...provenanceMutations(),
  ...observationMutations(),
  ...signalMutations(),
  {
    name: "signal entry omission",
    apply: (value) => ({ ...value, signals: value.signals.slice(1) }),
  },
  { name: "signal entry addition", apply: duplicateFirstSignal },
  {
    name: "hard failure entry addition",
    apply: (value) => ({ ...value, hard_failures: ["budget_exceeded"] }),
  },
  {
    name: "limitation entry addition",
    apply: (value) => ({ ...value, limitations: ["changed"] }),
  },
]

describe("evidence semantic digest coverage", () => {
  it.each(TOP_LEVEL_MUTATIONS)("rejects semantic mutation: $name", ({ apply }) => {
    // Given
    const evidence = assembleEvidence(createAssemblyInput())

    // When
    const result = EvidenceBundleV2Schema.safeParse(apply(evidence))

    // Then
    expectDigestFailure(result)
  })

  it.each([
    ["stage", { stage: "held_in" }],
    ["sidecar digest", { sidecar_digest: fixtureDigests.DIGEST_F }],
    ["source evidence digest", { source_evidence_digest: fixtureDigests.DIGEST_F }],
    ["method", { method: "changed" }],
    ["read", { read: "not_measured" }],
  ] as const)("rejects advisory semantic mutation: %s", (_name, changes) => {
    // Given
    const evidence = advisoryEvidence()

    // When
    const result = EvidenceBundleV2Schema.safeParse({
      ...evidence,
      signals: [{ ...advisorySignal(), ...changes }, evidence.signals[1]],
    })

    // Then
    expectDigestFailure(result)
  })

  it("rejects an advisory signal whose source kind is not adversarial review", () => {
    // Given
    const signal = advisorySignal()

    // When
    const result = AdvisoryEvidenceSignalSchema.safeParse({ ...signal, source_kind: "changed" })

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects an advisory signal that reads pass or fail", () => {
    // Given
    const signal = advisorySignal()

    // When
    const warn = EvidenceSignalSchema.safeParse(signal)
    const pass = EvidenceSignalSchema.safeParse({ ...signal, read: "pass" })
    const fail = EvidenceSignalSchema.safeParse({ ...signal, read: "fail" })

    // Then
    expect(warn.success).toBe(true)
    expect(pass.success).toBe(false)
    expect(fail.success).toBe(false)
  })
})

function provenanceMutations(): readonly EvidenceMutation[] {
  const changes = [
    ["evalset_digest", fixtureDigests.DIGEST_F],
    ["split_policy_digest", fixtureDigests.DIGEST_A],
    ["assignment_digest", fixtureDigests.DIGEST_C],
    ["config_hash", fixtureDigests.DIGEST_F],
  ] as const
  return changes.map(([field, digest]) => ({
    name: `provenance.${field}`,
    apply: (value) => ({
      ...value,
      provenance: { ...value.provenance, [field]: digest },
    }),
  }))
}

function observationMutations(): readonly EvidenceMutation[] {
  return [
    changeObservations("tasks", { tasks: 3 }),
    changeObservations("runs_per_task", { runs_per_task: 2 }),
    changeObservations("paired", { paired: 1 }),
    changeObservations("missing", { paired: 1, missing: 1 }),
  ]
}

function changeObservations(
  name: string,
  changes: Readonly<Partial<EvidenceBundleV2["observations"]>>,
): EvidenceMutation {
  return {
    name: `observations.${name}`,
    apply: (value) => ({
      ...value,
      observations: { ...value.observations, ...changes },
    }),
  }
}

function signalMutations(): readonly EvidenceMutation[] {
  const intervalChanges: readonly Readonly<{
    name: string
    apply: (signal: IntervalSignal) => IntervalSignal
  }>[] = [
    { name: "estimand", apply: (signal) => ({ ...signal, estimand: "changed" }) },
    { name: "estimate", apply: (signal) => ({ ...signal, estimate: 0.04 }) },
    {
      name: "interval.level",
      apply: (signal) => ({ ...signal, interval: { ...signal.interval, level: 0.8 } }),
    },
    {
      name: "interval.low",
      apply: (signal) => ({ ...signal, interval: { ...signal.interval, low: -0.02 } }),
    },
    {
      name: "interval.high",
      apply: (signal) => ({ ...signal, interval: { ...signal.interval, high: 0.11 } }),
    },
  ]
  return [
    changeEverySignal("claim_id", (signal) => ({
      ...signal,
      claim_id: `${signal.claim_id}-changed`,
    })),
    changeEverySignal("read", (signal) => ({ ...signal, read: "warn" })),
    changeEverySignal("method", (signal) => ({
      ...signal,
      method: `${signal.method}-changed`,
    })),
    ...intervalChanges.map(({ name, apply }) => ({
      name: `signal.${name}`,
      apply: (value: EvidenceBundleV2) => changeIntervalSignal(value, apply),
    })),
    {
      name: "signal.reliability.score",
      apply: (value) => changeReliabilityScore(value),
    },
  ]
}

function changeEverySignal(
  name: string,
  apply: (signal: EvidenceSignal) => EvidenceSignal,
): EvidenceMutation {
  return {
    name: `signal.${name}`,
    apply: (value) => ({ ...value, signals: value.signals.map(apply) }),
  }
}

function changeIntervalSignal(
  value: EvidenceBundleV2,
  apply: (signal: IntervalSignal) => IntervalSignal,
): unknown {
  return { ...value, signals: value.signals.map((signal) => mapInterval(signal, apply)) }
}

function mapInterval(
  signal: EvidenceSignal,
  apply: (value: IntervalSignal) => IntervalSignal,
): EvidenceSignal {
  switch (signal.kind) {
    case "interval":
      return apply(signal)
    case "sequential":
    case "reliability":
    case "advisory":
      return signal
    default:
      return assertNever(signal)
  }
}

function changeReliabilityScore(value: EvidenceBundleV2): unknown {
  return {
    ...value,
    signals: value.signals.map((signal) => {
      switch (signal.kind) {
        case "reliability":
          return { ...signal, score: 0.9 }
        case "interval":
        case "sequential":
        case "advisory":
          return signal
        default:
          return assertNever(signal)
      }
    }),
  }
}

function advisoryEvidence(): EvidenceBundleV2 {
  const input = createAssemblyInput()
  return assembleEvidence({
    ...input,
    signals: [advisorySignal(), input.signals[1]],
  })
}

function advisorySignal(): Extract<EvidenceSignal, Readonly<{ kind: "advisory" }>> {
  return AdvisoryEvidenceSignalSchema.parse({
    kind: "advisory",
    source_kind: "adversarial_review",
    claim_id: "non_regression",
    read: "warn",
    method: "adversarial_review",
    stage: "held_out",
    sidecar_digest: fixtureDigests.DIGEST_B,
    source_evidence_digest: fixtureDigests.DIGEST_C,
  })
}

function duplicateFirstSignal(value: EvidenceBundleV2): unknown {
  const first = value.signals[0]
  if (first === undefined) {
    throw new Error("fixture must contain an evidence signal")
  }
  return { ...value, signals: [...value.signals, first] }
}
