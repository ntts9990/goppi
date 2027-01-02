import { createHash } from "node:crypto"

import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "../../src/application/baseline-discovery/service.js"
import { readNativePiBaseIdentityForProfile } from "../../src/application/live-execution/native-pi-identity.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import type { PiDeclaredModel } from "../../src/contracts/pi-declared-model.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import { capturedOutput } from "../runtime/captured-output.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

/** A synthetic native baseline with its grant, before it runs. The caller removes `fixture.root`. */
export async function prepareDeterministicBaseline(
  alias: string,
  options: Readonly<{
    exploreCases?: number
    /** Changes the project before the baseline freezes its harness. */
    prepareHarness?: (root: string) => Promise<void>
    /** Changes the code of the verifier. */
    verifierCode?: (code: string) => string
  }> = {},
) {
  const created = await createNativeAaFixture(options)
  const fixture = { ...created, plan: withVerifierCode(created.plan, options.verifierCode) }
  await options.prepareHarness?.(fixture.root)
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan: baselinePlan(fixture, alias),
  })
  return {
    fixture,
    preparation,
    execution: {
      projectRoot: fixture.root,
      alias,
      authorization: baselineGrant(
        alias,
        preparation.input_binding_digest,
        preparation.approved.explore_case_ids.length,
        0,
      ),
      now: new Date("2026-10-11T01:00:00.000Z"),
    },
  }
}

/** The plan with a changed text after the `-e` of its verifier. */
export function withVerifierCode<T extends { verifier: { argv: readonly string[] } }>(
  plan: T,
  change: (code: string) => string = (code) => code,
): T {
  const { argv } = plan.verifier
  const at = argv.indexOf("-e") + 1
  if (at === 0) throw new Error("The verifier has no -e")
  return {
    ...plan,
    verifier: {
      ...plan.verifier,
      argv: argv.map((value, index) => (index === at ? change(value) : value)),
    },
  }
}

/** Run a synthetic native baseline to its terminal state. The caller removes `fixture.root`. */
export async function createDeterministicBaseline(
  alias: string,
  options: Readonly<{ exploreCases?: number }> = {},
) {
  const { fixture, execution } = await prepareDeterministicBaseline(alias, options)
  await executeBaselineDiscovery(execution)
  return { fixture, alias }
}

/**
 * What Pi reports with one answer. It reports 0 for a price or a usage that it does not know.
 * `costUsd` is a cost that the provider stated. `responseModel` is another model name that the
 * provider reported.
 */
type PiResponse = Readonly<{
  costUsd?: number
  inputTokens?: number
  outputTokens?: number
  responseModel?: unknown
}>

/**
 * Run a synthetic `openai_compatible` baseline to its terminal state. No Pi process starts: each
 * runner call returns a recorded stream with the next response. The caller removes `fixture.root`.
 * Without a declared model, the endpoint is the one that states its own cost.
 */
export async function createPiBaseline(
  alias: string,
  responses: readonly PiResponse[],
  declaredModel?: PiDeclaredModel,
  options: Readonly<{
    extensions?: readonly string[]
    prepareHarness?: (root: string) => Promise<void>
  }> = {},
) {
  const fixture = await createNativeAaFixture({ maxCostUsd: 1, exploreCases: responses.length })
  await options.prepareHarness?.(fixture.root)
  const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
  const maxCost = 1
  const plan = baselinePlan(fixture, alias)
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan: {
      ...plan,
      schema: "goppi.baseline_discovery_plan_authoring.v2",
      runner: {
        profile: "pi_1_8_0",
        executable: fixture.plan.runner.executable,
        profile_identity_digest: identity.base_profile_identity_digest,
        provider: "openai_compatible",
        endpoint:
          declaredModel === undefined
            ? "https://openrouter.ai/api/v1"
            : "https://models.example.com/v1",
        ...(declaredModel === undefined ? {} : { declared_model: declaredModel }),
        model: "example-model-1",
        ordinary_environment_names: [],
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: options.extensions ?? [] },
      },
      rollout_budget: { ...plan.rollout_budget, max_reported_cost_usd: maxCost },
    },
  })
  const nextResponse = responses.values()
  await executeBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    authorization: baselineGrant(
      alias,
      preparation.input_binding_digest,
      preparation.approved.explore_case_ids.length,
      maxCost,
    ),
    now: new Date("2026-10-11T01:00:00.000Z"),
    resolvePrivateEnvironment: async () => ({
      EXAMPLE_PROVIDER_API_KEY: "synthetic-credential-only",
    }),
    createExecutor: (config) => {
      const delegate = createLocalNativeExecutor(config)
      return {
        ...delegate,
        execute: async (request, options) => {
          if (request.operation !== "runner") return delegate.execute(request, options)
          const stdout = piBaselineStdout(
            String(JSON.parse(request.stdin.content).answer),
            nextResponse.next().value,
          )
          options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
          return completedObservation(request, stdout)
        },
      }
    },
  })
  return { fixture, alias }
}

export function baselinePlan(
  fixture: Awaited<ReturnType<typeof createNativeAaFixture>>,
  alias: string,
) {
  return {
    schema: "goppi.baseline_discovery_plan_authoring.v1" as const,
    plan_id: `${alias}-plan`,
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
    retention_profile: "audit_private" as const,
  }
}

export function baselineGrant(alias: string, binding: string, attempts: number, cost: number) {
  return {
    schema: "goppi.baseline_execution_grant.v1" as const,
    authorization_id: `${alias}-grant`,
    run_alias: alias,
    input_binding_digest: binding,
    authorized_by: "exchange-v2-test-reviewer",
    authorized_at: "2026-10-11T00:00:00.000Z",
    expires_at: "2026-10-12T00:00:00.000Z",
    max_fresh_runner_attempts: attempts,
    max_reported_cost_usd: cost,
    reported_cost_is_not_provider_billing_cap: true as const,
  }
}

/** The result of one process that wrote this output and ended normally. */
export function completedObservation(request: AnyNativeProcessRequest, stdout: string) {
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

/** A Pi event stream with one answer. */
export function piBaselineStdout(
  answer: string,
  { costUsd, inputTokens = 1, outputTokens = 1, responseModel }: PiResponse = {},
): string {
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
    ...(responseModel === undefined ? {} : { responseModel }),
    usage: {
      input: inputTokens,
      output: outputTokens,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: inputTokens + outputTokens,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: costUsd ?? 0,
        ...(costUsd === undefined ? {} : { totalFromProvider: true }),
      },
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
