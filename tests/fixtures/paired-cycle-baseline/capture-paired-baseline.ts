// Synthetic neutral Pi 1.8.0 baseline-discovery capture for the current fixture contract.
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  executeBaselineDiscovery,
  prepareBaselineDiscovery,
} from "./src/application/baseline-discovery/service.js"
import { initializeProject } from "./src/application/init.js"
import { baselineFailureSource } from "./src/application/live-execution/baseline-failure-source-binding.js"
import { readNativePiBaseIdentityForProfile } from "./src/application/live-execution/native-pi-identity.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "./src/application/live-execution/pi-profile-descriptor.js"
import { importLocalProposal } from "./src/application/live-execution/proposal-import.js"
import { storeLocalReference } from "./src/application/live-execution/references.js"
import { canonicalJson } from "./src/content-addressing/canonical-json.js"
import { approveLocalEvalset, authorLocalEvalset } from "./src/evalset/local-authoring.js"
import { assignSplit } from "./src/evalset/split.js"
import { ensurePrivateProjectJsonTemplate } from "./src/project/artifacts.js"
import { enrollProjectDataIdentity } from "./src/project/project-identity-store.js"
import { CapturedStream } from "./src/runtime/captured-stream.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "./src/runtime/native-contracts.js"
import { createLocalNativeExecutor } from "./src/runtime/native-executor.js"

const root = "/private/tmp/goppi-paired-baseline-capture/project"
const RUN_ALIAS = "pi-baseline"
const PROPOSAL_ALIAS = "reviewed-proposal"
const SPEC_PATH = ".goppi/authoring/reviewed-proposal-v2.json"
const FIXTURE_KEY_HEX = "11".repeat(32)

await rm(root, { recursive: true, force: true })
await mkdir(join(root, "harness/tools"), { recursive: true, mode: 0o700 })
await writeFile(
  join(root, "harness/tools/task-runner.mjs"),
  [
    "export function runTask(instruction){",
    "// GOPPI:EVOLVE:runner:START",
    'return "recorded-baseline-failure"',
    "// GOPPI:EVOLVE:runner:END",
    "}",
    "",
  ].join("\n"),
)
await initializeProject(root, "./harness")
// The published fixture key replaces the random key a first write would generate.
await ensurePrivateProjectJsonTemplate(root, ".goppi/local-integrity/key.json", {
  schema: "goppi.local_integrity_key.v1",
  key_hex: FIXTURE_KEY_HEX,
})
const split = {
  schema: "goppi.split_policy.v1" as const,
  algorithm: "sha256_threshold_v1" as const,
  salt: "aa-service-fixture",
  confirm_fraction: 0.5,
}
const candidates = Array.from({ length: 32 }, (_, n) => `aa-case-${String(n).padStart(3, "0")}`)
const ids = [
  ...candidates.filter((id) => assignSplit(id, split) === "explore").slice(0, 2),
  ...candidates.filter((id) => assignSplit(id, split) === "confirm").slice(0, 1),
].sort()
const authored = await authorLocalEvalset(root, {
  schema: "goppi.evalset_authoring_spec.v1",
  evalset_id: "paired-cycle-baseline-fixture",
  created_at: "2026-09-13T00:00:00Z",
  classification: "synthetic_fixture",
  split_policy: split,
  cases: ids.map((caseId) => ({
    case_id: caseId,
    family: "local-aa-conformance",
    instruction: JSON.stringify({ answer: `answer:${caseId}` }),
    verifier: { verifier_id: "local-aa-verifier-v1", outcome: "binary" as const },
    budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 10_000 },
    source: { kind: "synthetic" as const, reference: caseId },
    verifier_body: JSON.stringify({ expected: `answer:${caseId}` }),
  })),
})
const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
  schema: "goppi.evalset_approval_spec.v1",
  decision: "approved",
  reviewer_id: "paired-cycle-fixture-reviewer",
  decided_at: "2026-09-13T01:00:00Z",
  case_ids: authored.public_case_ids,
  leakage_checklist: {
    no_solution_diffs: true,
    no_hidden_verifier_in_authoring: true,
    split_fixed_before_candidate_results: true,
    private_confirm_separated: true,
  },
})
await enrollProjectDataIdentity(root)
const exploreCaseIds = [...approved.partition.explore_case_ids]
const failedCaseId = exploreCaseIds[0]
if (exploreCaseIds.length !== 2 || failedCaseId === undefined)
  throw new Error("expected two explore cases")
const executable = {
  path: process.execPath,
  content_digest: `sha256:${createHash("sha256")
    .update(await readFile(process.execPath))
    .digest("hex")}`,
}
const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
const verifierScript = [
  "const fs=require('node:fs');const r=JSON.parse(fs.readFileSync(0,'utf8'));const e=r.expected;",
  "const ok=r.task.assistant_output===JSON.parse(r.material.verifierBody).expected;",
  "process.stdout.write(JSON.stringify({schema:'goppi.verifier_response.v2',case_id:e.case_id,run_id:e.run_id,variant_id:e.variant_id,config_hash:e.config_hash,trace_digest:e.trace_digest,verifier:e.verifier,verifier_runtime_digest:e.verifier_runtime_digest,outcome:{kind:'binary',value:ok}}));",
].join("")
const preparation = await prepareBaselineDiscovery({
  projectRoot: root,
  alias: RUN_ALIAS,
  plan: {
    schema: "goppi.baseline_discovery_plan_authoring.v2",
    plan_id: `${RUN_ALIAS}-plan`,
    approved_draft: authored.draft.content_digest,
    backend: "native",
    runner: {
      profile: "pi_1_8_0",
      executable,
      profile_identity_digest: identity.base_profile_identity_digest,
      provider: "example-provider",
      model: "example-model-1",
      ordinary_environment_names: [],
      credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
      pi_resources: { extension_entrypoints: ["harness/tools/task-runner.mjs"] },
    },
    verifier: {
      executable,
      profile_identity_digest: `sha256:${"b".repeat(64)}`,
      argv: ["-e", verifierScript],
      protocol: "json_stdio_v2",
    },
    resources: {
      workload_timeout_ms: 20_000,
      termination_grace_ms: 100,
      stdout_bytes: 65_536,
      stderr_bytes: 65_536,
    },
    rollout_budget: {
      max_fresh_runner_attempts: exploreCaseIds.length,
      max_reported_cost_usd: 1,
      reported_cost_is_not_provider_billing_cap: true,
    },
    retention_profile: "audit_private",
  },
})
const result = await executeBaselineDiscovery({
  projectRoot: root,
  alias: RUN_ALIAS,
  authorization: {
    schema: "goppi.baseline_execution_grant.v1",
    authorization_id: `${RUN_ALIAS}-grant`,
    run_alias: RUN_ALIAS,
    input_binding_digest: preparation.input_binding_digest,
    authorized_by: "paired-cycle-fixture-reviewer",
    authorized_at: "2026-10-11T00:00:00.000Z",
    expires_at: "2026-10-12T00:00:00.000Z",
    max_fresh_runner_attempts: exploreCaseIds.length,
    max_reported_cost_usd: 1,
    reported_cost_is_not_provider_billing_cap: true,
  },
  now: new Date("2026-10-11T01:00:00.000Z"),
  resolvePrivateEnvironment: async () => ({
    EXAMPLE_PROVIDER_API_KEY: "synthetic-local-test-key-000001",
  }),
  createExecutor: (options) => {
    const delegate = createLocalNativeExecutor(options)
    return {
      ...delegate,
      execute: async (request: AnyNativeProcessRequest, executionOptions) => {
        if (request.operation !== "runner") return delegate.execute(request, executionOptions)
        // No model is contacted: one explore case answers wrongly, the other correctly.
        const task = JSON.parse(request.stdin.content) as { answer: string }
        const answer =
          task.answer === `answer:${failedCaseId}` ? "recorded-baseline-failure" : task.answer
        const stdout = piStdout(answer)
        executionOptions?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
        return completedObservation(request, stdout)
      },
    }
  },
})
if (result.status !== "complete") throw new Error("baseline did not complete")
const spec = {
  schema: "goppi.proposal_import_spec.v2",
  proposal_id: PROPOSAL_ALIAS,
  created_at: "2026-10-12T00:00:00.000Z",
  failure_summary: {
    summary_id: "reviewed-baseline-failure",
    evidence_strength: "strong",
    failure_code: "binary_task_failure",
    hypothesis: "The reviewed baseline runner behavior fails the selected case.",
    baseline_failure: { run: RUN_ALIAS, case_id: failedCaseId },
  },
  target: {
    component: "tool_implementations",
    path: "harness/tools/task-runner.mjs",
    evolve_block: {
      id: "runner",
      start_marker: "// GOPPI:EVOLVE:runner:START",
      end_marker: "// GOPPI:EVOLVE:runner:END",
    },
    replacement: "return JSON.parse(instruction).answer",
  },
  prediction: {
    benefit: "The selected explore case should return its declared answer.",
    regressions: [
      { risk: "Other explore behavior may change.", case_ids: [`explore:${failedCaseId}`] },
    ],
  },
  rollout_budget: { max_runs: 100, max_cost_usd: 1 },
  provider: { configuration_label: "reviewed-import" },
}
await ensurePrivateProjectJsonTemplate(root, SPEC_PATH, spec)
const imported = await importLocalProposal(root, spec, baselineFailureSource)
if (imported.kind !== "proposal") throw new Error("proposal declined")
await storeLocalReference(root, "proposal", PROPOSAL_ALIAS, imported.artifact.content_digest)
console.log(
  canonicalJson({
    run_alias: RUN_ALIAS,
    failed_case_id: failedCaseId,
    explore_case_ids: exploreCaseIds,
    result_digest: result.content_digest,
    proposal_digest: imported.artifact.content_digest,
  }),
)

function completedObservation(request: AnyNativeProcessRequest, stdout: string) {
  const digest = (value: string) =>
    `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
  return {
    kind: "observed" as const,
    process: { kind: "completed" as const, exitCode: 0, stdout, stderr: "" },
    output: {
      stdout: CapturedStream.of(Buffer.from(stdout, "utf8")),
      stderr: CapturedStream.EMPTY,
    },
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

function piStdout(answer: string): string {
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
    api: "openai-responses",
    provider: "example-provider",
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
