import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { inspectBaselineActivity } from "../../src/application/baseline-discovery/activity-inspection.js"
import { BASELINE_ACTIVITY_STATEMENTS } from "../../src/application/baseline-discovery/baseline-activity-contracts.js"
import { prepareBaselineDiscovery } from "../../src/application/baseline-discovery/service.js"
import { sealBaselineVerifierControlSummary } from "../../src/application/baseline-discovery/verifier-control-contracts.js"
import {
  checkPreparedBaselineVerifierControls,
  reconcileBaselineActivity,
} from "../../src/application/baseline-discovery/verifier-control-service.js"
import { createBaselineVerifierControlStore } from "../../src/application/baseline-discovery/verifier-control-store.js"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { readNativePiBaseIdentityForProfile } from "../../src/application/live-execution/native-pi-identity.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import { capturedOutput } from "../runtime/captured-output.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("prepared baseline verifier controls", () => {
  it("validates core lifecycle before returning a cached verifier summary", async () => {
    const fixture = await createNativeAaFixture()
    roots.push(fixture.root)
    const alias = "cached-summary-lost-preparation"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        schema: "goppi.baseline_discovery_plan_authoring.v1",
        plan_id: "cached-summary-lost-preparation-plan",
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native",
        runner: fixture.plan.runner,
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
    const caseId = preparation.approved.explore_case_ids[0]
    if (caseId === undefined) throw new Error("missing explore case")
    const specPath = ".goppi/authoring/cached-summary-controls.json"
    await writePrivate(
      fixture.root,
      specPath,
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "cached-summary-controls",
        controls: [
          {
            control_id: "known-true",
            case_id: caseId,
            assistant_output: "true-answer",
            expected_outcome: { kind: "binary", value: true },
          },
          {
            control_id: "known-false",
            case_id: caseId,
            assistant_output: "false-answer",
            expected_outcome: { kind: "binary", value: false },
          },
        ],
      }),
    )
    const first = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias,
      specPath,
      createExecutor: () => ({
        execute: async (request: AnyNativeProcessRequest) => {
          const input = JSON.parse(request.stdin.content)
          const value = input.task.assistant_output === "true-answer"
          return observed(
            request,
            JSON.stringify({
              schema: "goppi.verifier_response.v2",
              case_id: input.expected.case_id,
              run_id: input.expected.run_id,
              variant_id: input.expected.variant_id,
              config_hash: input.expected.config_hash,
              trace_digest: input.expected.trace_digest,
              verifier: input.expected.verifier,
              verifier_runtime_digest: input.expected.verifier_runtime_digest,
              outcome: { kind: "binary", value },
            }),
          )
        },
        recover: async () => ({
          kind: "unavailable" as const,
          code: "ATTEMPT_CONFLICT" as const,
          retryable: false,
        }),
      }),
    })
    expect(first).toMatchObject({ execution_status: "completed", controls_match: true })
    const directory = join(fixture.root, `.goppi/baseline-discoveries/${alias}`)
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    const historyStore = createBaselineVerifierControlStore({
      projectRoot: fixture.root,
      alias,
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
    })
    await expect(historyStore.readHistory()).resolves.toEqual([
      {
        preparation_digest: preparation.content_digest,
        input_binding_digest: preparation.input_binding_digest,
      },
    ])
    const summaryPath = join(directory, "verifier-controls/cached-summary-controls/summary.json")
    const intentPath = join(directory, "verifier-controls/cached-summary-controls/intent.json")
    const summaryBefore = await readFile(summaryPath)
    const intentBefore = await readFile(intentPath)
    const alteredSummaryPayload = JSON.parse(summaryBefore.toString("utf8")) as Record<
      string,
      unknown
    >
    delete alteredSummaryPayload["content_digest"]
    delete alteredSummaryPayload["authentication_tag"]
    alteredSummaryPayload["intent_digest"] = `sha256:${"f".repeat(64)}`
    const alteredSummary = sealBaselineVerifierControlSummary(alteredSummaryPayload, key)
    await rm(summaryPath)
    await historyStore.writeSummary(alteredSummary)
    await expect(historyStore.readHistory()).rejects.toThrow(
      "BASELINE_VERIFIER_CONTROL_HISTORY_INVALID",
    )
    await rm(summaryPath)
    await writeFile(summaryPath, summaryBefore, { mode: 0o600 })
    await rm(join(directory, "preparation.json"))
    const createExecutor = vi.fn(() => {
      throw new Error("invalid lifecycle must reject before executor construction")
    })

    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias,
        specPath,
        createExecutor,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })

    expect(createExecutor).not.toHaveBeenCalled()
    expect(await readFile(summaryPath)).toEqual(summaryBefore)
    await expect(stat(join(directory, "preparation.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    await rm(intentPath)
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias,
        specPath,
        createExecutor,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    await writeFile(intentPath, intentBefore, { mode: 0o600 })
    await rm(summaryPath)
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias,
        specPath,
        createExecutor,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    expect(createExecutor).not.toHaveBeenCalled()
  })

  it("fails a control whose verifier stdout is not UTF-8 as a verifier process failure", async () => {
    const fixture = await createNativeAaFixture()
    roots.push(fixture.root)
    const alias = "control-not-utf8"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        schema: "goppi.baseline_discovery_plan_authoring.v1",
        plan_id: "control-not-utf8-plan",
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native",
        runner: fixture.plan.runner,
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
    const caseId = preparation.approved.explore_case_ids[0]
    if (caseId === undefined) throw new Error("missing explore case")
    const specPath = ".goppi/authoring/not-utf8-controls.json"
    await writePrivate(
      fixture.root,
      specPath,
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "not-utf8-controls",
        controls: [
          {
            control_id: "known-true",
            case_id: caseId,
            assistant_output: "true-answer",
            expected_outcome: { kind: "binary", value: true },
          },
          {
            control_id: "known-false",
            case_id: caseId,
            assistant_output: "false-answer",
            expected_outcome: { kind: "binary", value: false },
          },
        ],
      }),
    )
    const result = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias,
      specPath,
      createExecutor: () => ({
        execute: async (request: AnyNativeProcessRequest) => {
          const input = JSON.parse(request.stdin.content)
          // A response that would parse if its 0xFF byte were replaced with U+FFFD.
          const [head = "", tail = ""] = JSON.stringify({
            schema: "goppi.verifier_response.v2",
            case_id: input.expected.case_id,
            run_id: input.expected.run_id,
            variant_id: input.expected.variant_id,
            config_hash: input.expected.config_hash,
            trace_digest: input.expected.trace_digest,
            verifier: input.expected.verifier,
            verifier_runtime_digest: input.expected.verifier_runtime_digest,
            outcome: { kind: "unknown", reason: "@@" },
          }).split("@@")
          const raw = Buffer.concat([Buffer.from(head), Buffer.of(0xff), Buffer.from(tail)])
          // The native text view is lossy; the captured output is the bytes the verifier wrote.
          return { ...observed(request, raw.toString("utf8")), output: capturedOutput(raw) }
        },
        recover: async () => ({
          kind: "unavailable" as const,
          code: "ATTEMPT_CONFLICT" as const,
          retryable: false,
        }),
      }),
    })
    if (result.schema !== "goppi.baseline_verifier_control_result.v1")
      throw new Error("expected control result")
    // The first control's process failed, so the suite starts no other.
    expect(result.controls).toEqual([
      expect.objectContaining({
        control_id: "known-true",
        observed_category: "operational_failure",
        matched: null,
        operational_code: "verifier_process_failure",
      }),
      expect.objectContaining({
        control_id: "known-false",
        observed_category: "not_started_after_operational_failure",
        operational_code: "not_started",
      }),
    ])
  })

  it("rechecks native policy before a fresh suite and every verifier dispatch", async () => {
    const fixture = await createNativeAaFixture()
    roots.push(fixture.root)
    const alias = "policy-controlled-verifier"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        schema: "goppi.baseline_discovery_plan_authoring.v1",
        plan_id: "policy-controlled-plan",
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native",
        runner: fixture.plan.runner,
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
    const caseId = preparation.approved.explore_case_ids[0]
    if (caseId === undefined) throw new Error("missing explore case")
    const specPath = ".goppi/authoring/policy-controls.json"
    await writePrivate(
      fixture.root,
      specPath,
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "policy-controls",
        controls: [
          {
            control_id: "known-true",
            case_id: caseId,
            assistant_output: "true-answer",
            expected_outcome: { kind: "binary", value: true },
          },
          {
            control_id: "known-false",
            case_id: caseId,
            assistant_output: "false-answer",
            expected_outcome: { kind: "binary", value: false },
          },
        ],
      }),
    )
    let executions = 0
    const createExecutor: typeof createLocalNativeExecutor = (input) => {
      const delegate = createLocalNativeExecutor(input)
      return {
        ...delegate,
        execute: async (...args) => {
          executions += 1
          return delegate.execute(...args)
        },
      }
    }

    await setContainerRequired(fixture.root, true)
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias,
        specPath,
        createExecutor,
      }),
    ).rejects.toMatchObject({
      name: "NativeAutomationPolicyError",
      code: "NATIVE_POLICY_REQUIRES_CONTAINER",
    })
    expect(executions).toBe(0)
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${alias}/verifier-controls/policy-controls/intent.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })

    await setContainerRequired(fixture.root, false)
    const dispatches: number[] = []
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias,
        specPath,
        createExecutor,
        testHooks: {
          beforeVerifierDispatch: async (ordinal) => {
            dispatches.push(ordinal)
            if (dispatches.length === 2) await setContainerRequired(fixture.root, true)
          },
        },
      }),
    ).rejects.toMatchObject({
      name: "NativeAutomationPolicyError",
      code: "NATIVE_POLICY_REQUIRES_CONTAINER",
    })
    expect(dispatches).toEqual([0, 1])
    expect(executions).toBe(1)
    const inspection = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias,
      suiteId: "policy-controls",
    })
    expect(inspection).toMatchObject({
      state: "activity_unknown",
      operation: "check_verifier",
      suite_id: "policy-controls",
      attempt_counts: { expected: 2, cleanup_complete: 1, absent: 1 },
    })
    const replayExecutor = vi.fn(() => {
      throw new Error("an existing activity must not start a fresh verifier attempt")
    })
    expect(
      await checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias,
        specPath,
        createExecutor: replayExecutor,
      }),
    ).toEqual(inspection)
    expect(replayExecutor).not.toHaveBeenCalled()
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${alias}/verifier-controls/policy-controls/summary.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("compares complete unknown and indeterminate outcomes while keeping their reasons private", async () => {
    const fixture = await createNativeAaFixture()
    roots.push(fixture.root)
    const alias = "full-outcome-controls"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        schema: "goppi.baseline_discovery_plan_authoring.v1",
        plan_id: "full-outcome-plan",
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native",
        runner: fixture.plan.runner,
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
    const caseId = preparation.approved.explore_case_ids[0]
    if (caseId === undefined) throw new Error("missing explore case")
    const examples = [
      {
        id: "true",
        expected: { kind: "binary", value: true },
        observed: { value: true, kind: "binary" },
        match: true,
      },
      {
        id: "false",
        expected: { kind: "binary", value: false },
        observed: { value: false, kind: "binary" },
        match: true,
      },
      ...(["unknown", "indeterminate"] as const).flatMap((kind) => [
        {
          id: `${kind}-same`,
          expected: { kind, reason: `PRIVATE_${kind}_SAME` },
          observed: { reason: `PRIVATE_${kind}_SAME`, kind },
          match: true,
        },
        {
          id: `${kind}-different`,
          expected: { kind, reason: `PRIVATE_${kind}_EXPECTED` },
          observed: { reason: `PRIVATE_${kind}_OBSERVED`, kind },
          match: false,
        },
      ]),
    ]
    const specPath = ".goppi/authoring/full-outcomes.json"
    await writePrivate(
      fixture.root,
      specPath,
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "full-outcomes",
        controls: examples.map((example) => ({
          control_id: example.id,
          case_id: caseId,
          assistant_output: example.id,
          expected_outcome: example.expected,
        })),
      }),
    )
    const result = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias,
      specPath,
      createExecutor: () => ({
        execute: async (request: AnyNativeProcessRequest) => {
          const input = JSON.parse(request.stdin.content)
          const example = examples.find((value) => value.id === input.task.assistant_output)
          if (example === undefined) throw new Error("unexpected control")
          return observed(
            request,
            JSON.stringify({
              schema: "goppi.verifier_response.v2",
              case_id: input.expected.case_id,
              run_id: input.expected.run_id,
              variant_id: input.expected.variant_id,
              config_hash: input.expected.config_hash,
              trace_digest: input.expected.trace_digest,
              verifier: input.expected.verifier,
              verifier_runtime_digest: input.expected.verifier_runtime_digest,
              outcome: example.observed,
            }),
          )
        },
        recover: async () => ({
          kind: "unavailable" as const,
          code: "ATTEMPT_CONFLICT" as const,
          retryable: false,
        }),
      }),
    })
    expect(result).toMatchObject({
      execution_status: "completed",
      controls_match: false,
      counts: { planned: 6, observed: 6, matched: 4, unstarted: 0 },
    })
    if (result.schema !== "goppi.baseline_verifier_control_result.v1")
      throw new Error("expected control result")
    for (const example of examples) {
      const category =
        "value" in example.expected
          ? example.expected.value
            ? "binary_true"
            : "binary_false"
          : example.expected.kind
      expect(result.controls.find((row) => row.control_id === example.id)).toMatchObject({
        matched: example.match,
        operational_code: null,
        expected_category: category,
        observed_category: category,
      })
    }
    const envelope = sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "baseline",
      status: "refused",
      code: "COMMAND_COMPLETED",
      exit_code: 3,
      data: result,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
    const json = JSON.stringify(envelope)
    const human = renderApplicationCommand(envelope)
    for (const example of examples) {
      for (const outcome of [example.expected, example.observed]) {
        if ("reason" in outcome) {
          expect(json).not.toContain(outcome.reason)
          expect(human).not.toContain(outcome.reason)
        }
      }
    }
    expect(JSON.stringify(envelope)).toBe(json)
    expect(human).toContain("unknown-different: expected unknown; observed unknown; mismatch")
    expect(human).toContain(
      "indeterminate-different: expected indeterminate; observed indeterminate; mismatch",
    )
  })

  it("runs true and false controls through v2 and replays without another subprocess", async () => {
    const fixture = await createNativeAaFixture()
    roots.push(fixture.root)
    await enrollProjectDataIdentity(fixture.root)
    const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
    const alias = "control-baseline"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        schema: "goppi.baseline_discovery_plan_authoring.v2",
        plan_id: "control-plan",
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native",
        runner: {
          profile: "pi_1_8_0",
          executable: fixture.plan.runner.executable,
          profile_identity_digest: identity.base_profile_identity_digest,
          provider: "example-provider",
          model: "example-model-1",
          ordinary_environment_names: [],
          credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
          pi_resources: { extension_entrypoints: [] },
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
    expect(preparation.schema).toBe("goppi.baseline_discovery_preparation.v2")
    const caseId = preparation.approved.explore_case_ids[0]
    if (caseId === undefined) throw new Error("missing explore case")
    const specPath = ".goppi/authoring/control-suite.json"
    await writePrivate(
      fixture.root,
      specPath,
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "controls-one",
        controls: [
          {
            control_id: "known-true",
            case_id: caseId,
            assistant_output: "true-answer",
            expected_outcome: { kind: "binary", value: true },
          },
          {
            control_id: "known-false",
            case_id: caseId,
            assistant_output: "false-answer",
            expected_outcome: { kind: "binary", value: false },
          },
        ],
      }),
    )
    const requests: AnyNativeProcessRequest[] = []
    const createExecutor = vi.fn(() => ({
      execute: async (request: AnyNativeProcessRequest) => {
        requests.push(request)
        const input = JSON.parse(request.stdin.content)
        const value = input.task.assistant_output === "true-answer"
        const stdout = JSON.stringify({
          schema: "goppi.verifier_response.v2",
          case_id: input.expected.case_id,
          run_id: input.expected.run_id,
          variant_id: input.expected.variant_id,
          config_hash: input.expected.config_hash,
          trace_digest: input.expected.trace_digest,
          verifier: input.expected.verifier,
          verifier_runtime_digest: input.expected.verifier_runtime_digest,
          outcome: { kind: "binary", value },
        })
        return observed(request, stdout)
      },
      recover: async () => ({
        kind: "unavailable" as const,
        code: "ATTEMPT_CONFLICT" as const,
        retryable: false,
      }),
    }))
    const first = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias,
      specPath,
      createExecutor,
    })
    expect(first).toMatchObject({
      schema: "goppi.baseline_verifier_control_result.v1",
      execution_status: "completed",
      controls_match: true,
      counts: { planned: 2, observed: 2, matched: 2, unstarted: 0 },
      goppi_runner_started: false,
      goppi_credential_resolver_called: false,
      goppi_model_credentials_injected: false,
    })
    expect(requests).toHaveLength(2)
    expect(requests.every((request) => request.schema === "goppi.native_process_request.v2")).toBe(
      true,
    )
    expect(requests.every((request) => request.private_environment_names.length === 0)).toBe(true)
    await setContainerRequired(fixture.root, true)
    const replay = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias,
      specPath,
      createExecutor: vi.fn(() => {
        throw new Error("replay must not create an executor")
      }),
    })
    expect(replay).toEqual(first)
    expect(createExecutor).toHaveBeenCalledTimes(1)
    await setContainerRequired(fixture.root, false)

    const cancelledPath = ".goppi/authoring/cancelled-controls.json"
    await writePrivate(
      fixture.root,
      cancelledPath,
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "cancelled-suite",
        controls: [
          {
            control_id: "known-true",
            case_id: caseId,
            assistant_output: "true-answer",
            expected_outcome: { kind: "binary", value: true },
          },
          {
            control_id: "known-false",
            case_id: caseId,
            assistant_output: "false-answer",
            expected_outcome: { kind: "binary", value: false },
          },
        ],
      }),
    )
    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias,
        specPath: cancelledPath,
        signal: alreadyAborted.signal,
        createExecutor: () => {
          throw new Error("cancelled call must not create executor")
        },
      }),
    ).rejects.toBeDefined()
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${alias}/verifier-controls/cancelled-suite`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
    const afterReservationAbort = new AbortController()
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias,
        specPath: cancelledPath,
        signal: afterReservationAbort.signal,
        createExecutor: () => {
          throw new Error("cancelled call must not create executor")
        },
        testHooks: { activity: { afterReservation: () => afterReservationAbort.abort() } },
      }),
    ).rejects.toBeDefined()
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${alias}/verifier-controls/cancelled-suite`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })

    const preintentPath = ".goppi/authoring/preintent-controls.json"
    await writePrivate(
      fixture.root,
      preintentPath,
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "preintent-suite",
        controls: [
          {
            control_id: "known-true",
            case_id: caseId,
            assistant_output: "true-answer",
            expected_outcome: { kind: "binary", value: true },
          },
          {
            control_id: "known-false",
            case_id: caseId,
            assistant_output: "false-answer",
            expected_outcome: { kind: "binary", value: false },
          },
        ],
      }),
    )
    await expect(
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias,
        specPath: preintentPath,
        createExecutor,
        testHooks: {
          activity: {
            pid: 424_242,
            hostname: "foreign.test",
            instanceId: "33333333-3333-4333-8333-333333333333",
            afterReservation: () => {
              throw new Error("synthetic preintent crash")
            },
          },
        },
      }),
    ).rejects.toThrow("synthetic preintent crash")
    const preintent = await inspectBaselineActivity({
      projectRoot: fixture.root,
      alias,
      suiteId: "preintent-suite",
      testHooks: { hostname: "local.test", isProcessAlive: () => false },
    })
    expect(preintent).toMatchObject({
      state: "activity_unknown",
      owner_status: "foreign_or_unknown",
      attempt_counts: { expected: 2, absent: 2 },
    })
    const attestationPath = ".goppi/authoring/preintent-attestation.json"
    await writePrivate(
      fixture.root,
      attestationPath,
      JSON.stringify({
        ...(preintent.pending_attestation_template as Record<string, unknown>),
        attestation_id: "preintent-attestation",
        operator_id: "independent-operator",
        attested_at: "2026-10-12T01:00:00.000Z",
        decision: "attested_quiescent",
        statement: BASELINE_ACTIVITY_STATEMENTS.check_verifier,
      }),
    )
    const reconciled = await reconcileBaselineActivity({
      projectRoot: fixture.root,
      alias,
      attestationPath,
      testHooks: { hostname: "local.test", isProcessAlive: () => false },
    })
    expect(reconciled).toMatchObject({
      reconciliation_status: "verifier_preintent_operator_attested",
      operation: "check_verifier",
      suite_id: "preintent-suite",
    })
    expect(reconciled).not.toHaveProperty("controls_match")
    expect(
      await reconcileBaselineActivity({
        projectRoot: fixture.root,
        alias,
        attestationPath,
        testHooks: { hostname: "local.test", isProcessAlive: () => false },
      }),
    ).toEqual(reconciled)

    const pendingPath = ".goppi/authoring/pending-controls.json"
    await writePrivate(
      fixture.root,
      pendingPath,
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "Uppercase-Suite",
        controls: [
          {
            control_id: "known-true",
            case_id: caseId,
            assistant_output: "true-answer",
            expected_outcome: { kind: "binary", value: true },
          },
          {
            control_id: "known-false",
            case_id: caseId,
            assistant_output: "false-answer",
            expected_outcome: { kind: "binary", value: false },
          },
        ],
      }),
    )
    const pending = await checkPreparedBaselineVerifierControls({
      projectRoot: fixture.root,
      alias,
      specPath: pendingPath,
      createExecutor: () => ({
        execute: async (request) => ({ ...observed(request, ""), cleanup: "pending" as const }),
        recover: async () => ({
          kind: "unavailable" as const,
          code: "ATTEMPT_IN_PROGRESS" as const,
          retryable: true,
        }),
      }),
    })
    expect(pending).toMatchObject({
      schema: "goppi.baseline_activity_inspection.v1",
      state: "activity_unknown",
      suite_id: "Uppercase-Suite",
    })
    await expect(
      stat(
        join(
          fixture.root,
          `.goppi/baseline-discoveries/${alias}/verifier-controls/Uppercase-Suite/summary.json`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  }, 30_000)
})

async function writePrivate(root: string, path: string, content: string) {
  const target = join(root, path)
  const directory = join(target, "..")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  await writeFile(target, `${content}\n`, { mode: 0o600 })
  await chmod(target, 0o600)
}

async function setContainerRequired(root: string, required: boolean) {
  const path = join(root, ".goppi/policy.json")
  const policy = JSON.parse(await readFile(path, "utf8"))
  await writeFile(
    path,
    `${JSON.stringify({
      ...policy,
      sandbox: { ...policy.sandbox, container_required_for_automation: required },
    })}\n`,
    { mode: 0o600 },
  )
}

function observed(request: AnyNativeProcessRequest, stdout: string) {
  const now = "2026-10-12T00:00:00.000Z"
  const receipt = sealNativeProcessReceipt({
    schema: "goppi.native_process_receipt.v1",
    backend: "native",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: request.attempt_id,
    request_digest: calculateAnyNativeRequestDigest(request),
    executable_digest: request.executable.content_digest,
    executable_source: "verified_host_system_path",
    profile_identity_digest: request.profile_identity_digest,
    snapshot_digest: request.harness_snapshot.source_digest,
    platform: process.platform === "darwin" ? "darwin" : "linux",
    architecture: process.arch,
    process_instance_id: "11111111-1111-4111-8111-111111111111",
    observed_pid: 123,
    observed_pgid: 123,
    observed_start_token: null,
    termination_reason: "completed",
    exit_code: 0,
    exit_signal: null,
    output_available: true,
    stdout: { bytes: Buffer.byteLength(stdout), digest: digest(stdout), truncated: false },
    stderr: { bytes: 0, digest: digest(""), truncated: false },
    observed_started_at: now,
    observed_finished_at: now,
    duration_ms: 1,
  })
  return {
    kind: "observed" as const,
    process: { kind: "completed" as const, exitCode: 0, stdout, stderr: "" },
    output: capturedOutput(stdout),
    receipt,
    cleanup: "complete" as const,
  }
}

function digest(value: string) {
  return `sha256:${Buffer.from(value).toString("hex").padEnd(64, "0").slice(0, 64)}`
}
