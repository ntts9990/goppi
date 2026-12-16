import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  type ArmExecutionInput,
  type ArmProcessFact,
  executeLocalArm,
} from "../../../src/application/live-execution/arm-execution.js"
import { LocalDockerStageError } from "../../../src/application/live-execution/paired-errors.js"
import { materializePiProfileForDescriptor } from "../../../src/application/live-execution/pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import {
  approveLocalEvalset,
  authorLocalEvalset,
  loadLocalPrivateCases,
} from "../../../src/evalset/local-authoring.js"
import {
  type DockerProcessRequest,
  type LocalDockerExecutor,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { PI_SELECTION } from "../../support/provider-selection.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const IMAGE = `node@${DIGEST}`
const SECRET = "provider-live-key-0123456789abcdef"
const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("paired execution leak guard", () => {
  it("records the runner observation when the resolved key stays out of the output", async () => {
    const fixture = await piFixture()
    const facts: ArmProcessFact<"candidate", 1>[] = []

    const result = await executeLocalArm({
      ...fixture.input,
      execute: piExecutor("a clean answer"),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    })

    expect(result.kind).toBe("completed")
    expect(facts.some((fact) => fact.operation === "runner")).toBe(true)
  })

  it("stops the run without persisting the observation when the key appears in the answer", async () => {
    const fixture = await piFixture()
    const facts: ArmProcessFact<"candidate", 1>[] = []

    const failure = await executeLocalArm({
      ...fixture.input,
      execute: piExecutor(`leaked ${SECRET} here`),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    }).catch((cause: unknown) => cause)

    expect(failure).toBeInstanceOf(LocalDockerStageError)
    expect((failure as LocalDockerStageError).code).toBe("CREDENTIAL_LEAK_DETECTED")
    expect((failure as LocalDockerStageError).cleanup).toBe("removed")
    expect(facts).toEqual([])
  })

  it("stops the run when the key appears only in the raw process streams", async () => {
    const fixture = await piFixture()
    const facts: ArmProcessFact<"candidate", 1>[] = []

    const failure = await executeLocalArm({
      ...fixture.input,
      execute: piExecutor("a clean answer", `boot log ${SECRET}`),
      recordObservation: (fact) => {
        facts.push(fact)
      },
    }).catch((cause: unknown) => cause)

    expect(failure).toBeInstanceOf(LocalDockerStageError)
    expect((failure as LocalDockerStageError).code).toBe("CREDENTIAL_LEAK_DETECTED")
    expect((failure as LocalDockerStageError).cleanup).toBe("removed")
    expect(facts).toEqual([])
  })

  it("stops the run when the key reaches the streams only in a form the scan decodes", async () => {
    const basic = Buffer.from(`user:${SECRET}`).toString("base64")
    for (const stderr of [
      `curl: > Authorization: Basic ${basic}\n`,
      `\u001b[31m${SECRET.slice(0, 12)}\u001b[0m${SECRET.slice(12)}\n`,
      `{"env":"${[...SECRET].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"}\n`,
    ]) {
      const fixture = await piFixture()
      const facts: ArmProcessFact<"candidate", 1>[] = []
      const failure = await executeLocalArm({
        ...fixture.input,
        execute: piExecutor("a clean answer", stderr),
        recordObservation: (fact) => {
          facts.push(fact)
        },
      }).catch((cause: unknown) => cause)

      expect(failure).toBeInstanceOf(LocalDockerStageError)
      expect((failure as LocalDockerStageError).code).toBe("CREDENTIAL_LEAK_DETECTED")
      expect(facts).toEqual([])
    }
  })
})

async function piFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-credential-leak-"))
  roots.add(root)
  const authored = await authorLocalEvalset(
    root,
    {
      schema: "goppi.evalset_authoring_spec.v1",
      evalset_id: "credential-leak-v1",
      created_at: "2026-09-14T00:00:00Z",
      classification: "synthetic_fixture",
      split_policy: {
        schema: "goppi.split_policy.v1",
        algorithm: "sha256_threshold_v1",
        salt: "stage-evalset-v1",
        confirm_fraction: 0.5,
      },
      cases: Array.from({ length: 4 }, (_, index) => {
        const caseId = `leak-${index + 1}`
        return {
          case_id: caseId,
          family: "credential-leak",
          instruction: JSON.stringify({ case_id: caseId }),
          verifier: { verifier_id: "leak-verifier-v1", outcome: "binary" as const },
          budget: { max_steps: 4, max_tokens: 1_024, max_cost_usd: 1, timeout_ms: 5_000 },
          source: { kind: "synthetic" as const, reference: `leak/${caseId}` },
          verifier_body: JSON.stringify({ expected: caseId }),
        }
      }),
    },
    { hasEarlierDraft: async () => false },
  )
  const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "leak-reviewer-v1",
    decided_at: "2026-09-14T01:00:00Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: authored.public_case_ids,
  })
  const privateCases = await loadLocalPrivateCases(root, approved, "held_in")
  const snapshot = {
    bind: {
      source_leaf_relative: ".goppi/workspaces/leak/candidate" as const,
      source_digest: DIGEST,
      target: "/goppi/harness" as const,
      mode: "readonly" as const,
    },
    harness_version: DIGEST,
    manifest: {
      system_prompt: DIGEST,
      tool_descriptions: DIGEST,
      tool_implementations: DIGEST,
      middleware: DIGEST,
      skills: DIGEST,
      subagents: DIGEST,
      memory: DIGEST,
    },
    files: [],
  }
  const profile = materializePiProfileForDescriptor(PI_1_8_0_PROFILE_DESCRIPTOR, {
    ...PI_SELECTION,
    model: "example-model-1",
    maxTokens: 1_024,
    systemPromptPaths: [],
    extensionPaths: [],
    skillPaths: [],
  })
  const input: ArmExecutionInput<"candidate", 1> = {
    projectRoot: root,
    approved,
    privateCases: privateCases.slice(0, 1),
    arm: "candidate",
    armPosition: 1,
    harness: snapshot,
    runner: {
      profile: "pi_1_8_0",
      image_repo_digest: IMAGE,
      executable: "/bin/sh",
      network: "bridge",
      model: "example-model-1",
      ordinary_environment_names: [],
      credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
      pi_resources: { extension_entrypoints: [] },
    },
    verifier: {
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node",
      argv: ["-e", "verifier"],
      protocol: "json_stdio_v2",
      network: "none",
    },
    resources: {
      workload_timeout_ms: 10_000,
      docker_cli_timeout_ms: 5_000,
      output_bytes: 65_536,
      memory_bytes: 134_217_728,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16_777_216,
      work_tmpfs_bytes: 16_777_216,
    },
    identity: {
      evidenceRunId: DIGEST,
      progressRunId: DIGEST,
      logicalStage: "held_in",
      projectConfigDigest: DIGEST,
      harness: { harnessVersion: DIGEST, manifest: snapshot.manifest },
      attemptId: (caseId, operation) =>
        calculateLengthPrefixedSha256(["leak-test", "candidate", "1", caseId, operation]).slice(7),
    },
    verifierVariantIds: ["baseline", "candidate"],
    budget: { maxRunnerAttempts: 40, maxCostUsd: 100 },
    budgetLedger: {
      attempts: 0,
      piReportedCostUsd: 0,
      attemptIds: new Set(),
      usageKnownAttemptIds: new Set(),
      costUnknown: false,
      pendingTransportOutage: undefined,
      consecutiveTransportFailures: 0,
      transportFailures: 0,
      transportWaitedSeconds: 0,
    },
    piProfilesByCaseId: new Map(
      approved.evalset.cases.map((evalCase) => [evalCase.case_id, profile]),
    ),
    privateEnvironment: () => ({ EXAMPLE_PROVIDER_API_KEY: SECRET }),
    execute: piExecutor("a clean answer"),
  }
  return { input }
}

function piExecutor(assistantText: string, stderr = ""): LocalDockerExecutor {
  return {
    execute: async (request, options) => {
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) throw new Error(validated.code)
      const stdout =
        request.operation === "runner" ? piLiveStdout(assistantText) : verifierResponse(request)
      if (request.operation === "runner") {
        options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "1000")
      }
      return {
        kind: "observed",
        process: { kind: "completed", exitCode: 0 },
        output: capturedOutput(stdout, stderr),
        cleanup: "removed",
        receipt: sealDockerProcessReceipt({
          schema: "goppi.docker_process_receipt.v1",
          evidence_class: "trusted_local_operator_observation",
          attempt_id: request.attempt_id,
          request_digest: validated.requestDigest,
          image_repo_digest: request.image_repo_digest,
          image_id: DIGEST,
          platform: "linux",
          architecture: "amd64",
          container_id: null,
          termination_reason: "completed",
          exit_code: 0,
          oom_killed: false,
          output_available: true,
          stdout_digest: DIGEST,
          stderr_digest: DIGEST,
          observed_started_at: "2026-09-14T00:00:00.000Z",
          observed_finished_at: "2026-09-14T00:00:01.000Z",
          duration_ms: 1_000,
        }),
      }
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true }),
  }
}

function piLiveStdout(text: string): string {
  const usage = {
    input: 11,
    output: 7,
    cacheRead: 2,
    cacheWrite: 3,
    cacheWrite1h: 1,
    reasoning: 4,
    totalTokens: 23,
    cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
  }
  const message = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai",
    model: "model-id",
    usage,
    stopReason: "stop",
    timestamp: 0,
  }
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message },
    { type: "turn_end", message, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

function verifierResponse(request: DockerProcessRequest): string {
  const protocol = JSON.parse(request.stdin.content)
  return JSON.stringify({
    schema: "goppi.verifier_response.v2",
    case_id: protocol.expected.case_id,
    run_id: protocol.expected.run_id,
    variant_id: protocol.expected.variant_id,
    config_hash: protocol.expected.config_hash,
    trace_digest: protocol.expected.trace_digest,
    verifier: protocol.expected.verifier,
    verifier_runtime_digest: protocol.expected.verifier_runtime_digest,
    outcome: { kind: "binary", value: true },
  })
}
