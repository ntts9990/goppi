import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { findTrustedGitExecutable } from "../../evalset/git-executable.js"
import { resolveDockerExecutable } from "../../runtime/docker-cli.js"
import { inspectExactDockerImage } from "../../runtime/docker-image-identity.js"
import {
  closeIsolatedWorkspace,
  type IsolatedProgramImage,
  type IsolatedProgramRun,
  type IsolatedWorkspace,
  measureIsolatedWorkspace,
  openIsolatedWorkspace,
  runIsolatedProgram,
} from "../../runtime/docker-isolated-program.js"
import type { IsolatedProgramEnd, IsolatedProgramFile } from "../../runtime/isolated-program.js"
import type {
  RepoHeadCase,
  RepoHeadObservation,
  RepoHeadRow,
  RepoHeadRunReason,
  RepoHeadRunRecord,
} from "./repo-head-contract.js"
import {
  RepoHeadReadUnavailable,
  readRepoHeadBundle,
  repoHeadControlFiles,
  withRepoHeadScratch,
} from "./repo-head-intake.js"

// Grades one slot of a `repo_head` case. The trust boundary is the container: the submitted files
// are data on the host and run only in containers of the isolated-program owner, which have no
// network, no host path and no capability. The sealed verifier and the private material never
// enter a container. A program sees only the workspace, and an exercise's program also sees that
// exercise's sealed arguments and stdin; the verifier judges one document of what the exercises
// printed and how they ended.
//
// Order for one slot: read the stored bundle again (no code runs), build and exercise the sealed
// control, let the verifier pass the control's observation and fail the sealed failing
// observation, and only then build and exercise the submission. So a submission is blamed for a
// build failure only on a host where the control built, ran and passed just before.

/**
 * One Docker CLI call that is not a program run: create, inspect, remove, seed, measure. The start
 * of a container has this limit too, before the sealed limit of its program begins.
 */
export const REPO_HEAD_DOCKER_CLI_TIMEOUT_MS = 60_000

export type RepoHeadDocker = Readonly<{ executable: string; signal?: AbortSignal }>

/** The caller's signal stopped the grading. Its containers are removed; no row is concluded. */
export class RepoHeadGradingStopped extends Error {
  readonly name = "RepoHeadGradingStopped"
  constructor() {
    super("grading stopped")
  }
}

/**
 * Why no `repo_head` slot can be graded on this host now. No container was made and nothing of a
 * submission was read.
 */
export class RepoHeadGradingUnavailable extends Error {
  readonly name = "RepoHeadGradingUnavailable"
  constructor(
    readonly code:
      | "git_unavailable"
      | "docker_executable_unavailable"
      | "docker_unavailable"
      | "image_unavailable"
      | "image_identity_mismatch",
    /** The sealed image reference, for the two image codes. */
    readonly image: string | null = null,
  ) {
    super(code)
  }
}

export type RepoHeadHost = Readonly<{
  docker: RepoHeadDocker
  /** By sealed reference: the image ID that Docker has under that exact repository digest. */
  images: ReadonlyMap<string, IsolatedProgramImage>
}>

/**
 * Checks what the `repo_head` slots of one grading need, before that grading closes a slot: a
 * trusted Git, a Docker CLI whose daemon answers, and each sealed image present under its exact
 * repository digest. Goppi never pulls an image.
 */
export async function prepareRepoHeadGrading(
  input: Readonly<{
    /** The configured Docker CLI; `docker` on the host PATH when absent. */
    dockerExecutable: string | undefined
    signal?: AbortSignal
    images: readonly string[]
  }>,
): Promise<RepoHeadHost> {
  if (findTrustedGitExecutable() === undefined)
    throw new RepoHeadGradingUnavailable("git_unavailable")
  const executable = resolveDockerExecutable(input.dockerExecutable ?? "docker")
  if (executable === null) throw new RepoHeadGradingUnavailable("docker_executable_unavailable")
  const signal = input.signal === undefined ? {} : { signal: input.signal }
  const images = new Map<string, IsolatedProgramImage>()
  for (const reference of new Set(input.images)) {
    const inspected = await inspectExactDockerImage({
      executable,
      reference,
      timeoutMs: REPO_HEAD_DOCKER_CLI_TIMEOUT_MS,
      ...signal,
    })
    if (inspected.kind === "unavailable") {
      if (inspected.code === "ABORTED") throw new RepoHeadGradingStopped()
      throw new RepoHeadGradingUnavailable(
        inspected.code === "DOCKER_UNAVAILABLE"
          ? "docker_unavailable"
          : inspected.code === "IMAGE_UNAVAILABLE"
            ? "image_unavailable"
            : "image_identity_mismatch",
        reference,
      )
    }
    images.set(reference, { reference, imageId: inspected.identity.imageId })
  }
  return { docker: { executable, ...signal }, images }
}

/** Which of the three judgements of one slot the verifier is asked for. */
export type RepoHeadJudgement = "control_pass" | "control_fail" | "subject"

export type RepoHeadSlotResult = Readonly<{
  status: "observed" | "grader_failure" | "build_failure" | "infrastructure_failure"
  value: 0 | 1 | null
  detail: RepoHeadRow
  /**
   * A container was started on the submitted files, or Docker did not show that its start failed.
   * Each one passed its inspection first.
   */
  submitted_code_ran: boolean
}>

type Attempt = Readonly<{
  record: RepoHeadRunRecord
  observation: RepoHeadObservation | null
  started: boolean
}>

/** The end of the reason for a program that was stopped; null for one that ended without a stop. */
const STOPPED = {
  exited: null,
  signaled: null,
  timeout: "time_limit",
  oom: "memory_limit",
  output_limit: "output_limit",
  killed: "killed",
} as const satisfies Record<IsolatedProgramEnd, string | null>

const UNAVAILABLE = {
  create_failed: "container_create_failed",
  container_mismatch: "container_mismatch",
  start_failed: "container_start_failed",
  transport_failed: "docker_transport_failed",
  // Only a stopped grading gives `aborted`, and it concludes no row.
  aborted: "docker_transport_failed",
  end_unconfirmed: "end_unconfirmed",
  remove_failed: "cleanup_unresolved",
} as const satisfies Record<
  Extract<IsolatedProgramRun, { kind: "unavailable" }>["code"],
  RepoHeadRunReason
>

/**
 * Grades one submitted repository head. `judge` runs the sealed verifier on one observation text
 * and answers its verdict, or null when the verifier itself failed. It is told which judgement it
 * makes: the control's observation, the sealed failing observation, or the submission's.
 */
export async function gradeRepoHeadSlot(
  input: Readonly<{
    docker: RepoHeadDocker
    image: IsolatedProgramImage
    item: RepoHeadCase
    submission: Readonly<{ commit: string; build_script: string; bundle: Buffer }>
    judge: (observation: string, judgement: RepoHeadJudgement) => Promise<0 | 1 | null>
  }>,
): Promise<RepoHeadSlotResult> {
  const { item, submission } = input
  const environment = (
    status: "grader_failure" | "infrastructure_failure",
    reason: RepoHeadRow["reason"],
    control: RepoHeadRunRecord | null = null,
    attempt: Attempt | null = null,
  ): RepoHeadSlotResult => ({
    status,
    value: null,
    detail: { cause: "environment", reason, control, submission: attempt?.record ?? null },
    submitted_code_ran: attempt?.started ?? false,
  })
  try {
    return await withRepoHeadScratch(async (scratch) => {
      // The digest and the static read accepted this bundle at submission. A different answer now
      // is this host's, never the submitter's.
      const read = readRepoHeadBundle({
        bundle: submission.bundle,
        commit: submission.commit,
        buildScript: submission.build_script,
        scratch,
      })
      if (read.kind === "refused")
        return environment("infrastructure_failure", "bundle_read_failed")
      const shared = { docker: input.docker, image: input.image, item }
      const control = await buildAndRun({
        ...shared,
        files: repoHeadControlFiles(item.control_submission),
        buildScript: item.control_submission.build_script,
      })
      if (control.observation === null)
        return environment("infrastructure_failure", "control_failed", control.record)
      const passes = await input.judge(canonicalJson(control.observation), "control_pass")
      const fails =
        passes === 1 ? await input.judge(item.control_fail_observation, "control_fail") : null
      if (passes !== 1 || fails !== 0)
        return environment(
          "grader_failure",
          passes === null || (passes === 1 && fails === null)
            ? "verifier_failed"
            : passes === 0
              ? "control_not_passed"
              : "control_fail_observation_not_failed",
          control.record,
        )
      const attempt = await buildAndRun({
        ...shared,
        files: read.files,
        buildScript: submission.build_script,
      })
      const { outcome, reason } = attempt.record
      if (outcome === "unavailable")
        return environment(
          "infrastructure_failure",
          reason ?? "workspace_unavailable",
          control.record,
          attempt,
        )
      const detail = { control: control.record, submission: attempt.record }
      if (attempt.observation === null)
        // A build that failed is not measured. After a build that ended with 0, an exercise that
        // gave the verifier nothing to judge has failed.
        return {
          status: outcome === "run_stopped" ? "observed" : "build_failure",
          value: outcome === "run_stopped" ? 0 : null,
          detail: { cause: "submission", reason: reason ?? "build_failed", ...detail },
          submitted_code_ran: attempt.started,
        }
      const verdict = await input.judge(canonicalJson(attempt.observation), "subject")
      if (verdict === null)
        return environment("grader_failure", "verifier_failed", control.record, attempt)
      return {
        status: "observed",
        value: verdict,
        detail: { cause: null, reason: "judged", ...detail },
        submitted_code_ran: attempt.started,
      }
    })
  } catch (cause) {
    if (!(cause instanceof RepoHeadReadUnavailable)) throw cause
    return environment("infrastructure_failure", "bundle_read_failed")
  }
}

/**
 * One build and its exercises on a new workspace, which is removed before this answers. The build
 * script runs with the workspace writable. Each exercise runs in a new container with the
 * workspace read-only, so no exercise can change what the next one runs or reads.
 */
async function buildAndRun(
  input: Readonly<{
    docker: RepoHeadDocker
    image: IsolatedProgramImage
    item: RepoHeadCase
    files: readonly IsolatedProgramFile[]
    buildScript: string
  }>,
): Promise<Attempt> {
  const { signal } = input.docker
  const docker = {
    executable: input.docker.executable,
    timeoutMs: REPO_HEAD_DOCKER_CLI_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  }
  const times: { build_ms: number | null; exercise_ms: (number | null)[] } = {
    build_ms: null,
    exercise_ms: [],
  }
  let cleanup: "complete" | "unresolved" = "complete"
  let started = false
  let stopped = false
  const ended = (
    outcome: RepoHeadRunRecord["outcome"],
    reason: RepoHeadRunReason | null,
    observation: RepoHeadObservation | null = null,
  ): Attempt => ({ record: { outcome, reason, ...times, cleanup }, observation, started })
  const unavailable = (run: Extract<IsolatedProgramRun, { kind: "unavailable" }>): Attempt => {
    if (run.cleanup === "unresolved") cleanup = "unresolved"
    if (run.code === "aborted") stopped = true
    return ended("unavailable", UNAVAILABLE[run.code])
  }

  if (signal?.aborted) throw new RepoHeadGradingStopped()
  const opened = await openIsolatedWorkspace({ ...docker, image: input.image, files: input.files })
  if (opened.kind === "unavailable") {
    cleanup = opened.cleanup
    if (signal?.aborted) throw new RepoHeadGradingStopped()
    return ended("unavailable", "workspace_unavailable")
  }
  if (opened.kind === "refused")
    // The static read applied the roster rule already, so only the volume's own count is left.
    return opened.reason === "workspace_quota_exceeded" ||
      opened.reason === "initial_quota_exceeded"
      ? ended("build_failure", "workspace_limit_exceeded")
      : ended("unavailable", "workspace_unavailable")

  const { limits } = input.item
  const common = {
    memory_bytes: limits.memory_bytes,
    cpu_count: limits.cpu_count,
    pids: limits.pids,
    tmpfs_bytes: limits.tmpfs_bytes,
  }
  const steps = async (workspace: IsolatedWorkspace): Promise<Attempt> => {
    const build = await runIsolatedProgram({
      ...docker,
      workspace,
      access: "read_write",
      argv: [`./${input.buildScript}`],
      stdin: "",
      limits: {
        ...common,
        timeout_ms: limits.build_timeout_ms,
        output_bytes: limits.build_output_bytes,
      },
    })
    started ||= build.kind === "observed" || build.may_have_run
    if (build.kind === "unavailable") return unavailable(build)
    times.build_ms = build.duration_ms
    const buildStopped = STOPPED[build.end]
    if (buildStopped !== null) return ended("build_failure", `build_${buildStopped}`)
    if (build.not_started) return ended("build_failure", "build_script_not_started")
    if (build.exit_code !== 0) return ended("build_failure", "build_failed")
    const measured = await measureIsolatedWorkspace({ ...docker, workspace })
    if (measured === "workspace_quota_exceeded")
      return ended("build_failure", "workspace_limit_exceeded")
    if (measured === "unavailable") return ended("unavailable", "workspace_measure_failed")
    const exercises: RepoHeadObservation["exercises"][number][] = []
    for (const exercise of input.item.exercises) {
      const run = await runIsolatedProgram({
        ...docker,
        workspace,
        access: "read_only",
        argv: exercise.argv,
        stdin: exercise.stdin,
        limits: {
          ...common,
          timeout_ms: limits.exercise_timeout_ms,
          output_bytes: limits.exercise_output_bytes,
        },
      })
      started ||= run.kind === "observed" || run.may_have_run
      if (run.kind === "unavailable") return unavailable(run)
      times.exercise_ms.push(run.duration_ms)
      const runStopped = STOPPED[run.end]
      if (runStopped !== null) return ended("run_stopped", `exercise_${runStopped}`)
      // The build left no program where the sealed exercise expects one, or a program that read
      // its input printed the launcher's report. Nothing here can tell the two apart, so it is a
      // failed run: a program must not be able to choose "no value" after it saw the exercise.
      if (run.not_started) return ended("run_stopped", "program_not_started")
      exercises.push({
        id: exercise.id,
        exit_code: run.exit_code,
        signal: run.signal,
        stdout_base64: Buffer.from(run.stdout).toString("base64"),
        stderr_base64: Buffer.from(run.stderr).toString("base64"),
      })
    }
    return ended("completed", null, { schema: "goppi.repo_head_observation.v1", exercises })
  }

  let attempt: Attempt
  try {
    attempt = await steps(opened.workspace)
  } finally {
    const closed = await closeIsolatedWorkspace({ ...docker, workspace: opened.workspace })
    if (closed.kind === "unresolved") cleanup = "unresolved"
  }
  if (stopped || signal?.aborted) throw new RepoHeadGradingStopped()
  // The record is made after the removal, so it states whether Docker confirmed it.
  return { ...attempt, record: { ...attempt.record, cleanup } }
}
