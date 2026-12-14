import { createHash } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { isAbsolute, join, resolve, sep } from "node:path"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  TASK_WORLD_ISOLATED_JUDGE_PROFILE,
  type TaskWorldAcceptanceCandidateV2,
  type TaskWorldAcceptanceSeal,
} from "../../contracts/task-world-acceptance.js"
import type { TaskWorldTaskIntent } from "../../contracts/task-world-task.js"
import type { InventoryGitReadSession } from "../../evalset/git-read-process.js"
import { createInventoryGitReadSession } from "../../evalset/git-read-runtime.js"
import { isMissing } from "../../project/private-filesystem.js"
import {
  type TaskWorldDockerRequestPhase,
  type TaskWorldDockerRequestV4Isolated,
  type TaskWorldWorkspaceIdentity,
  taskWorldBaseInventoryDigest,
  taskWorldIsolatedRunLimits,
  taskWorldPhaseScriptTarget,
  taskWorldRequiredExerciseInjection,
} from "../../runtime/docker-contracts.js"
import { taskWorldIsolatedLoaderSource } from "../../runtime/task-world-calibration-loader.js"
import {
  isEmptyTaskWorldDirectory,
  scanTaskWorldWorkspace,
  type TaskWorldObservedFile,
} from "../../runtime/task-world-workspace-reader.js"
import {
  createTaskWorldAttemptDirectories,
  discardTaskWorldAttemptDirectories,
  publishTaskWorldAttemptDirectories,
  setTaskWorldWorkspaceOwner,
  type TaskWorldAttemptSidecar,
  writeTaskWorldAttemptFile,
  writeTaskWorldCalibrationTest,
} from "../../runtime/task-world-workspace-writer.js"
import { readVerifiedTaskWorldBaseBlobs, type TreeFile } from "./materialize.js"

export class TaskWorldCalibrationMaterializeError extends Error {
  readonly code = "calibration_workspace_incomplete"
  readonly partialPath: string

  constructor(partialPath: string, cause?: unknown) {
    super("calibration_workspace_incomplete", cause === undefined ? undefined : { cause })
    this.name = "TaskWorldCalibrationMaterializeError"
    this.partialPath = partialPath
  }
}

/**
 * One calibration control's copy of the task's selected files, read from the source repository's
 * Git objects at the control's commit. The base control's bytes must be the task's sealed roster.
 */
export function readTaskWorldCalibrationControlFiles(
  input: Readonly<{
    sourceRoot: string
    task: TaskWorldTaskIntent
    controlId: string
    treeFiles: readonly TreeFile[]
    session: InventoryGitReadSession
  }>,
): TaskWorldAttemptCopyFile[] {
  const selected = new Map(input.treeFiles.map((file) => [file.path, file]))
  const treeFiles = input.task.selected_files.map((expected) => {
    const file = selected.get(expected.path)
    if (file === undefined) throw new TypeError("CALIBRATION_SELECTED_FILE_MISSING")
    return file
  })
  const blobs = readVerifiedTaskWorldBaseBlobs(input.sourceRoot, treeFiles, input.session)
  const files = blobs.map(({ file, bytes }) => {
    const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`
    return {
      copy: { path: file.path, mode: file.mode, bytes },
      observed: { path: file.path, mode: file.mode, sha256, size_bytes: bytes.length },
    }
  })
  if (input.controlId === "base") {
    const expected = input.task.selected_files.map(({ path, mode, sha256, size_bytes }) => ({
      path,
      mode,
      sha256,
      size_bytes,
    }))
    if (canonicalJson(files.map((item) => item.observed)) !== canonicalJson(expected))
      throw new TypeError("CALIBRATION_BASE_MISMATCH")
  }
  return files.map((item) => item.copy)
}

/**
 * Creates or rechecks one evaluator-only input of an isolated-judge test, `<root>/<attempt>/workspace`
 * beside its phase's script, and returns its v4 request. An exercise gets a control's or the sealed
 * patch's files with the exercise script and never the judge script; a judge gets the observation
 * with the judge script and never candidate files. A calibration control and a sealed attempt
 * patch share this assembly. The candidate agent never receives this path.
 */
export function publishTaskWorldIsolatedTestInput(
  input: Readonly<{
    workspaceRoot: string
    attemptId: string
    taskId: string
    candidate: TaskWorldAcceptanceCandidateV2
    seal: TaskWorldAcceptanceSeal
    files: readonly TaskWorldAttemptCopyFile[]
    operation: "task_world_acceptance_calibration" | "task_world_attempt_acceptance"
    phase: TaskWorldDockerRequestPhase
    controlId: string
    /** The files a hostile control's injection acts on (its intent's); empty for any other run. */
    injectionPaths: readonly string[]
  }>,
): TaskWorldDockerRequestV4Isolated {
  const { candidate, phase } = input
  const parent = join(input.workspaceRoot, input.attemptId)
  const scriptName = phase === "exercise" ? "exercise.mjs" : "test.mjs"
  const script = phase === "exercise" ? candidate.exercise_script : candidate.judge_script
  const scriptSha256 =
    phase === "exercise" ? candidate.exercise_script_sha256 : candidate.judge_script_sha256
  try {
    const published = publishTaskWorldAttemptCopy({
      workspaceRoot: input.workspaceRoot,
      attemptId: input.attemptId,
      sidecar: "test",
      existing: "recheck",
      files: input.files,
      writeSidecar: (directory) =>
        writeTaskWorldCalibrationTest(join(directory, scriptName), script),
    })
    const workspace = published.workspace
    const scriptFile = join(published.sidecar, scriptName)
    if (realpathSync(scriptFile) !== scriptFile) throw new TypeError("CALIBRATION_PATH_CHANGED")
    const workspaceStats = lstatSync(workspace, { bigint: true })
    const scriptStats = lstatSync(scriptFile, { bigint: true })
    if (!scriptStats.isFile() || scriptStats.isSymbolicLink())
      throw new TypeError("CALIBRATION_TEST_CHANGED")
    const identity = (stats: typeof workspaceStats) => ({
      dev: stats.dev.toString(),
      ino: stats.ino.toString(),
      uid: Number(stats.uid),
      gid: Number(stats.gid),
      mode: Number(stats.mode),
    })
    const inventoryDigest = taskWorldBaseInventoryDigest(published.files)
    const target = taskWorldPhaseScriptTarget(phase)
    const injection = taskWorldRequiredExerciseInjection(phase, input.controlId)
    return {
      schema: "goppi.docker_process_request.v4",
      attempt_id: input.attemptId,
      image_repo_digest: candidate.image_repo_digest,
      executable: "/usr/local/bin/node",
      argv: [
        "--input-type=module",
        "-e",
        taskWorldIsolatedLoaderSource({
          workspaceInventoryDigest: inventoryDigest,
          scriptSha256,
          scriptTarget: target,
          ...(injection === "none"
            ? { injection }
            : injection === "slow_import"
              ? { injection, delayMs: candidate.timeout_ms, paths: input.injectionPaths }
              : { injection, paths: input.injectionPaths }),
        }),
      ],
      working_directory: "/work",
      stdin: { content: "", max_bytes: 1 },
      environment: {},
      network: "none",
      limits: taskWorldIsolatedRunLimits(candidate, injection),
      profile: TASK_WORLD_ISOLATED_JUDGE_PROFILE,
      user: { uid: 65532, gid: 65532 },
      operation: input.operation,
      phase,
      exercise_injection: injection,
      exercise_injection_paths: [...input.injectionPaths],
      test: {
        source_kind:
          phase === "exercise" ? "caller_declared_exercise" : "caller_declared_private_test",
        source_leaf_relative: `${input.attemptId}/test/${scriptName}`,
        canonical_path: scriptFile,
        identity: identity(scriptStats),
        size_bytes: Buffer.byteLength(script, "utf8"),
        sha256: scriptSha256,
        declared_candidate_digest: candidate.content_digest,
        declared_seal_digest: input.seal.content_digest,
        binding_provenance: "caller_supplied_unverified",
        target,
        mode: "readonly",
      },
      workspace: {
        source_kind:
          phase === "judge"
            ? "evaluator_exercise_observation"
            : input.operation === "task_world_attempt_acceptance"
              ? "evaluator_attempt_workspace"
              : "evaluator_calibration_workspace",
        source_provenance: "caller_supplied_locally_checked",
        source_leaf_relative: `${input.attemptId}/workspace`,
        canonical_path: workspace,
        identity: identity(workspaceStats),
        task_id: input.taskId,
        test_id: candidate.test_id,
        control_id: input.controlId,
        inventory_digest: inventoryDigest,
        files: published.files,
        target: "/work",
        mode: "readonly",
      },
    }
  } catch (cause) {
    throw new TaskWorldCalibrationMaterializeError(parent, cause)
  }
}

/**
 * The task's selected base files in roster order, read from the task workspace's own Git objects
 * and checked against the sealed roster's SHA-256. A Pi attempt copy and the acceptance copy of its
 * sealed patch both start from these bytes; the task workspace itself is never written.
 */
export function readTaskWorldSelectedBaseFiles(
  intent: TaskWorldTaskIntent,
): TaskWorldAttemptCopyFile[] {
  const blobs = readVerifiedTaskWorldBaseBlobs(
    intent.workspace_path,
    intent.selected_files.map((file) => ({ ...file, oid: file.blob_oid, size: file.size_bytes })),
    createInventoryGitReadSession(),
  )
  return blobs.map(({ file, bytes }) => {
    if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== file.sha256)
      throw new TypeError("TASK_WORLD_PI_BASE_BLOB_MISMATCH")
    return { path: file.path, mode: file.mode, bytes }
  })
}

/**
 * Accepts a canonical, owner-only directory that overlaps none of `others` (project, source and
 * task workspace). Attempt copies for calibration and Pi are created only below such a root.
 */
export function canonicalTaskWorldAttemptRoot(path: string, others: readonly string[]): string {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path)
    throw new TypeError("ROOT_NOT_CANONICAL")
  const stats = lstatSync(path)
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    stats.uid !== process.geteuid?.() ||
    (stats.mode & 0o077) !== 0
  )
    throw new TypeError("ROOT_NOT_PRIVATE")
  for (const other of others) {
    let resolved: string
    try {
      resolved = realpathSync(other)
    } catch {
      if (!isAbsolute(other) || resolve(other) !== other) throw new TypeError("OTHER_ROOT_INVALID")
      resolved = other
    }
    if (
      path === resolved ||
      path.startsWith(`${resolved}${sep}`) ||
      resolved.startsWith(`${path}${sep}`)
    )
      throw new TypeError("ROOT_OVERLAP")
  }
  return path
}

export type TaskWorldAttemptCopyFile = Readonly<{
  path: string
  mode: "100644" | "100755"
  bytes: Buffer
}>

/**
 * Publishes `<root>/<attempt>/workspace` holding exactly these verified files beside one sidecar.
 * A copy already at that path, whether there before staging or published first by another
 * publisher, is adopted after verifying it under `recheck` (a restartable calibration control or
 * attempt acceptance) and never under `refuse` (a one-use Pi attempt). A partial staging copy is
 * never made visible, one is discarded when another copy holds the path, and the published
 * directories must be this user's, not group- or other-writable, with an empty `.git`.
 */
export function publishTaskWorldAttemptCopy(
  input: Readonly<{
    workspaceRoot: string
    attemptId: string
    sidecar: TaskWorldAttemptSidecar
    existing: "recheck" | "refuse"
    files: readonly TaskWorldAttemptCopyFile[]
    writeSidecar: (directory: string) => void
    /** Hands the workspace root to the candidate user before any file is written. */
    owner?: Readonly<{ uid: number; gid: number }>
  }>,
): Readonly<{ workspace: string; sidecar: string; files: readonly TaskWorldObservedFile[] }> {
  const expected = canonicalJson(
    input.files.map((file) => ({
      path: file.path,
      mode: file.mode,
      sha256: `sha256:${createHash("sha256").update(file.bytes).digest("hex")}`,
      size_bytes: file.bytes.length,
    })),
  )
  const parent = join(input.workspaceRoot, input.attemptId)
  const workspace = join(parent, "workspace")
  const sidecar = join(parent, input.sidecar)
  let stagingParent: string | undefined
  try {
    let published = false
    // A copy already in place is rechecked without staging another: nothing is rewritten, and
    // adopting it needs no disk space or sidecar write.
    if (!entryPresent(parent)) {
      const created = createTaskWorldAttemptDirectories(
        input.workspaceRoot,
        input.attemptId,
        input.sidecar,
      )
      stagingParent = created.stagingParent
      if (input.owner !== undefined)
        setTaskWorldWorkspaceOwner(created.workspace, input.owner.uid, input.owner.gid)
      for (const file of input.files)
        writeTaskWorldAttemptFile(created.workspace, file.path, file.bytes, file.mode)
      input.writeSidecar(created.sidecar)
      if (canonicalJson(scanTaskWorldWorkspace(created.workspace).files) !== expected)
        throw new TypeError("TASK_WORLD_ATTEMPT_STAGING_INCOMPLETE")
      published = publishTaskWorldAttemptDirectories(
        input.workspaceRoot,
        input.attemptId,
        stagingParent,
      ).published
      if (!published) discardTaskWorldAttemptDirectories(stagingParent)
      stagingParent = undefined
    }
    // Not published means another entry holds the path, seen before staging or by the publication.
    if (!published && input.existing === "refuse") throw new TypeError("TASK_WORLD_ATTEMPT_EXISTS")
    if (realpathSync(workspace) !== workspace || realpathSync(sidecar) !== sidecar)
      throw new TypeError("TASK_WORLD_ATTEMPT_PATH_CHANGED")
    const git = join(workspace, ".git")
    for (const directory of [workspace, git, sidecar]) assertPrivateAttemptDirectory(directory)
    if (!isEmptyTaskWorldDirectory(git)) throw new TypeError("TASK_WORLD_ATTEMPT_GIT_NOT_EMPTY")
    const observed = scanTaskWorldWorkspace(workspace)
    if (canonicalJson(observed.files) !== expected)
      throw new TypeError("TASK_WORLD_ATTEMPT_WORKSPACE_CHANGED")
    return { workspace, sidecar, files: observed.files }
  } catch (cause) {
    if (stagingParent !== undefined) discardTaskWorldAttemptDirectories(stagingParent)
    throw cause
  }
}

/** This user's real directory that no group or other user can write into. */
function assertPrivateAttemptDirectory(path: string): void {
  const stats = lstatSync(path)
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    stats.uid !== process.geteuid?.() ||
    (stats.mode & 0o022) !== 0
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_DIRECTORY_UNSAFE")
}

/**
 * Any entry, even a dangling link, is present; as in the publication's own check, an lstat
 * failure other than absence throws rather than counting as either.
 */
function entryPresent(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (cause) {
    if (isMissing(cause)) return false
    throw cause
  }
}

/** An attempt copy directory's identity, which a Pi request binds; never a link or a non-directory. */
export function taskWorldAttemptDirectoryIdentity(path: string): TaskWorldWorkspaceIdentity {
  const stats = lstatSync(path, { bigint: true })
  if (!stats.isDirectory() || stats.isSymbolicLink())
    throw new TypeError("TASK_WORLD_PI_ATTEMPT_DIRECTORY_INVALID")
  return {
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    uid: Number(stats.uid),
    gid: Number(stats.gid),
    mode: Number(stats.mode),
  }
}
