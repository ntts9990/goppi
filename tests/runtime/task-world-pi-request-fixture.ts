import { createHash } from "node:crypto"

import { assembleTaskWorldPiRequest } from "../../src/application/task-world/execution-request.js"
import type {
  TaskWorldBaseFile,
  TaskWorldPiDockerRequestV5,
  TaskWorldWorkspaceIdentity,
} from "../../src/runtime/docker-contracts.js"
import type { DockerUserNamespace } from "../../src/runtime/docker-user-namespace.js"
import type { TaskWorldPiFixtureStep } from "../../src/runtime/task-world-pi-gateway-source.js"

export const TASK_WORLD_PI_FIXTURE_TASK_ID = `task-${"a".repeat(32)}`
/**
 * The default workspace and controls live under a root no host has, with identities no directory
 * has: they are request data for contract tests. A test that starts a container passes its own.
 */
const UNBOUND_ROOT = "/nonexistent/goppi-pi-unit"

/** A complete v5 request from the product assembler, with fixture defaults for each input. */
export function taskWorldPiRequest(
  input: Readonly<{
    attemptId?: string
    profile?: TaskWorldPiDockerRequestV5["profile"]
    workspacePath?: string
    workspaceIdentity?: TaskWorldWorkspaceIdentity
    baseFiles?: readonly TaskWorldBaseFile[]
    allowedWritePaths?: readonly string[]
    allowedNewPaths?: readonly string[]
    controlsPath?: string
    controlsIdentity?: TaskWorldWorkspaceIdentity
    modelsSha256?: string
    settingsSha256?: string
    user?: Readonly<{ uid: number; gid: number }>
    userNamespace?: DockerUserNamespace
    candidateImage?: string
    gatewayImage?: string
    fixture?: readonly TaskWorldPiFixtureStep[]
    instruction?: string
    workloadTimeoutMs?: number
    dockerCliTimeoutMs?: number
    deadlineMs?: number
    maxRequests?: number
  }> = {},
): TaskWorldPiDockerRequestV5 {
  const attemptId = input.attemptId ?? `pi-${"b".repeat(32)}`
  const workloadTimeoutMs = input.workloadTimeoutMs ?? 30_000
  return assembleTaskWorldPiRequest({
    profile: input.profile ?? "pi_socket_fixture_v1",
    attemptId,
    taskId: TASK_WORLD_PI_FIXTURE_TASK_ID,
    policyDigest: sha256("policy"),
    claimDigest: sha256("claim"),
    instructionDigest: sha256("instruction"),
    model: "example-model-1",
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
    user: input.user ?? { uid: 501, gid: 20 },
    ...(input.userNamespace === undefined ? {} : { userNamespace: input.userNamespace }),
    candidateImage: input.candidateImage ?? `goppi-pi@sha256:${"c".repeat(64)}`,
    gatewayImage: input.gatewayImage ?? `node@sha256:${"d".repeat(64)}`,
    fixture: input.fixture ?? [
      {
        kind: "tool_call",
        tool: "write",
        arguments: { path: "src/state.js", content: "export const state = 'fixed'\n" },
      },
      { kind: "final", text: "done" },
    ],
    gateway: {
      maxRequests: input.maxRequests ?? 4,
      maxRequestBytes: 256 * 1024,
      maxOutputTokens: 128,
      deadlineMs: input.deadlineMs ?? workloadTimeoutMs + 60_000,
    },
    limits: {
      workload_timeout_ms: workloadTimeoutMs,
      docker_cli_timeout_ms: input.dockerCliTimeoutMs ?? 20_000,
      candidate: {
        memory_bytes: 512 * 1024 * 1024,
        cpu_count: 1,
        pids: 256,
        output_bytes: 1024 * 1024,
        tmpfs_bytes: 64 * 1024 * 1024,
      },
      gateway: {
        memory_bytes: 128 * 1024 * 1024,
        cpu_count: 1,
        pids: 64,
        output_bytes: 64 * 1024,
      },
    },
  })
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}
