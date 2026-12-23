import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { inspectBaselineActivity } from "../../src/application/baseline-discovery/activity-inspection.js"

import {
  acquireBaselineActivity,
  finalizeBaselineActivity,
  scanBaselineActivity,
} from "../../src/application/baseline-discovery/baseline-activity-admission.js"
import {
  BASELINE_ACTIVITY_STATEMENTS,
  sealBaselineActivityAttestation,
  sealBaselineActivityReconciliationResult,
} from "../../src/application/baseline-discovery/baseline-activity-contracts.js"
import * as activityStoreModule from "../../src/application/baseline-discovery/baseline-activity-store.js"
import {
  calculateBaselineGrantDigest,
  sealBaselineGrantConsumption,
} from "../../src/application/baseline-discovery/contracts.js"
import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../src/application/baseline-discovery/service.js"
import * as baselineStoreModule from "../../src/application/baseline-discovery/store.js"
import {
  checkPreparedBaselineVerifierControls,
  reconcileBaselineActivity,
} from "../../src/application/baseline-discovery/verifier-control-service.js"
import * as controlStoreModule from "../../src/application/baseline-discovery/verifier-control-store.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { readNativePiBaseIdentityForProfile } from "../../src/application/live-execution/native-pi-identity.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import type { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import { createNativeAttemptStore } from "../../src/runtime/native-store.js"
import { capturedOutput } from "../runtime/captured-output.js"
import { exampleDeclaredModel } from "../support/provider-selection.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

const PREPARATION = `sha256:${"a".repeat(64)}`
const INPUT_BINDING = `sha256:${"b".repeat(64)}`
const SUMMARY = `sha256:${"c".repeat(64)}`
const INSTANCE_ONE = "00000000-0000-4000-8000-000000000001"
const INSTANCE_TWO = "00000000-0000-4000-8000-000000000002"
const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("baseline verifier-control adversarial boundaries", () => {
  it("distinguishes no reservation from a pending reservation and admits one concurrent owner", async () => {
    const context = await activityContext()
    await expect(scan(context)).resolves.toEqual({ nextGeneration: 0, releases: [] })

    const attempts = await Promise.allSettled([
      acquire(context, INSTANCE_ONE),
      acquire(context, INSTANCE_TWO),
    ])
    const winners = attempts.filter((attempt) => attempt.status === "fulfilled")
    const losers = attempts.filter((attempt) => attempt.status === "rejected")

    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)
    expect(losers[0]?.status === "rejected" && losers[0].reason).toMatchObject({
      code: "BASELINE_DISCOVERY_BUSY",
    })
    await expect(scan(context)).resolves.toMatchObject({
      nextGeneration: 1,
      active: { generation: 0, operation: "check_verifier" },
      activeOwnerStatus: "same_host_live",
      releases: [],
    })
  })

  it("retries a summary-before-release crash prefix idempotently under concurrent finalizers", async () => {
    const context = await activityContext()
    const lease = await acquireBaselineActivity({
      ...context,
      operation: "check_verifier",
      suiteId: "review-v1",
      intentDigest: `sha256:${"d".repeat(64)}`,
      attemptIds: ["1".repeat(64), "2".repeat(64)],
      testHooks: {
        instanceId: INSTANCE_ONE,
        beforeRelease: () => {
          throw new Error("synthetic summary-before-release crash")
        },
      },
    })
    await expect(
      lease.release({ basis: "owner_completed", closureDigest: SUMMARY }),
    ).rejects.toThrow("synthetic summary-before-release crash")
    await expect(scan(context)).resolves.toMatchObject({
      active: { content_digest: lease.reservation.content_digest },
      releases: [],
    })

    const [first, second] = await Promise.all([
      finalizeBaselineActivity({
        ...context,
        reservation: lease.reservation,
        basis: "owner_completed",
        closureDigest: SUMMARY,
      }),
      finalizeBaselineActivity({
        ...context,
        reservation: lease.reservation,
        basis: "owner_completed",
        closureDigest: SUMMARY,
      }),
    ])

    expect(second).toEqual(first)
    expect(first).toMatchObject({
      reservation_digest: lease.reservation.content_digest,
      closure_digest: SUMMARY,
      release_basis: "owner_completed",
      attestation_digest: null,
    })
    await expect(scan(context)).resolves.toMatchObject({
      nextGeneration: 1,
      releases: [{ content_digest: first.content_digest }],
    })
    expect(
      await readdir(join(context.projectRoot, ".goppi/baseline-discoveries/run/activity-owners")),
    ).toEqual(["00000000-released.json", "00000000-reserved.json"])
  })

  it("replays a durable summary after release failure without dispatching or retaining private control bytes", async () => {
    const fixture = await preparedFixture("summary-prefix")
    const privateCanary = "PRIVATE_CONTROL_ANSWER_MUST_NOT_PERSIST"
    const specPath = "controls.json"
    await writeFile(
      join(fixture.root, specPath),
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "summary-prefix-suite",
        controls: [
          {
            control_id: "known-correct",
            case_id: fixture.caseId,
            assistant_output: privateCanary,
            expected_outcome: { kind: "binary", value: true },
          },
          {
            control_id: "known-wrong",
            case_id: fixture.caseId,
            assistant_output: `${privateCanary}:wrong`,
            expected_outcome: { kind: "binary", value: false },
          },
        ],
      }),
      { mode: 0o600 },
    )
    await chmod(join(fixture.root, specPath), 0o600)
    let executions = 0
    const createExecutor: typeof createLocalNativeExecutor = () => ({
      execute: async () => {
        executions += 1
        return { kind: "unavailable", code: "INVALID_REQUEST", retryable: false }
      },
      recover: async () => ({ kind: "unavailable", code: "INVALID_REQUEST", retryable: false }),
    })

    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath,
        createExecutor,
        testHooks: {
          activity: {
            beforeRelease: () => {
              throw new Error("synthetic release crash")
            },
          },
        },
      }),
    ).rejects.toThrow("synthetic release crash")
    expect(executions).toBe(1)

    const policyPath = join(fixture.root, ".goppi/policy.json")
    const policy = JSON.parse(await readFile(policyPath, "utf8"))
    await writeFile(
      policyPath,
      JSON.stringify({
        ...policy,
        sandbox: { ...policy.sandbox, container_required_for_automation: true },
      }),
      { mode: 0o600 },
    )

    const replay = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias: fixture.alias,
      specPath,
      createExecutor: () => {
        throw new Error("durable summary replay must not construct an executor")
      },
    })
    expect(executions).toBe(1)

    expect(replay).toMatchObject({
      execution_status: "operational_failure",
      controls_match: null,
      counts: { planned: 2, observed: 1, matched: 0, unstarted: 1 },
      goppi_runner_started: false,
      goppi_credential_resolver_called: false,
      goppi_model_credentials_injected: false,
      grant_consumed: false,
    })
    expect(JSON.stringify(replay)).not.toContain(privateCanary)
    const summary = await readFile(
      join(
        fixture.root,
        `.goppi/baseline-discoveries/${fixture.alias}/verifier-controls/summary-prefix-suite/summary.json`,
      ),
      "utf8",
    )
    expect(summary).not.toContain(privateCanary)
    expect(
      await readdir(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-owners`),
      ),
    ).toEqual(["00000000-released.json", "00000000-reserved.json"])
  })

  it.each(["container-required", "missing", "invalid"] as const)(
    "recovers an old incomplete control intent under %s policy without new dispatch",
    async (policyState) => {
      const fixture = await preparedFixture(`policy-recovery-${policyState}`)
      const specPath = `controls-${policyState}.json`
      const suiteId = `suite-${policyState}`
      await writeControlSpec(fixture, specPath, suiteId)
      const deadOwner = {
        pid: 616_161,
        hostname: hostname(),
        instanceId: INSTANCE_ONE,
        isProcessAlive: () => false,
      }
      await expect(
        checkPreparedBaselineVerifierControls({
          projectRoot: fixture.root,
          alias: fixture.alias,
          specPath,
          createExecutor: () => {
            throw new Error("executor must not run before the intent hook")
          },
          testHooks: {
            activity: deadOwner,
            afterIntent: () => {
              throw new Error("synthetic pre-dispatch crash")
            },
          },
        }),
      ).rejects.toThrow("synthetic pre-dispatch crash")

      const policyPath = join(fixture.root, ".goppi/policy.json")
      if (policyState === "missing") await rm(policyPath)
      else if (policyState === "invalid") await writeFile(policyPath, "{")
      else {
        const policy = JSON.parse(await readFile(policyPath, "utf8"))
        await writeFile(
          policyPath,
          JSON.stringify({
            ...policy,
            sandbox: { ...policy.sandbox, container_required_for_automation: true },
          }),
          { mode: 0o600 },
        )
      }
      const recovered = await checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath,
        createExecutor: () => {
          throw new Error("old activity recovery must not dispatch a new verifier")
        },
        testHooks: { activity: deadOwner },
      })
      expect(recovered).toMatchObject({
        execution_status: "incomplete_terminal",
        counts: { planned: 2, observed: 0, unstarted: 2 },
      })
      expect(
        await readdir(
          join(
            fixture.root,
            `.goppi/baseline-discoveries/${fixture.alias}/verifier-controls/${suiteId}`,
          ),
        ),
      ).toContain("summary.json")
      await expect(stat(join(fixture.root, ".goppi/native-attempts"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
    30_000,
  )

  it("reconciles foreign pre-consumption execute activity without control fields or native/PID mutation", async () => {
    const fixture = await preparedFixture("execute-reconciliation")
    const lease = await acquireBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      key: fixture.key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      preparationDigest: fixture.preparation.content_digest,
      inputBindingDigest: fixture.preparation.input_binding_digest,
      operation: "execute_baseline",
      testHooks: { pid: 424_242, hostname: "foreign.test", instanceId: INSTANCE_ONE },
    })
    const reservationPath = join(
      fixture.root,
      `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-reserved.json`,
    )
    const reservationBefore = await readFile(reservationPath)
    await expect(stat(join(fixture.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    let livenessChecks = 0
    const testHooks = {
      hostname: "local.test",
      isProcessAlive: () => {
        livenessChecks += 1
        return false
      },
    }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      testHooks,
    })
    expect(inspection).toMatchObject({
      operation: "execute_baseline",
      suite_id: null,
      state: "activity_unknown",
      owner_status: "foreign_or_unknown",
      attempt_counts: {
        expected: 0,
        absent: 0,
        reserved: 0,
        receipted: 0,
        cleanup_complete: 0,
        cleanup_pending: 0,
      },
    })
    expect(livenessChecks).toBe(0)
    const template = inspection.pending_attestation_template as Record<string, unknown>
    const attestationPath = "execute-attestation.json"
    await writePrivateJson(fixture.root, attestationPath, {
      ...template,
      attestation_id: "execute-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
    })

    const reconciled = await reconcileBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      attestationPath,
      testHooks,
    })

    expect(reconciled).toMatchObject({
      operation: "execute_baseline",
      suite_id: null,
      reconciliation_status: "preconsumption_operator_attested",
      native_state_mutated: false,
      authority_granted: false,
    })
    expect(reconciled).not.toHaveProperty("controls")
    expect(reconciled).not.toHaveProperty("controls_match")
    expect(reconciled).not.toHaveProperty("intent_digest")
    expect(livenessChecks).toBe(0)
    expect(await readFile(reservationPath)).toEqual(reservationBefore)
    expect(lease.reservation.owner).toEqual({
      pid: 424_242,
      hostname: "foreign.test",
      instance_id: INSTANCE_ONE,
    })
    await expect(stat(join(fixture.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("refuses live-owner and stale-target attestations before persistence", async () => {
    const live = await preparedFixture("live-refusal")
    const liveLease = await acquireBaselineActivity({
      projectRoot: live.root,
      alias: live.alias,
      key: live.key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      preparationDigest: live.preparation.content_digest,
      inputBindingDigest: live.preparation.input_binding_digest,
      operation: "execute_baseline",
      testHooks: { pid: 919_191, hostname: "local.test", instanceId: INSTANCE_ONE },
    })
    const liveHooks = { hostname: "local.test", isProcessAlive: () => true }
    const liveInspection = await inspectBaselineActivity({
      projectRoot: live.root,
      alias: live.alias,
      testHooks: liveHooks,
    })
    expect(liveInspection.owner_status).toBe("same_host_live")
    await writePrivateJson(live.root, "live-attestation.json", {
      schema: "goppi.baseline_activity_reconciliation.v1",
      attestation_id: "live-owner-attestation",
      run_alias: live.alias,
      operation: "execute_baseline",
      suite_id: null,
      preparation_digest: live.preparation.content_digest,
      intent_digest: null,
      admission_reservation_digest: liveLease.reservation.content_digest,
      admission_generation: liveLease.reservation.generation,
      activity_state_digest: liveInspection.activity_state_digest,
      reconciliation_target_digest: liveInspection.reconciliation_target_digest,
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
    })
    const liveRefusal = await reconcileBaselineActivity({
      projectRoot: live.root,
      alias: live.alias,
      attestationPath: "live-attestation.json",
      testHooks: liveHooks,
    })
    expect(liveRefusal).toMatchObject({
      schema: "goppi.baseline_activity_inspection.v1",
      state: "activity_unknown",
      owner_status: "same_host_live",
      reconciliation_target_digest: liveInspection.reconciliation_target_digest,
      next_command: expect.stringContaining("reconcile-activity"),
    })

    const stale = await preparedFixture("stale-refusal")
    await acquireBaselineActivity({
      projectRoot: stale.root,
      alias: stale.alias,
      key: stale.key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      preparationDigest: stale.preparation.content_digest,
      inputBindingDigest: stale.preparation.input_binding_digest,
      operation: "execute_baseline",
      testHooks: { pid: 818_181, hostname: "foreign.test", instanceId: INSTANCE_TWO },
    })
    const staleInspection = await inspectBaselineActivity({
      projectRoot: stale.root,
      alias: stale.alias,
      testHooks: { hostname: "local.test", isProcessAlive: () => false },
    })
    await writePrivateJson(stale.root, "stale-attestation.json", {
      ...(staleInspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "stale-target-attestation",
      reconciliation_target_digest: `sha256:${"e".repeat(64)}`,
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
    })
    const staleRefusal = await reconcileBaselineActivity({
      projectRoot: stale.root,
      alias: stale.alias,
      attestationPath: "stale-attestation.json",
      testHooks: { hostname: "local.test", isProcessAlive: () => false },
    })
    expect(staleRefusal).toMatchObject({
      schema: "goppi.baseline_activity_inspection.v1",
      state: "activity_unknown",
      owner_status: "foreign_or_unknown",
      reconciliation_target_digest: staleInspection.reconciliation_target_digest,
      next_command: expect.stringContaining("reconcile-activity"),
    })
    expect(staleRefusal.reconciliation_target_digest).not.toBe(`sha256:${"e".repeat(64)}`)
    for (const fixture of [live, stale]) {
      await expect(
        stat(
          join(
            fixture.root,
            `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations`,
          ),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it("retries execute attestation and result crash prefixes with one immutable claim and release", async () => {
    const fixture = await preparedFixture("execute-crash-prefixes")
    await acquireBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      key: fixture.key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      preparationDigest: fixture.preparation.content_digest,
      inputBindingDigest: fixture.preparation.input_binding_digest,
      operation: "execute_baseline",
      testHooks: { pid: 717_171, hostname: "foreign.test", instanceId: INSTANCE_ONE },
    })
    const hooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      testHooks: hooks,
    })
    await writePrivateJson(fixture.root, "execute-crash-attestation.json", {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "execute-crash-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
    })
    const reconcile = () =>
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath: "execute-crash-attestation.json",
        testHooks: hooks,
      })

    const originalActivityStore = activityStoreModule.createBaselineActivityStore
    const attestationCrash = vi
      .spyOn(activityStoreModule, "createBaselineActivityStore")
      .mockImplementation((input) => {
        const delegate = originalActivityStore(input)
        return Object.freeze({
          ...delegate,
          writeAttestation: async (value) => {
            await delegate.writeAttestation(value)
            throw new Error("synthetic attestation publication crash")
          },
        })
      })
    await expect(reconcile()).rejects.toThrow("synthetic attestation publication crash")
    attestationCrash.mockRestore()

    const resultCrash = vi
      .spyOn(activityStoreModule, "createBaselineActivityStore")
      .mockImplementation((input) => {
        const delegate = originalActivityStore(input)
        return Object.freeze({
          ...delegate,
          writeReconciliationResult: async (value) => {
            await delegate.writeReconciliationResult(value)
            throw new Error("synthetic result publication crash")
          },
        })
      })
    await expect(reconcile()).rejects.toThrow("synthetic result publication crash")
    resultCrash.mockRestore()

    const [first, second] = await Promise.all([reconcile(), reconcile()])
    expect(second).toEqual(first)
    expect(first).toMatchObject({
      reconciliation_status: "preconsumption_operator_attested",
      native_state_mutated: false,
      authority_granted: false,
    })
    const reconciliationRoot = join(
      fixture.root,
      `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations/00000000`,
    )
    expect(await readdir(reconciliationRoot)).toEqual(["0000-attestation.json", "0000-result.json"])
    expect(
      await readdir(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-owners`),
      ),
    ).toEqual(["00000000-released.json", "00000000-reserved.json"])
    await expect(stat(join(fixture.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("retries check-verifier summary-before-release reconciliation without dispatch or duplicate claims", async () => {
    const fixture = await preparedFixture("check-reconcile-prefix")
    const specPath = "check-reconcile-controls.json"
    await writeControlSpec(fixture, specPath, "check-reconcile-suite")
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath,
        createExecutor: () => {
          throw new Error("executor must not be constructed before the intent hook")
        },
        testHooks: {
          activity: { pid: 616_161, hostname: "foreign.test", instanceId: INSTANCE_TWO },
          afterIntent: () => {
            throw new Error("synthetic intent crash")
          },
        },
      }),
    ).rejects.toThrow("synthetic intent crash")
    const hooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      suiteId: "check-reconcile-suite",
      testHooks: hooks,
    })
    await writePrivateJson(fixture.root, "check-reconcile-attestation.json", {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "check-reconcile-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    const reconcile = () =>
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath: "check-reconcile-attestation.json",
        testHooks: hooks,
      })
    const originalControlStore = controlStoreModule.createBaselineVerifierControlStore
    const summaryCrash = vi
      .spyOn(controlStoreModule, "createBaselineVerifierControlStore")
      .mockImplementation((input) => {
        const delegate = originalControlStore(input)
        return Object.freeze({
          ...delegate,
          writeSummary: async (value) => {
            await delegate.writeSummary(value)
            throw new Error("synthetic summary publication crash")
          },
        })
      })
    await expect(reconcile()).rejects.toThrow("synthetic summary publication crash")
    summaryCrash.mockRestore()

    const [first, second] = await Promise.all([reconcile(), reconcile()])
    expect(second).toEqual(first)
    expect(first).toMatchObject({
      operation: "check_verifier",
      suite_id: "check-reconcile-suite",
      reconciliation_status: "verifier_controls_incomplete_operator_attested",
      controls_match: null,
      native_state_mutated: false,
      authority_granted: false,
    })
    expect(
      await readdir(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations/00000000`,
        ),
      ),
    ).toEqual(["0000-attestation.json"])
    expect(
      await readdir(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-owners`),
      ),
    ).toEqual(["00000000-released.json", "00000000-reserved.json"])
    await expect(stat(join(fixture.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("replays a concurrently completed pre-intent reconciliation after a stale history scan", async () => {
    const fixture = await preparedFixture("concurrent-preintent-replay")
    const specPath = "concurrent-preintent-controls.json"
    const suiteId = "concurrent-preintent-suite"
    await writeControlSpec(fixture, specPath, suiteId)
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath,
        createExecutor: () => {
          throw new Error("concurrent pre-intent setup must stop before executor construction")
        },
        testHooks: {
          activity: {
            pid: 717_272,
            hostname: "foreign.test",
            instanceId: INSTANCE_TWO,
            afterReservation: () => {
              throw new Error("synthetic concurrent pre-intent reservation crash")
            },
          },
        },
      }),
    ).rejects.toThrow("synthetic concurrent pre-intent reservation crash")
    const ownerHooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      suiteId,
      testHooks: ownerHooks,
    })
    await writePrivateJson(fixture.root, "concurrent-preintent-attestation.json", {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "concurrent-preintent-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })

    const historyScanReleased = Promise.withResolvers<void>()
    const historyScanReached = Promise.withResolvers<void>()
    const reconcile = (testHooks: Parameters<typeof reconcileBaselineActivity>[0]["testHooks"]) =>
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath: "concurrent-preintent-attestation.json",
        testHooks,
      })
    const loser = reconcile({
      ...ownerHooks,
      afterReconciliationHistoryScan: async () => {
        historyScanReached.resolve()
        await historyScanReleased.promise
      },
    })
    await historyScanReached.promise
    let winner: Awaited<ReturnType<typeof reconcileBaselineActivity>>
    try {
      winner = await reconcile(ownerHooks)
    } finally {
      historyScanReleased.resolve()
    }
    const replayed = await loser

    expect(replayed).toEqual(winner)
    expect(replayed).toMatchObject({
      operation: "check_verifier",
      suite_id: suiteId,
      reconciliation_status: "verifier_preintent_operator_attested",
      native_state_mutated: false,
      authority_granted: false,
    })
    expect(
      await readdir(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations/00000000`,
        ),
      ),
    ).toEqual(["0000-attestation.json", "0000-result.json"])
    expect(
      await readdir(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-owners`),
      ),
    ).toEqual(["00000000-released.json", "00000000-reserved.json"])
    await expect(stat(join(fixture.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    await writePrivateJson(fixture.root, "stale-concurrent-preintent-attestation.json", {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "stale-concurrent-preintent-attestation",
      admission_reservation_digest: `sha256:${"f".repeat(64)}`,
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:01:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    const stale = await reconcileBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      attestationPath: "stale-concurrent-preintent-attestation.json",
      testHooks: ownerHooks,
    })
    expect(stale).toMatchObject({
      schema: "goppi.baseline_activity_inspection.v1",
      action: "baseline_inspect_activity",
      owner_status: "none",
      reconciliation_target_digest: null,
    })
    expect(
      await readdir(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations/00000000`,
        ),
      ),
    ).toEqual(["0000-attestation.json", "0000-result.json"])
  })

  it("replays completed generation N when a cross-operation generation N+1 is active", async () => {
    const fixture = await preparedFixture("generation-bound-replay")
    const specPath = "generation-bound-controls.json"
    const suiteId = "generation-bound-suite"
    await writeControlSpec(fixture, specPath, suiteId)
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath,
        createExecutor: () => {
          throw new Error("generation-bound setup must stop before executor construction")
        },
        testHooks: {
          activity: {
            pid: 747_474,
            hostname: "foreign.test",
            instanceId: INSTANCE_ONE,
            afterReservation: () => {
              throw new Error("synthetic generation-bound reservation crash")
            },
          },
        },
      }),
    ).rejects.toThrow("synthetic generation-bound reservation crash")
    const ownerHooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      suiteId,
      testHooks: ownerHooks,
    })
    const attestationPath = "generation-bound-attestation.json"
    await writePrivateJson(fixture.root, attestationPath, {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "generation-bound-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })

    const historyScanReleased = Promise.withResolvers<void>()
    const historyScanReached = Promise.withResolvers<void>()
    const reconcile = (testHooks: Parameters<typeof reconcileBaselineActivity>[0]["testHooks"]) =>
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath,
        testHooks,
      })
    const loser = reconcile({
      ...ownerHooks,
      afterReconciliationHistoryScan: async () => {
        historyScanReached.resolve()
        await historyScanReleased.promise
      },
    })
    await historyScanReached.promise
    let winner: Awaited<ReturnType<typeof reconcileBaselineActivity>>
    try {
      winner = await reconcile(ownerHooks)
      await acquireBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        key: fixture.key,
        budget: { remainingBytes: 64 * 1024 * 1024 },
        preparationDigest: fixture.preparation.content_digest,
        inputBindingDigest: fixture.preparation.input_binding_digest,
        operation: "execute_baseline",
        testHooks: { pid: 858_585, hostname: "foreign.test", instanceId: INSTANCE_TWO },
      })
    } finally {
      historyScanReleased.resolve()
    }
    const replayed = await loser

    expect(replayed).toEqual(winner)
    expect(replayed).toMatchObject({
      operation: "check_verifier",
      suite_id: suiteId,
      reconciliation_status: "verifier_preintent_operator_attested",
      authority_granted: false,
    })
    expect(
      await readdir(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-owners`),
      ),
    ).toEqual(["00000000-released.json", "00000000-reserved.json", "00000001-reserved.json"])
  })

  it("replays the exact authenticated pre-intent result appended while its generation directory is open", async () => {
    const { fixture, ownerHooks, attestationPath } = await preparedPreIntentReconciliationFixture(
      "open-generation-result-race",
      "open-generation-result-race-suite",
    )
    const generationPause = pauseNextReconciliationGenerationDirectory()
    const reconcile = () =>
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath,
        testHooks: ownerHooks,
      })

    const loser = reconcile()
    await generationPause.opened
    let winner: Awaited<ReturnType<typeof reconcileBaselineActivity>>
    try {
      winner = await reconcile()
    } finally {
      generationPause.release()
    }

    await expect(loser).resolves.toEqual(winner)
    expect(winner).toMatchObject({
      operation: "check_verifier",
      suite_id: "open-generation-result-race-suite",
      reconciliation_status: "verifier_preintent_operator_attested",
      baseline_dispatch_started: false,
      native_state_mutated: false,
      authority_granted: false,
    })
    const store = generationPause.createStore({
      projectRoot: fixture.root,
      alias: fixture.alias,
      key: fixture.key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
    })
    const [release, attestation, result] = await Promise.all([
      store.readRelease(0),
      store.readAttestation(0, 0),
      store.readReconciliationResult(0, 0),
    ])
    expect(release).toMatchObject({
      release_basis: "operator_attested",
      attestation_digest: attestation?.content_digest,
      closure_digest: result?.content_digest,
    })
    if (!("reconciliation_result_digest" in winner))
      throw new Error("expected pre-intent reconciliation output")
    expect(result?.content_digest).toBe(winner.reconciliation_result_digest)
    await expect(stat(join(fixture.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("surfaces the finalizer failure after the exact concurrent result is proven", async () => {
    const { fixture, ownerHooks, attestationPath } = await preparedPreIntentReconciliationFixture(
      "open-generation-finalizer-failure",
      "open-generation-finalizer-failure-suite",
    )
    const generationPause = pauseNextReconciliationGenerationDirectory()
    let closureChecks = 0
    const loser = reconcileBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      attestationPath,
      testHooks: {
        ...ownerHooks,
        beforeCheckClosureCheck: () => {
          closureChecks += 1
          if (closureChecks === 2) throw new Error("synthetic recovered finalizer failure")
        },
      },
    })
    const settledLoser = loser.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    await generationPause.opened
    try {
      const store = generationPause.createStore({
        projectRoot: fixture.root,
        alias: fixture.alias,
        key: fixture.key,
        budget: { remainingBytes: 64 * 1024 * 1024 },
      })
      const [reservation, attestation] = await Promise.all([
        store.readReservation(0),
        store.readAttestation(0, 0),
      ])
      if (reservation === undefined || attestation === undefined)
        throw new Error("expected selected reservation and attestation")
      await store.writeReconciliationResult(
        sealPreIntentReconciliationResult(fixture.key, reservation, attestation),
      )
    } finally {
      generationPause.release()
    }

    await expect(settledLoser).resolves.toMatchObject({
      error: { message: "synthetic recovered finalizer failure" },
    })
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(join(fixture.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("does not recover an exact concurrent result from an unrelated inspection failure", async () => {
    const { fixture, ownerHooks, attestationPath } = await preparedPreIntentReconciliationFixture(
      "open-generation-unrelated-failure",
      "open-generation-unrelated-failure-suite",
    )
    const createStore = activityStoreModule.createBaselineActivityStore
    let injected = false
    vi.spyOn(activityStoreModule, "createBaselineActivityStore").mockImplementation((input) =>
      createStore({
        ...input,
        publicationTestHooks: {
          ...input.publicationTestHooks,
          onReconciliationGenerationDirectoryOpened: async () => {
            if (injected) return
            injected = true
            const store = createStore({
              projectRoot: fixture.root,
              alias: fixture.alias,
              key: fixture.key,
              budget: { remainingBytes: 64 * 1024 * 1024 },
            })
            const [reservation, attestation] = await Promise.all([
              store.readReservation(0),
              store.readAttestation(0, 0),
            ])
            if (reservation === undefined || attestation === undefined)
              throw new Error("expected selected reservation and attestation")
            await store.writeReconciliationResult(
              sealPreIntentReconciliationResult(fixture.key, reservation, attestation),
            )
            throw new Error("synthetic unrelated inspection failure")
          },
        },
      }),
    )

    const settled = await reconcileBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      attestationPath,
      testHooks: ownerHooks,
    }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )

    expect(settled).toMatchObject({
      error: {
        message: "BASELINE_ACTIVITY_HISTORY_INVALID",
        cause: { message: "synthetic unrelated inspection failure" },
      },
    })
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("preserves the closure inspection refusal when the selected result is still missing", async () => {
    const { fixture, ownerHooks, attestationPath } = await preparedPreIntentReconciliationFixture(
      "open-generation-missing-result",
      "open-generation-missing-result-suite",
    )
    const generationPause = pauseNextReconciliationGenerationDirectory()
    const loser = reconcileBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      attestationPath,
      testHooks: ownerHooks,
    })
    const settledLoser = loser.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    await generationPause.opened
    try {
      const store = generationPause.createStore({
        projectRoot: fixture.root,
        alias: fixture.alias,
        key: fixture.key,
        budget: { remainingBytes: 64 * 1024 * 1024 },
      })
      const selected = await store.readAttestation(0, 0)
      if (selected === undefined) throw new Error("expected selected attestation")
      const { content_digest: _digest, authentication_tag: _tag, ...payload } = selected
      await store.writeAttestation(
        sealBaselineActivityAttestation(
          {
            ...payload,
            attestation_id: "open-generation-missing-result-competing",
            attestation_generation: 1,
          },
          fixture.key,
        ),
      )
    } finally {
      generationPause.release()
    }
    await expect(settledLoser).resolves.toMatchObject({
      error: { message: "BASELINE_ACTIVITY_HISTORY_INVALID" },
    })
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rejects an authenticated concurrent result with a conflicting activity digest", async () => {
    const { fixture, ownerHooks, attestationPath } = await preparedPreIntentReconciliationFixture(
      "open-generation-conflicting-result",
      "open-generation-conflicting-result-suite",
    )
    const generationPause = pauseNextReconciliationGenerationDirectory()
    const loser = reconcileBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      attestationPath,
      testHooks: ownerHooks,
    })
    const settledLoser = loser.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    await generationPause.opened
    try {
      const store = generationPause.createStore({
        projectRoot: fixture.root,
        alias: fixture.alias,
        key: fixture.key,
        budget: { remainingBytes: 64 * 1024 * 1024 },
      })
      const [reservation, attestation] = await Promise.all([
        store.readReservation(0),
        store.readAttestation(0, 0),
      ])
      if (reservation === undefined || attestation === undefined)
        throw new Error("expected selected reservation and attestation")
      await store.writeReconciliationResult(
        sealPreIntentReconciliationResult(
          fixture.key,
          reservation,
          attestation,
          `sha256:${"e".repeat(64)}`,
        ),
      )
    } finally {
      generationPause.release()
    }
    await expect(settledLoser).resolves.toMatchObject({
      error: { code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" },
    })
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each([
    ["execute", "execute_baseline", null, "preconsumption_operator_attested", true],
    [
      "preintent",
      "check_verifier",
      "active-rescan-preintent-suite",
      "verifier_preintent_operator_attested",
      true,
    ],
    [
      "summary",
      "check_verifier",
      "active-rescan-summary-suite",
      "verifier_controls_incomplete_operator_attested",
      false,
    ],
  ] as const)(
    "replays a concurrently completed %s reconciliation after the active reservation rescan",
    async (scenario, operation, suiteId, reconciliationStatus, hasResult) => {
      const fixture = await preparedFixture(`active-rescan-${scenario}`)
      const ownerHooks = { hostname: "local.test", isProcessAlive: () => false }
      if (operation === "execute_baseline") {
        await acquireBaselineActivity({
          projectRoot: fixture.root,
          alias: fixture.alias,
          key: fixture.key,
          budget: { remainingBytes: 64 * 1024 * 1024 },
          preparationDigest: fixture.preparation.content_digest,
          inputBindingDigest: fixture.preparation.input_binding_digest,
          operation,
          testHooks: { pid: 828_282, hostname: "foreign.test", instanceId: INSTANCE_ONE },
        })
      } else {
        const specPath = `active-rescan-${scenario}-controls.json`
        await writeControlSpec(fixture, specPath, suiteId)
        await expect(
          checkPreparedBaselineVerifierControls({
            projectRoot: fixture.root,
            alias: fixture.alias,
            specPath,
            createExecutor: () => {
              throw new Error("active rescan setup must stop before executor construction")
            },
            testHooks: {
              activity: {
                pid: 828_282,
                hostname: "foreign.test",
                instanceId: INSTANCE_ONE,
                ...(scenario === "preintent"
                  ? {
                      afterReservation: () => {
                        throw new Error("synthetic active-rescan pre-intent crash")
                      },
                    }
                  : {}),
              },
              ...(scenario === "summary"
                ? {
                    afterIntent: () => {
                      throw new Error("synthetic active-rescan intent crash")
                    },
                  }
                : {}),
            },
          }),
        ).rejects.toThrow(
          scenario === "preintent"
            ? "synthetic active-rescan pre-intent crash"
            : "synthetic active-rescan intent crash",
        )
      }
      const inspection = await inspectBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        ...(suiteId === null ? {} : { suiteId }),
        testHooks: ownerHooks,
      })
      const attestationPath = `active-rescan-${scenario}-attestation.json`
      await writePrivateJson(fixture.root, attestationPath, {
        ...(inspection.pending_attestation_template as Record<string, unknown>),
        attestation_id: `active-rescan-${scenario}-attestation`,
        operator_id: "independent-operator",
        attested_at: "2026-10-12T01:00:00.000Z",
        decision: "attested_quiescent",
        statement: BASELINE_ACTIVITY_STATEMENTS[operation],
      })

      const activeRescanReleased = Promise.withResolvers<void>()
      const activeRescanReached = Promise.withResolvers<void>()
      const reconcile = (testHooks: Parameters<typeof reconcileBaselineActivity>[0]["testHooks"]) =>
        reconcileBaselineActivity({
          projectRoot: fixture.root,
          alias: fixture.alias,
          attestationPath,
          testHooks,
        })
      const loser = reconcile({
        ...ownerHooks,
        beforeActiveReservationRescan: async () => {
          activeRescanReached.resolve()
          await activeRescanReleased.promise
        },
      })
      await activeRescanReached.promise
      let winner: Awaited<ReturnType<typeof reconcileBaselineActivity>>
      try {
        winner = await reconcile(ownerHooks)
      } finally {
        activeRescanReleased.resolve()
      }
      const replayed = await loser

      expect(replayed).toEqual(winner)
      expect(replayed).toMatchObject({
        operation,
        suite_id: suiteId,
        reconciliation_status: reconciliationStatus,
        native_state_mutated: false,
        authority_granted: false,
      })
      expect(
        await readdir(
          join(
            fixture.root,
            `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations/00000000`,
          ),
        ),
      ).toEqual(
        hasResult ? ["0000-attestation.json", "0000-result.json"] : ["0000-attestation.json"],
      )
      expect(
        await readdir(
          join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-owners`),
        ),
      ).toEqual(["00000000-released.json", "00000000-reserved.json"])
    },
  )

  it("preserves the identity conflict when the active rescan finds an unrelated release", async () => {
    const fixture = await preparedFixture("active-rescan-unrelated-release")
    const lease = await acquireBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      key: fixture.key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      preparationDigest: fixture.preparation.content_digest,
      inputBindingDigest: fixture.preparation.input_binding_digest,
      operation: "execute_baseline",
      testHooks: { pid: 939_393, hostname: "foreign.test", instanceId: INSTANCE_TWO },
    })
    const ownerHooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      testHooks: ownerHooks,
    })
    await writePrivateJson(fixture.root, "active-rescan-unrelated-release-attestation.json", {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "active-rescan-unrelated-release-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
    })

    const activeRescanReleased = Promise.withResolvers<void>()
    const activeRescanReached = Promise.withResolvers<void>()
    const reconcile = reconcileBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      attestationPath: "active-rescan-unrelated-release-attestation.json",
      testHooks: {
        ...ownerHooks,
        beforeActiveReservationRescan: async () => {
          activeRescanReached.resolve()
          await activeRescanReleased.promise
        },
      },
    })
    const refusal = expect(reconcile).rejects.toMatchObject({
      code: "BASELINE_DISCOVERY_IDENTITY_CONFLICT",
    })
    await activeRescanReached.promise
    try {
      await lease.release({ basis: "owner_completed", closureDigest: SUMMARY })
    } finally {
      activeRescanReleased.resolve()
    }
    await refusal
    await expect(
      stat(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations`),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses cross-suite inspection and reconciliation without releasing the active suite", async () => {
    const fixture = await preparedFixture("cross-suite-refusal")
    await writeControlSpec(fixture, "suite-b.json", "suite-b")
    await writeControlSpec(fixture, "suite-a.json", "suite-a")
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath: "suite-b.json",
        createExecutor: () => {
          throw new Error("cross-suite setup must stop after intent")
        },
        testHooks: {
          activity: { pid: 515_151, hostname: "foreign.test", instanceId: INSTANCE_ONE },
          afterIntent: () => {
            throw new Error("synthetic suite-b intent crash")
          },
        },
      }),
    ).rejects.toThrow("synthetic suite-b intent crash")
    const reservationPath = join(
      fixture.root,
      `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-reserved.json`,
    )
    const intentPath = join(
      fixture.root,
      `.goppi/baseline-discoveries/${fixture.alias}/verifier-controls/suite-b/intent.json`,
    )
    const reservationBefore = await readFile(reservationPath)
    const intentBefore = await readFile(intentPath)
    const hooks = { hostname: "local.test", isProcessAlive: () => false }
    await expect(
      inspectBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        suiteId: "suite-a",
        testHooks: hooks,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_INPUT_INVALID" })

    const active = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      suiteId: "suite-b",
      testHooks: hooks,
    })
    await writePrivateJson(fixture.root, "suite-a-attestation.json", {
      ...(active.pending_attestation_template as Record<string, unknown>),
      attestation_id: "suite-a-forged-attestation",
      suite_id: "suite-a",
      intent_digest: `sha256:${"f".repeat(64)}`,
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    await expect(
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath: "suite-a-attestation.json",
        testHooks: hooks,
      }),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/^BASELINE_DISCOVERY_(?:INPUT_INVALID|IDENTITY_CONFLICT)$/),
    })
    expect(await readFile(reservationPath)).toEqual(reservationBefore)
    expect(await readFile(intentPath)).toEqual(intentBefore)
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expect(
      stat(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations`),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("keeps cleanup-pending verifier activity fenced without a terminal summary", async () => {
    const fixture = await preparedFixture("cleanup-pending")
    await writeControlSpec(fixture, "cleanup-pending.json", "cleanup-pending-suite")
    let executions = 0
    const createExecutor: typeof createLocalNativeExecutor = () => ({
      execute: async (request) => {
        executions += 1
        const store = await createNativeAttemptStore(fixture.root)
        await store.reserve(nativeMetadata(request))
        const receipt = await store.persistReceipt(
          request.attempt_id,
          completedNativeReceipt(request),
        )
        return {
          kind: "observed",
          process: { kind: "completed", exitCode: 0, stdout: "{}", stderr: "" },
          output: capturedOutput("{}"),
          receipt,
          cleanup: "pending",
        }
      },
      recover: async () => ({
        kind: "unavailable",
        code: "ATTEMPT_IN_PROGRESS",
        retryable: true,
      }),
    })
    const pending = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias: fixture.alias,
      specPath: "cleanup-pending.json",
      createExecutor,
      testHooks: {
        activity: { pid: 414_141, hostname: "foreign.test", instanceId: INSTANCE_TWO },
      },
    })

    expect(executions).toBe(1)
    expect(pending).toMatchObject({
      schema: "goppi.baseline_activity_inspection.v1",
      state: "activity_unknown",
      operation: "check_verifier",
      suite_id: "cleanup-pending-suite",
      attempt_counts: { expected: 2, receipted: 1, cleanup_pending: 1, absent: 1 },
    })
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/verifier-controls/cleanup-pending-suite/summary.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
    const originalStore = baselineStoreModule.createBaselineDiscoveryStore
    let consumptionReads = 0
    vi.spyOn(baselineStoreModule, "createBaselineDiscoveryStore").mockImplementation((input) => {
      const store = originalStore(input)
      return {
        ...store,
        readConsumption: async () => {
          consumptionReads += 1
          return store.readConsumption()
        },
      }
    })
    let credentials = 0
    await expect(
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias: fixture.alias,
        authorization: baselineGrant(fixture),
        now: new Date("2026-10-11T01:00:00.000Z"),
        resolvePrivateEnvironment: async () => {
          credentials += 1
          return { EXAMPLE_PROVIDER_API_KEY: "must-not-resolve" }
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_BUSY" })
    expect(consumptionReads).toBe(1)
    await expect(
      stat(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/grant-consumption.json`),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
    expect(credentials).toBe(0)
    expect(
      await readdir(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-owners`),
      ),
    ).toEqual(["00000000-reserved.json"])
  })

  it("closes mixed receipted-complete and absent attempts without constructing an executor", async () => {
    const fixture = await preparedFixture("mixed-quiescent")
    await writeControlSpec(fixture, "mixed-quiescent.json", "mixed-quiescent-suite")
    let intent: { controls: readonly { attempt_id: string; request_digest: string }[] } | undefined
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath: "mixed-quiescent.json",
        createExecutor: () => {
          throw new Error("mixed recovery setup must stop after intent")
        },
        testHooks: {
          activity: { pid: 313_131, hostname: "local.test", instanceId: INSTANCE_ONE },
          afterIntent: (value) => {
            intent = value
            throw new Error("synthetic mixed intent crash")
          },
        },
      }),
    ).rejects.toThrow("synthetic mixed intent crash")
    if (intent === undefined) throw new Error("missing captured mixed intent")
    const first = intent.controls[0]
    if (first === undefined) throw new Error("missing first control attempt")
    const store = await createNativeAttemptStore(fixture.root)
    await store.reserve({
      attempt_id: first.attempt_id,
      request_digest: first.request_digest,
      executable_digest: fixture.plan.verifier.executable.content_digest,
      executable_source: "verified_host_system_path",
      profile_identity_digest: fixture.plan.verifier.profile_identity_digest,
      snapshot_digest: fixture.preparation.harness.reference.source_digest,
    })
    await store.persistReceipt(
      first.attempt_id,
      completedNativeReceiptFromMetadata({
        attemptId: first.attempt_id,
        requestDigest: first.request_digest,
        executableDigest: fixture.plan.verifier.executable.content_digest,
        profileDigest: fixture.plan.verifier.profile_identity_digest,
        snapshotDigest: fixture.preparation.harness.reference.source_digest,
      }),
    )
    await store.persistCleanup(first.attempt_id)
    let executorConstructions = 0
    const recovered = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias: fixture.alias,
      specPath: "mixed-quiescent.json",
      createExecutor: () => {
        executorConstructions += 1
        throw new Error("quiescent mixed recovery must not construct an executor")
      },
      testHooks: {
        activity: { hostname: "local.test", isProcessAlive: () => false },
      },
    })

    expect(executorConstructions).toBe(0)
    expect(recovered).toMatchObject({
      schema: "goppi.baseline_verifier_control_result.v1",
      execution_status: "incomplete_terminal",
      controls_match: null,
      counts: { planned: 2, observed: 1, matched: 0, unstarted: 1 },
    })
    expect(
      await readdir(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-owners`),
      ),
    ).toEqual(["00000000-released.json", "00000000-reserved.json"])
  })

  it("reconciles a foreign pre-intent checker exactly once and permits the same suite to execute", async () => {
    const fixture = await preparedFixture("foreign-preintent")
    const specPath = "foreign-preintent.json"
    const suiteId = "foreign-preintent-suite"
    await writeControlSpec(fixture, specPath, suiteId)
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath,
        createExecutor: () => {
          throw new Error("pre-intent crash must precede executor construction")
        },
        testHooks: {
          activity: {
            pid: 212_121,
            hostname: "foreign.test",
            instanceId: INSTANCE_ONE,
            afterReservation: () => {
              throw new Error("synthetic pre-intent crash")
            },
          },
        },
      }),
    ).rejects.toThrow("synthetic pre-intent crash")
    const hooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      suiteId,
      testHooks: hooks,
    })
    expect(inspection).toMatchObject({
      state: "activity_unknown",
      operation: "check_verifier",
      suite_id: suiteId,
      owner_status: "foreign_or_unknown",
      attempt_counts: { expected: 2, absent: 2, reserved: 0, receipted: 0 },
    })
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/verifier-controls/${suiteId}/intent.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })

    const template = inspection.pending_attestation_template as Record<string, unknown>
    await writePrivateJson(fixture.root, "placeholder-attestation.json", {
      ...template,
      attestation_id: "placeholder-attestation",
      operator_id: "<operator-id>",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    await expect(
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath: "placeholder-attestation.json",
        testHooks: hooks,
      }),
    ).rejects.toThrow()
    await expect(
      stat(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations`),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })

    await writePrivateJson(fixture.root, "foreign-preintent-attestation.json", {
      ...template,
      attestation_id: "foreign-preintent-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    const reconcile = () =>
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath: "foreign-preintent-attestation.json",
        testHooks: hooks,
      })
    const [first, competing] = await Promise.all([reconcile(), reconcile()])
    expect(competing).toEqual(first)
    const replay = await reconcile()
    expect(replay).toEqual(first)
    expect(first).toMatchObject({
      operation: "check_verifier",
      suite_id: suiteId,
      reconciliation_status: "verifier_preintent_operator_attested",
      native_state_mutated: false,
      authority_granted: false,
    })
    expect(first).not.toHaveProperty("controls_match")
    expect(first).not.toHaveProperty("summary_digest")
    expect(
      await readdir(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations/00000000`,
        ),
      ),
    ).toEqual(["0000-attestation.json", "0000-result.json"])

    let executions = 0
    const retried = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias: fixture.alias,
      specPath,
      createExecutor: () => ({
        execute: async () => {
          executions += 1
          return { kind: "unavailable", code: "INVALID_REQUEST", retryable: false }
        },
        recover: async () => ({ kind: "unavailable", code: "INVALID_REQUEST", retryable: false }),
      }),
    })
    expect(executions).toBe(1)
    expect(retried).toMatchObject({
      schema: "goppi.baseline_verifier_control_result.v1",
      execution_status: "operational_failure",
      counts: { planned: 2, observed: 1, unstarted: 1 },
    })
  })

  it("refuses execute-result replay when consumption appears before final release", async () => {
    const fixture = await preparedFixture("execute-replay-drift")
    await acquireBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      key: fixture.key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      preparationDigest: fixture.preparation.content_digest,
      inputBindingDigest: fixture.preparation.input_binding_digest,
      operation: "execute_baseline",
      testHooks: { pid: 111_121, hostname: "foreign.test", instanceId: INSTANCE_TWO },
    })
    const hooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      testHooks: hooks,
    })
    await writePrivateJson(fixture.root, "execute-replay-drift-attestation.json", {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "execute-replay-drift-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
    })
    const reconcile = (testHooks: Parameters<typeof reconcileBaselineActivity>[0]["testHooks"]) =>
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath: "execute-replay-drift-attestation.json",
        testHooks,
      })
    await expect(
      reconcile({
        ...hooks,
        beforeExecuteReleaseCheck: () => {
          throw new Error("synthetic result-before-release crash")
        },
      }),
    ).rejects.toThrow("synthetic result-before-release crash")

    const grant = baselineGrant(fixture)
    await expect(
      reconcile({
        ...hooks,
        beforeExecuteReleaseCheck: async () => {
          const store = baselineStoreModule.createBaselineDiscoveryStore({
            projectRoot: fixture.root,
            alias: fixture.alias,
            key: fixture.key,
            budget: { remainingBytes: 64 * 1024 * 1024 },
          })
          await store.writeConsumption(
            sealBaselineGrantConsumption(
              {
                schema: "goppi.baseline_execution_grant_consumption.v1",
                alias: fixture.alias,
                authorization_id: grant.authorization_id,
                authorization_digest: calculateBaselineGrantDigest(grant),
                input_binding_digest: fixture.preparation.input_binding_digest,
                consumed_at: "2026-10-11T01:00:00.000Z",
                status: "consumed_before_dispatch",
              },
              fixture.key,
            ),
          )
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ALREADY_CONSUMED" })
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("retains the checker fence when native state changes after attestation", async () => {
    const fixture = await preparedFixture("check-target-drift")
    const specPath = "check-target-drift.json"
    const suiteId = "check-target-drift-suite"
    await writeControlSpec(fixture, specPath, suiteId)
    let intent: { controls: readonly { attempt_id: string; request_digest: string }[] } | undefined
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath,
        createExecutor: () => {
          throw new Error("target drift setup must stop after intent")
        },
        testHooks: {
          activity: { pid: 101_121, hostname: "foreign.test", instanceId: INSTANCE_ONE },
          afterIntent: (value) => {
            intent = value
            throw new Error("synthetic target drift intent crash")
          },
        },
      }),
    ).rejects.toThrow("synthetic target drift intent crash")
    if (intent === undefined) throw new Error("missing target drift intent")
    const firstAttempt = intent.controls[0]
    if (firstAttempt === undefined) throw new Error("missing target drift attempt")
    const hooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      suiteId,
      testHooks: hooks,
    })
    await writePrivateJson(fixture.root, "check-target-drift-attestation.json", {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "check-target-drift-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    const drifted = await reconcileBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      attestationPath: "check-target-drift-attestation.json",
      testHooks: {
        ...hooks,
        beforeCheckClosureCheck: async () => {
          const store = await createNativeAttemptStore(fixture.root)
          await store.reserve({
            attempt_id: firstAttempt.attempt_id,
            request_digest: firstAttempt.request_digest,
            executable_digest: fixture.plan.verifier.executable.content_digest,
            executable_source: "verified_host_system_path",
            profile_identity_digest: fixture.plan.verifier.profile_identity_digest,
            snapshot_digest: fixture.preparation.harness.reference.source_digest,
          })
        },
      },
    })
    expect(drifted).toMatchObject({
      schema: "goppi.baseline_activity_inspection.v1",
      state: "activity_unknown",
      operation: "check_verifier",
      suite_id: suiteId,
      attempt_counts: { expected: 2, reserved: 1, absent: 1 },
    })
    expect(drifted.reconciliation_target_digest).not.toBe(inspection.reconciliation_target_digest)
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/verifier-controls/${suiteId}/summary.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses a cached pre-intent result when native state appears before its release", async () => {
    const fixture = await preparedFixture("cached-preintent-drift")
    const specPath = "cached-preintent-drift.json"
    const suiteId = "cached-preintent-drift-suite"
    await writeControlSpec(fixture, specPath, suiteId)
    let reservation: { content_digest: string; attempt_ids: readonly string[] } | undefined
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath,
        createExecutor: () => {
          throw new Error("cached pre-intent setup must precede executor construction")
        },
        testHooks: {
          activity: {
            pid: 919_212,
            hostname: "foreign.test",
            instanceId: INSTANCE_TWO,
            afterReservation: (value) => {
              reservation = value
              throw new Error("synthetic cached pre-intent crash")
            },
          },
        },
      }),
    ).rejects.toThrow("synthetic cached pre-intent crash")
    if (reservation === undefined) throw new Error("missing cached pre-intent reservation")
    const attemptId = reservation.attempt_ids[0]
    if (attemptId === undefined) throw new Error("missing reservation-bound attempt")
    const hooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      suiteId,
      testHooks: hooks,
    })
    await writePrivateJson(fixture.root, "cached-preintent-attestation.json", {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "cached-preintent-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    const originalActivityStore = activityStoreModule.createBaselineActivityStore
    const resultCrash = vi
      .spyOn(activityStoreModule, "createBaselineActivityStore")
      .mockImplementation((input) => {
        const delegate = originalActivityStore(input)
        return Object.freeze({
          ...delegate,
          writeReconciliationResult: async (value) => {
            await delegate.writeReconciliationResult(value)
            throw new Error("synthetic cached pre-intent result crash")
          },
        })
      })
    const reconcile = (attestationPath = "cached-preintent-attestation.json") =>
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath,
        testHooks: hooks,
      })
    await expect(reconcile()).rejects.toThrow("synthetic cached pre-intent result crash")
    resultCrash.mockRestore()
    const reconciliationRoot = join(
      fixture.root,
      `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations/00000000`,
    )
    const attestationPath = join(reconciliationRoot, "0000-attestation.json")
    const resultPath = join(reconciliationRoot, "0000-result.json")
    const attestationBefore = await readFile(attestationPath)
    const resultBefore = await readFile(resultPath)

    const nativeStore = await createNativeAttemptStore(fixture.root)
    await nativeStore.reserve({
      attempt_id: attemptId,
      request_digest: `sha256:${"1".repeat(64)}`,
      executable_digest: fixture.plan.verifier.executable.content_digest,
      executable_source: "verified_host_system_path",
      profile_identity_digest: fixture.plan.verifier.profile_identity_digest,
      snapshot_digest: fixture.preparation.harness.reference.source_digest,
    })
    const staleReplay = await reconcile()
    expect(staleReplay).toMatchObject({
      schema: "goppi.baseline_activity_inspection.v1",
      state: "activity_unknown",
      suite_id: suiteId,
      attempt_counts: { expected: 2, reserved: 1, absent: 1 },
    })
    expect(staleReplay.reconciliation_target_digest).not.toBe(
      inspection.reconciliation_target_digest,
    )
    expect(await readFile(attestationPath)).toEqual(attestationBefore)
    expect(await readFile(resultPath)).toEqual(resultBefore)
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })

    if (staleReplay.schema !== "goppi.baseline_activity_inspection.v1") {
      throw new Error("Expected activity inspection before fresh attestation")
    }

    await writePrivateJson(fixture.root, "cached-preintent-fresh-attestation.json", {
      ...(staleReplay.pending_attestation_template as Record<string, unknown>),
      attestation_id: "cached-preintent-fresh-attestation",
      operator_id: "independent-operator-2",
      attested_at: "2026-10-12T01:01:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    await expect(reconcile("cached-preintent-fresh-attestation.json")).rejects.toMatchObject({
      code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
    })
    expect(await readdir(reconciliationRoot)).toEqual([
      "0000-attestation.json",
      "0000-result.json",
      "0001-attestation.json",
    ])
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses cached operator-summary closure drift through reconcile and normal check replay", async () => {
    const fixture = await preparedFixture("cached-summary-drift")
    const specPath = "cached-summary-drift.json"
    const suiteId = "cached-summary-drift-suite"
    await writeControlSpec(fixture, specPath, suiteId)
    let intent: { controls: readonly { attempt_id: string; request_digest: string }[] } | undefined
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: fixture.alias,
        specPath,
        createExecutor: () => {
          throw new Error("cached summary setup must stop after intent")
        },
        testHooks: {
          activity: { pid: 818_212, hostname: "foreign.test", instanceId: INSTANCE_ONE },
          afterIntent: (value) => {
            intent = value
            throw new Error("synthetic cached summary intent crash")
          },
        },
      }),
    ).rejects.toThrow("synthetic cached summary intent crash")
    if (intent === undefined) throw new Error("missing cached summary intent")
    const firstAttempt = intent.controls[0]
    if (firstAttempt === undefined) throw new Error("missing cached summary attempt")
    const hooks = { hostname: "local.test", isProcessAlive: () => false }
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias: fixture.alias,
      suiteId,
      testHooks: hooks,
    })
    await writePrivateJson(fixture.root, "cached-summary-attestation.json", {
      ...(inspection.pending_attestation_template as Record<string, unknown>),
      attestation_id: "cached-summary-attestation",
      operator_id: "independent-operator",
      attested_at: "2026-10-12T01:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    const originalControlStore = controlStoreModule.createBaselineVerifierControlStore
    const summaryCrash = vi
      .spyOn(controlStoreModule, "createBaselineVerifierControlStore")
      .mockImplementation((input) => {
        const delegate = originalControlStore(input)
        return Object.freeze({
          ...delegate,
          writeSummary: async (value) => {
            await delegate.writeSummary(value)
            throw new Error("synthetic cached summary publication crash")
          },
        })
      })
    const reconcile = (attestationPath = "cached-summary-attestation.json") =>
      reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias: fixture.alias,
        attestationPath,
        testHooks: hooks,
      })
    await expect(reconcile()).rejects.toThrow("synthetic cached summary publication crash")
    summaryCrash.mockRestore()
    const summaryPath = join(
      fixture.root,
      `.goppi/baseline-discoveries/${fixture.alias}/verifier-controls/${suiteId}/summary.json`,
    )
    const attestationPath = join(
      fixture.root,
      `.goppi/baseline-discoveries/${fixture.alias}/activity-reconciliations/00000000/0000-attestation.json`,
    )
    const summaryBefore = await readFile(summaryPath)
    const attestationBefore = await readFile(attestationPath)

    const nativeStore = await createNativeAttemptStore(fixture.root)
    await nativeStore.reserve({
      attempt_id: firstAttempt.attempt_id,
      request_digest: firstAttempt.request_digest,
      executable_digest: fixture.plan.verifier.executable.content_digest,
      executable_source: "verified_host_system_path",
      profile_identity_digest: fixture.plan.verifier.profile_identity_digest,
      snapshot_digest: fixture.preparation.harness.reference.source_digest,
    })
    const staleReconcile = await reconcile()
    expect(staleReconcile).toMatchObject({
      schema: "goppi.baseline_activity_inspection.v1",
      state: "closure_pending",
      suite_id: suiteId,
      attempt_counts: { expected: 2, reserved: 1, absent: 1 },
    })
    expect(staleReconcile.reconciliation_target_digest).not.toBe(
      inspection.reconciliation_target_digest,
    )
    let executorConstructions = 0
    const staleCheckReplay = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias: fixture.alias,
      specPath,
      createExecutor: () => {
        executorConstructions += 1
        throw new Error("cached summary replay must not construct an executor")
      },
    })
    expect(executorConstructions).toBe(0)
    expect(staleCheckReplay).toMatchObject({
      schema: "goppi.baseline_activity_inspection.v1",
      state: "closure_pending",
      suite_id: suiteId,
      attempt_counts: { expected: 2, reserved: 1, absent: 1 },
    })
    expect(await readFile(summaryPath)).toEqual(summaryBefore)
    expect(await readFile(attestationPath)).toEqual(attestationBefore)
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${fixture.alias}/activity-owners/00000000-released.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })

    if (staleReconcile.schema !== "goppi.baseline_activity_inspection.v1") {
      throw new Error("Expected activity inspection before fresh attestation")
    }

    await writePrivateJson(fixture.root, "cached-summary-fresh-attestation.json", {
      ...(staleReconcile.pending_attestation_template as Record<string, unknown>),
      attestation_id: "cached-summary-fresh-attestation",
      operator_id: "independent-operator-2",
      attested_at: "2026-10-12T01:01:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
    })
    const closed = await reconcile("cached-summary-fresh-attestation.json")
    expect(closed).toMatchObject({
      reconciliation_status: "verifier_controls_incomplete_operator_attested",
      controls_match: null,
      summary_digest: expect.any(String),
    })
    expect(await readFile(summaryPath)).toEqual(summaryBefore)
    expect(
      await readdir(
        join(fixture.root, `.goppi/baseline-discoveries/${fixture.alias}/activity-owners`),
      ),
    ).toEqual(["00000000-released.json", "00000000-reserved.json"])
  })
})

async function activityContext() {
  const projectRoot = await mkdtemp(join(tmpdir(), "goppi-baseline-controls-adversarial-"))
  roots.push(projectRoot)
  const key = await loadLocalIntegrityKey(projectRoot, { create: true })
  return {
    projectRoot,
    alias: "run",
    key,
    budget: { remainingBytes: 64 * 1024 * 1024 },
    preparationDigest: PREPARATION,
    inputBindingDigest: INPUT_BINDING,
  }
}

function scan(context: Awaited<ReturnType<typeof activityContext>>) {
  return scanBaselineActivity({
    ...context,
    testHooks: { hostname: "local.test", isProcessAlive: () => true },
  })
}

function acquire(context: Awaited<ReturnType<typeof activityContext>>, instanceId: string) {
  return acquireBaselineActivity({
    ...context,
    operation: "check_verifier",
    suiteId: "review-v1",
    intentDigest: `sha256:${"d".repeat(64)}`,
    attemptIds: ["1".repeat(64), "2".repeat(64)],
    testHooks: { hostname: "local.test", instanceId },
  })
}

async function preparedFixture(alias: string) {
  const fixture = await createNativeAaFixture({ maxCostUsd: 1 })
  roots.push(fixture.root)
  const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan: {
      schema: "goppi.baseline_discovery_plan_authoring.v2",
      plan_id: `${alias}-plan`,
      approved_draft: fixture.authored.draft.content_digest,
      backend: "native",
      runner: {
        profile: "pi_1_8_0",
        executable: fixture.plan.runner.executable,
        profile_identity_digest: identity.base_profile_identity_digest,
        provider: "openai_compatible",
        endpoint: "https://models.example.com/v1",
        model: "example-model-1",
        ordinary_environment_names: [],
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: [] },
        declared_model: exampleDeclaredModel(),
      },
      verifier: fixture.plan.verifier,
      resources: fixture.plan.resources,
      rollout_budget: {
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 0,
        reported_cost_is_not_provider_billing_cap: true,
      },
      retention_profile: "verdict_only",
    },
  })
  const caseId = fixture.approved.partition.explore_case_ids[0]
  if (caseId === undefined) throw new Error("fixture has no explore case")
  const key = await loadLocalIntegrityKey(fixture.root, { create: false })
  return { ...fixture, alias, caseId, preparation, key }
}

async function preparedPreIntentReconciliationFixture(alias: string, suiteId: string) {
  const fixture = await preparedFixture(alias)
  const specPath = `${alias}-controls.json`
  await writeControlSpec(fixture, specPath, suiteId)
  await expect(
    checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias: fixture.alias,
      specPath,
      createExecutor: () => {
        throw new Error("pre-intent race setup must stop before executor construction")
      },
      testHooks: {
        activity: {
          pid: 717_373,
          hostname: "foreign.test",
          instanceId: INSTANCE_TWO,
          afterReservation: () => {
            throw new Error("synthetic pre-intent race reservation crash")
          },
        },
      },
    }),
  ).rejects.toThrow("synthetic pre-intent race reservation crash")
  const ownerHooks = { hostname: "local.test", isProcessAlive: () => false }
  const inspection = await inspectBaselineActivity({
    projectRoot: fixture.root,
    alias: fixture.alias,
    suiteId,
    testHooks: ownerHooks,
  })
  const attestationPath = `${alias}-attestation.json`
  await writePrivateJson(fixture.root, attestationPath, {
    ...(inspection.pending_attestation_template as Record<string, unknown>),
    attestation_id: `${alias}-attestation`,
    operator_id: "independent-operator",
    attested_at: "2026-10-12T01:00:00.000Z",
    decision: "attested_quiescent",
    statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
  })
  return { fixture, ownerHooks, attestationPath, inspection }
}

function pauseNextReconciliationGenerationDirectory() {
  const opened = Promise.withResolvers<void>()
  const resumed = Promise.withResolvers<void>()
  let pauseNext = true
  const createStore = activityStoreModule.createBaselineActivityStore
  vi.spyOn(activityStoreModule, "createBaselineActivityStore").mockImplementation((input) =>
    createStore({
      ...input,
      publicationTestHooks: {
        ...input.publicationTestHooks,
        onReconciliationGenerationDirectoryOpened: async () => {
          if (!pauseNext) return
          pauseNext = false
          opened.resolve()
          await resumed.promise
        },
      },
    }),
  )
  return {
    createStore,
    opened: opened.promise,
    release: () => resumed.resolve(),
  }
}

function sealPreIntentReconciliationResult(
  key: Uint8Array,
  reservation: import("../../src/application/baseline-discovery/baseline-activity-contracts.js").BaselineActivityReservation,
  attestation: import("../../src/application/baseline-discovery/baseline-activity-contracts.js").BaselineActivityAttestation,
  activityStateDigest = attestation.activity_state_digest,
) {
  return sealBaselineActivityReconciliationResult(
    {
      schema: "goppi.baseline_activity_reconciliation_result.v1",
      action: "baseline_reconcile_activity",
      alias: reservation.alias,
      operation: "check_verifier",
      suite_id: attestation.suite_id,
      preparation_digest: reservation.preparation_digest,
      admission_generation: reservation.generation,
      attestation_generation: attestation.attestation_generation,
      admission_reservation_digest: reservation.content_digest,
      attestation_digest: attestation.content_digest,
      activity_state_digest: activityStateDigest,
      reconciliation_target_digest: attestation.reconciliation_target_digest,
      reconciliation_status: "verifier_preintent_operator_attested",
      grant_consumed: false,
      baseline_dispatch_started: false,
      native_state_mutated: false,
      authority_granted: false,
    },
    key,
  )
}

async function writePrivateJson(root: string, relative: string, value: unknown) {
  await writeFile(join(root, relative), JSON.stringify(value), { mode: 0o600 })
  await chmod(join(root, relative), 0o600)
}

async function writeControlSpec(
  fixture: Awaited<ReturnType<typeof preparedFixture>>,
  relative: string,
  suiteId: string,
) {
  await writePrivateJson(fixture.root, relative, {
    schema: "goppi.baseline_verifier_control_suite.v1",
    suite_id: suiteId,
    controls: [
      {
        control_id: "known-correct",
        case_id: fixture.caseId,
        assistant_output: "known correct",
        expected_outcome: { kind: "binary", value: true },
      },
      {
        control_id: "known-wrong",
        case_id: fixture.caseId,
        assistant_output: "known wrong",
        expected_outcome: { kind: "binary", value: false },
      },
    ],
  })
}

function nativeMetadata(request: AnyNativeProcessRequest) {
  return {
    attempt_id: request.attempt_id,
    request_digest: calculateAnyNativeRequestDigest(request),
    executable_digest: request.executable.content_digest,
    executable_source: "verified_host_system_path" as const,
    profile_identity_digest: request.profile_identity_digest,
    snapshot_digest: request.harness_snapshot.source_digest,
  }
}

function completedNativeReceipt(request: AnyNativeProcessRequest) {
  return completedNativeReceiptFromMetadata({
    attemptId: request.attempt_id,
    requestDigest: calculateAnyNativeRequestDigest(request),
    executableDigest: request.executable.content_digest,
    profileDigest: request.profile_identity_digest,
    snapshotDigest: request.harness_snapshot.source_digest,
  })
}

function completedNativeReceiptFromMetadata(input: {
  attemptId: string
  requestDigest: string
  executableDigest: string
  profileDigest: string
  snapshotDigest: string
}) {
  const emptyDigest = `sha256:${"0".repeat(64)}`
  return sealNativeProcessReceipt({
    schema: "goppi.native_process_receipt.v1",
    backend: "native",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: input.attemptId,
    request_digest: input.requestDigest,
    executable_digest: input.executableDigest,
    executable_source: "verified_host_system_path",
    profile_identity_digest: input.profileDigest,
    snapshot_digest: input.snapshotDigest,
    platform: process.platform === "darwin" ? "darwin" : "linux",
    architecture: process.arch,
    process_instance_id: null,
    observed_pid: null,
    observed_pgid: null,
    observed_start_token: null,
    termination_reason: "completed",
    exit_code: 0,
    exit_signal: null,
    output_available: true,
    stdout: { bytes: 0, digest: emptyDigest, truncated: false },
    stderr: { bytes: 0, digest: emptyDigest, truncated: false },
    observed_started_at: "2026-10-12T00:00:00.000Z",
    observed_finished_at: "2026-10-12T00:00:01.000Z",
    duration_ms: 1000,
  })
}

function baselineGrant(fixture: Awaited<ReturnType<typeof preparedFixture>>) {
  return {
    schema: "goppi.baseline_execution_grant.v1" as const,
    authorization_id: `${fixture.alias}-grant`,
    run_alias: fixture.alias,
    input_binding_digest: fixture.preparation.input_binding_digest,
    authorized_by: "adversarial-test-reviewer",
    authorized_at: "2026-10-11T00:00:00.000Z",
    expires_at: "2026-10-12T00:00:00.000Z",
    max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
    max_reported_cost_usd: 0,
    reported_cost_is_not_provider_billing_cap: true as const,
  }
}
