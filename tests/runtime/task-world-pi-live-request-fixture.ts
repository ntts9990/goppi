import { createHash } from "node:crypto"

import type { TaskWorldLivePolicyModel } from "../../src/contracts/task-world-execution-v2.js"
import type {
  TaskWorldBaseFile,
  TaskWorldWorkspaceIdentity,
} from "../../src/runtime/docker-contracts.js"
import {
  buildTaskWorldPiDockerRequestV6,
  type TaskWorldPiDockerRequestV6,
} from "../../src/runtime/docker-pi-live-contracts.js"
import {
  EXAMPLE_CREDENTIAL_ENV,
  EXAMPLE_ENDPOINT,
  EXAMPLE_MODEL,
} from "../support/provider-selection.js"

export const TASK_WORLD_PI_LIVE_FIXTURE_TASK_ID = `task-${"e".repeat(32)}`
/** Request data for contract tests; a test that starts containers passes its own paths. */
const UNBOUND_ROOT = "/nonexistent/goppi-pi-live-unit"

/** A complete v6 request from the product builder, with fixture defaults for each input. */
export function taskWorldPiLiveRequest(
  input: Readonly<{
    attemptId?: string
    /** The policy's model; the live model unless a test reads a retired one. */
    model?: TaskWorldLivePolicyModel
    /** The policy's declared HTTPS OpenAI-compatible endpoint and credential variable. */
    endpoint?: string
    credentialName?: string
    workspacePath?: string
    workspaceIdentity?: TaskWorldWorkspaceIdentity
    baseFiles?: readonly TaskWorldBaseFile[]
    allowedWritePaths?: readonly string[]
    allowedNewPaths?: readonly string[]
    controlsPath?: string
    controlsIdentity?: TaskWorldWorkspaceIdentity
    modelsSha256?: string
    settingsSha256?: string
    candidateImage?: string
    gatewayImage?: string
    instruction?: string
    workloadTimeoutMs?: number
    dockerCliTimeoutMs?: number
    requestTimeoutMs?: number
    maxRequests?: number
  }> = {},
): TaskWorldPiDockerRequestV6 {
  const attemptId = input.attemptId ?? `pi-${"f".repeat(32)}`
  const workloadTimeoutMs = input.workloadTimeoutMs ?? 60_000
  const dockerCliTimeoutMs = input.dockerCliTimeoutMs ?? 20_000
  return buildTaskWorldPiDockerRequestV6({
    attemptId,
    taskId: TASK_WORLD_PI_LIVE_FIXTURE_TASK_ID,
    policyDigest: sha256("policy-v2"),
    claimDigest: sha256("claim-v2"),
    instructionDigest: sha256("instruction"),
    model: input.model ?? EXAMPLE_MODEL,
    endpoint: input.endpoint ?? EXAMPLE_ENDPOINT,
    credentialName: input.credentialName ?? EXAMPLE_CREDENTIAL_ENV,
    instruction: input.instruction ?? "Change src/state.js from broken to fixed.",
    workspace: {
      canonicalPath: input.workspacePath ?? `${UNBOUND_ROOT}/${attemptId}/workspace`,
      identity: input.workspaceIdentity ?? { dev: "1", ino: "2", uid: 501, gid: 20, mode: 16832 },
      baseFiles: input.baseFiles ?? [
        {
          path: "src/state.js",
          mode: "100644",
          sha256: `sha256:${"1".repeat(64)}`,
          size_bytes: 30,
        },
      ],
      allowedWritePaths: input.allowedWritePaths ?? ["src/state.js"],
      allowedNewPaths: input.allowedNewPaths ?? ["src/new.js"],
    },
    controls: {
      canonicalPath: input.controlsPath ?? `${UNBOUND_ROOT}/${attemptId}/controls`,
      identity: input.controlsIdentity ?? { dev: "1", ino: "3", uid: 501, gid: 20, mode: 16877 },
      modelsSha256: input.modelsSha256 ?? sha256("models"),
      settingsSha256: input.settingsSha256 ?? sha256("settings"),
    },
    candidateImage: input.candidateImage ?? `goppi-pi@sha256:${"c".repeat(64)}`,
    gatewayImage: input.gatewayImage ?? `node@sha256:${"d".repeat(64)}`,
    gateway: {
      maxRequests: input.maxRequests ?? 4,
      maxRequestBytes: 256 * 1024,
      maxOutputTokens: 128,
      requestTimeoutMs: input.requestTimeoutMs ?? 20_000,
      deadlineMs: workloadTimeoutMs + dockerCliTimeoutMs + 60_000,
    },
    limits: {
      workload_timeout_ms: workloadTimeoutMs,
      docker_cli_timeout_ms: dockerCliTimeoutMs,
      candidate: {
        memory_bytes: 768 * 1024 * 1024,
        cpu_count: 1,
        pids: 256,
        output_bytes: 1024 * 1024,
        tmpfs_bytes: 64 * 1024 * 1024,
      },
      gateway: { memory_bytes: 128 * 1024 * 1024, cpu_count: 1, pids: 64, output_bytes: 64 * 1024 },
      relay: { memory_bytes: 64 * 1024 * 1024, cpu_count: 1, pids: 32 },
    },
  })
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}
