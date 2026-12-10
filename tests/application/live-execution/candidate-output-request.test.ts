import { describe, expect, it } from "vitest"
import {
  candidateOutputRequest,
  conformanceRunnerArgv,
  deterministicDockerRunnerRequest,
  runnerRequest,
} from "../../../src/application/live-execution/arm-requests.js"
import { CANDIDATE_CODE_START_MARKER } from "../../../src/application/live-execution/fixed-programs.js"
import {
  DOCKER_LIMIT_CEILINGS,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import { NATIVE_STREAM_LIMIT_MAX_BYTES } from "../../../src/runtime/native-contracts.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const call = {
  schema: "goppi.candidate_json_call.v1" as const,
  module_path: "src/answer.mjs",
  export_name: "answer",
  arguments: [] as const,
  commitment_nonce: "c".repeat(64),
}
const input = {
  runner: { image_repo_digest: `node@${DIGEST}` },
  resources: {
    workload_timeout_ms: 60_000,
    docker_cli_timeout_ms: 30_000,
    output_bytes: 65_536,
    memory_bytes: 134_217_728,
    cpu_count: 1,
    pids: 64,
    tmpfs_bytes: 16_777_216,
    work_tmpfs_bytes: 16_777_216,
  },
  harness: {
    bind: {
      source_leaf_relative: ".goppi/workspaces/run-1/candidate",
      source_digest: DIGEST,
      target: "/goppi/harness" as const,
      mode: "readonly" as const,
    },
  },
}
const evalCase = {
  budget: { max_steps: 10, max_tokens: 100, max_cost_usd: 1, timeout_ms: 1_000 },
}
const answerText = JSON.stringify({
  schema: "goppi.companion_test_candidate_answer.v1",
  case_id: "case-1",
  files: [{ path: call.module_path, content: "export function answer() { return 1 }" }],
})

describe("isolated candidate output request", () => {
  it("uses the bound snapshot and fixed program without nonce, expected value or credentials", () => {
    const request = candidateOutputRequest(
      input,
      { case_id: "case-1", candidate_call: call },
      evalCase,
      answerText,
      "d".repeat(64),
    )
    expect(validateDockerProcessRequest(request).ok).toBe(true)
    expect(request).toMatchObject({
      schema: "goppi.docker_process_request.v2",
      operation: "candidate_output",
      harness_snapshot: input.harness.bind,
      network: "none",
      environment: {},
      private_environment_names: [],
    })
    expect(request.limits.workload_timeout_ms).toBe(1_000)
    expect(request.stdin.content).not.toContain(call.commitment_nonce)
    expect(request.stdin.content).not.toContain("verifier_body")
    expect(JSON.parse(request.stdin.content).answer.files[0].content).toContain("return 1")
  })

  it("raises the output limit by the marker versions 2 and 3 write", () => {
    const marker = Buffer.byteLength(CANDIDATE_CODE_START_MARKER)
    const producer = (
      fixedProgramVersion?: 1 | 2 | 3,
      outputBytes = input.resources.output_bytes,
    ) =>
      candidateOutputRequest(
        {
          ...input,
          resources: { ...input.resources, output_bytes: outputBytes },
          ...(fixedProgramVersion === undefined ? {} : { fixedProgramVersion }),
        },
        { case_id: "case-1", candidate_call: call },
        evalCase,
        answerText,
        "d".repeat(64),
      ).limits.output_bytes
    // The plan's limit still bounds what the candidate's code writes; version 1 wrote no marker.
    expect(producer()).toBe(65_536 + marker)
    expect(producer(1)).toBe(65_536)
    expect(producer(2)).toBe(65_536 + marker)
    expect(producer(3)).toBe(65_536 + marker)
    expect(producer(2, DOCKER_LIMIT_CEILINGS.output_bytes)).toBe(DOCKER_LIMIT_CEILINGS.output_bytes)

    const runner = (fixedProgramVersion?: 1 | 2 | 3) =>
      deterministicDockerRunnerRequest(
        {
          runner: {
            profile: "deterministic_node_conformance",
            image_repo_digest: `node@${DIGEST}`,
            executable: "/usr/local/bin/node",
            network: "none",
            ordinary_environment_names: [],
          } as never,
          resources: input.resources as never,
          harness: input.harness,
          ...(fixedProgramVersion === undefined ? {} : { fixedProgramVersion }),
        },
        {
          privateCase: { case_id: "case-1", instruction: "the instruction" } as never,
          evalCase,
          attemptId: "e".repeat(64),
        },
      ).limits.output_bytes
    expect(runner()).toBe(65_536 + marker)
    expect(runner(1)).toBe(65_536)
    expect(runner(2)).toBe(65_536 + marker)
    expect(runner(3)).toBe(65_536 + marker)
  })

  it("raises a native conformance runner's stderr limit by its marker, within the ceiling", () => {
    const marker = Buffer.byteLength(CANDIDATE_CODE_START_MARKER)
    const native = (stderrBytes: number) => {
      const nativeInput = {
        backend: "native",
        projectRoot: "/fixed/project",
        runner: {
          profile: "deterministic_node_conformance",
          executable: { path: "/fixed/bin/node", content_digest: DIGEST },
          profile_identity_digest: DIGEST,
          ordinary_environment_names: [],
          credential_environment_names: [],
        },
        resources: {
          workload_timeout_ms: 60_000,
          termination_grace_ms: 100,
          stdout_bytes: 65_536,
          stderr_bytes: stderrBytes,
        },
        harness: {
          reference: {
            source_leaf_relative: ".goppi/workspaces/run-1/candidate",
            source_digest: DIGEST,
          },
        },
      } as const
      return runnerRequest(
        nativeInput as never,
        {
          privateCase: { case_id: "case-1", instruction: "the instruction" } as never,
          evalCase,
          attemptId: "f".repeat(64),
        },
        {
          executable: nativeInput.runner.executable,
          argv: conformanceRunnerArgv(nativeInput),
          privateEnvironmentNames: [],
          programOutputBytes: marker,
        },
      )
    }
    expect(native(65_536).limits).toMatchObject({ stderr_bytes: 65_536 + marker })
    // At the executor's ceiling the limit stays the most a native request may name; the marker
    // then shares the last bytes with the candidate's code.
    expect(native(NATIVE_STREAM_LIMIT_MAX_BYTES).limits).toMatchObject({
      stderr_bytes: NATIVE_STREAM_LIMIT_MAX_BYTES,
    })
  })

  it("refuses a case without the approved call before constructing a process request", () => {
    expect(() =>
      candidateOutputRequest(input, { case_id: "case-1" }, evalCase, answerText, "d".repeat(64)),
    ).toThrow("CANDIDATE_CALL_MISSING")
  })

  it("selects the per-case runner image rather than the verifier image", () => {
    const request = candidateOutputRequest(
      {
        ...input,
        caseImages: [
          {
            case_id: "case-1",
            runner_image_repo_digest: `node@sha256:${"b".repeat(64)}`,
            verifier_image_repo_digest: `node@sha256:${"c".repeat(64)}`,
          },
        ],
      },
      { case_id: "case-1", candidate_call: call },
      evalCase,
      answerText,
      "d".repeat(64),
    )
    expect(request.image_repo_digest).toBe(`node@sha256:${"b".repeat(64)}`)
  })
})
