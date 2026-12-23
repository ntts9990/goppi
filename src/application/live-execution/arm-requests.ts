import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { LocalPrivateCase } from "../../evalset/local-authoring.js"
import type { EvalCase } from "../../evalset/types.js"
import {
  DOCKER_LIMIT_CEILINGS,
  type DockerProcessRequestV2,
} from "../../runtime/docker-contracts.js"
import { NATIVE_STREAM_LIMIT_MAX_BYTES } from "../../runtime/native-contracts.js"
import type {
  AnyArmExecutionInput,
  ArmExecutionInput,
  FinalArmExecutionInput,
} from "./arm-execution-contracts.js"
import {
  buildCandidateOutputInput,
  CANDIDATE_OUTPUT_EXECUTABLE,
  CANDIDATE_OUTPUT_REQUEST_MAX_BYTES,
} from "./candidate-output-script.js"
import { type LocalDockerCycleCaseImage, requiredCaseImage } from "./case-images.js"
import type { AnyLocalProcessRequest, AnyPreparedLocalInvocation } from "./execution-port.js"
import type { FixedProgramVersion } from "./fixed-program-version.js"
import {
  CONFORMANCE_RUNNER_PATH,
  candidateOutputProgram,
  conformanceRunnerProgram,
  DOCKER_CONFORMANCE_RUNNER_URL,
  fixedProgramOutputBytes,
} from "./fixed-programs.js"
import type { HarnessSnapshot } from "./harness-snapshot.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import { LocalDockerStageError } from "./paired-errors.js"
import type { LocalDockerCyclePlan } from "./plan.js"

type AdmittedRunnerCase = Readonly<{
  privateCase: LocalPrivateCase
  evalCase: Readonly<{ budget: EvalCase["budget"] }>
  attemptId: string
}>
type RunnerInvocation = Readonly<{
  executable: string | LocalNativeCyclePlan["runner"]["executable"]
  argv: readonly string[]
  privateEnvironmentNames: readonly string[]
  environment?: Readonly<Record<string, string>>
  /** What a fixed program writes on its own, which the output limit adds (fixedProgramOutputBytes). */
  programOutputBytes?: number
}>
/**
 * What rebuilding a run's request needs besides the case. A request built to read a finished run's
 * evidence names the fixed program version the run started with; one built to execute uses the
 * current version, the only one a run may resume under.
 */
type FixedProgramMaterial = Readonly<{ fixedProgramVersion?: FixedProgramVersion }>
type DockerRunnerMaterial = Readonly<{
  runner: LocalDockerCyclePlan["runner"]
  resources: LocalDockerCyclePlan["resources"]
  harness: Pick<HarnessSnapshot, "bind">
  caseImages?: readonly LocalDockerCycleCaseImage[]
}> &
  FixedProgramMaterial

/** Reconstruct the exact deterministic Docker runner request without an executor capability. */
export function deterministicDockerRunnerRequest(
  input: DockerRunnerMaterial,
  admitted: AdmittedRunnerCase,
): DockerProcessRequestV2 {
  if (input.runner.profile !== "deterministic_node_conformance")
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  return dockerRunnerRequest(input, admitted, {
    executable: input.runner.executable,
    argv: conformanceRunnerArgv({ backend: "docker" }, input.fixedProgramVersion),
    privateEnvironmentNames: [],
    programOutputBytes: fixedProgramOutputBytes(input.fixedProgramVersion),
  })
}

/**
 * The argv that starts the conformance runner: the same for every case of a run, since the
 * instruction arrives on stdin. A native run's names the harness runner by its absolute path.
 */
export function conformanceRunnerArgv(
  input:
    | Readonly<{ backend: "docker" }>
    | Readonly<{
        backend: "native"
        projectRoot: string
        harness: Readonly<{ reference: Readonly<{ source_leaf_relative: string }> }>
      }>,
  version?: FixedProgramVersion,
): readonly string[] {
  const runner =
    input.backend === "docker"
      ? DOCKER_CONFORMANCE_RUNNER_URL
      : pathToFileURL(
          resolve(
            input.projectRoot,
            input.harness.reference.source_leaf_relative,
            CONFORMANCE_RUNNER_PATH,
          ),
        ).href
  return ["--input-type=module", "-e", conformanceRunnerProgram(runner, version)]
}

/** Reconstruct the exact isolated scorer request without an executor capability. */
export function isolatedScorerRequest(
  input: Readonly<{
    verifier: LocalDockerCyclePlan["verifier"]
    resources: LocalDockerCyclePlan["resources"]
    caseImages?: readonly LocalDockerCycleCaseImage[]
  }>,
  privateCase: Pick<LocalPrivateCase, "case_id">,
  evalCase: Pick<EvalCase, "budget">,
  verifierPlan: Readonly<{
    argv: readonly string[]
    stdinContent: string
    stdinLimitBytes: number
  }>,
  attemptId: string,
) {
  return {
    schema: "goppi.docker_process_request.v1" as const,
    attempt_id: attemptId,
    operation: "verifier" as const,
    image_repo_digest:
      requiredCaseImage(input.caseImages, privateCase.case_id)?.verifier_image_repo_digest ??
      input.verifier.image_repo_digest,
    executable: input.verifier.executable,
    argv: verifierPlan.argv,
    working_directory: "/work" as const,
    stdin: { content: verifierPlan.stdinContent, max_bytes: verifierPlan.stdinLimitBytes },
    environment: {},
    network: "none" as const,
    limits: resourceLimits(input, evalCase),
  }
}
/**
 * A native request's limits for one case: the plan's resources, with the case's timeout when it
 * is shorter, and stderr raised by the bytes a fixed program writes itself, within the executor's
 * ceiling, so that the plan's limit still bounds what the candidate's code writes. Every native
 * request and every reader that rebuilds one take them from here.
 */
export function nativeRequestLimits<
  R extends Readonly<{ workload_timeout_ms: number; stderr_bytes: number }>,
>(resources: R, caseTimeoutMs: number, programOutputBytes = 0): R {
  return {
    ...resources,
    workload_timeout_ms: Math.min(resources.workload_timeout_ms, caseTimeoutMs),
    stderr_bytes: Math.min(
      NATIVE_STREAM_LIMIT_MAX_BYTES,
      resources.stderr_bytes + programOutputBytes,
    ),
  }
}

export function runnerRequest<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  admitted: AdmittedRunnerCase,
  invocation: RunnerInvocation,
): AnyLocalProcessRequest {
  const { privateCase, evalCase, attemptId } = admitted
  const { argv, privateEnvironmentNames } = invocation
  switch (input.backend) {
    case "native": {
      const common = {
        attempt_id: attemptId,
        operation:
          input.runner.profile === "deterministic_node_conformance"
            ? ("conformance" as const)
            : ("runner" as const),
        profile_identity_digest: nativeRunnerIdentity(input, privateCase.case_id),
        executable: input.runner.executable,
        argv,
        working_directory_relative: ".",
        stdin: {
          content: privateCase.instruction,
          max_bytes: Math.max(1, Buffer.byteLength(privateCase.instruction)),
        },
        environment: {
          ...(input.runner.profile !== "claude_code_2_1_283_preview" &&
          input.runner.ordinary_environment_names.includes("CI")
            ? { CI: "1" }
            : {}),
          ...invocation.environment,
        },
        private_environment_names: [...privateEnvironmentNames].sort(),
        limits: nativeRequestLimits(
          input.resources,
          evalCase.budget.timeout_ms,
          invocation.programOutputBytes,
        ),
      }
      return "schema" in input.harness.reference
        ? {
            ...common,
            schema: "goppi.native_process_request.v2",
            harness_snapshot: input.harness.reference,
          }
        : {
            ...common,
            schema: "goppi.native_process_request.v1",
            harness_snapshot: input.harness.reference,
          }
    }
    case "docker":
    case undefined:
      return dockerRunnerRequest(input, admitted, invocation)
    default:
      return assertNever(input)
  }
}

function dockerRunnerRequest(
  input: DockerRunnerMaterial,
  admitted: AdmittedRunnerCase,
  invocation: RunnerInvocation,
): DockerProcessRequestV2 {
  if (typeof invocation.executable !== "string")
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  return {
    schema: "goppi.docker_process_request.v2",
    attempt_id: admitted.attemptId,
    operation: input.runner.profile === "deterministic_node_conformance" ? "conformance" : "runner",
    image_repo_digest:
      requiredCaseImage(input.caseImages, admitted.privateCase.case_id)?.runner_image_repo_digest ??
      input.runner.image_repo_digest,
    executable: invocation.executable,
    argv: invocation.argv,
    working_directory: "/work",
    stdin: {
      content: admitted.privateCase.instruction,
      max_bytes: Math.max(1, Buffer.byteLength(admitted.privateCase.instruction, "utf8")),
    },
    environment: input.runner.ordinary_environment_names.includes("CI") ? { CI: "1" } : {},
    network: input.runner.network,
    limits: withProgramOutput(
      resourceLimits(input, admitted.evalCase),
      invocation.programOutputBytes ?? 0,
    ),
    harness_snapshot: input.harness.bind,
    work_tmpfs_bytes: input.resources.work_tmpfs_bytes,
    private_environment_names: [...invocation.privateEnvironmentNames].sort(),
  }
}

/** Run only the candidate patch in a credential-free snapshot container; no scorer material enters it. */
export function candidateOutputRequest(
  input: Readonly<{
    runner: Pick<LocalDockerCyclePlan["runner"], "image_repo_digest">
    resources: LocalDockerCyclePlan["resources"]
    harness: Pick<HarnessSnapshot, "bind">
    caseImages?: readonly LocalDockerCycleCaseImage[]
  }> &
    FixedProgramMaterial,
  privateCase: Pick<LocalPrivateCase, "case_id" | "candidate_call">,
  evalCase: Pick<EvalCase, "budget">,
  answerText: string,
  attemptId: string,
): DockerProcessRequestV2 {
  if (privateCase.candidate_call === undefined) throw new TypeError("CANDIDATE_CALL_MISSING")
  return {
    schema: "goppi.docker_process_request.v2",
    attempt_id: attemptId,
    operation: "candidate_output",
    image_repo_digest:
      requiredCaseImage(input.caseImages, privateCase.case_id)?.runner_image_repo_digest ??
      input.runner.image_repo_digest,
    executable: CANDIDATE_OUTPUT_EXECUTABLE,
    argv: ["-e", candidateOutputProgram(input.fixedProgramVersion)],
    working_directory: "/work",
    stdin: {
      content: buildCandidateOutputInput({
        case_id: privateCase.case_id,
        call: privateCase.candidate_call,
        answer_text: answerText,
      }),
      max_bytes: CANDIDATE_OUTPUT_REQUEST_MAX_BYTES,
    },
    environment: {},
    network: "none",
    limits: withProgramOutput(
      resourceLimits(input, evalCase),
      fixedProgramOutputBytes(input.fixedProgramVersion),
    ),
    harness_snapshot: input.harness.bind,
    work_tmpfs_bytes: input.resources.work_tmpfs_bytes,
    private_environment_names: [],
  }
}

/**
 * Docker limits whose combined output limit also holds what a fixed program writes on its own,
 * within the executor's ceiling, so that the limit still bounds what the candidate's code writes.
 */
function withProgramOutput(
  limits: ReturnType<typeof resourceLimits>,
  programOutputBytes: number,
): ReturnType<typeof resourceLimits> {
  return {
    ...limits,
    output_bytes: Math.min(
      DOCKER_LIMIT_CEILINGS.output_bytes,
      limits.output_bytes + programOutputBytes,
    ),
  }
}

export function resourceLimits(
  input: Readonly<{ resources: LocalDockerCyclePlan["resources"] }>,
  evalCase: Readonly<{ budget: EvalCase["budget"] }>,
) {
  return {
    workload_timeout_ms: Math.min(input.resources.workload_timeout_ms, evalCase.budget.timeout_ms),
    docker_cli_timeout_ms: input.resources.docker_cli_timeout_ms,
    output_bytes: input.resources.output_bytes,
    memory_bytes: input.resources.memory_bytes,
    cpu_count: input.resources.cpu_count,
    pids: input.resources.pids,
    tmpfs_bytes: input.resources.tmpfs_bytes,
  }
}

export function preparedInvocation<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  request: AnyLocalProcessRequest,
): AnyPreparedLocalInvocation {
  switch (input.backend) {
    case "native":
      if (
        request.schema !== "goppi.native_process_request.v1" &&
        request.schema !== "goppi.native_process_request.v2"
      )
        throw new LocalDockerStageError("EXECUTION_CONFLICT")
      return { backend: "native", request, executor: input.execute }
    case "docker":
    case undefined:
      if (
        request.schema === "goppi.native_process_request.v1" ||
        request.schema === "goppi.native_process_request.v2"
      )
        throw new LocalDockerStageError("EXECUTION_CONFLICT")
      return { backend: "docker", request, executor: input.execute }
    default:
      return assertNever(input)
  }
}
function nativeRunnerIdentity<A extends string, P extends number>(
  input: Extract<ArmExecutionInput<A, P>, { backend: "native" }> | FinalArmExecutionInput<A, P>,
  caseId: string,
): string {
  switch (input.runner.profile) {
    case "deterministic_node_conformance":
      return input.runner.profile_identity_digest
    case "pi_0_84_4":
    case "pi_1_3_0":
    case "pi_1_8_0": {
      const profile = input.piProfilesByCaseId?.get(caseId)
      if (profile === undefined) throw new LocalDockerStageError("PI_PROFILE_UNAVAILABLE")
      return profile.profile_identity_digest
    }
    case "claude_code_2_1_283_preview":
      if (input.claudeProfile === undefined)
        throw new LocalDockerStageError("PI_PROFILE_UNAVAILABLE")
      return input.claudeProfile.launch_profile_identity_digest
    case "claude_code_2_1_341_native":
      return input.runner.profile_identity_digest
    default:
      return assertNever(input.runner)
  }
}

function assertNever(value: never): never {
  throw new TypeError(`Unexpected arm backend: ${JSON.stringify(value)}`)
}
