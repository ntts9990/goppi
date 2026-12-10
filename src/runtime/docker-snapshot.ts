import { constants } from "node:fs"
import { lstat, open, readdir, realpath } from "node:fs/promises"
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { createExactUtf8Decoder } from "../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { type HarnessManifest, HarnessManifestSchema } from "../contracts/common.js"
import { componentForHarnessPath, HARNESS_COMPONENTS } from "../contracts/harness-path.js"
import { openNonBlockingNoFollow } from "../project/file-descriptors.js"
import {
  calculateComponentSnapshotDigest,
  calculateHarnessFileDigest,
  calculateHarnessManifestDigest,
} from "../proposals/digests.js"
import type { DockerHarnessSnapshotBind } from "./docker-contracts.js"

export const DOCKER_SNAPSHOT_MANIFEST = ".goppi-snapshot.json"
export const DOCKER_SNAPSHOT_MAX_FILES = 10_000
export const DOCKER_SNAPSHOT_MAX_FILE_BYTES = 256_000
export const DOCKER_SNAPSHOT_MAX_TOTAL_BYTES = 64 * 1024 * 1024

export type DockerHarnessSnapshotFile = Readonly<{
  path: string
  digest: string
  bytes: number
}>

export type DockerHarnessSnapshotManifest = Readonly<{
  schema: "goppi.docker_harness_snapshot_manifest.v1"
  harness_version: string
  manifest: HarnessManifest
  source_files: readonly DockerHarnessSnapshotFile[]
  generated_controls: readonly DockerHarnessSnapshotFile[]
}>

export type ValidatedDockerHarnessSnapshot = Readonly<{
  sourcePath: string
  manifest: DockerHarnessSnapshotManifest
  files: readonly DockerHarnessSnapshotFile[]
}>

export function calculateDockerHarnessSnapshotDigest(
  files: readonly DockerHarnessSnapshotFile[],
): string {
  return calculateLengthPrefixedSha256([
    "goppi:docker-harness-snapshot:v1",
    canonicalJson([...files].sort((left, right) => left.path.localeCompare(right.path))),
  ])
}

export function serializeDockerHarnessSnapshotManifest(
  manifest: DockerHarnessSnapshotManifest,
): string {
  return `${canonicalJson(manifest)}\n`
}

export async function validateDockerHarnessSnapshot(
  projectRoot: string,
  bind: DockerHarnessSnapshotBind,
): Promise<ValidatedDockerHarnessSnapshot> {
  if (!validBind(bind)) throw new TypeError("DOCKER_SNAPSHOT_BIND_INVALID")
  const canonicalRoot = await realpath(projectRoot)
  const sourcePath = resolve(canonicalRoot, bind.source_leaf_relative)
  if (relative(canonicalRoot, sourcePath).split(sep).join("/") !== bind.source_leaf_relative) {
    throw new TypeError("DOCKER_SNAPSHOT_PATH_INVALID")
  }
  await validatePrivateParents(canonicalRoot, sourcePath)
  const files = await readSnapshotFiles(sourcePath)
  if (calculateDockerHarnessSnapshotDigest(files) !== bind.source_digest) {
    throw new TypeError("DOCKER_SNAPSHOT_DIGEST_MISMATCH")
  }
  const manifestFile = files.find((file) => file.path === DOCKER_SNAPSHOT_MANIFEST)
  if (manifestFile === undefined) throw new TypeError("DOCKER_SNAPSHOT_MANIFEST_MISSING")
  const manifestText = await readStableUtf8File(join(sourcePath, DOCKER_SNAPSHOT_MANIFEST), 0o444)
  const manifest = parseManifest(manifestText)
  const actualSourceFiles = files.filter((file) => file.path !== DOCKER_SNAPSHOT_MANIFEST)
  if (
    canonicalJson(actualSourceFiles) !==
    canonicalJson([...manifest.source_files, ...manifest.generated_controls].sort(compareFiles))
  ) {
    throw new TypeError("DOCKER_SNAPSHOT_MANIFEST_MISMATCH")
  }
  await validateSourceManifest(sourcePath, manifest)
  return Object.freeze({ sourcePath, manifest, files })
}

async function validateSourceManifest(
  sourcePath: string,
  manifest: DockerHarnessSnapshotManifest,
): Promise<void> {
  const sourceFiles = await Promise.all(
    manifest.source_files.map(async (file) => {
      const component = componentForHarnessPath(`harness/${file.path}`)
      if (component === null) throw new TypeError("DOCKER_SNAPSHOT_MANIFEST_INVALID")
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
    throw new TypeError("DOCKER_SNAPSHOT_SOURCE_MANIFEST_MISMATCH")
  }
}

async function readSnapshotFiles(root: string): Promise<readonly DockerHarnessSnapshotFile[]> {
  const files: DockerHarnessSnapshotFile[] = []
  let totalBytes = 0
  const walk = async (directory: string, relativeDirectory: string): Promise<void> => {
    await validateDirectory(directory, 0o755)
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (!validLeafName(entry.name)) throw new TypeError("DOCKER_SNAPSHOT_ENTRY_INVALID")
      const child = join(directory, entry.name)
      const relativePath =
        relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(child, relativePath)
        continue
      }
      if (!entry.isFile()) throw new TypeError("DOCKER_SNAPSHOT_ENTRY_INVALID")
      const content = await readStableUtf8File(child, 0o444)
      const bytes = Buffer.byteLength(content, "utf8")
      totalBytes += bytes
      if (
        files.length >= DOCKER_SNAPSHOT_MAX_FILES ||
        bytes > DOCKER_SNAPSHOT_MAX_FILE_BYTES ||
        totalBytes > DOCKER_SNAPSHOT_MAX_TOTAL_BYTES
      ) {
        throw new TypeError("DOCKER_SNAPSHOT_LIMIT_EXCEEDED")
      }
      files.push(
        Object.freeze({
          path: relativePath,
          digest: calculateLengthPrefixedSha256(["goppi:docker-snapshot-file:v1", content]),
          bytes,
        }),
      )
    }
    await validateDirectory(directory, 0o755)
  }
  await walk(root, "")
  if (new Set(files.map((file) => file.path.toLocaleLowerCase("en-US"))).size !== files.length) {
    throw new TypeError("DOCKER_SNAPSHOT_PATH_AMBIGUOUS")
  }
  return Object.freeze(files)
}

async function readStableUtf8File(path: string, expectedMode: number): Promise<string> {
  const handle = await openNonBlockingNoFollow(path)
  try {
    const before = await handle.stat({ bigint: true })
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.uid !== BigInt(effectiveUid()) ||
      (before.mode & 0o777n) !== BigInt(expectedMode) ||
      before.size > BigInt(DOCKER_SNAPSHOT_MAX_FILE_BYTES)
    ) {
      throw new TypeError("DOCKER_SNAPSHOT_FILE_INVALID")
    }
    const expectedBytes = Number(before.size)
    const bytes = await readExpectedBytes(handle, expectedBytes)
    if (bytes.byteLength > DOCKER_SNAPSHOT_MAX_FILE_BYTES) {
      throw new TypeError("DOCKER_SNAPSHOT_FILE_INVALID")
    }
    if (bytes.byteLength !== expectedBytes) {
      throw new TypeError("DOCKER_SNAPSHOT_FILE_CHANGED")
    }
    const content = createExactUtf8Decoder().decode(bytes)
    const [after, current] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(path, { bigint: true }),
    ])
    if (
      current.isSymbolicLink() ||
      !current.isFile() ||
      current.nlink !== 1n ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      after.dev !== current.dev ||
      after.ino !== current.ino ||
      (current.mode & 0o777n) !== BigInt(expectedMode) ||
      current.uid !== BigInt(effectiveUid())
    ) {
      throw new TypeError("DOCKER_SNAPSHOT_FILE_CHANGED")
    }
    return content
  } finally {
    await handle.close()
  }
}

async function readExpectedBytes(
  handle: Awaited<ReturnType<typeof openNonBlockingNoFollow>>,
  expectedBytes: number,
): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(expectedBytes + 1)
  let offset = 0
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return bytes.subarray(0, offset)
}

async function validateDirectory(path: string, expectedMode: number): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const opened = await handle.stat({ bigint: true })
    const current = await lstat(path, { bigint: true })
    if (
      !opened.isDirectory() ||
      current.isSymbolicLink() ||
      !current.isDirectory() ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      opened.uid !== BigInt(effectiveUid()) ||
      (opened.mode & 0o777n) !== BigInt(expectedMode) ||
      (await realpath(path)) !== path
    ) {
      throw new TypeError("DOCKER_SNAPSHOT_DIRECTORY_INVALID")
    }
  } finally {
    await handle.close()
  }
}

async function validatePrivateParents(projectRoot: string, sourcePath: string): Promise<void> {
  const leafParent = dirname(sourcePath)
  const workspaces = dirname(leafParent)
  const goppi = dirname(workspaces)
  if (
    basename(goppi) !== ".goppi" ||
    basename(workspaces) !== "workspaces" ||
    dirname(goppi) !== projectRoot
  ) {
    throw new TypeError("DOCKER_SNAPSHOT_PATH_INVALID")
  }
  for (const directory of [goppi, workspaces, leafParent]) await validateDirectory(directory, 0o700)
  await validateDirectory(sourcePath, 0o755)
}

function parseManifest(content: string): DockerHarnessSnapshotManifest {
  let input: unknown
  try {
    input = JSON.parse(content)
  } catch {
    throw new TypeError("DOCKER_SNAPSHOT_MANIFEST_INVALID")
  }
  if (!isRecord(input) || Object.keys(input).some((key) => !MANIFEST_KEYS.has(key))) {
    throw new TypeError("DOCKER_SNAPSHOT_MANIFEST_INVALID")
  }
  const sourceFiles = input["source_files"]
  const generatedControls = input["generated_controls"]
  const harnessVersion = input["harness_version"]
  const parsedManifest = HarnessManifestSchema.safeParse(input["manifest"])
  if (
    input["schema"] !== "goppi.docker_harness_snapshot_manifest.v1" ||
    typeof harnessVersion !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(harnessVersion) ||
    !parsedManifest.success ||
    !Array.isArray(sourceFiles) ||
    sourceFiles.length > DOCKER_SNAPSHOT_MAX_FILES ||
    !sourceFiles.every(validSourceRecord) ||
    !Array.isArray(generatedControls) ||
    generatedControls.length > DOCKER_SNAPSHOT_MAX_FILES ||
    !generatedControls.every(validControlRecord)
  ) {
    throw new TypeError("DOCKER_SNAPSHOT_MANIFEST_INVALID")
  }
  const ordered = [...sourceFiles].sort((left, right) => left.path.localeCompare(right.path))
  const orderedControls = [...generatedControls].sort(compareFiles)
  const allPaths = [...sourceFiles, ...generatedControls].map((file) => file.path)
  if (
    canonicalJson(sourceFiles) !== canonicalJson(ordered) ||
    canonicalJson(generatedControls) !== canonicalJson(orderedControls) ||
    new Set(allPaths).size !== allPaths.length
  ) {
    throw new TypeError("DOCKER_SNAPSHOT_MANIFEST_INVALID")
  }
  return Object.freeze({
    schema: "goppi.docker_harness_snapshot_manifest.v1",
    harness_version: harnessVersion,
    manifest: parsedManifest.data,
    source_files: Object.freeze(sourceFiles.map((file) => Object.freeze({ ...file }))),
    generated_controls: Object.freeze(generatedControls.map((file) => Object.freeze({ ...file }))),
  })
}

function validBind(bind: DockerHarnessSnapshotBind): boolean {
  return (
    /^\.goppi\/workspaces\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/(?:baseline|candidate)$/.test(
      bind.source_leaf_relative,
    ) &&
    /^sha256:[a-f0-9]{64}$/.test(bind.source_digest) &&
    bind.target === "/goppi/harness" &&
    bind.mode === "readonly"
  )
}

function validFileRecord(value: unknown): value is DockerHarnessSnapshotFile {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => FILE_KEYS.has(key)) &&
    Object.keys(value).length === FILE_KEYS.size &&
    typeof value["path"] === "string" &&
    validRelativePath(value["path"]) &&
    value["path"] !== DOCKER_SNAPSHOT_MANIFEST &&
    typeof value["digest"] === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(value["digest"]) &&
    Number.isSafeInteger(value["bytes"]) &&
    typeof value["bytes"] === "number" &&
    value["bytes"] >= 0 &&
    value["bytes"] <= DOCKER_SNAPSHOT_MAX_FILE_BYTES
  )
}

function validControlRecord(value: unknown): value is DockerHarnessSnapshotFile {
  return (
    validFileRecord(value) &&
    /^\.goppi-runtime\/[a-f0-9]{16,64}\/(?:models|settings)\.json$/.test(value.path)
  )
}

function validSourceRecord(value: unknown): value is DockerHarnessSnapshotFile {
  return validFileRecord(value) && componentForHarnessPath(`harness/${value.path}`) !== null
}

function compareFiles(left: DockerHarnessSnapshotFile, right: DockerHarnessSnapshotFile): number {
  return left.path.localeCompare(right.path)
}

function validRelativePath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 4_096 &&
    !path.includes("\\") &&
    !path.startsWith("/") &&
    path === posix.normalize(path) &&
    path.split("/").every(validLeafName)
  )
}

function validLeafName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    ![...name].some((character) => {
      const code = character.charCodeAt(0)
      return code <= 31 || code === 127 || code === 0x2028 || code === 0x2029
    })
  )
}

function effectiveUid(): number {
  return process.geteuid?.() ?? process.getuid?.() ?? -1
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const MANIFEST_KEYS = new Set([
  "schema",
  "harness_version",
  "manifest",
  "source_files",
  "generated_controls",
])
const FILE_KEYS = new Set(["path", "digest", "bytes"])
