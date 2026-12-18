import { createHash } from "node:crypto"
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import * as baselineActivityAdmission from "../../src/application/baseline-discovery/baseline-activity-admission.js"
import { acquireBaselineActivity } from "../../src/application/baseline-discovery/baseline-activity-admission.js"
import {
  BASELINE_ACTIVITY_STATEMENTS,
  sealBaselineActivityAttestation,
  sealBaselineActivityReconciliationResult,
} from "../../src/application/baseline-discovery/baseline-activity-contracts.js"
import { createBaselineActivityStore } from "../../src/application/baseline-discovery/baseline-activity-store.js"
import { sealBaselineResult } from "../../src/application/baseline-discovery/contracts.js"
import {
  executeBaselineDiscovery,
  inspectBaselineDiscovery,
  loadAuthenticatedPreparedBaselineDiscoverySource,
  prepareBaselineDiscovery,
  readAuthenticatedBaselineDiscoveryControlRecords,
  summarizeBaselineOutcomes,
} from "../../src/application/baseline-discovery/service.js"
import { createBaselineDiscoveryStore } from "../../src/application/baseline-discovery/store.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { createClaudeAccountRunner } from "../../src/application/live-execution/native-claude-account.js"
import {
  createClaudePreviewProviderPolicy,
  createClaudePreviewRunner,
} from "../../src/application/live-execution/native-claude-preview.js"
import { readNativePiBaseIdentityForProfile } from "../../src/application/live-execution/native-pi-identity.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { readRestoredBaselineObservation } from "../../src/application/observations/archive.js"
import { PendingBaselineAnswerMetadataListSchema } from "../../src/application/observations/pending-query.js"
import {
  readBaselineObservation,
  saveBaselineObservation,
} from "../../src/application/observations/store.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { VerifierEvidenceBundleSchema } from "../../src/binding/types.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import * as nativeExecutor from "../../src/runtime/native-executor.js"
import { capturedOutput } from "../runtime/captured-output.js"
import { EXAMPLE_MODEL } from "../support/provider-selection.js"
import { createClaudeLoopbackProvider } from "./fixtures/claude-loopback-provider.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function setup(
  alias = "baseline-one",
  retentionProfile: "verdict_only" | "audit_private" = "verdict_only",
) {
  const fixture = await createNativeAaFixture()
  roots.push(fixture.root)
  const plan = {
    schema: "goppi.baseline_discovery_plan_authoring.v1" as const,
    plan_id: "baseline-plan",
    approved_draft: fixture.authored.draft.content_digest,
    backend: "native" as const,
    runner: fixture.plan.runner,
    verifier: fixture.plan.verifier,
    resources: fixture.plan.resources,
    rollout_budget: {
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 0,
      reported_cost_is_not_provider_billing_cap: true as const,
    },
    retention_profile: retentionProfile,
  }
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan,
  })
  const grant = {
    schema: "goppi.baseline_execution_grant.v1" as const,
    authorization_id: `${alias}-grant`,
    run_alias: alias,
    input_binding_digest: preparation.input_binding_digest,
    authorized_by: "baseline-test-reviewer",
    authorized_at: "2026-10-11T00:00:00.000Z",
    expires_at: "2026-10-12T00:00:00.000Z",
    max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
    max_reported_cost_usd: 0,
    reported_cost_is_not_provider_billing_cap: true as const,
  }
  return { ...fixture, alias, plan, preparation, grant }
}

describe("product baseline discovery", () => {
  it.skipIf(process.platform !== "darwin" && process.env["GOPPI_CLAUDE_LOOPBACK_ISOLATED"] !== "1")(
    "runs the installed Claude CLI against a sandboxed loopback baseline provider",
    async () => {
      const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
      roots.push(fixture.root)
      await prepareClaudeHarness(fixture.root, "CLAUDE_REAL_CLI_LOOPBACK")
      const provider = await createClaudeLoopbackProvider(fixture.root)
      roots.push(provider.configDirectory)
      try {
        const runner = createClaudeAccountRunner({
          model: "claude-sonnet-4-20250514",
          executable: provider.executable,
          configDirectory: provider.configDirectory,
        })
        const alias = "claude-loopback-baseline"
        const preparation = await prepareBaselineDiscovery({
          projectRoot: fixture.root,
          alias,
          plan: {
            schema: "goppi.baseline_discovery_plan_authoring.v2",
            plan_id: alias,
            approved_draft: fixture.authored.draft.content_digest,
            backend: "native",
            runner,
            verifier: fixture.plan.verifier,
            resources: fixture.plan.resources,
            rollout_budget: {
              max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
              max_reported_cost_usd: 1,
              reported_cost_is_not_provider_billing_cap: true,
            },
            retention_profile: "verdict_only",
          },
        })
        const result = await executeBaselineDiscovery({
          projectRoot: fixture.root,
          alias,
          authorization: baselineGrant(
            alias,
            preparation.input_binding_digest,
            preparation.approved.explore_case_ids.length,
            1,
          ),
          now: new Date("2026-10-11T01:00:00.000Z"),
        })
        if (result.status !== "complete")
          throw new Error(
            JSON.stringify({
              status: result.status,
              terminal_reason: result.terminal_reason,
              planned_cases: result.planned_cases,
              observed_cases: result.observed_cases,
              missing: result.missing,
              request_count: provider.requests.length,
            }),
          )
        expect(result).toMatchObject({
          schema: "goppi.baseline_discovery_result.v2",
          runner_profile: "claude_code_2_1_341_native",
          support_scope: "native_claude",
          provider_billing_verified: false,
          status: "complete",
        })
        expect(provider.requests.length).toBeGreaterThan(0)
        expect(provider.requests.every((request) => request.path.startsWith("/v1/messages"))).toBe(
          true,
        )
      } finally {
        await provider.close()
      }
    },
  )
  it("runs a separate Claude account baseline and stores the existing result form", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_HARNESS_SENTINEL_COMMAND")
    const configDirectory = await realpath(fixture.root)
    const executablePath = join(fixture.root, "claude-account-fixture")
    const executableBody = fakeClaudeAccountExecutable()
    await writeFile(executablePath, executableBody, { mode: 0o700 })
    await chmod(executablePath, 0o700)
    const runner = createClaudeAccountRunner({
      model: EXAMPLE_MODEL,
      executable: {
        path: executablePath,
        content_digest: `sha256:${createHash("sha256").update(executableBody).digest("hex")}`,
      },
      configDirectory,
    })
    const alias = "claude-account-baseline"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        ...claudeBaselinePlan(
          fixture,
          alias,
          createClaudePreviewRunner({
            model: EXAMPLE_MODEL,
            executable: fixture.plan.runner.executable,
            providerPolicy: createClaudePreviewProviderPolicy({
              selectedBaseUrl: "http://127.0.0.1:43123",
              allowedBaseUrls: ["http://127.0.0.1:43123"],
              endpointClass: "loopback_conformance",
            }),
          }),
        ),
        runner,
      },
    })
    const logoutMarker = join(configDirectory, "claude-logged-out")
    await writeFile(logoutMarker, "")
    const grantPath = join(fixture.root, "claude-account-grant.json")
    await writeFile(
      grantPath,
      JSON.stringify({
        ...baselineGrant(
          alias,
          preparation.input_binding_digest,
          preparation.approved.explore_case_ids.length,
          1,
        ),
        authorized_at: new Date(Date.now() - 60_000).toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      }),
      { mode: 0o600 },
    )
    const refused = await createLocalCommandPort({})({
      schema: "goppi.command_request.v1",
      command: "baseline",
      args: ["execute", "--run", alias, "--authorization", "claude-account-grant.json"],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: fixture.root,
        env: {},
        node_version: process.version,
        platform: process.platform,
      },
    })
    expect(refused).toMatchObject({
      status: "refused",
      data: {
        failure_code: "CLAUDE_ACCOUNT_NOT_SIGNED_IN",
        remediation: expect.stringContaining("own account"),
      },
    })
    await expect(
      stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await rm(logoutMarker)
    const result = await executeBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      authorization: baselineGrant(
        alias,
        preparation.input_binding_digest,
        preparation.approved.explore_case_ids.length,
        1,
      ),
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    expect(result).toMatchObject({
      schema: "goppi.baseline_discovery_result.v2",
      runner_profile: "claude_code_2_1_341_native",
      support_scope: "native_claude",
      status: "complete",
    })
    const inspected = await inspectBaselineDiscovery({ projectRoot: fixture.root, alias })
    expect(inspected.state).toBe("complete")
  })
  it("keeps a prepared Claude preview readable but refuses a new model call", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_HARNESS_SENTINEL_ENGINE")
    const providerPolicy = createClaudePreviewProviderPolicy({
      selectedBaseUrl: "http://127.0.0.1:43123",
      allowedBaseUrls: ["http://127.0.0.1:43123"],
      endpointClass: "loopback_conformance",
    })
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy,
    })
    const alias = "claude-preview"
    const observedRequests: AnyNativeProcessRequest[] = []
    const createExecutor = claudePreviewExecutorFactory(
      "CLAUDE_HARNESS_SENTINEL_ENGINE",
      observedRequests,
    )
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        schema: "goppi.baseline_discovery_plan_authoring.v2",
        plan_id: "claude-preview-plan",
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native",
        runner,
        verifier: fixture.plan.verifier,
        resources: fixture.plan.resources,
        rollout_budget: {
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        retention_profile: "verdict_only",
      },
      createExecutor,
    })
    const requestsBeforeExecute = observedRequests.length
    let credentialResolutions = 0
    await expect(
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: {
          schema: "goppi.baseline_execution_grant.v1",
          authorization_id: "claude-preview-grant",
          run_alias: alias,
          input_binding_digest: preparation.input_binding_digest,
          authorized_by: "baseline-test-reviewer",
          authorized_at: "2026-10-11T00:00:00.000Z",
          expires_at: "2026-10-12T00:00:00.000Z",
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        now: new Date("2026-10-11T01:00:00.000Z"),
        createExecutor,
        resolveClaudeCredential: async () => {
          credentialResolutions += 1
          throw new Error("credential resolver must not run")
        },
      }),
    ).rejects.toThrow("BASELINE_DISCOVERY_INPUT_INVALID")
    expect(credentialResolutions).toBe(0)
    expect(observedRequests).toHaveLength(requestsBeforeExecute)
    expect(preparation.harness.reference).toMatchObject({
      schema: "goppi.native_harness_snapshot_bind.v2",
      source_leaf_relative: expect.stringMatching(/^\.goppi\/cache\/workspaces-v2\/[a-f0-9]{64}$/),
    })
    await expect(stat(join(fixture.root, ".goppi/workspaces"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(
      stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses a Claude baseline command before reading its credential", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_HARNESS_SENTINEL_COMMAND")
    const executablePath = join(fixture.root, "claude-preview-fixture")
    const executableBody = fakeClaudeExecutable()
    await writeFile(executablePath, executableBody, { mode: 0o700 })
    await chmod(executablePath, 0o700)
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: {
        path: executablePath,
        content_digest: `sha256:${createHash("sha256").update(executableBody).digest("hex")}`,
      },
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    const alias = "claude-command"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        schema: "goppi.baseline_discovery_plan_authoring.v2",
        plan_id: "claude-command-plan",
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native",
        runner,
        verifier: fixture.plan.verifier,
        resources: fixture.plan.resources,
        rollout_budget: {
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        retention_profile: "verdict_only",
      },
    })
    await writeFile(
      join(fixture.root, ".env"),
      "ANTHROPIC_API_KEY=goppi-offline-canary-not-a-real-key\nANTHROPIC_BASE_URL=http://127.0.0.1:43123\n",
      { mode: 0o600 },
    )
    const commandClock = Date.now()
    await writeFile(
      join(fixture.root, "claude-grant.json"),
      JSON.stringify({
        schema: "goppi.baseline_execution_grant.v1",
        authorization_id: "claude-command-grant",
        run_alias: alias,
        input_binding_digest: preparation.input_binding_digest,
        authorized_by: "baseline-test-reviewer",
        authorized_at: new Date(commandClock - 60_000).toISOString(),
        expires_at: new Date(commandClock + 60 * 60_000).toISOString(),
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 1,
        reported_cost_is_not_provider_billing_cap: true,
      }),
      { mode: 0o600 },
    )
    const outcome = await createLocalCommandPort({})({
      schema: "goppi.command_request.v1",
      command: "baseline",
      args: ["execute", "--run", alias, "--authorization", "claude-grant.json"],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: fixture.root,
        env: { ANTHROPIC_API_KEY: "ambient-must-not-be-used" },
        node_version: process.version,
        platform: process.platform,
      },
    })
    expect(outcome).toMatchObject({
      status: "refused",
      data: {
        failure_code: "BASELINE_DISCOVERY_INPUT_INVALID",
      },
    })
    expect(JSON.stringify(outcome)).not.toContain("goppi-offline-canary-not-a-real-key")
    expect(JSON.stringify(outcome)).not.toContain("ambient-must-not-be-used")
  })

  it("observes the pinned Claude version before preparation and rejects unsupported harnesses", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    const providerPolicy = createClaudePreviewProviderPolicy({
      selectedBaseUrl: "http://127.0.0.1:43123",
      allowedBaseUrls: ["http://127.0.0.1:43123"],
      endpointClass: "loopback_conformance",
    })
    const executablePath = join(fixture.root, "wrong-claude")
    const executableBody = "#!/bin/sh\nprintf '2.1.284 (Claude Code)\\n'\n"
    await writeFile(executablePath, executableBody, { mode: 0o700 })
    await chmod(executablePath, 0o700)
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: {
        path: executablePath,
        content_digest: `sha256:${createHash("sha256").update(executableBody).digest("hex")}`,
      },
      providerPolicy,
    })
    const plan = claudeBaselinePlan(fixture, "wrong-version", runner)
    let executions = 0
    await expect(
      prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "unsupported-harness",
        plan,
        createExecutor: () => {
          executions += 1
          throw new Error("unsupported harness must refuse before process execution")
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_INPUT_INVALID" })
    expect(executions).toBe(0)

    await prepareClaudeHarness(fixture.root, "CLAUDE_WRONG_VERSION_SENTINEL")
    await expect(
      prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "wrong-version",
        plan,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_INPUT_INVALID" })
    await expect(
      stat(join(fixture.root, ".goppi/baseline-discoveries/wrong-version/preparation.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("binds changed Claude harness content into the snapshot, prompt control, and launch identity", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_PROMPT_VERSION_ONE")
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    const plan = claudeBaselinePlan(fixture, "prompt-binding", runner)
    const createExecutor = claudePreviewExecutorFactory("unused")
    const first = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "prompt-binding-one",
      plan,
      createExecutor,
    })
    await writeFile(
      join(fixture.root, "harness", "system-prompt.md"),
      "CLAUDE_PROMPT_VERSION_TWO\n",
    )
    const second = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "prompt-binding-two",
      plan,
      createExecutor,
    })
    if (
      first.schema !== "goppi.baseline_discovery_preparation.v2" ||
      second.schema !== "goppi.baseline_discovery_preparation.v2" ||
      first.runner_material.profile !== "claude_code_2_1_283_preview" ||
      second.runner_material.profile !== "claude_code_2_1_283_preview"
    )
      throw new Error("expected Claude preparation")
    expect(second.harness.reference.source_digest).not.toBe(first.harness.reference.source_digest)
    expect(second.runner_material.material.system_prompt_control.digest).not.toBe(
      first.runner_material.material.system_prompt_control.digest,
    )
    expect(second.runner_material.material.launch_profile_identity_digest).not.toBe(
      first.runner_material.material.launch_profile_identity_digest,
    )
    expect(second.runner_material.material.version_preflight.request.attempt_id).not.toBe(
      first.runner_material.material.version_preflight.request.attempt_id,
    )
    expect(second.runner_material.material.version_preflight.request).toMatchObject({
      schema: "goppi.native_process_request.v2",
      harness_snapshot: second.harness.reference,
    })
  })

  it("requires an existing data identity before any baseline-v2 cache or legacy workspace write", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_IDENTITY_REQUIRED")
    await rm(join(fixture.root, ".goppi/identity/data.json"))
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    await expect(
      prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "identity-required-v2",
        plan: claudeBaselinePlan(fixture, "identity-required-v2", runner),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_DATA_IDENTITY_REQUIRED" })
    await expect(stat(join(fixture.root, ".goppi/workspaces"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(stat(join(fixture.root, ".goppi/cache/workspaces-v2"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("refuses a missing v2 cache before grant consumption and rematerializes only on prepare retry", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_CACHE_REBUILD")
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    const plan = claudeBaselinePlan(fixture, "cache-rebuild-v2", runner)
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "cache-rebuild-v2",
      plan,
      createExecutor: claudePreviewExecutorFactory("unused"),
    })
    const cachePath = join(fixture.root, preparation.harness.reference.source_leaf_relative)
    await rm(cachePath, { recursive: true })
    await expect(
      inspectBaselineDiscovery({ projectRoot: fixture.root, alias: "cache-rebuild-v2" }),
    ).resolves.toMatchObject({ state: "prepared", fresh_attempts_started_by_inspection: 0 })
    await expect(stat(cachePath)).rejects.toMatchObject({ code: "ENOENT" })
    let executorCalls = 0
    let credentialCalls = 0
    await expect(
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "cache-rebuild-v2",
        authorization: baselineGrant(
          "cache-rebuild-v2",
          preparation.input_binding_digest,
          preparation.approved.explore_case_ids.length,
          1,
        ),
        now: new Date("2026-10-11T01:00:00.000Z"),
        createExecutor: () => {
          executorCalls += 1
          throw new Error("missing cache must refuse before executor creation")
        },
        resolveClaudeCredential: async () => {
          credentialCalls += 1
          return { ANTHROPIC_API_KEY: "offline-canary" }
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_CACHE_MISSING" })
    expect(executorCalls).toBe(0)
    expect(credentialCalls).toBe(0)
    await expect(
      stat(
        join(fixture.root, ".goppi/baseline-discoveries/cache-rebuild-v2/grant-consumption.json"),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
    let prepareExecutorCalls = 0
    const retried = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "cache-rebuild-v2",
      plan,
      createExecutor: () => {
        prepareExecutorCalls += 1
        throw new Error("cache rematerialization must not rerun version preflight")
      },
    })
    expect(retried).toEqual(preparation)
    expect(prepareExecutorCalls).toBe(0)
    await expect(stat(cachePath)).resolves.toMatchObject({ mode: expect.any(Number) })
  })

  it("classifies missing canonical v2 graph or blob as invalid evidence, not disposable cache", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_CANONICAL_EVIDENCE")
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    const alias = "canonical-evidence-v2"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: claudeBaselinePlan(fixture, alias, runner),
      createExecutor: claudePreviewExecutorFactory("unused"),
    })
    if (preparation.schema !== "goppi.baseline_discovery_preparation.v2")
      throw new Error("expected v2 preparation")
    const reference = preparation.harness.reference
    const graphPath = join(
      fixture.root,
      ".goppi/records/native-workspace-graphs",
      `${reference.graph_digest.slice(7)}.json`,
    )
    const graphBytes = await readFile(graphPath)
    await rm(graphPath)
    const execute = () =>
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: baselineGrant(
          alias,
          preparation.input_binding_digest,
          preparation.approved.explore_case_ids.length,
          1,
        ),
        now: new Date("2026-10-11T01:00:00.000Z"),
        resolveClaudeCredential: async () => ({ ANTHROPIC_API_KEY: "offline-canary" }),
      })
    await expect(execute()).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    await writeFile(graphPath, graphBytes, { mode: 0o600 })
    const binding = JSON.parse(
      await readFile(
        join(
          fixture.root,
          ".goppi/records/native-workspace-bindings",
          `${reference.materialization_binding_digest.slice(7)}.json`,
        ),
        "utf8",
      ),
    )
    const raw = binding.objects[0]?.raw_blob_sha256
    if (typeof raw !== "string") throw new Error("missing blob claim")
    await rm(join(fixture.root, ".goppi/objects/sha256", `${raw.slice(7)}.blob`))
    await expect(execute()).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    await expect(
      stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("executes a Pi baseline-v2 runner and verifier from the content-addressed cache", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
    const alias = "pi-cache-v2"
    const plan = {
      schema: "goppi.baseline_discovery_plan_authoring.v2" as const,
      plan_id: "pi-cache-v2-plan",
      approved_draft: fixture.authored.draft.content_digest,
      backend: "native" as const,
      runner: {
        profile: "pi_1_8_0" as const,
        executable: fixture.plan.runner.executable,
        profile_identity_digest: identity.base_profile_identity_digest,
        provider: "openai_compatible" as const,
        endpoint: "https://models.example.com/v1",
        model: "example-model-1" as const,
        ordinary_environment_names: [],
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] as ["EXAMPLE_PROVIDER_API_KEY"],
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
    const preparation = await prepareBaselineDiscovery({ projectRoot: fixture.root, alias, plan })
    const observedRequests: AnyNativeProcessRequest[] = []
    const createExecutor: typeof nativeExecutor.createLocalNativeExecutor = (config) => {
      const delegate = nativeExecutor.createLocalNativeExecutor(config)
      return {
        ...delegate,
        execute: async (request, options) => {
          observedRequests.push(request)
          if (request.operation !== "runner") return delegate.execute(request, options)
          const answer = String(JSON.parse(request.stdin.content).answer)
          const stdout = piSuccessStream(answer)
          options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
          return completedObservation(request, stdout)
        },
      }
    }
    const result = await executeBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      authorization: baselineGrant(
        alias,
        preparation.input_binding_digest,
        preparation.approved.explore_case_ids.length,
        1,
      ),
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor,
      resolvePrivateEnvironment: async () => ({ EXAMPLE_PROVIDER_API_KEY: "offline-pi-canary" }),
    })
    expect(result).toMatchObject({
      schema: "goppi.baseline_discovery_result.v2",
      runner_profile: "pi_1_8_0",
      support_scope: "existing_pi",
      status: "complete",
      observed_true: preparation.approved.explore_case_ids.length,
    })
    expect(
      observedRequests.every((request) => request.schema === "goppi.native_process_request.v2"),
    ).toBe(true)
    expect(
      observedRequests.every(
        (request) =>
          request.harness_snapshot.source_leaf_relative.includes("/.goppi/cache/") === false,
      ),
    ).toBe(true)
    expect(
      observedRequests.every((request) =>
        request.harness_snapshot.source_leaf_relative.startsWith(".goppi/cache/workspaces-v2/"),
      ),
    ).toBe(true)
    await expect(stat(join(fixture.root, ".goppi/workspaces"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("prepares and executes approved explore cases without proposal or confirm access", async () => {
    const value = await setup()
    expect(value.preparation).toMatchObject({
      alias: value.alias,
      confirmation_case_access: false,
      paired_effect_available: false,
      model_contacted: false,
      approved: { explore_case_ids: value.approved.partition.explore_case_ids },
    })

    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    expect(result).toMatchObject({
      status: "complete",
      terminal_reason: "completed",
      planned_cases: value.approved.partition.explore_case_ids.length,
      observed_cases: value.approved.partition.explore_case_ids.length,
      observed_true: value.approved.partition.explore_case_ids.length,
      observed_false: 0,
      missing: 0,
      confirmation_case_access: false,
      paired_effect_available: false,
    })
    expect(result.fresh_runner_attempts_started).toBe(
      value.approved.partition.explore_case_ids.length,
    )
    const evidence = VerifierEvidenceBundleSchema.parse(result.baseline_evidence)
    const malformed = evidence.outcomes[0]
    const laterInfra = evidence.outcomes[1]
    if (malformed === undefined || laterInfra === undefined)
      throw new Error("expected two baseline outcomes")
    expect(
      summarizeBaselineOutcomes([
        {
          ...malformed,
          outcome: { kind: "indeterminate", reason: "agent_answer", detail: "answer_malformed" },
        },
        { ...laterInfra, outcome: { kind: "indeterminate", reason: "verifier_infra" } },
        { ...laterInfra, outcome: { kind: "unknown", reason: "agent_budget" } },
      ]),
    ).toEqual({ observedTrue: 0, observedFalse: 2, observedCases: 2 })

    const view = await inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias })
    expect(view).toMatchObject({
      state: "complete",
      model_contacted_by_inspection: false,
      fresh_attempts_started_by_inspection: 0,
      resume_possible: false,
      confirmation_case_access: false,
      paired_effect_available: false,
    })
    expect(
      await executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).toEqual(result)
  })

  it("rejects expired grants before consuming them", async () => {
    const value = await setup("expired")
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-13T00:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_AUTHORIZATION_EXPIRED" })
    await expect(
      stat(join(value.root, ".goppi/baseline-discoveries/expired/grant-consumption.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses changed preparation input under an existing alias", async () => {
    const value = await setup("identity")
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: {
          ...value.plan,
          rollout_budget: {
            ...value.plan.rollout_budget,
            max_reported_cost_usd: 0.01,
          },
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_IDENTITY_CONFLICT" })
  })

  it("finishes an identical retry after plan-only publication", async () => {
    const value = await setup("plan-prefix")
    const directory = join(value.root, ".goppi/baseline-discoveries/plan-prefix")
    await rm(join(directory, "preparation.json"))
    await mkdir(join(directory, "activity-owners"), { recursive: true, mode: 0o700 })
    await mkdir(join(directory, "activity-reconciliations/00000000"), {
      recursive: true,
      mode: 0o700,
    })
    await mkdir(join(directory, "verifier-controls/empty-suite"), {
      recursive: true,
      mode: 0o700,
    })
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_NOT_PREPARED" })
    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_NOT_PREPARED" })
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).resolves.toEqual(value.preparation)
  })

  it("rejects a missing preparation when authenticated grant consumption remains", async () => {
    const value = await setup("lost-preparation")
    const create = vi.spyOn(nativeExecutor, "createLocalNativeExecutor").mockImplementation(() => {
      throw new Error("fixture dispatch boundary")
    })
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toThrow("fixture dispatch boundary")
    expect(create).toHaveBeenCalledTimes(1)
    const directory = join(value.root, ".goppi/baseline-discoveries/lost-preparation")
    const consumptionBefore = await readFile(join(directory, "grant-consumption.json"))
    await rm(join(directory, "preparation.json"))
    create.mockClear()

    const expectedFailure = { code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" }
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      loadAuthenticatedPreparedBaselineDiscoverySource({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).rejects.toMatchObject(expectedFailure)

    expect(create).not.toHaveBeenCalled()
    await expect(stat(join(directory, "preparation.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(await readFile(join(directory, "grant-consumption.json"))).toEqual(consumptionBefore)
  })

  it("rejects preparation without its plan rather than treating the alias as unprepared", async () => {
    const value = await setup("lost-plan")
    const directory = join(value.root, ".goppi/baseline-discoveries/lost-plan")
    const preparationBefore = await readFile(join(directory, "preparation.json"))
    await rm(join(directory, "plan.json"))
    const expectedFailure = { code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" }

    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      loadAuthenticatedPreparedBaselineDiscoverySource({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).rejects.toMatchObject(expectedFailure)

    expect(await readFile(join(directory, "preparation.json"))).toEqual(preparationBefore)
    await expect(stat(join(directory, "plan.json"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rejects a result whose required grant-consumption record is absent", async () => {
    const value = await setup("result-without-consumption")
    const key = await loadLocalIntegrityKey(value.root, { create: false })
    const store = createBaselineDiscoveryStore({
      projectRoot: value.root,
      alias: value.alias,
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
    })
    const result = sealBaselineResult(
      {
        schema: "goppi.baseline_discovery_result.v1",
        alias: value.alias,
        run_id: `sha256:${"1".repeat(64)}`,
        plan_digest: value.preparation.plan_digest,
        preparation_digest: value.preparation.content_digest,
        grant_consumption_digest: `sha256:${"2".repeat(64)}`,
        status: "partial",
        terminal_reason: "partial",
        planned_cases: 1,
        observed_cases: 0,
        observed_true: 0,
        observed_false: 0,
        missing: 1,
        fresh_runner_attempts_started: 0,
        pi_reported_cost_usd: 0,
        cost_is_lower_bound: false,
        observation_refs: [],
        confirmation_case_access: false,
        paired_effect_available: false,
      },
      key,
    )
    await store.writeResult(result)

    const expectedFailure = { code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" }
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      loadAuthenticatedPreparedBaselineDiscoverySource({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).rejects.toMatchObject(expectedFailure)
  })

  it("rejects plan-only recovery when authenticated activity history remains", async () => {
    const value = await setup("lost-preparation-activity")
    const key = await loadLocalIntegrityKey(value.root, { create: false })
    const activity = await acquireBaselineActivity({
      projectRoot: value.root,
      alias: value.alias,
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      preparationDigest: value.preparation.content_digest,
      inputBindingDigest: value.preparation.input_binding_digest,
      operation: "execute_baseline",
    })
    await activity.release({
      basis: "owner_completed",
      closureDigest: `sha256:${"a".repeat(64)}`,
    })
    const directory = join(value.root, ".goppi/baseline-discoveries/lost-preparation-activity")
    const activityBefore = await readFile(join(directory, "activity-owners/00000000-reserved.json"))
    await rm(join(directory, "preparation.json"))
    const expectedFailure = { code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" }
    const createExecutor = vi.fn(() => {
      throw new Error("invalid historical state must not construct an executor")
    })

    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      loadAuthenticatedPreparedBaselineDiscoverySource({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        createExecutor,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).rejects.toMatchObject(expectedFailure)

    expect(createExecutor).not.toHaveBeenCalled()
    await expect(stat(join(directory, "preparation.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(await readFile(join(directory, "activity-owners/00000000-reserved.json"))).toEqual(
      activityBefore,
    )
  })

  it("rejects plan-only recovery when only authenticated reconciliation history remains", async () => {
    const value = await setup("lost-preparation-reconciliation")
    const key = await loadLocalIntegrityKey(value.root, { create: false })
    const budget = { remainingBytes: 64 * 1024 * 1024 }
    const store = createBaselineActivityStore({
      projectRoot: value.root,
      alias: value.alias,
      key,
      budget,
    })
    const attestation = sealBaselineActivityAttestation(
      {
        schema: "goppi.baseline_activity_attestation.v1",
        attestation_id: "reconciliation-loss-attestation",
        run_alias: value.alias,
        operation: "execute_baseline",
        suite_id: null,
        preparation_digest: value.preparation.content_digest,
        intent_digest: null,
        admission_reservation_digest: `sha256:${"b".repeat(64)}`,
        admission_generation: 0,
        attestation_generation: 0,
        activity_state_digest: `sha256:${"c".repeat(64)}`,
        reconciliation_target_digest: `sha256:${"d".repeat(64)}`,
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
        alias: value.alias,
        operation: "execute_baseline",
        suite_id: null,
        preparation_digest: value.preparation.content_digest,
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
    await store.writeAttestation(attestation)
    await store.writeReconciliationResult(result)
    const directory = join(
      value.root,
      ".goppi/baseline-discoveries/lost-preparation-reconciliation",
    )
    const resultPath = join(directory, "activity-reconciliations/00000000/0000-result.json")
    const resultBefore = await readFile(resultPath)
    const racingStore = createBaselineActivityStore({
      projectRoot: value.root,
      alias: value.alias,
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      publicationTestHooks: {
        onReconciliationNamesListed: async ({ names }) => {
          if (names.includes("0000-result.json")) await rm(resultPath)
        },
      },
    })
    await expect(racingStore.readReconciliationHistory()).rejects.toThrow(
      "BASELINE_ACTIVITY_HISTORY_INVALID",
    )
    await writeFile(resultPath, resultBefore, { mode: 0o600 })
    await rm(join(directory, "preparation.json"))

    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    await expect(stat(join(directory, "preparation.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(await readFile(resultPath)).toEqual(resultBefore)
  })

  it.each([
    ["matching", false],
    ["conflicting", true],
  ] as const)(
    "validates activity witness input binding against a preparation that reappears during the probe (%s)",
    async (_label, conflict) => {
      const value = await setup(`reread-${_label}-activity`)
      const key = await loadLocalIntegrityKey(value.root, { create: false })
      const directory = join(value.root, `.goppi/baseline-discoveries/${value.alias}`)
      const preparationPath = join(directory, "preparation.json")
      const preparationBytes = await readFile(preparationPath)
      await acquireBaselineActivity({
        projectRoot: value.root,
        alias: value.alias,
        key,
        budget: { remainingBytes: 64 * 1024 * 1024 },
        preparationDigest: value.preparation.content_digest,
        inputBindingDigest: conflict
          ? `sha256:${"e".repeat(64)}`
          : value.preparation.input_binding_digest,
        operation: "execute_baseline",
      })
      await rm(preparationPath)
      const readHistory = baselineActivityAdmission.readBaselineActivityHistory
      const historySpy = vi
        .spyOn(baselineActivityAdmission, "readBaselineActivityHistory")
        .mockImplementation(async (input) => {
          const witnesses = await readHistory(input)
          await writeFile(preparationPath, preparationBytes, { mode: 0o600 })
          return witnesses
        })
      const readControls = readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      })

      if (conflict) {
        await expect(readControls).rejects.toMatchObject({
          code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
        })
      } else {
        await expect(readControls).resolves.toMatchObject({
          preparation: { content_digest: value.preparation.content_digest },
        })
      }
      expect(historySpy).toHaveBeenCalledTimes(1)
      expect(await readFile(preparationPath)).toEqual(preparationBytes)
    },
  )

  it("does not discard a sibling-history failure when preparation reappears during reread", async () => {
    const value = await setup("reread-invalid-history")
    const directory = join(value.root, `.goppi/baseline-discoveries/${value.alias}`)
    const preparationPath = join(directory, "preparation.json")
    const preparationBytes = await readFile(preparationPath)
    await rm(preparationPath)
    const historySpy = vi
      .spyOn(baselineActivityAdmission, "readBaselineActivityHistory")
      .mockImplementation(async () => {
        await writeFile(preparationPath, preparationBytes, { mode: 0o600 })
        throw new Error("BASELINE_ACTIVITY_HISTORY_INVALID")
      })

    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    expect(historySpy).toHaveBeenCalledTimes(1)
    expect(await readFile(preparationPath)).toEqual(preparationBytes)
  })

  it("rejects authenticated control artifacts copied between aliases", async () => {
    const first = await setup("alias-a")
    const second = await prepareBaselineDiscovery({
      projectRoot: first.root,
      alias: "alias-b",
      plan: { ...first.plan, plan_id: "alias-b-plan" },
    })
    expect(second.alias).toBe("alias-b")
    const source = join(first.root, ".goppi/baseline-discoveries/alias-a/preparation.json")
    const target = join(first.root, ".goppi/baseline-discoveries/alias-b/preparation.json")
    await rm(target)
    await copyFile(source, target)
    await expect(
      inspectBaselineDiscovery({ projectRoot: first.root, alias: "alias-b" }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_IDENTITY_CONFLICT" })
  })

  it("refuses full trace retention until raw runner streams are bound", async () => {
    const value = await createNativeAaFixture()
    roots.push(value.root)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: "full-trace",
        plan: {
          schema: "goppi.baseline_discovery_plan_authoring.v1",
          plan_id: "full-trace",
          approved_draft: value.authored.draft.content_digest,
          backend: "native",
          runner: value.plan.runner,
          verifier: value.plan.verifier,
          resources: value.plan.resources,
          rollout_budget: {
            max_fresh_runner_attempts: value.approved.partition.explore_case_ids.length,
            max_reported_cost_usd: 0,
            reported_cost_is_not_provider_billing_cap: true,
          },
          retention_profile: "full_trace_private",
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_INPUT_INVALID" })
    await expect(stat(join(value.root, ".goppi/baseline-discoveries"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("consumes a bound grant before dispatch and never retries an unknown outcome", async () => {
    const value = await setup("unknown")
    const create = vi.spyOn(nativeExecutor, "createLocalNativeExecutor").mockImplementation(() => {
      throw new Error("fixture dispatch boundary")
    })
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toThrow("fixture dispatch boundary")
    expect(create).toHaveBeenCalledTimes(1)
    const view = await inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias })
    expect(view).toMatchObject({
      state: "dispatch_recorded_activity_unknown",
      resume_possible: false,
    })
    create.mockClear()
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:01:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ALREADY_CONSUMED" })
    expect(create).not.toHaveBeenCalled()
  })

  it("surfaces bounded checkpoint metadata when a later runner crashes", async () => {
    const value = await setup("checkpoint-crash", "audit_private")
    const original = nativeExecutor.createLocalNativeExecutor
    let runners = 0
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
        createExecutor: (options) => {
          const executor = original(options)
          return {
            ...executor,
            execute: async (request, executionOptions) => {
              if (request.operation === "conformance" && ++runners === 2)
                throw new Error("fixture crash after first settled answer")
              return executor.execute(request, executionOptions)
            },
          }
        },
      }),
    ).rejects.toThrow("fixture crash after first settled answer")
    const inspected = await inspectBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
    })
    expect(inspected).toMatchObject({
      state: "dispatch_recorded_activity_unknown",
      pending_answers: {
        authenticity: "content_digest_only",
        scorable: false,
        inventory_complete: true,
        items: [
          {
            case_id: value.approved.partition.explore_case_ids[0],
            answer_availability: "private_object",
            verifier_status: "not_recorded",
            completion_status: "not_published",
          },
        ],
      },
    })
    expect(JSON.stringify(inspected)).not.toContain("answer:aa-case")

    const pending = PendingBaselineAnswerMetadataListSchema.parse(
      (inspected as { pending_answers: unknown }).pending_answers,
    )
    const answerDigest = pending.items[0]?.answer_digest
    if (answerDigest === undefined) throw new Error("expected settled answer metadata")
    await rm(
      join(
        value.root,
        ".goppi/observations/private/objects/sha256",
        `${answerDigest.slice("sha256:".length)}.json`,
      ),
    )
    const afterLoss = await inspectBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
    })
    expect(afterLoss).toMatchObject({
      state: "dispatch_recorded_activity_unknown",
      pending_answers: {
        inventory_complete: false,
        reason_codes: ["invalid_entry"],
        items: [],
      },
    })
  })

  it("allows only one concurrent dispatch for the same grant", async () => {
    const value = await setup("concurrent")
    const original = nativeExecutor.createLocalNativeExecutor
    let runnerDispatches = 0
    const createExecutor: typeof nativeExecutor.createLocalNativeExecutor = (options) => {
      const executor = original(options)
      return {
        ...executor,
        execute: async (request, executionOptions) => {
          if (request.operation === "conformance") runnerDispatches += 1
          return executor.execute(request, executionOptions)
        },
      }
    }
    const execute = (now: string) =>
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date(now),
        createExecutor,
      })
    const settled = await Promise.allSettled([
      execute("2026-10-11T01:00:00.000Z"),
      execute("2026-10-11T01:00:01.000Z"),
    ])
    expect(settled.filter((entry) => entry.status === "fulfilled")).toHaveLength(1)
    const rejected = settled.find((entry) => entry.status === "rejected")
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: { code: "BASELINE_DISCOVERY_ALREADY_CONSUMED" },
    })
    expect(runnerDispatches).toBe(value.approved.partition.explore_case_ids.length)
  })

  it("refuses a grant before its authorization time without consuming it", async () => {
    const value = await setup("not-yet-authorized")
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-10T23:59:59.000Z"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_AUTHORIZATION_INVALID" })
    await expect(
      stat(join(value.root, `.goppi/baseline-discoveries/${value.alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("validates the frozen snapshot before consuming a grant", async () => {
    const value = await setup("damaged-prerequisite")
    const file = value.preparation.harness.files[0]
    if (file === undefined) throw new Error("expected frozen harness file")
    const target = join(
      value.root,
      value.preparation.harness.reference.source_leaf_relative,
      file.path.slice("harness/".length),
    )
    await chmod(target, 0o600)
    await writeFile(target, "damaged frozen harness\n")
    await chmod(target, 0o400)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toThrow()
    await expect(
      stat(join(value.root, `.goppi/baseline-discoveries/${value.alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("does not consume a valid Pi grant when credentials are unavailable or malformed", async () => {
    const fixture = await createNativeAaFixture()
    roots.push(fixture.root)
    const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
    const alias = "missing-credential"
    const plan = {
      schema: "goppi.baseline_discovery_plan_authoring.v2" as const,
      plan_id: "missing-credential-plan",
      approved_draft: fixture.authored.draft.content_digest,
      backend: "native" as const,
      runner: {
        profile: "pi_1_8_0" as const,
        executable: fixture.plan.runner.executable,
        profile_identity_digest: identity.base_profile_identity_digest,
        provider: "openai_compatible" as const,
        endpoint: "https://models.example.com/v1",
        model: "example-model-1" as const,
        ordinary_environment_names: [],
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] as ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: [] },
      },
      verifier: fixture.plan.verifier,
      resources: fixture.plan.resources,
      rollout_budget: {
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 0.1,
        reported_cost_is_not_provider_billing_cap: true as const,
      },
      retention_profile: "audit_private" as const,
    }
    await enrollProjectDataIdentity(fixture.root)
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan,
    })
    expect(await readdir(join(fixture.root, ".goppi/identity/logical-profiles"))).toHaveLength(1)
    expect(JSON.stringify(preparation)).not.toContain("logical_profile")
    let resolutions = 0
    await expect(
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: {
          schema: "goppi.baseline_execution_grant.v1",
          authorization_id: "missing-credential-grant",
          run_alias: alias,
          input_binding_digest: preparation.input_binding_digest,
          authorized_by: "local-operator",
          authorized_at: "2026-10-11T00:00:00.000Z",
          expires_at: "2026-10-12T00:00:00.000Z",
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 0.1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        now: new Date("2026-10-11T01:00:00.000Z"),
        resolvePrivateEnvironment: async () => {
          resolutions += 1
          throw new Error("PROVIDER_CREDENTIAL_MISSING")
        },
      }),
    ).rejects.toThrow("PROVIDER_CREDENTIAL_MISSING")
    expect(resolutions).toBe(1)
    await expect(
      stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })

    const grant = {
      schema: "goppi.baseline_execution_grant.v1",
      authorization_id: "missing-credential-grant",
      run_alias: alias,
      input_binding_digest: preparation.input_binding_digest,
      authorized_by: "local-operator",
      authorized_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 0.1,
      reported_cost_is_not_provider_billing_cap: true,
    }
    await writeFile(join(fixture.root, "malformed-credential-grant.json"), JSON.stringify(grant), {
      mode: 0o600,
    })
    const attemptsPath = join(fixture.root, ".goppi/native-attempts")
    await expect(stat(attemptsPath)).rejects.toMatchObject({ code: "ENOENT" })
    for (const privateEnvironment of [
      { OTHER_API_KEY: "private-wrong-key-canary" },
      { EXAMPLE_PROVIDER_API_KEY: "private-credential-canary", EXTRA: "private-extra-canary" },
    ]) {
      const resolveCredential = vi.fn(async () => privateEnvironment)
      const outcome = await createLocalCommandPort({ resolveCredential })({
        schema: "goppi.command_request.v1",
        command: "baseline",
        args: ["execute", "--run", alias, "--authorization", "malformed-credential-grant.json"],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: fixture.root,
          env: {},
          node_version: process.version,
          platform: process.platform,
        },
      })
      expect(outcome).toMatchObject({ status: "refused", code: "COMMAND_FAILED" })
      expect(resolveCredential).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(outcome)).not.toContain("private")
      await expect(
        stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
      ).rejects.toMatchObject({ code: "ENOENT" })
      await expect(stat(attemptsPath)).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it("does not transfer execution authority when prepared state is copied to another root", async () => {
    const value = await setup("copied")
    const copied = await mkdtemp(join(tmpdir(), "goppi-baseline-copy-"))
    roots.push(copied)
    await cp(value.root, copied, { recursive: true })
    await expect(
      executeBaselineDiscovery({
        projectRoot: copied,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_AUTHORIZATION_INVALID" })
  })

  it("keeps a routed malformed-answer failure when a later verifier is unavailable", async () => {
    const value = await setup("partial", "audit_private")
    const original = nativeExecutor.createLocalNativeExecutor
    let verifier = 0
    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor: (options) => {
        const executor = original(options)
        return {
          ...executor,
          execute: async (request, executionOptions) => {
            if (request.operation === "verifier") {
              verifier += 1
              if (verifier === 1) return verifierMalformedObservation(request)
              if (verifier === 2)
                return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
            }
            return executor.execute(request, executionOptions)
          },
        }
      },
    })
    expect(result).toMatchObject({
      status: "partial",
      terminal_reason: "partial",
      planned_cases: 2,
      observed_cases: 1,
      observed_true: 0,
      observed_false: 1,
      missing: 1,
    })
    expect(result.observation_refs).toHaveLength(2)
    const stored = await Promise.all(
      result.observation_refs.map((reference) =>
        readBaselineObservation(value.root, reference.observation_id),
      ),
    )
    expect(stored).toContainEqual(
      expect.objectContaining({
        artifacts: expect.objectContaining({
          answer: expect.any(String),
          verifier_result: expect.objectContaining({ status: "missing" }),
        }),
      }),
    )
  })

  it("scores an agent timeout false and persists its runner observation", async () => {
    const value = await setup("timeout-false")
    const original = nativeExecutor.createLocalNativeExecutor
    let timedOut = false
    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor: (options) => {
        const executor = original(options)
        return {
          ...executor,
          execute: async (request, executionOptions) => {
            if (request.operation === "conformance" && !timedOut) {
              timedOut = true
              return timeoutObservation(request)
            }
            return executor.execute(request, executionOptions)
          },
        }
      },
    })
    expect(result).toMatchObject({
      status: "complete",
      observed_true: 1,
      observed_false: 1,
      observed_cases: 2,
      missing: 0,
    })
    expect(result.observation_refs).toHaveLength(2)
  })

  it("refuses a complete view when a referenced observation was deleted", async () => {
    const value = await setup("deleted-observation")
    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    const observationId = result.observation_refs[0]?.observation_id
    if (observationId === undefined) throw new Error("expected observation")
    await rm(
      join(
        value.root,
        ".goppi/observations/private/baseline",
        `${observationId.slice("sha256:".length)}.json`,
      ),
    )
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
  })

  it("rejects a self-consistent replacement manifest with the same observation identity", async () => {
    const value = await setup("replaced-observation")
    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    const reference = result.observation_refs[0]
    if (reference === undefined) throw new Error("expected observation reference")
    const original = await readBaselineObservation(value.root, reference.observation_id)
    if (original === undefined) throw new Error("expected stored observation")
    const replacementRoot = await mkdtemp(join(tmpdir(), "goppi-observation-replacement-"))
    roots.push(replacementRoot)
    await saveBaselineObservation(replacementRoot, {
      identity: original.manifest.identity,
      retention_profile: "verdict_only",
      answer: { replacement: true },
      receipt: { replacement: "receipt" },
      verifier_result: { replacement: "verifier" },
    })
    await rm(join(value.root, ".goppi/observations"), { recursive: true })
    await cp(
      join(replacementRoot, ".goppi/observations"),
      join(value.root, ".goppi/observations"),
      { recursive: true },
    )
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
  })

  it("routes baseline inspect through the shared application command service", async () => {
    const value = await setup("cli-inspect")
    const service = createApplicationCommandService({
      executeLiveCommand: async () => {
        throw new Error("baseline command must use the local product port")
      },
      executeLocalCommand: createLocalCommandPort({}),
    })
    const result = await service({
      schema: "goppi.command_request.v1",
      command: "baseline",
      args: ["inspect", "--run", value.alias],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: value.root,
        env: {},
        node_version: process.version,
        platform: process.platform,
      },
    })
    expect(result).toMatchObject({
      command: "baseline",
      status: "success",
      data: {
        schema: "goppi.baseline_discovery_view.v1",
        state: "prepared",
        fresh_attempts_started_by_inspection: 0,
      },
    })
  })

  it.each(["malformed", "noncanonical", "wrong-authentication"] as const)(
    "reports baseline storage recovery for %s evidence through the command boundary",
    async (kind) => {
      const value = await setup(`damaged-${kind}`)
      const path = join(value.root, `.goppi/baseline-discoveries/${value.alias}/preparation.json`)
      const original = await readFile(path, "utf8")
      const damaged =
        kind === "malformed"
          ? "not-json\n"
          : kind === "noncanonical"
            ? `${original}\n`
            : `${canonicalJson({ ...JSON.parse(original), authentication_tag: `sha256:${"0".repeat(64)}` })}\n`
      await writeFile(path, damaged)
      const execute = vi.spyOn(nativeExecutor, "createLocalNativeExecutor")
      const service = createApplicationCommandService({
        executeLiveCommand: async () => {
          throw new Error("inspection must remain local")
        },
        executeLocalCommand: createLocalCommandPort({}),
      })
      const result = await service({
        ...commandRequest(value.root, ["inspect", "--run", value.alias]),
        command: "baseline",
      })
      expect(result).toMatchObject({
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: {
          failure_code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
          remediation: expect.stringContaining("restore verified original evidence"),
        },
      })
      expect(execute).not.toHaveBeenCalled()
      expect(await readFile(path, "utf8")).toBe(damaged)
      await expect(
        stat(join(value.root, `.goppi/baseline-discoveries/${value.alias}/grant-consumption.json`)),
      ).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it("archives a completed product baseline and restores only read-only observations", async () => {
    const value = await setup("archive-flow")
    const completed = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    const archiveParent = await mkdtemp(join(tmpdir(), "goppi-baseline-archive-parent-"))
    const destination = await mkdtemp(join(tmpdir(), "goppi-baseline-restore-"))
    roots.push(archiveParent, destination)
    const archiveRoot = join(archiveParent, "archive")
    const service = createApplicationCommandService({
      executeLiveCommand: async () => {
        throw new Error("observation commands are local read/data operations")
      },
    })
    const archive = await service(
      commandRequest(value.root, ["archive", "--run", value.alias, "--output", archiveRoot]),
    )
    expect(archive).toMatchObject({
      status: "success",
      data: {
        execution_authority: "not_included",
        authenticity: "content_digest_only",
        observations: expect.any(Array),
      },
    })
    const archiveData = archive.data as { archive_id?: string }
    expect((archive.data as { observations?: unknown[] }).observations).toHaveLength(
      completed.observation_refs.length,
    )
    if (archiveData.archive_id === undefined) throw new Error("expected archive ID")
    const restored = await service(
      commandRequest(destination, [
        "restore",
        "--archive-root",
        archiveRoot,
        "--archive",
        archiveData.archive_id,
      ]),
    )
    expect(restored).toMatchObject({
      status: "success",
      data: {
        execution_authority: "not_imported",
        authenticity: "content_digest_only",
        observation_count: completed.observation_refs.length,
      },
    })
    await expect(
      readRestoredBaselineObservation(
        destination,
        archiveData.archive_id,
        completed.observation_refs[0]?.observation_id ?? "",
      ),
    ).resolves.toBeDefined()
  })
})

function commandRequest(cwd: string, args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command: "run" as const,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd, env: {}, node_version: process.version, platform: process.platform },
  }
}

function timeoutObservation(request: AnyNativeProcessRequest) {
  const digest = `sha256:${"0".repeat(64)}`
  const platform = process.platform === "darwin" ? "darwin" : "linux"
  return {
    kind: "observed" as const,
    process: { kind: "timeout" as const, stdout: "", stderr: "" },
    output: capturedOutput(),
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
      platform,
      architecture: process.arch,
      process_instance_id: null,
      observed_pid: null,
      observed_pgid: null,
      observed_start_token: null,
      termination_reason: "timeout",
      exit_code: null,
      exit_signal: null,
      output_available: true,
      stdout: { bytes: 0, digest, truncated: false },
      stderr: { bytes: 0, digest, truncated: false },
      observed_started_at: "2026-10-11T01:00:00.000Z",
      observed_finished_at: "2026-10-11T01:00:01.000Z",
      duration_ms: 1000,
    }),
  }
}

function verifierMalformedObservation(request: AnyNativeProcessRequest) {
  const protocol = JSON.parse(request.stdin.content)
  const expected = protocol.expected
  const stdout = JSON.stringify({
    schema: "goppi.verifier_response.v2",
    case_id: expected.case_id,
    run_id: expected.run_id,
    variant_id: expected.variant_id,
    config_hash: expected.config_hash,
    trace_digest: expected.trace_digest,
    verifier: expected.verifier,
    verifier_runtime_digest: expected.verifier_runtime_digest,
    outcome: { kind: "indeterminate", reason: "answer_malformed" },
  })
  return completedObservation(request, stdout)
}

function completedObservation(request: AnyNativeProcessRequest, stdout: string) {
  const digest = (value: string) =>
    `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
  const platform = process.platform === "darwin" ? "darwin" : "linux"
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
      platform,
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
      duration_ms: 1000,
    }),
  }
}

function claudeSuccessStream(sessionId: string): string {
  const output = { answer: "yes" }
  const toolUseId = "toolu_product_preview"
  return `${[
    {
      type: "system",
      subtype: "init",
      session_id: sessionId,
      tools: ["StructuredOutput"],
    },
    {
      type: "assistant",
      message: {
        model: EXAMPLE_MODEL,
        content: [
          {
            type: "tool_use",
            id: toolUseId,
            name: "StructuredOutput",
            input: output,
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: toolUseId,
            content: "formatter accepted",
          },
        ],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 2,
      session_id: sessionId,
      total_cost_usd: 0.0125,
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 3,
      },
      result: "unused prose",
      structured_output: output,
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

function piSuccessStream(answer: string): string {
  const system = {
    role: "system",
    content: "",
    sections: { fixture: null },
    toolsAdded: [],
    timestamp: 1,
  }
  const user = { role: "user", content: "fixture", timestamp: 2 }
  const message = {
    role: "assistant",
    content: [{ type: "text", text: answer }],
    api: "openai-responses",
    provider: "openai",
    model: "example-model-1",
    usage: {
      input: 11,
      output: 7,
      cacheRead: 2,
      cacheWrite: 3,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: 23,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
    },
    stopReason: "stop",
    timestamp: 0,
  }
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: system },
    { type: "message_end", message: system },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message },
    { type: "turn_end", message, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

function fakeClaudeExecutable(): string {
  return `#!/usr/bin/env node
const args=process.argv.slice(2);const index=args.indexOf("--session-id");const session=index<0?"":args[index+1];
if(args.includes("--bare")&&args.includes("--version")){process.stdout.write("2.1.283 (Claude Code)\\n");process.exit(0)}
if(process.env.ANTHROPIC_API_KEY!=="goppi-offline-canary-not-a-real-key"||process.env.ANTHROPIC_BASE_URL!=="http://127.0.0.1:43123")process.exit(9);
const promptIndex=args.indexOf("--system-prompt-file");const prompt=promptIndex<0?"":require("node:fs").readFileSync(args[promptIndex+1],"utf8");if(!prompt.includes("CLAUDE_HARNESS_SENTINEL_COMMAND"))process.exit(10);
const output={answer:"yes"};const id="toolu_product_preview";
const events=[
{type:"system",subtype:"init",session_id:session,tools:["StructuredOutput"]},
{type:"assistant",message:{model:"${EXAMPLE_MODEL}",content:[{type:"tool_use",id,name:"StructuredOutput",input:output}]}},
{type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content:"formatter accepted"}]}},
{type:"result",subtype:"success",is_error:false,num_turns:2,session_id:session,total_cost_usd:0.0125,usage:{input_tokens:11,output_tokens:7,cache_read_input_tokens:2,cache_creation_input_tokens:3},result:"unused prose",structured_output:output}
];process.stdout.write(events.map((event)=>JSON.stringify(event)).join("\\n")+"\\n");
`
}

function fakeClaudeAccountExecutable(): string {
  return fakeClaudeExecutable()
    .replace("#!/usr/bin/env node", `#!${process.execPath}`)
    .replace("2.1.283 (Claude Code)", "2.1.341 (Claude Code)")
    .replace(
      'if(process.env.ANTHROPIC_API_KEY!=="goppi-offline-canary-not-a-real-key"||process.env.ANTHROPIC_BASE_URL!=="http://127.0.0.1:43123")process.exit(9);',
      'if(args[0]==="auth"&&args[1]==="status"){const loggedIn=!require("node:fs").existsSync(process.env.CLAUDE_CONFIG_DIR+"/claude-logged-out");process.stdout.write(JSON.stringify({loggedIn,authMethod:"claude.ai",configDirectory:process.env.CLAUDE_CONFIG_DIR})+"\\n");process.exit(0)}if(!process.env.CLAUDE_CONFIG_DIR||process.env.ANTHROPIC_API_KEY)process.exit(9);',
    )
}

async function prepareClaudeHarness(root: string, sentinel: string) {
  await rm(join(root, "harness"), { recursive: true, force: true })
  await mkdir(join(root, "harness", "memory"), { recursive: true, mode: 0o700 })
  await writeFile(join(root, "harness", "system-prompt.md"), `${sentinel}\n`, { mode: 0o600 })
  await writeFile(join(root, "harness", "memory", "context.md"), "memory context\n", {
    mode: 0o600,
  })
}

function claudeBaselinePlan(
  fixture: Awaited<ReturnType<typeof createNativeAaFixture>>,
  planId: string,
  runner: ReturnType<typeof createClaudePreviewRunner>,
) {
  return {
    schema: "goppi.baseline_discovery_plan_authoring.v2" as const,
    plan_id: planId,
    approved_draft: fixture.authored.draft.content_digest,
    backend: "native" as const,
    runner,
    verifier: fixture.plan.verifier,
    resources: fixture.plan.resources,
    rollout_budget: {
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 1,
      reported_cost_is_not_provider_billing_cap: true as const,
    },
    retention_profile: "verdict_only" as const,
  }
}

function baselineGrant(alias: string, binding: string, attempts: number, cost: number) {
  return {
    schema: "goppi.baseline_execution_grant.v1" as const,
    authorization_id: `${alias}-grant`,
    run_alias: alias,
    input_binding_digest: binding,
    authorized_by: "baseline-test-reviewer",
    authorized_at: "2026-10-11T00:00:00.000Z",
    expires_at: "2026-10-12T00:00:00.000Z",
    max_fresh_runner_attempts: attempts,
    max_reported_cost_usd: cost,
    reported_cost_is_not_provider_billing_cap: true as const,
  }
}

function claudePreviewExecutorFactory(
  sentinel: string,
  observedRequests: AnyNativeProcessRequest[] = [],
): typeof nativeExecutor.createLocalNativeExecutor {
  return (config) => {
    const delegate = nativeExecutor.createLocalNativeExecutor(config)
    return {
      ...delegate,
      execute: async (request, options) => {
        observedRequests.push(request)
        if (request.operation === "conformance")
          return completedObservation(request, "2.1.283 (Claude Code)\n")
        if (request.operation !== "runner") return delegate.execute(request, options)
        const sessionIndex = request.argv.indexOf("--session-id")
        const sessionId = request.argv[sessionIndex + 1]
        const promptIndex = request.argv.indexOf("--system-prompt-file")
        const promptPath = request.argv[promptIndex + 1]
        if (
          sessionIndex < 0 ||
          sessionId === undefined ||
          promptIndex < 0 ||
          promptPath === undefined ||
          !(await readFile(promptPath, "utf8")).includes(sentinel)
        )
          throw new Error("missing bound Claude context")
        const stream = claudeSuccessStream(sessionId)
        options?.onStdoutChunk?.(new TextEncoder().encode(stream), "100")
        return completedObservation(request, stream)
      },
    }
  }
}
