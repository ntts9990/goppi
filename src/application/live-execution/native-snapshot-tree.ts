import { join, posix } from "node:path"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { type HarnessManifest, HarnessManifestSchema } from "../../contracts/common.js"
import { componentForHarnessPath, HARNESS_COMPONENTS } from "../../contracts/harness-path.js"
import {
  calculateComponentSnapshotDigest,
  calculateHarnessFileDigest,
  calculateHarnessManifestDigest,
} from "../../proposals/digests.js"
import {
  NATIVE_SNAPSHOT_MAX_FILE_BYTES,
  NATIVE_SNAPSHOT_MAX_FILES,
  type NativeHarnessSnapshotFile,
} from "./native-snapshot-contracts.js"
import { readSnapshotFiles, readStableUtf8File } from "./native-snapshot-files.js"

export const NATIVE_SNAPSHOT_MANIFEST = ".goppi-snapshot.json"

export type NativeHarnessSnapshotManifest = Readonly<{
  schema: "goppi.native_harness_snapshot_manifest.v1"
  harness_version: string
  manifest: HarnessManifest
  source_files: readonly NativeHarnessSnapshotFile[]
  generated_controls: readonly NativeHarnessSnapshotFile[]
}>

export type ValidatedNativeHarnessSnapshot = Readonly<{
  sourcePath: string
  manifest: NativeHarnessSnapshotManifest
  files: readonly NativeHarnessSnapshotFile[]
}>

export function calculateNativeHarnessSnapshotDigest(
  files: readonly NativeHarnessSnapshotFile[],
): string {
  return calculateLengthPrefixedSha256([
    "goppi:native-harness-snapshot:v1",
    canonicalJson([...files].sort((left, right) => left.path.localeCompare(right.path))),
  ])
}

export function calculateNativeSnapshotFileDigest(content: string): string {
  return calculateLengthPrefixedSha256(["goppi:native-snapshot-file:v1", content])
}

export function serializeNativeHarnessSnapshotManifest(
  manifest: NativeHarnessSnapshotManifest,
): string {
  return `${canonicalJson(manifest)}\n`
}

export async function validateNativeSnapshotTree(
  sourcePath: string,
  expectedSourceDigest: string,
): Promise<ValidatedNativeHarnessSnapshot> {
  const files = await readSnapshotFiles(sourcePath)
  if (calculateNativeHarnessSnapshotDigest(files) !== expectedSourceDigest) {
    throw new TypeError("SNAPSHOT_IDENTITY_MISMATCH")
  }
  const manifestFile = files.find((file) => file.path === NATIVE_SNAPSHOT_MANIFEST)
  if (manifestFile === undefined) throw new TypeError("NATIVE_SNAPSHOT_MANIFEST_MISSING")
  const manifestText = await readStableUtf8File(join(sourcePath, NATIVE_SNAPSHOT_MANIFEST), 0o444)
  const manifest = parseManifest(manifestText)
  const actualSourceFiles = files.filter((file) => file.path !== NATIVE_SNAPSHOT_MANIFEST)
  if (
    canonicalJson(actualSourceFiles) !==
    canonicalJson([...manifest.source_files, ...manifest.generated_controls].sort(compareFiles))
  ) {
    throw new TypeError("NATIVE_SNAPSHOT_MANIFEST_MISMATCH")
  }
  await validateSourceManifest(sourcePath, manifest)
  return Object.freeze({ sourcePath, manifest, files })
}

async function validateSourceManifest(
  sourcePath: string,
  manifest: NativeHarnessSnapshotManifest,
): Promise<void> {
  const sourceFiles = await Promise.all(
    manifest.source_files.map(async (file) => {
      const component = componentForHarnessPath(`harness/${file.path}`)
      if (component === null) throw new TypeError("NATIVE_SNAPSHOT_MANIFEST_INVALID")
      const content = await readStableUtf8File(join(sourcePath, file.path), 0o444)
      return {
        component,
        path: `harness/${file.path}`,
        digest: calculateHarnessFileDigest(content),
      }
    }),
  )
  const candidate = Object.fromEntries(
    HARNESS_COMPONENTS.map((component) => [
      component,
      calculateComponentSnapshotDigest(
        sourceFiles
          .filter((file) => file.component === component)
          .map(({ path, digest }) => ({ path, digest })),
      ),
    ]),
  )
  const parsed = HarnessManifestSchema.parse(candidate)
  if (
    canonicalJson(parsed) !== canonicalJson(manifest.manifest) ||
    calculateHarnessManifestDigest(parsed) !== manifest.harness_version
  ) {
    throw new TypeError("NATIVE_SNAPSHOT_SOURCE_MANIFEST_MISMATCH")
  }
}

const fileRecord = z
  .object({
    path: z.string().refine(validRelativePath),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    bytes: z.number().int().nonnegative().max(NATIVE_SNAPSHOT_MAX_FILE_BYTES),
  })
  .strict()
  .readonly()
const manifestSchema = z
  .object({
    schema: z.literal("goppi.native_harness_snapshot_manifest.v1"),
    harness_version: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    manifest: HarnessManifestSchema,
    source_files: z
      .array(fileRecord.refine((file) => componentForHarnessPath(`harness/${file.path}`) !== null))
      .max(NATIVE_SNAPSHOT_MAX_FILES)
      .readonly(),
    generated_controls: z
      .array(
        fileRecord.refine((file) =>
          /^\.goppi-runtime\/[a-f0-9]{16,64}\/(?:(?:models|settings)\.json|system-prompt\.md)$/.test(
            file.path,
          ),
        ),
      )
      .max(NATIVE_SNAPSHOT_MAX_FILES)
      .readonly(),
  })
  .strict()
  .readonly()

function parseManifest(content: string): NativeHarnessSnapshotManifest {
  const manifest = manifestSchema.parse(JSON.parse(content))
  const all = [...manifest.source_files, ...manifest.generated_controls]
  if (
    new Set(all.map((file) => file.path)).size !== all.length ||
    canonicalJson(manifest.source_files) !==
      canonicalJson([...manifest.source_files].sort(compareFiles)) ||
    canonicalJson(manifest.generated_controls) !==
      canonicalJson([...manifest.generated_controls].sort(compareFiles))
  )
    throw new TypeError("NATIVE_SNAPSHOT_MANIFEST_INVALID")
  return manifest
}

function compareFiles(left: NativeHarnessSnapshotFile, right: NativeHarnessSnapshotFile): number {
  return left.path.localeCompare(right.path)
}

export function validRelativePath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 4096 &&
    path !== NATIVE_SNAPSHOT_MANIFEST &&
    !path.includes("\\") &&
    !path.startsWith("/") &&
    path === posix.normalize(path) &&
    path.split("/").every(
      (name) =>
        name.length > 0 &&
        name !== "." &&
        name !== ".." &&
        [...name].every((character) => {
          const code = character.charCodeAt(0)
          return code > 31 && code !== 127 && code !== 0x2028 && code !== 0x2029
        }),
    )
  )
}
