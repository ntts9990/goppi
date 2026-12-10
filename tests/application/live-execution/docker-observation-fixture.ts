import {
  type DockerProcessRequestV1,
  type DockerTerminalReason,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"

const DIGEST = `sha256:${"a".repeat(64)}`

export function dockerObservationRequest(
  overrides: Partial<DockerProcessRequestV1> = {},
): DockerProcessRequestV1 {
  return {
    schema: "goppi.docker_process_request.v1",
    attempt_id: "observation-1",
    operation: "runner",
    image_repo_digest: `node@${DIGEST}`,
    executable: "/usr/local/bin/node",
    argv: [],
    working_directory: "/tmp",
    stdin: { content: "private-task-canary", max_bytes: 1024 },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 1000,
      docker_cli_timeout_ms: 1000,
      output_bytes: 1024,
      memory_bytes: 134217728,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16777216,
    },
    ...overrides,
  }
}

export function dockerObservationReceipt(
  request: DockerProcessRequestV1,
  reason: DockerTerminalReason = "timeout",
  outputAvailable = false,
) {
  const parsed = validateDockerProcessRequest(request)
  if (!parsed.ok) throw new Error("invalid test request")
  return sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: request.attempt_id,
    request_digest: parsed.requestDigest,
    image_repo_digest: request.image_repo_digest,
    image_id: DIGEST,
    platform: "linux",
    architecture: "arm64",
    container_id: null,
    termination_reason: reason,
    exit_code: reason === "completed" ? 0 : null,
    oom_killed: false,
    output_available: outputAvailable,
    stdout_digest: outputAvailable ? DIGEST : null,
    stderr_digest: outputAvailable ? DIGEST : null,
    observed_started_at: "2026-09-09T00:00:00.000Z",
    observed_finished_at: "2026-09-09T00:00:01.000Z",
    duration_ms: 1000,
  })
}
