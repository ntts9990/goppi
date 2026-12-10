import { chmod, lstat, mkdir, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import type { HarnessComponent, HarnessManifest } from "../../contracts/common.js"
import { syncDirectory } from "../../project/private-filesystem.js"
import { NativeHarnessSnapshotBindSchema } from "../../runtime/native-contracts.js"
import {
  type GeneratedHarnessControl,
  syncPublishedTree,
  validateRunRoot,
  writePublishedFile,
} from "./harness-snapshot.js"
import type { NativeHarnessSnapshot } from "./native-snapshot.js"
import { buildNativeSnapshotMaterial } from "./native-snapshot-material.js"
import { validateNativeHarnessSnapshot } from "./native-snapshot-validation.js"

export { calculateNativeSnapshotFileDigest } from "./native-snapshot-tree.js"
export async function publishNativeSnapshot(
  runRoot: string,
  leaf: "baseline" | "candidate",
  sourceFiles: readonly Readonly<{
    path: string
    component: HarnessComponent
    content: string
    digest: string
    bytes: number
  }>[],
  manifest: HarnessManifest,
  generatedControls: readonly GeneratedHarnessControl[],
  beforePublish: () => Promise<unknown>,
): Promise<NativeHarnessSnapshot> {
  const { projectRoot, sourceLeafRelative } = await validateRunRoot(runRoot, leaf)
  const target = join(runRoot, leaf)
  const temporary = join(runRoot, `.${leaf}.${process.pid}.${crypto.randomUUID()}.tmp`)
  const material = buildNativeSnapshotMaterial({ sourceFiles, manifest, generatedControls })
  const reference = NativeHarnessSnapshotBindSchema.parse({
    source_leaf_relative: sourceLeafRelative,
    source_digest: material.source_digest,
  })
  let occupiedTarget = await pathExists(target)
  if (occupiedTarget) {
    await beforePublish()
  } else {
    let temporaryCreated = false
    try {
      await mkdir(temporary, { mode: 0o755 })
      temporaryCreated = true
      await chmod(temporary, 0o755)
      for (const role of ["source", "generated_control", "snapshot_manifest"] as const)
        for (const file of material.files.filter((candidate) => candidate.role === role))
          await writePublishedFile(temporary, file.path, file.content)
      await syncPublishedTree(temporary)
      await beforePublish()
      try {
        await rename(temporary, target)
        temporaryCreated = false
      } catch (cause) {
        if (!isExisting(cause)) throw cause
        occupiedTarget = true
      }
    } finally {
      if (temporaryCreated) await rm(temporary, { recursive: true, force: true })
    }
  }
  if (!occupiedTarget) await syncDirectory(runRoot)
  const validated = await validateNativeHarnessSnapshot(projectRoot, reference)
  if (
    validated.manifest.harness_version !== material.harness_version ||
    canonicalJson(validated.manifest.manifest) !== canonicalJson(manifest)
  ) {
    throw new TypeError("HARNESS_SNAPSHOT_PUBLICATION_INVALID")
  }
  if (occupiedTarget) await syncDirectory(runRoot)
  return Object.freeze({
    reference,
    harness_version: material.harness_version,
    manifest: material.manifest,
    files: Object.freeze(
      sourceFiles.map(({ path, digest, bytes }) => Object.freeze({ path, digest, bytes })),
    ),
  })
}
function isExisting(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    "code" in cause &&
    (cause.code === "EEXIST" || cause.code === "ENOTEMPTY")
  )
}
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false
    throw cause
  }
}
