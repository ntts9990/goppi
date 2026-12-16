import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  createBaselineDiscoveryPlan,
  sealBaselinePreparation,
} from "../../src/application/baseline-discovery/contracts.js"
import {
  executeBaselineDiscovery,
  inspectBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../src/application/baseline-discovery/service.js"
import { createBaselineDiscoveryStore } from "../../src/application/baseline-discovery/store.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { readNativePiBaseIdentityForProfile } from "../../src/application/live-execution/native-pi-identity.js"
import {
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "../../src/application/live-execution/pi-profile-descriptor.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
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
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("baseline Pi runtime migration", () => {
  it("refuses new legacy preparation before creating project state or dispatching", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-legacy-baseline-"))
    roots.push(root)
    const createExecutor = vi.fn()
    const digest = `sha256:${createHash("sha256")
      .update(await readFile(process.execPath))
      .digest("hex")}`

    await expect(
      prepareBaselineDiscovery({
        projectRoot: root,
        alias: "legacy-new",
        plan: {
          schema: "goppi.baseline_discovery_plan_authoring.v2",
          plan_id: "legacy-new-plan",
          approved_draft: `sha256:${"a".repeat(64)}`,
          backend: "native",
          runner: {
            profile: "pi_0_84_4",
            executable: { path: process.execPath, content_digest: digest },
            profile_identity_digest: `sha256:${"b".repeat(64)}`,
            model: "example-model-1",
            ordinary_environment_names: [],
            credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
            pi_resources: { extension_entrypoints: [] },
          },
          verifier: {
            executable: { path: process.execPath, content_digest: digest },
            profile_identity_digest: `sha256:${"c".repeat(64)}`,
            argv: [],
            protocol: "json_stdio_v2",
          },
          resources: {
            workload_timeout_ms: 1_000,
            termination_grace_ms: 100,
            stdout_bytes: 65_536,
            stderr_bytes: 65_536,
          },
          rollout_budget: {
            max_fresh_runner_attempts: 1,
            max_reported_cost_usd: 1,
            reported_cost_is_not_provider_billing_cap: true,
          },
          retention_profile: "audit_private",
        },
        createExecutor,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_PI_RUNTIME_UNAVAILABLE" })

    expect(createExecutor).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])
  })

  it.each([PI_0_84_4_PROFILE_DESCRIPTOR, PI_1_3_0_PROFILE_DESCRIPTOR])(
    "reads historical $version preparation and refuses execution without new side effects",
    async (historical) => {
      const fixture = await createNativeAaFixture()
      roots.push(fixture.root)
      await enrollProjectDataIdentity(fixture.root)
      const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
      const alias = "selected-pi"
      const selectedAuthoring = {
        schema: "goppi.baseline_discovery_plan_authoring.v2" as const,
        plan_id: `${alias}-plan`,
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native" as const,
        runner: {
          profile: "pi_1_8_0" as const,
          executable: fixture.plan.runner.executable,
          profile_identity_digest: identity.base_profile_identity_digest,
          provider: "example-provider" as const,
          model: "example-model-1" as const,
          ordinary_environment_names: [],
          credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] as const,
          pi_resources: { extension_entrypoints: [] },
        },
        verifier: fixture.plan.verifier,
        resources: fixture.plan.resources,
        rollout_budget: {
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 1,
          reported_cost_is_not_provider_billing_cap: true as const,
        },
        retention_profile: "audit_private" as const,
      }
      const createExecutor = vi.fn()
      const selected = await prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        plan: selectedAuthoring,
        createExecutor,
      })
      expect(selected).toMatchObject({
        schema: "goppi.baseline_discovery_preparation.v2",
        runner_material: { profile: "pi_1_8_0" },
        model_contacted: false,
      })
      if (
        selected.schema !== "goppi.baseline_discovery_preparation.v2" ||
        selected.runner_material.profile !== "pi_1_8_0"
      )
        throw new Error("expected selected Pi preparation")
      expect(Object.values(selected.runner_material.profiles)).not.toHaveLength(0)
      expect(
        Object.values(selected.runner_material.profiles).every(
          (profile) => profile.profile === "native_pi_1_8_0" && profile.version === "1.8.0",
        ),
      ).toBe(true)
      expect(createExecutor).not.toHaveBeenCalled()

      const key = await loadLocalIntegrityKey(fixture.root, { create: false })
      const legacyAlias = "stored-legacy"
      const legacyPlan = createBaselineDiscoveryPlan({
        authoring: {
          ...selectedAuthoring,
          plan_id: `${legacyAlias}-plan`,
          runner: { ...selectedAuthoring.runner, profile: historical.runnerProfile },
        },
        approvedDraftDigest: fixture.authored.draft.content_digest,
        integrityKey: key,
      })
      if (legacyPlan.schema !== "goppi.baseline_discovery_plan.v2")
        throw new Error("expected legacy v2 plan")
      const legacyProfiles = Object.fromEntries(
        Object.entries(selected.runner_material.profiles).map(([caseId, profile]) => [
          caseId,
          { ...profile, profile: historical.nativeProfile, version: historical.version },
        ]),
      )
      const {
        content_digest: _selectedDigest,
        authentication_tag: _selectedTag,
        ...selectedPreparationPayload
      } = selected
      const legacyPreparation = sealBaselinePreparation(
        {
          ...selectedPreparationPayload,
          schema: "goppi.baseline_discovery_preparation.v2",
          alias: legacyAlias,
          plan_digest: legacyPlan.content_digest,
          runner_material: { profile: historical.runnerProfile, profiles: legacyProfiles },
        },
        key,
      )
      const store = createBaselineDiscoveryStore({
        projectRoot: fixture.root,
        alias: legacyAlias,
        key,
        budget: { remainingBytes: 64 * 1_024 * 1_024 },
      })
      await store.writePlan(legacyPlan)
      await store.writePreparation(legacyPreparation)
      await expect(
        inspectBaselineDiscovery({ projectRoot: fixture.root, alias: legacyAlias }),
      ).resolves.toMatchObject({ state: "prepared", resume_possible: false })
      const before = await filesBelow(fixture.root)
      const resolvePrivateEnvironment = vi.fn(async () => ({
        EXAMPLE_PROVIDER_API_KEY: "must-not-load",
      }))
      const execute = vi.fn()

      await expect(
        executeBaselineDiscovery({
          projectRoot: fixture.root,
          alias: legacyAlias,
          authorization: {},
          resolvePrivateEnvironment,
          createExecutor: execute,
        }),
      ).rejects.toMatchObject({ code: "LEGACY_PI_RUNTIME_UNAVAILABLE" })

      expect(resolvePrivateEnvironment).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(await filesBelow(fixture.root)).toEqual(before)
    },
    30_000,
  )

  it("executes a prepared Pi 1.5 baseline through the selected runner profile", async () => {
    const fixture = await createNativeAaFixture()
    roots.push(fixture.root)
    await enrollProjectDataIdentity(fixture.root)
    const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
    const alias = "selected-execution"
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
        },
        verifier: fixture.plan.verifier,
        resources: fixture.plan.resources,
        rollout_budget: {
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        retention_profile: "audit_private",
      },
    })
    const credentials = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "local-test-canary" }))
    const requests: AnyNativeProcessRequest[] = []
    const result = await executeBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      authorization: {
        schema: "goppi.baseline_execution_grant.v1",
        authorization_id: `${alias}-grant`,
        run_alias: alias,
        input_binding_digest: preparation.input_binding_digest,
        authorized_by: "baseline-pi13-test",
        authorized_at: "2026-10-11T00:00:00.000Z",
        expires_at: "2026-10-12T00:00:00.000Z",
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 1,
        reported_cost_is_not_provider_billing_cap: true,
      },
      now: new Date("2026-10-11T01:00:00.000Z"),
      resolvePrivateEnvironment: credentials,
      createExecutor: (options) => {
        const delegate = createLocalNativeExecutor(options)
        return {
          ...delegate,
          execute: async (request, executionOptions) => {
            requests.push(request)
            if (request.operation !== "runner") return delegate.execute(request, executionOptions)
            const instruction = JSON.parse(request.stdin.content) as { answer: string }
            const stdout = selectedPiStdout(instruction.answer)
            executionOptions?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
            return completedObservation(request, stdout)
          },
        }
      },
    })

    expect(result, JSON.stringify(result)).toMatchObject({
      schema: "goppi.baseline_discovery_result.v2",
      runner_profile: "pi_1_8_0",
      support_scope: "existing_pi",
      status: "complete",
      missing: 0,
    })
    expect(credentials).toHaveBeenCalledTimes(1)
    expect(requests.filter((request) => request.operation === "runner")).toHaveLength(
      fixture.approved.partition.explore_case_ids.length,
    )
    const exportParent = await mkdtemp(join(tmpdir(), "goppi-pi13-baseline-export-"))
    roots.push(exportParent)
    const outputRoot = join(exportParent, "exchange")
    expect(
      await executeApplicationCommand({
        schema: "goppi.command_request.v1",
        command: "run",
        args: ["export-baseline", "--run", alias, "--output", outputRoot],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: fixture.root,
          env: {},
          node_version: process.version,
          platform: process.platform,
        },
      }),
    ).toMatchObject({
      status: "success",
      data: { manifest: { schema: "goppi.baseline_case_exchange.manifest.v2" } },
    })
    expect(credentials).toHaveBeenCalledTimes(1)
    expect(requests.filter((request) => request.operation === "runner")).toHaveLength(
      fixture.approved.partition.explore_case_ids.length,
    )
    expect(JSON.parse(await readFile(join(outputRoot, "export.json"), "utf8"))).toMatchObject({
      source: {
        result_schema: "goppi.baseline_discovery_result.v2",
        runner: { profile: "pi_1_8_0", support_scope: "existing_pi" },
      },
    })
  }, 30_000)
})

async function filesBelow(root: string): Promise<readonly string[]> {
  return (await readdir(root, { recursive: true })).sort()
}

function completedObservation(request: AnyNativeProcessRequest, stdout: string) {
  const digest = (value: string) =>
    `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
  return {
    kind: "observed" as const,
    process: { kind: "completed" as const, exitCode: 0, stdout, stderr: "" },
    output: capturedOutput(stdout),
    cleanup: "complete" as const,
    receipt: sealNativeProcessReceipt({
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
      process_instance_id: null,
      observed_pid: null,
      observed_pgid: null,
      observed_start_token: null,
      termination_reason: "completed",
      exit_code: 0,
      exit_signal: null,
      output_available: true,
      stdout: { bytes: Buffer.byteLength(stdout), digest: digest(stdout), truncated: false },
      stderr: { bytes: 0, digest: digest(""), truncated: false },
      observed_started_at: "2026-10-11T01:00:00.000Z",
      observed_finished_at: "2026-10-11T01:00:01.000Z",
      duration_ms: 1_000,
    }),
  }
}

function selectedPiStdout(answer: string): string {
  const system = {
    role: "system",
    content: "",
    sections: { fixture: null },
    toolsAdded: [],
    timestamp: 1,
  }
  const user = { role: "user", content: "fixture", timestamp: 2 }
  const assistant = {
    role: "assistant",
    content: [{ type: "text", text: answer }],
    api: "openai-completions",
    provider: "openai_compatible",
    model: "example-model-1",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 3,
  }
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/fixture" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: system },
    { type: "message_end", message: system },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message: assistant },
    { type: "turn_end", message: assistant, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}
