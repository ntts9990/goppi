import type { TaskWorldDockerRequestV4 } from "../../src/runtime/docker-contracts.js"

const common = {
  schema: "goppi.docker_process_request.v4",
  attempt_id: "calibration-1",
  image_repo_digest: `node@sha256:${"a".repeat(64)}`,
  executable: "/usr/local/bin/node",
  argv: ["--input-type=module", "-e", "source"] as const,
  working_directory: "/work",
  stdin: { content: "", max_bytes: 1 },
  environment: {},
  network: "none",
  limits: {
    workload_timeout_ms: 1_000,
    docker_cli_timeout_ms: 1_000,
    output_bytes: 1_024,
    memory_bytes: 64 * 1024 * 1024,
    cpu_count: 1,
    pids: 8,
    tmpfs_bytes: 1024 * 1024,
  },
  profile: "node_esm_json_verdict.v1",
  user: { uid: 65532, gid: 65532 },
  test: {
    source_kind: "caller_declared_private_test",
    source_leaf_relative: "calibration-1/test/test.mjs",
    canonical_path: "/workspace/calibration-1/test/test.mjs",
    identity: { dev: "1", ino: "3", uid: 501, gid: 20, mode: 33060 },
    size_bytes: 1,
    sha256: `sha256:${"b".repeat(64)}`,
    declared_candidate_digest: `sha256:${"c".repeat(64)}`,
    declared_seal_digest: `sha256:${"d".repeat(64)}`,
    binding_provenance: "caller_supplied_unverified",
    target: "/goppi/acceptance/test.mjs",
    mode: "readonly",
  },
} as const

const workspace = {
  source_provenance: "caller_supplied_locally_checked",
  source_leaf_relative: "calibration-1/workspace",
  canonical_path: "/workspace/calibration-1/workspace",
  identity: { dev: "1", ino: "2", uid: 501, gid: 20, mode: 16877 },
  task_id: `task-${"a".repeat(32)}`,
  test_id: `test-${"b".repeat(32)}`,
  inventory_digest: `sha256:${"e".repeat(64)}`,
  files: [
    {
      path: "README.md",
      mode: "100644",
      sha256: `sha256:${"f".repeat(64)}`,
      size_bytes: 1,
    },
  ],
  target: "/work",
  mode: "readonly",
} as const

const calibrationBase: TaskWorldDockerRequestV4 = {
  ...common,
  operation: "task_world_acceptance_calibration",
  workspace: {
    ...workspace,
    source_kind: "evaluator_calibration_workspace",
    control_id: "base",
  },
}

const calibrationControls: readonly TaskWorldDockerRequestV4[] = [
  calibrationBase,
  { ...calibrationBase, workspace: { ...calibrationBase.workspace, control_id: "reference" } },
  { ...calibrationBase, workspace: { ...calibrationBase.workspace, control_id: "known_wrong" } },
  {
    ...calibrationBase,
    workspace: { ...calibrationBase.workspace, control_id: "valid_alternative" },
  },
]

const attemptRequest: TaskWorldDockerRequestV4 = {
  ...common,
  attempt_id: `acc-${"a".repeat(32)}`,
  operation: "task_world_attempt_acceptance",
  workspace: {
    ...workspace,
    source_leaf_relative: `acc-${"a".repeat(32)}/workspace`,
    source_kind: "evaluator_attempt_workspace",
    control_id: "attempt_patch",
  },
  test: {
    ...common.test,
    source_leaf_relative: `acc-${"a".repeat(32)}/test/test.mjs`,
  },
}

// @ts-expect-error An attempt operation cannot run a calibration workspace or control.
const mixedAttempt: TaskWorldDockerRequestV4 = {
  ...calibrationBase,
  operation: "task_world_attempt_acceptance",
}

// @ts-expect-error A calibration operation cannot run an attempt workspace or control.
const mixedCalibration: TaskWorldDockerRequestV4 = {
  ...attemptRequest,
  operation: "task_world_acceptance_calibration",
}

void [calibrationControls, attemptRequest, mixedAttempt, mixedCalibration]
