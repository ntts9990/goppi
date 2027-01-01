import { describe, expect, it } from "vitest"
import { StageExecutionResultSchema } from "../../src/application/cycle/contracts.js"
import { verifyExecutionAttestation } from "../../src/application/cycle/execution-attestation.js"
import type { VerifierEvidenceBundle } from "../../src/binding/types.js"
import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import { MeasurementPolicyV2Schema } from "../../src/measurement/policy.js"
import {
  StageExecutionAttestationSchema,
  sealMeasurementReceipt,
  sealStageExecutionAttestation,
} from "../../src/measurement/receipts.js"
import {
  buildStageRepeatRegistry,
  calculateRepeatRunId,
  calculateRepeatSetDigest,
  verifyRepeatedEvidenceIdentity,
} from "../../src/measurement/repeat-evidence.js"
import { measureSealedStage } from "../../src/measurement/sealed-provider.js"
import { createVerifierBundle } from "../evidence/fixtures.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

const RUN_ID = `sha256:${"a".repeat(64)}`
const STAGE_INPUT_DIGEST = `sha256:${"b".repeat(64)}`
const CONFIG_DIGEST = `sha256:${"a".repeat(64)}`

describe("repeat evidence contracts", () => {
  it("derives distinct source identities through a generic three-repeat registry", () => {
    const repeats = repeatedEvidence(3)

    expect(new Set(repeats.map((repeat) => repeat.repeat_run_id))).toHaveLength(3)
    expect(verifyRepeatedEvidenceIdentity(repeats, expected(3))).toBe(true)
    expect(buildStageRepeatRegistry(repeats).map((entry) => entry.repeat_index)).toEqual([0, 1, 2])
  })

  it("rejects gaps, order changes, duplicate identities, and policy count mismatch", () => {
    const repeats = repeatedEvidence(3)
    const first = repeatAt(repeats, 0)
    const second = repeatAt(repeats, 1)
    const third = repeatAt(repeats, 2)

    expect(() => buildStageRepeatRegistry([first, { ...second, repeat_index: 2 }, third])).toThrow()
    expect(() =>
      buildStageRepeatRegistry([first, { ...second, repeat_run_id: first.repeat_run_id }, third]),
    ).toThrow()
    expect(verifyRepeatedEvidenceIdentity(repeats, expected(2))).toBe(false)
    expect(
      StageExecutionResultSchema.safeParse({
        kind: "completed_repeats",
        repeats: [first, { ...second, repeat_run_id: first.repeat_run_id }, third],
      }).success,
    ).toBe(false)
  })

  it("rejects resealed parent relabeling and bundle substitution using nested source identities", () => {
    const repeats = repeatedEvidence(2)
    const first = repeatAt(repeats, 0)
    const second = repeatAt(repeats, 1)
    const substituted = [
      { ...first, baseline: second.baseline },
      { ...second, baseline: first.baseline },
    ]
    const registry = buildStageRepeatRegistry(repeats)
    const attestation = sealStageExecutionAttestation({
      schema: "goppi.stage_execution_attestation.v2",
      run_id: RUN_ID,
      stage: "held_out",
      stage_input_digest: STAGE_INPUT_DIGEST,
      project_config_digest: CONFIG_DIGEST,
      case_ids: ["case-001", "case-002"],
      expected_repeats: 2,
      repeats: registry,
      repeat_set_digest: calculateRepeatSetDigest(registry),
    })

    expect(StageExecutionAttestationSchema.safeParse(attestation).success).toBe(true)
    expect(() =>
      verifyExecutionAttestation({ kind: "completed_repeats", repeats: substituted }, attestation, {
        ...expected(2),
        projectConfigDigest: CONFIG_DIGEST,
        caseIds: ["case-001", "case-002"],
      }),
    ).toThrowError(/STAGE_RESULT_INVALID/u)
    expect(() =>
      sealStageExecutionAttestation({
        ...withoutContentDigest(attestation),
        run_id: `sha256:${"c".repeat(64)}`,
      }),
    ).toThrow(/repeat identity mismatch/u)
  })

  it("keeps primary inference fixed while all-repeat accounting reflects later missingness", () => {
    const complete = repeatedEvidence(2)
    const primary = repeatAt(complete, 0)
    const later = repeatAt(complete, 1)
    const missingLater = [
      primary,
      {
        ...later,
        candidate: withOutcome(later.candidate, "case-002", {
          kind: "unknown",
          reason: "infra",
        }),
      },
    ]
    const policyFixture = createProviderFixture({ minimumPairs: 1 }).request.policy
    const policy = MeasurementPolicyV2Schema.parse({ ...policyFixture, expected_repeats: 2 })
    const request = {
      runId: RUN_ID,
      stage: "held_out" as const,
      stageInputDigest: STAGE_INPUT_DIGEST,
      projectConfigDigest: CONFIG_DIGEST,
      expectedCaseIds: ["case-001", "case-002"],
      policy,
      requiredClaimIds: new Set(["non_regression", "evaluation_reliability"]),
    }

    const completeReceipt = measureSealedStage({ ...request, repeats: complete })
    const missingReceipt = measureSealedStage({ ...request, repeats: missingLater })

    expect(missingReceipt.schema).toBe("goppi.measurement_receipt.v2")
    if (missingReceipt.schema !== "goppi.measurement_receipt.v2") {
      throw new TypeError("repeated fixture must produce a v2 receipt")
    }
    expect(missingReceipt.observations).toEqual(completeReceipt.observations)
    expect(missingReceipt.signals.map(withoutMethod)).toEqual(
      completeReceipt.signals.map(withoutMethod),
    )
    expect(missingReceipt.accounting).toMatchObject({
      unique_cases: 2,
      planned_primary_pairs: 2,
      primary_complete_pairs: 2,
      all_complete_pairs: 3,
      variant_attempts: 8,
      missing_units: { total: 1, candidate: 1 },
    })
    expect(missingReceipt.observations.runs_per_task).toBe(2)
    expect(missingReceipt.confirmation_readiness.read).toBe("not_measured")
    expect(() =>
      sealMeasurementReceipt({
        ...withoutContentDigest(missingReceipt),
        baseline_evidence_digest: missingReceipt.repeats[0]?.candidate.evidence_digest,
      }),
    ).toThrow(/primary evidence mismatch/u)
    expect(() =>
      sealMeasurementReceipt({
        ...withoutContentDigest(missingReceipt),
        run_id: `sha256:${"c".repeat(64)}`,
      }),
    ).toThrow(/repeat identity mismatch/u)
    expect(() =>
      measureSealedStage({
        ...request,
        policy: MeasurementPolicyV2Schema.parse({ ...policyFixture, expected_repeats: 3 }),
        repeats: complete,
      }),
    ).toThrow(/match the sealed measurement policy/u)
    expect(() =>
      measureSealedStage({
        ...request,
        repeats: [
          { ...primary, baseline: later.baseline },
          { ...later, baseline: primary.baseline },
        ],
      }),
    ).toThrow(/identity does not match the sealed stage/u)
  })
})

function repeatedEvidence(count: number) {
  return Array.from({ length: count }, (_, repeatIndex) => {
    const repeatRunId = calculateRepeatRunId({
      runId: RUN_ID,
      stage: "held_out",
      stageInputDigest: STAGE_INPUT_DIGEST,
      repeatIndex,
    })
    return {
      repeat_index: repeatIndex,
      repeat_run_id: repeatRunId,
      baseline: withRunId(createVerifierBundle("baseline"), repeatRunId),
      candidate: withRunId(createVerifierBundle("candidate"), repeatRunId),
    }
  })
}

function expected(expectedRepeats: number) {
  return {
    runId: RUN_ID,
    stage: "held_out" as const,
    stageInputDigest: STAGE_INPUT_DIGEST,
    expectedRepeats,
  }
}

function withRunId(bundle: VerifierEvidenceBundle, runId: string): VerifierEvidenceBundle {
  return reseal(
    bundle,
    bundle.outcomes.map((outcome) => ({ ...outcome, run_id: runId })),
  )
}

function withOutcome(
  bundle: VerifierEvidenceBundle,
  caseId: string,
  outcome: Readonly<{ readonly kind: "unknown"; readonly reason: string }>,
): VerifierEvidenceBundle {
  return reseal(
    bundle,
    bundle.outcomes.map((item) => (item.case_id === caseId ? { ...item, outcome } : item)),
  )
}

function reseal(
  bundle: VerifierEvidenceBundle,
  outcomes: VerifierEvidenceBundle["outcomes"],
): VerifierEvidenceBundle {
  const { content_digest: _digest, ...payload } = { ...bundle, outcomes }
  return { ...payload, content_digest: calculateVerifierEvidenceDigest(payload) }
}

function withoutMethod<T extends Readonly<{ readonly method: string }>>(signal: T) {
  const { method: _method, ...inference } = signal
  return inference
}

function repeatAt<T>(values: readonly T[], index: number): T {
  const value = values[index]
  if (value === undefined) throw new TypeError(`missing repeat fixture ${index}`)
  return value
}

function withoutContentDigest<T extends Readonly<{ readonly content_digest: string }>>(value: T) {
  const { content_digest: _digest, ...payload } = value
  return payload
}
