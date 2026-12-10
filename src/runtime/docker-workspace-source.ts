import { createHash } from "node:crypto"
import { type BigIntStats, lstatSync, readdirSync, realpathSync } from "node:fs"
import { lstat } from "node:fs/promises"
import { isAbsolute, join, resolve, sep } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { openNonBlockingNoFollow, readFileAtMost } from "../project/file-descriptors.js"
import {
  type TaskWorldDockerRequestV3,
  type TaskWorldPiDockerRequestV5,
  taskWorldBaseInventoryDigest,
} from "./docker-contracts.js"
import { scanTaskWorldWorkspace } from "./task-world-workspace-reader.js"

// Host bind-source checks with one meaning for the v3/v4 executor, the v5 pod owner and the
// patch seal: the reserved workspace directory, the Pi controls directory, and an unchanged
// regular file read through a descriptor.

export function validTaskWorldWorkspaceSource(
  input: { readonly projectRoot: string; readonly workspaceRoot: string },
  request: Readonly<{
    attempt_id: string
    user: TaskWorldDockerRequestV3["user"]
    workspace: Pick<
      TaskWorldDockerRequestV3["workspace"],
      | "canonical_path"
      | "source_leaf_relative"
      | "identity"
      | "base_files"
      | "base_inventory_digest"
    >
  }>,
  verifyBaseFiles: boolean,
): boolean {
  try {
    if (!isAbsolute(input.workspaceRoot) || resolve(input.workspaceRoot) !== input.workspaceRoot)
      return false
    const root = input.workspaceRoot
    const project = realpathSync(input.projectRoot)
    if (
      root === project ||
      root.startsWith(`${project}${sep}`) ||
      project.startsWith(`${root}${sep}`)
    )
      return false
    const parent = join(root, request.attempt_id)
    const source = join(parent, "workspace")
    if (
      source !== request.workspace.canonical_path ||
      request.workspace.source_leaf_relative !== `${request.attempt_id}/workspace`
    )
      return false
    for (const path of [root, parent, source]) {
      const stat = lstatSync(path, { bigint: true })
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) return false
    }
    const stat = lstatSync(source, { bigint: true })
    const identity = request.workspace.identity
    if (
      identity.dev !== stat.dev.toString() ||
      identity.ino !== stat.ino.toString() ||
      (verifyBaseFiles &&
        (identity.uid !== Number(stat.uid) ||
          identity.gid !== Number(stat.gid) ||
          identity.mode !== Number(stat.mode) ||
          request.user.uid !== identity.uid ||
          request.user.gid !== identity.gid))
    )
      return false
    const git = join(source, ".git")
    const gitStat = lstatSync(git, { bigint: true })
    if (!gitStat.isDirectory() || gitStat.isSymbolicLink() || realpathSync(git) !== git)
      return false
    if (verifyBaseFiles) {
      const observed = scanTaskWorldWorkspace(source)
      if (
        canonicalJson(observed.files) !== canonicalJson(request.workspace.base_files) ||
        taskWorldBaseInventoryDigest(observed.files) !== request.workspace.base_inventory_digest
      )
        return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * The v5 controls directory is still exactly what the request binds: the same directory identity,
 * only `models.json` and `settings.json`, each with its bound SHA-256. The pod owner checks it
 * around candidate creation and the patch seal again after the attempt; neither check can see a
 * change that was made and reverted in between.
 */
export async function validTaskWorldPiControlsSource(
  workspaceRoot: string,
  request: Readonly<{ attempt_id: string; controls: TaskWorldPiDockerRequestV5["controls"] }>,
): Promise<boolean> {
  return (await inspectTaskWorldPiControlsSource(workspaceRoot, request)) === "matches_request"
}

/**
 * The same check with its failure split: `changed` when the directory or a file is observed to
 * differ, is missing or is replaced by a link, and `unreadable` when an access or I/O failure, or a
 * file that changed while it was read, left it unknown.
 */
export async function inspectTaskWorldPiControlsSource(
  workspaceRoot: string,
  request: Readonly<{ attempt_id: string; controls: TaskWorldPiDockerRequestV5["controls"] }>,
): Promise<"matches_request" | "changed" | "unreadable"> {
  try {
    const controls = request.controls
    const path = join(workspaceRoot, request.attempt_id, "controls")
    const directory = lstatSync(path, { bigint: true })
    return path !== controls.canonical_path ||
      controls.source_leaf_relative !== `${request.attempt_id}/controls` ||
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      realpathSync(path) !== path ||
      controls.identity.dev !== directory.dev.toString() ||
      controls.identity.ino !== directory.ino.toString() ||
      controls.identity.uid !== Number(directory.uid) ||
      controls.identity.gid !== Number(directory.gid) ||
      controls.identity.mode !== Number(directory.mode) ||
      // Every entry is mounted into the candidate, so exactly the two declared files may exist.
      readdirSync(path).sort().join("\n") !== "models.json\nsettings.json" ||
      (await controlFileSha256(join(path, "models.json"))) !== controls.models_sha256 ||
      (await controlFileSha256(join(path, "settings.json"))) !== controls.settings_sha256
      ? "changed"
      : "matches_request"
  } catch (cause) {
    const code = typeof cause === "object" && cause !== null ? Reflect.get(cause, "code") : null
    return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" ? "changed" : "unreadable"
  }
}

async function controlFileSha256(path: string): Promise<string | null> {
  const handle = await openNonBlockingNoFollow(path)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size > 65_536n) return null
    const bytes = await readFileAtMost(handle, 65_536)
    const after = await lstat(path, { bigint: true })
    // A file that changed while it was read may read alike again: unknown, not yet a change.
    if (bytes.length !== Number(before.size) || !sameCalibrationTestFile(before, after))
      throw new TypeError("TASK_WORLD_PI_CONTROL_UNSTABLE")
    return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
  } finally {
    await handle.close()
  }
}

/** The v4 calibration test file or a v5 control file is unchanged between two observations. */
export function sameCalibrationTestFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    right.isFile() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}
