import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  acquireBaselineActivity,
  finalizeBaselineActivity,
  readBaselineActivityHistory,
  scanBaselineActivity,
} from "../../src/application/baseline-discovery/baseline-activity-admission.js"
import {
  BASELINE_ACTIVITY_STATEMENTS,
  sealBaselineActivityAttestation,
  sealBaselineActivityReconciliationResult,
} from "../../src/application/baseline-discovery/baseline-activity-contracts.js"
import { createBaselineActivityStore } from "../../src/application/baseline-discovery/baseline-activity-store.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"

const roots: string[] = []
afterEach(async () =>
  Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
)

describe("baseline activity admission", () => {
  it("publishes immutable generations and allows only an exact release", async () => {
    const root = await project()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const binding = {
      projectRoot: root,
      alias: "baseline-one",
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      preparationDigest: digest("a"),
      inputBindingDigest: digest("b"),
      operation: "check_verifier" as const,
      suiteId: "suite-one",
      intentDigest: digest("3"),
      attemptIds: ["1".repeat(64), "2".repeat(64)],
      testHooks: {
        pid: 1234,
        hostname: "host-one",
        instanceId: "11111111-1111-4111-8111-111111111111",
        isProcessAlive: () => true,
      },
    }
    const lease = await acquireBaselineActivity(binding)
    await expect(acquireBaselineActivity(binding)).rejects.toMatchObject({
      code: "BASELINE_DISCOVERY_BUSY",
    })
    const release = await lease.release({
      basis: "owner_completed",
      closureDigest: digest("c"),
    })
    expect(await lease.release({ basis: "owner_completed", closureDigest: digest("c") })).toEqual(
      release,
    )
    const next = await acquireBaselineActivity({ ...binding, suiteId: "suite-two" })
    expect(next.reservation.generation).toBe(1)
    expect(
      await readBaselineActivityHistory({
        projectRoot: root,
        alias: binding.alias,
        key,
        budget: binding.budget,
      }),
    ).toEqual([
      {
        preparation_digest: binding.preparationDigest,
        input_binding_digest: binding.inputBindingDigest,
      },
    ])
  })

  it("ignores empty activity and reconciliation directories", async () => {
    const root = await project()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const alias = "empty-history"
    const directory = join(root, `.goppi/baseline-discoveries/${alias}`)
    await mkdir(join(directory, "activity-owners"), { recursive: true, mode: 0o700 })
    await mkdir(join(directory, "activity-reconciliations/00000000"), {
      recursive: true,
      mode: 0o700,
    })
    const budget = { remainingBytes: 64 * 1024 * 1024 }
    const store = createBaselineActivityStore({ projectRoot: root, alias, key, budget })
    expect(await store.listReconciliationNames(0)).toEqual([])
    expect(await readBaselineActivityHistory({ projectRoot: root, alias, key, budget })).toEqual([])
  })

  it("rejects authenticated reconciliation bound to a different owner reservation", async () => {
    const root = await project()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const budget = { remainingBytes: 64 * 1024 * 1024 }
    const alias = "mismatched-reconciliation-owner"
    const lease = await acquireBaselineActivity({
      projectRoot: root,
      alias,
      key,
      budget,
      preparationDigest: digest("1"),
      inputBindingDigest: digest("2"),
      operation: "execute_baseline",
    })
    const attestation = sealBaselineActivityAttestation(
      {
        schema: "goppi.baseline_activity_attestation.v1",
        attestation_id: "owner-mismatch-attestation",
        run_alias: alias,
        operation: "execute_baseline",
        suite_id: null,
        preparation_digest: digest("1"),
        intent_digest: null,
        admission_reservation_digest: digest("3"),
        admission_generation: 0,
        attestation_generation: 0,
        activity_state_digest: digest("4"),
        reconciliation_target_digest: digest("5"),
        operator_id: "baseline-test-operator",
        attested_at: "2026-10-11T02:00:00.000Z",
        decision: "attested_quiescent",
        statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
      },
      key,
    )
    const result = sealBaselineActivityReconciliationResult(
      {
        schema: "goppi.baseline_activity_reconciliation_result.v1",
        action: "baseline_reconcile_activity",
        alias,
        operation: "execute_baseline",
        suite_id: null,
        preparation_digest: digest("1"),
        admission_generation: 0,
        attestation_generation: 0,
        admission_reservation_digest: attestation.admission_reservation_digest,
        attestation_digest: attestation.content_digest,
        activity_state_digest: attestation.activity_state_digest,
        reconciliation_target_digest: attestation.reconciliation_target_digest,
        reconciliation_status: "preconsumption_operator_attested",
        grant_consumed: false,
        baseline_dispatch_started: false,
        native_state_mutated: false,
        authority_granted: false,
      },
      key,
    )
    const store = createBaselineActivityStore({ projectRoot: root, alias, key, budget })
    await store.writeAttestation(attestation)
    await store.writeReconciliationResult(result)

    expect(lease.reservation.content_digest).not.toBe(attestation.admission_reservation_digest)
    await expect(
      readBaselineActivityHistory({ projectRoot: root, alias, key, budget }),
    ).rejects.toMatchObject({
      code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
    })
  })

  it("finalizes a foreign owner only through an explicit deterministic closure", async () => {
    const root = await project()
    const key = await loadLocalIntegrityKey(root, { create: true })
    const budget = { remainingBytes: 64 * 1024 * 1024 }
    const lease = await acquireBaselineActivity({
      projectRoot: root,
      alias: "baseline-two",
      key,
      budget,
      preparationDigest: digest("d"),
      inputBindingDigest: digest("e"),
      operation: "execute_baseline",
      testHooks: {
        pid: 9999,
        hostname: "foreign-host",
        instanceId: "22222222-2222-4222-8222-222222222222",
      },
    })
    const scan = await scanBaselineActivity({
      projectRoot: root,
      alias: "baseline-two",
      key,
      budget,
      preparationDigest: digest("d"),
      inputBindingDigest: digest("e"),
      testHooks: { hostname: "local-host", isProcessAlive: () => false },
    })
    expect(scan).toMatchObject({
      activeOwnerStatus: "foreign_or_unknown",
      active: { content_digest: lease.reservation.content_digest },
    })
    const release = await finalizeBaselineActivity({
      projectRoot: root,
      alias: "baseline-two",
      key,
      budget,
      reservation: lease.reservation,
      basis: "operator_attested",
      closureDigest: digest("f"),
      attestationDigest: digest("1"),
    })
    expect(
      await finalizeBaselineActivity({
        projectRoot: root,
        alias: "baseline-two",
        key,
        budget,
        reservation: lease.reservation,
        basis: "operator_attested",
        closureDigest: digest("f"),
        attestationDigest: digest("1"),
      }),
    ).toEqual(release)
  })
})

async function project() {
  const root = await mkdtemp(join(tmpdir(), "goppi-baseline-activity-"))
  roots.push(root)
  await chmod(root, 0o700)
  return root
}

function digest(character: string) {
  return `sha256:${character.repeat(64)}`
}
