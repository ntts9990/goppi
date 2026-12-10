import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  BASELINE_ACTIVITY_STATEMENTS,
  BaselineActivityReconciliationSpecSchema,
  sealBaselineActivityReconciliationResult,
  sealBaselineActivityReservation,
} from "../../src/application/baseline-discovery/baseline-activity-contracts.js"
import { BaselineVerifierControlSuiteSpecSchema } from "../../src/application/baseline-discovery/verifier-control-contracts.js"
import { createBaselineVerifierControlStore } from "../../src/application/baseline-discovery/verifier-control-store.js"

const digest = `sha256:${"a".repeat(64)}`
const key = new Uint8Array(32).fill(7)
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
function suite(count: number) {
  return {
    schema: "goppi.baseline_verifier_control_suite.v1",
    suite_id: "Review",
    controls: Array.from({ length: count }, (_, i) => ({
      control_id: `control-${i}`,
      case_id: "case",
      assistant_output: "answer",
      expected_outcome: { kind: "binary", value: i === 0 },
    })),
  }
}
function reservation() {
  return {
    schema: "goppi.baseline_activity_reservation.v1",
    alias: "Run",
    preparation_digest: digest,
    input_binding_digest: digest,
    operation: "check_verifier",
    suite_id: "Review",
    intent_digest: digest,
    attempt_ids: ["1".repeat(64), "2".repeat(64)],
    generation: 255,
    owner: {
      pid: 123,
      hostname: "synthetic-host",
      instance_id: "11111111-1111-4111-8111-111111111111",
    },
  }
}
function attestation() {
  return {
    schema: "goppi.baseline_activity_reconciliation.v1",
    attestation_id: "claim",
    run_alias: "Run",
    operation: "execute_baseline",
    suite_id: null,
    preparation_digest: digest,
    intent_digest: null,
    admission_reservation_digest: digest,
    admission_generation: 255,
    activity_state_digest: digest,
    reconciliation_target_digest: digest,
    operator_id: "synthetic-reviewer",
    attested_at: "2026-10-12T00:00:00Z",
    decision: "attested_quiescent",
    statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
  }
}
async function storeRoot() {
  const root = await mkdtemp(join(tmpdir(), "goppi-control-limits-"))
  roots.push(root)
  await chmod(root, 0o700)
  const path = join(root, ".goppi/baseline-discoveries/Run/verifier-controls")
  await mkdir(path, { recursive: true, mode: 0o700 })
  return {
    root,
    path,
    store: createBaselineVerifierControlStore({
      projectRoot: root,
      alias: "Run",
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
    }),
  }
}

describe("verifier control declared limits", () => {
  it("accepts 64 controls and refuses 65 or fewer than two", () => {
    expect(BaselineVerifierControlSuiteSpecSchema.parse(suite(64)).controls).toHaveLength(64)
    expect(BaselineVerifierControlSuiteSpecSchema.safeParse(suite(65)).success).toBe(false)
    expect(BaselineVerifierControlSuiteSpecSchema.safeParse(suite(1)).success).toBe(false)
  })
  it("requires distinct controls and both an expected true and false", () => {
    const duplicated = suite(2)
    duplicated.controls = duplicated.controls.map((control) => ({
      ...control,
      control_id: "duplicate",
    }))
    expect(BaselineVerifierControlSuiteSpecSchema.safeParse(duplicated).success).toBe(false)
    const noNegative = suite(2)
    noNegative.controls = noNegative.controls.map((control) => ({
      ...control,
      expected_outcome: { ...control.expected_outcome, value: true },
    }))
    expect(BaselineVerifierControlSuiteSpecSchema.safeParse(noNegative).success).toBe(false)
  })
  it("caps admission generations and requires bound unique planned checker attempts", () => {
    expect(sealBaselineActivityReservation(reservation(), key).generation).toBe(255)
    expect(() =>
      sealBaselineActivityReservation({ ...reservation(), generation: 256 }, key),
    ).toThrow()
    expect(() =>
      sealBaselineActivityReservation({ ...reservation(), intent_digest: null }, key),
    ).toThrow()
    expect(() =>
      sealBaselineActivityReservation({ ...reservation(), attempt_ids: [] }, key),
    ).toThrow()
    expect(() =>
      sealBaselineActivityReservation(
        { ...reservation(), attempt_ids: ["1".repeat(64), "1".repeat(64)] },
        key,
      ),
    ).toThrow()
  })
  it("rejects a completed placeholder attestation and generation overflow", () => {
    expect(BaselineActivityReconciliationSpecSchema.parse(attestation()).admission_generation).toBe(
      255,
    )
    for (const operator_id of ["<operator-id>", " TODO_REVIEWER ", "   "])
      expect(
        BaselineActivityReconciliationSpecSchema.safeParse({ ...attestation(), operator_id })
          .success,
      ).toBe(false)
    expect(
      BaselineActivityReconciliationSpecSchema.safeParse({
        ...attestation(),
        admission_generation: 256,
      }).success,
    ).toBe(false)
  })
  it("caps reconciliation result generations independently", () => {
    const result = {
      schema: "goppi.baseline_activity_reconciliation_result.v1",
      action: "baseline_reconcile_activity",
      alias: "Run",
      operation: "execute_baseline",
      suite_id: null,
      preparation_digest: digest,
      admission_generation: 255,
      attestation_generation: 15,
      admission_reservation_digest: digest,
      attestation_digest: digest,
      activity_state_digest: digest,
      reconciliation_target_digest: digest,
      reconciliation_status: "preconsumption_operator_attested",
      grant_consumed: false,
      baseline_dispatch_started: false,
      native_state_mutated: false,
      authority_granted: false,
    }
    expect(sealBaselineActivityReconciliationResult(result, key).attestation_generation).toBe(15)
    expect(() =>
      sealBaselineActivityReconciliationResult({ ...result, attestation_generation: 16 }, key),
    ).toThrow()
    expect(() =>
      sealBaselineActivityReconciliationResult({ ...result, admission_generation: 256 }, key),
    ).toThrow()
  })
  it("accepts schema-valid uppercase suite directories through the 64-suite boundary", async () => {
    const { path, store } = await storeRoot()
    for (let i = 0; i < 64; i++) await mkdir(join(path, `Review-${i}`), { mode: 0o700 })
    expect(await store.listSuiteIds()).toHaveLength(64)
    await mkdir(join(path, "Review-extra"), { mode: 0o700 })
    await expect(store.listSuiteIds()).rejects.toThrow("BASELINE_VERIFIER_CONTROL_HISTORY_INVALID")
  })
  it("refuses oversized stored artifacts at the byte boundary before parsing", async () => {
    const { path, store } = await storeRoot()
    await mkdir(join(path, "Review"), { mode: 0o700 })
    await writeFile(join(path, "Review/intent.json"), Buffer.alloc(1024 * 1024 + 1, 32), {
      mode: 0o600,
    })
    await expect(store.readIntent("Review")).rejects.toMatchObject({ code: "ARTIFACT_TOO_LARGE" })
  })
})
