import { createHash } from "node:crypto"
import {
  type HarnessComponent,
  type HarnessManifest,
  HarnessManifestSchema,
} from "../../contracts/common.js"
import { calculateHarnessManifestDigest } from "../../proposals/digests.js"
import type { GeneratedHarnessControl } from "./harness-snapshot.js"
import {
  NATIVE_SNAPSHOT_MAX_FILE_BYTES,
  NATIVE_SNAPSHOT_MAX_FILES,
  NATIVE_SNAPSHOT_MAX_TOTAL_BYTES,
} from "./native-snapshot-contracts.js"
import {
  calculateNativeHarnessSnapshotDigest,
  calculateNativeSnapshotFileDigest,
  NATIVE_SNAPSHOT_MANIFEST,
  type NativeHarnessSnapshotManifest,
  serializeNativeHarnessSnapshotManifest,
  validRelativePath,
} from "./native-snapshot-tree.js"

export type NativeSnapshotMaterialFile = Readonly<{
  path: string
  role: "source" | "generated_control" | "snapshot_manifest"
  component?: HarnessComponent
  content: string
  raw_blob_sha256: string
  snapshot_file_digest: string
  bytes: number
}>

export type NativeSnapshotMaterial = Readonly<{
  snapshot_manifest: NativeHarnessSnapshotManifest
  snapshot_manifest_content: string
  source_digest: string
  harness_version: string
  manifest: HarnessManifest
  files: readonly NativeSnapshotMaterialFile[]
}>

export function buildNativeSnapshotMaterial(
  input: Readonly<{
    sourceFiles: readonly Readonly<{
      path: string
      component: HarnessComponent
      content: string
      digest: string
      bytes: number
    }>[]
    manifest: HarnessManifest
    generatedControls: readonly GeneratedHarnessControl[]
  }>,
): NativeSnapshotMaterial {
  const sourceFiles = input.sourceFiles.map((file) => {
    const path = file.path.slice("harness/".length)
    if (!file.path.startsWith("harness/") || !validRelativePath(path)) {
      throw new TypeError("HARNESS_EXPORT_PATH_INVALID")
    }
    return materialFile({
      path,
      role: "source",
      component: file.component,
      content: file.content,
      bytes: file.bytes,
    })
  })
  sourceFiles.sort(compareMaterialFiles)
  const generatedControls = input.generatedControls.map((control) => {
    const bytes = Buffer.byteLength(control.content, "utf8")
    if (
      !/^\.goppi-runtime\/[a-f0-9]{16,64}\/(?:(?:models|settings)\.json|system-prompt\.md)$/.test(
        control.path,
      ) ||
      bytes > NATIVE_SNAPSHOT_MAX_FILE_BYTES
    ) {
      throw new TypeError("HARNESS_CONTROL_INVALID")
    }
    return materialFile({
      path: control.path,
      role: "generated_control",
      content: control.content,
      bytes,
    })
  })
  generatedControls.sort(compareMaterialFiles)
  if (
    new Set(generatedControls.map((file) => file.path)).size !== generatedControls.length ||
    sourceFiles.length + generatedControls.length > NATIVE_SNAPSHOT_MAX_FILES ||
    [...sourceFiles, ...generatedControls].reduce((total, file) => total + file.bytes, 0) >
      NATIVE_SNAPSHOT_MAX_TOTAL_BYTES
  ) {
    throw new TypeError("HARNESS_CONTROL_INVALID")
  }
  const manifest = HarnessManifestSchema.parse(input.manifest)
  const snapshotManifest: NativeHarnessSnapshotManifest = Object.freeze({
    schema: "goppi.native_harness_snapshot_manifest.v1",
    harness_version: calculateHarnessManifestDigest(manifest),
    manifest,
    source_files: Object.freeze(sourceFiles.map(snapshotRecord)),
    generated_controls: Object.freeze(generatedControls.map(snapshotRecord)),
  })
  const snapshotManifestContent = serializeNativeHarnessSnapshotManifest(snapshotManifest)
  const manifestFile = materialFile({
    path: NATIVE_SNAPSHOT_MANIFEST,
    role: "snapshot_manifest",
    content: snapshotManifestContent,
    bytes: Buffer.byteLength(snapshotManifestContent, "utf8"),
  })
  const files = [...sourceFiles, ...generatedControls, manifestFile].sort(compareMaterialFiles)
  if (
    files.length > NATIVE_SNAPSHOT_MAX_FILES ||
    files.some((file) => file.bytes > NATIVE_SNAPSHOT_MAX_FILE_BYTES) ||
    files.reduce((total, file) => total + file.bytes, 0) > NATIVE_SNAPSHOT_MAX_TOTAL_BYTES
  ) {
    throw new TypeError("HARNESS_SNAPSHOT_LIMIT_EXCEEDED")
  }
  return Object.freeze({
    snapshot_manifest: snapshotManifest,
    snapshot_manifest_content: snapshotManifestContent,
    source_digest: calculateNativeHarnessSnapshotDigest(files.map(snapshotRecord)),
    harness_version: snapshotManifest.harness_version,
    manifest: snapshotManifest.manifest,
    files: Object.freeze(files),
  })
}

function materialFile(input: {
  path: string
  role: NativeSnapshotMaterialFile["role"]
  component?: HarnessComponent
  content: string
  bytes: number
}): NativeSnapshotMaterialFile {
  return Object.freeze({
    path: input.path,
    role: input.role,
    ...(input.component === undefined ? {} : { component: input.component }),
    content: input.content,
    raw_blob_sha256: `sha256:${createHash("sha256").update(input.content, "utf8").digest("hex")}`,
    snapshot_file_digest: calculateNativeSnapshotFileDigest(input.content),
    bytes: input.bytes,
  })
}

function snapshotRecord(file: NativeSnapshotMaterialFile) {
  return Object.freeze({ path: file.path, digest: file.snapshot_file_digest, bytes: file.bytes })
}

function compareMaterialFiles(
  left: NativeSnapshotMaterialFile,
  right: NativeSnapshotMaterialFile,
): number {
  return left.path.localeCompare(right.path)
}
