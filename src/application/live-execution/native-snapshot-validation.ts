import { realpath } from "node:fs/promises"
import { relative, resolve, sep } from "node:path"
import {
  type AnyNativeHarnessSnapshotBind,
  type NativeHarnessSnapshotBind,
  NativeHarnessSnapshotBindV2Schema,
} from "../../runtime/native-contracts.js"
import { validatePrivateParents } from "./native-snapshot-files.js"
import {
  type ValidatedNativeHarnessSnapshot,
  validateNativeSnapshotTree,
} from "./native-snapshot-tree.js"
import { validateNativeWorkspaceCacheV2 } from "./native-workspace-cache.js"

export {
  NATIVE_SNAPSHOT_MAX_FILE_BYTES,
  NATIVE_SNAPSHOT_MAX_FILES,
  NATIVE_SNAPSHOT_MAX_TOTAL_BYTES,
  type NativeHarnessSnapshotFile,
} from "./native-snapshot-contracts.js"
export {
  calculateNativeHarnessSnapshotDigest,
  calculateNativeSnapshotFileDigest,
  NATIVE_SNAPSHOT_MANIFEST,
  type NativeHarnessSnapshotManifest,
  serializeNativeHarnessSnapshotManifest,
  type ValidatedNativeHarnessSnapshot,
  validateNativeSnapshotTree,
  validRelativePath,
} from "./native-snapshot-tree.js"

export async function validateNativeHarnessSnapshot(
  projectRoot: string,
  bind: NativeHarnessSnapshotBind,
): Promise<ValidatedNativeHarnessSnapshot> {
  if (!validBind(bind)) throw new TypeError("NATIVE_SNAPSHOT_BIND_INVALID")
  const canonicalRoot = await realpath(projectRoot)
  const sourcePath = resolve(canonicalRoot, bind.source_leaf_relative)
  if (relative(canonicalRoot, sourcePath).split(sep).join("/") !== bind.source_leaf_relative) {
    throw new TypeError("NATIVE_SNAPSHOT_PATH_INVALID")
  }
  await validatePrivateParents(canonicalRoot, sourcePath)
  return validateNativeSnapshotTree(sourcePath, bind.source_digest)
}

export async function validateAnyNativeHarnessSnapshot(
  projectRoot: string,
  bind: AnyNativeHarnessSnapshotBind,
): Promise<ValidatedNativeHarnessSnapshot> {
  const v2 = NativeHarnessSnapshotBindV2Schema.safeParse(bind)
  return v2.success
    ? validateNativeWorkspaceCacheV2(projectRoot, v2.data)
    : validateNativeHarnessSnapshot(projectRoot, bind as NativeHarnessSnapshotBind)
}

function validBind(bind: NativeHarnessSnapshotBind): boolean {
  return (
    /^\.goppi\/workspaces\/[a-f0-9]{64}\/(?:baseline|candidate)$/.test(bind.source_leaf_relative) &&
    /^sha256:[a-f0-9]{64}$/.test(bind.source_digest)
  )
}
