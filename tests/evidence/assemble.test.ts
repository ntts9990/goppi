import { describe, expect, it } from "vitest"

import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import { assembleEvidence } from "../../src/evidence/assemble-evidence.js"
import { EvidenceAssemblyError } from "../../src/evidence/errors.js"
import { EvidenceBundleV2Schema } from "../../src/evidence/evidence-contract.js"
import { calculateEvidenceBundleV2Digest } from "../../src/evidence/evidence-digest.js"
import { createAssemblyInput, createVerifierBundle, fixtureDigests } from "./fixtures.js"

describe("assembleEvidence", () => {
  it("seals paired evidence deterministically across signal permutations", () => {
    // Given
    const input = createAssemblyInput()

    // When
    const first = assembleEvidence(input)
    const second = assembleEvidence({ ...input, signals: [...input.signals].reverse() })

    // Then
    expect(second).toEqual(first)
    expect(first.content_digest).toBe(calculateEvidenceBundleV2Digest(first))
    expect(first.content_digest).toBe(
      "sha256:00485c5ee1e0c819fc8fdc74769f03eae5fc89a5c0c1110bf18bda1958c4107f",
    )
    expect(EvidenceBundleV2Schema.safeParse(first).success).toBe(true)
    expect(first.baseline.variant_id).not.toBe(first.candidate.variant_id)
    expect(first.baseline.verifier_evidence_digest).toBe(input.baseline.content_digest)
    expect(first.candidate.verifier_evidence_digest).toBe(input.candidate.content_digest)
    expect(first).toMatchObject({
      patch_id: input.patch.patch_id,
      patch_manifest_digest: input.patch.content_digest,
      claim_policy_digest: input.policy.content_digest,
      basis: "held_out",
      provenance: {
        evalset_digest: input.baseline.evalset_digest,
        split_policy_digest: input.baseline.split_policy_digest,
        assignment_digest: input.baseline.assignment_digest,
        config_hash: input.baseline.outcomes[0]?.config_hash,
      },
    })
  })

  it("accepts arbitrary future method names without interpreting their payload", () => {
    // Given
    const input = createAssemblyInput()
    const signals = input.signals.map((signal) => ({ ...signal, read: "warn" as const }))

    // When
    const evidence = assembleEvidence({ ...input, signals })

    // Then
    expect(evidence.signals.map((signal) => signal.method)).toEqual([
      "future_reliability_method_v42",
      "future_interval_method_v99",
    ])
    expect(evidence.signals.every((signal) => signal.read === "warn")).toBe(true)
  })

  it("preserves missing required claims for gate classification", () => {
    // Given
    const input = createAssemblyInput()
    const signals = input.signals.filter((signal) => signal.claim_id === "non_regression")

    // When
    const evidence = assembleEvidence({ ...input, signals })

    // Then
    expect(evidence.signals).toHaveLength(1)
  })

  it("sorts all contract-declared unordered evidence lists without dropping entries", () => {
    // Given
    const input = createAssemblyInput()
    const hard_failures = ["budget_exceeded", "evalset_access"] as const
    const limitations = ["z limitation", "a limitation"]

    // When
    const evidence = assembleEvidence({ ...input, hard_failures, limitations })

    // Then
    expect(evidence.hard_failures).toEqual(["budget_exceeded", "evalset_access"])
    expect(evidence.limitations).toEqual(["a limitation", "z limitation"])
  })

  it.each([
    [
      "duplicate_claim",
      (input: ReturnType<typeof createAssemblyInput>) => ({
        ...input,
        signals: [input.signals[0], input.signals[0]],
      }),
    ],
    [
      "unexpected_claim",
      (input: ReturnType<typeof createAssemblyInput>) => ({
        ...input,
        signals: [{ ...input.signals[0], claim_id: "not_declared" }],
      }),
    ],
  ] as const)("rejects %s signal input", (code, change) => {
    // Given
    const input = change(createAssemblyInput())

    // When
    const invoke = () => assembleEvidence(input)

    // Then
    expect(invoke).toThrowError(expect.objectContaining({ code }))
  })

  it.each([
    ["mixed_stage", () => mixedOutcome("split", "held_in")],
    ["mixed_variant", () => mixedOutcome("variant_id", "other")],
    ["mixed_config", () => mixedOutcome("config_hash", fixtureDigests.DIGEST_F)],
    ["mixed_agent_version", () => mixedAgent("version", fixtureDigests.DIGEST_F)],
    [
      "mixed_agent_manifest",
      () =>
        mixedAgent("manifest", {
          ...createAssemblyInput().patch.parent.manifest,
          memory: fixtureDigests.DIGEST_F,
        }),
    ],
  ] as const)("rejects internally %s baseline evidence", (code, createBundle) => {
    // Given
    const input = { ...createAssemblyInput(), baseline: createBundle() }

    // When
    const invoke = () => assembleEvidence(input)

    // Then
    expect(invoke).toThrowError(expect.objectContaining({ code }))
  })

  it.each([
    [
      "case_coverage_mismatch",
      { candidate: createVerifierBundle("candidate", { caseIds: ["case-001"] }) },
    ],
    ["stage_mismatch", { candidate: createVerifierBundle("candidate", { stage: "held_in" }) }],
    [
      "config_mismatch",
      { candidate: createVerifierBundle("candidate", { configHash: fixtureDigests.DIGEST_F }) },
    ],
    [
      "provenance_mismatch",
      { candidate: createVerifierBundle("candidate", { evalsetDigest: fixtureDigests.DIGEST_F }) },
    ],
    ["same_variant", { candidate: createVerifierBundle("candidate", { variantId: "baseline" }) }],
    [
      "parent_harness_mismatch",
      { baseline: createVerifierBundle("baseline", { harnessVersion: fixtureDigests.DIGEST_F }) },
    ],
    [
      "parent_harness_mismatch",
      {
        baseline: createVerifierBundle("baseline", {
          manifest: {
            ...createAssemblyInput().patch.parent.manifest,
            memory: fixtureDigests.DIGEST_F,
          },
        }),
      },
    ],
    [
      "candidate_harness_mismatch",
      { candidate: createVerifierBundle("candidate", { harnessVersion: fixtureDigests.DIGEST_F }) },
    ],
    [
      "candidate_harness_mismatch",
      {
        candidate: createVerifierBundle("candidate", {
          manifest: {
            ...createAssemblyInput().patch.candidate.manifest,
            memory: fixtureDigests.DIGEST_F,
          },
        }),
      },
    ],
  ] as const)("rejects paired evidence with %s", (code, override) => {
    // Given
    const input = { ...createAssemblyInput(), ...override }

    // When
    const invoke = () => assembleEvidence(input)

    // Then
    expect(invoke).toThrowError(expect.objectContaining({ code }))
  })

  it.each([
    ["evalset", { evalsetDigest: fixtureDigests.DIGEST_F }],
    ["split policy", { splitPolicyDigest: fixtureDigests.DIGEST_A }],
    ["assignment", { assignmentDigest: fixtureDigests.DIGEST_C }],
  ] as const)("rejects shared %s provenance mismatch", (_label, candidateOverrides) => {
    // Given
    const input = {
      ...createAssemblyInput(),
      candidate: createVerifierBundle("candidate", candidateOverrides),
    }

    // When
    const invoke = () => assembleEvidence(input)

    // Then
    expect(invoke).toThrowError(expect.objectContaining({ code: "provenance_mismatch" }))
  })

  it.each([
    "system_prompt",
    "tool_descriptions",
    "tool_implementations",
    "middleware",
    "skills",
    "subagents",
    "memory",
  ] as const)("rejects a changed parent %s digest", (component) => {
    // Given
    const input = createAssemblyInput()
    const manifest = { ...input.patch.parent.manifest, [component]: fixtureDigests.DIGEST_F }

    // When
    const invoke = () =>
      assembleEvidence({ ...input, baseline: createVerifierBundle("baseline", { manifest }) })

    // Then
    expect(invoke).toThrowError(expect.objectContaining({ code: "parent_harness_mismatch" }))
  })

  it.each([
    "system_prompt",
    "tool_descriptions",
    "tool_implementations",
    "middleware",
    "skills",
    "subagents",
    "memory",
  ] as const)("rejects a changed candidate %s digest", (component) => {
    // Given
    const input = createAssemblyInput()
    const manifest = { ...input.patch.candidate.manifest, [component]: fixtureDigests.DIGEST_F }

    // When
    const invoke = () =>
      assembleEvidence({ ...input, candidate: createVerifierBundle("candidate", { manifest }) })

    // Then
    expect(invoke).toThrowError(expect.objectContaining({ code: "candidate_harness_mismatch" }))
  })

  it("retains Zod validation as the cause of invalid boundary input", () => {
    // Given
    const invalid = { ...createAssemblyInput(), observations: { tasks: 0 } }

    // When
    const captured = captureAssemblyError(() => assembleEvidence(invalid))

    // Then
    expect(captured).toBeInstanceOf(EvidenceAssemblyError)
    expect(captured).toMatchObject({ code: "invalid_input" })
    expect(captured).toHaveProperty("cause")
  })

  it("rejects an experimental advisory as an unknown top-level input field", () => {
    // Given
    const input = {
      ...createAssemblyInput(),
      experimental: {
        status: "drift_observed",
        authority: "advisory",
        causal_interpretation: "not_supported",
      },
    }

    // When
    const invoke = () => assembleEvidence(input)

    // Then
    expect(invoke).toThrowError(expect.objectContaining({ code: "invalid_input" }))
  })

  it("rejects self-digest tampering", () => {
    // Given
    const evidence = assembleEvidence(createAssemblyInput())

    // When
    const result = EvidenceBundleV2Schema.safeParse({ ...evidence, limitations: ["changed"] })

    // Then
    expect(result.success).toBe(false)
  })
})

function captureAssemblyError(invoke: () => unknown): EvidenceAssemblyError {
  try {
    invoke()
  } catch (error) {
    if (error instanceof EvidenceAssemblyError) {
      return error
    }
    throw error
  }
  throw new Error("expected evidence assembly to fail")
}

function mixedOutcome(
  field: "split" | "variant_id" | "config_hash",
  value: string,
): ReturnType<typeof createVerifierBundle> {
  const bundle = createVerifierBundle("baseline")
  const first = bundle.outcomes[0]
  if (first === undefined) {
    throw new Error("fixture must contain an outcome")
  }
  const outcomes = [{ ...first, [field]: value }, ...bundle.outcomes.slice(1)]
  return {
    ...bundle,
    outcomes,
    content_digest: calculateVerifierEvidenceDigest({ ...bundle, outcomes }),
  }
}

function mixedAgent(
  field: "version" | "manifest",
  value: string | ReturnType<typeof createAssemblyInput>["patch"]["parent"]["manifest"],
): ReturnType<typeof createVerifierBundle> {
  const bundle = createVerifierBundle("baseline")
  const first = bundle.outcomes[0]
  if (first === undefined) {
    throw new Error("fixture must contain an outcome")
  }
  const outcomes = [
    { ...first, agent: { ...first.agent, [field]: value } },
    ...bundle.outcomes.slice(1),
  ]
  return {
    ...bundle,
    outcomes,
    content_digest: calculateVerifierEvidenceDigest({ ...bundle, outcomes }),
  }
}
