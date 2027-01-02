import { constants } from "node:fs"
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises"
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { createExactUtf8Decoder } from "../../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { HarnessComponent, HarnessManifest } from "../../contracts/common.js"
import { HarnessManifestSchema } from "../../contracts/common.js"
import {
  componentForHarnessPath,
  HARNESS_COMPONENTS,
  HarnessPathSchema,
} from "../../contracts/harness-path.js"
import {
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
} from "../../project/artifacts.js"
import { printableJsonString } from "../../project/display-text.js"
import { openNonBlockingNoFollow } from "../../project/file-descriptors.js"
import { syncDirectory } from "../../project/private-filesystem.js"
import type { ProposalArtifact } from "../../proposals/contracts.js"
import { ProposalArtifactSchema } from "../../proposals/contracts.js"
import {
  calculateComponentSnapshotDigest,
  calculateHarnessFileDigest,
  calculateHarnessManifestDigest,
} from "../../proposals/digests.js"
import type { DockerHarnessSnapshotBind } from "../../runtime/docker-contracts.js"
import {
  calculateDockerHarnessSnapshotDigest,
  DOCKER_SNAPSHOT_MANIFEST,
  DOCKER_SNAPSHOT_MAX_FILE_BYTES,
  DOCKER_SNAPSHOT_MAX_FILES,
  DOCKER_SNAPSHOT_MAX_TOTAL_BYTES,
  type DockerHarnessSnapshotFile,
  type DockerHarnessSnapshotManifest,
  serializeDockerHarnessSnapshotManifest,
  validateDockerHarnessSnapshot,
} from "../../runtime/docker-snapshot.js"

/**
 * The harness has a link. A link can lead out of the harness, and its file can change under another
 * name, so the harness has only regular files with one name. The message names the first link.
 */
export class HarnessLinkError extends TypeError {
  readonly context: Readonly<{ remediation: string }>
  constructor(code: "HARNESS_ENTRY_INVALID" | "HARNESS_FILE_INVALID", path: string) {
    super(code)
    const link =
      code === "HARNESS_ENTRY_INVALID"
        ? `${printableJsonString(path)} is a symbolic link`
        : `${printableJsonString(path)} is a file with more than one name (a hard link)`
    this.context = Object.freeze({
      remediation: `The harness has a link: ${link}. Goppi accepts only regular files in the harness. Put a copy of the file or the directory there, or remove the link if the harness does not need it. Goppi names the first link that it finds, so there can be more. Then run the same command again.`,
    })
  }
}

export type HarnessInventoryFile = Readonly<{
  path: string
  component: HarnessComponent
  content: string
  digest: string
  bytes: number
  source: Readonly<{ dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }>
}>

export type HarnessInventory = Readonly<{
  project_root: string
  relative_harness_root: string
  harness_version: string
  manifest: HarnessManifest
  files: readonly HarnessInventoryFile[]
}>

export type HarnessSnapshot = Readonly<{
  bind: DockerHarnessSnapshotBind
  harness_version: string
  manifest: HarnessManifest
  files: readonly Readonly<{ path: string; digest: string; bytes: number }>[]
}>

export type GeneratedHarnessControl = Readonly<{ path: string; content: string }>

export async function inventoryHarness(
  projectRoot: string,
  relativeHarnessRoot: string,
  options: Readonly<{ readonly readBudget?: ReadProjectByteBudget }> = {},
): Promise<HarnessInventory> {
  if (!validHarnessRoot(relativeHarnessRoot)) throw new TypeError("HARNESS_ROOT_INVALID")
  const canonicalRoot = await realpath(projectRoot)
  const harnessRoot = resolve(canonicalRoot, relativeHarnessRoot)
  if (relative(canonicalRoot, harnessRoot).split(sep).join("/") !== relativeHarnessRoot) {
    throw new TypeError("HARNESS_ROOT_INVALID")
  }
  if ((await lstat(harnessRoot)).isSymbolicLink())
    throw new HarnessLinkError("HARNESS_ENTRY_INVALID", relativeHarnessRoot)
  const files: HarnessInventoryFile[] = []
  let totalBytes = 0
  const walk = async (directory: string): Promise<void> => {
    const before = await stableDirectory(directory)
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (!validLeafName(entry.name)) throw new TypeError("HARNESS_ENTRY_INVALID")
      const child = join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(child)
        continue
      }
      const path = relative(canonicalRoot, child).split(sep).join("/")
      if (entry.isSymbolicLink()) throw new HarnessLinkError("HARNESS_ENTRY_INVALID", path)
      if (!entry.isFile()) throw new TypeError("HARNESS_ENTRY_INVALID")
      const component = componentForHarnessPath(path)
      if (component === null || !HarnessPathSchema.safeParse(path).success) {
        throw new TypeError("HARNESS_PATH_UNRECOGNIZED")
      }
      const file = await readInventoryFile(child, path, component, options.readBudget)
      totalBytes += file.bytes
      if (
        files.length >= DOCKER_SNAPSHOT_MAX_FILES ||
        totalBytes > DOCKER_SNAPSHOT_MAX_TOTAL_BYTES
      ) {
        throw new TypeError("HARNESS_INVENTORY_LIMIT_EXCEEDED")
      }
      files.push(file)
    }
    const after = await stat(directory, { bigint: true })
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs) {
      throw new TypeError("HARNESS_DIRECTORY_CHANGED")
    }
  }
  await walk(harnessRoot)
  files.sort((left, right) => left.path.localeCompare(right.path))
  if (new Set(files.map((file) => file.path.toLocaleLowerCase("en-US"))).size !== files.length) {
    throw new TypeError("HARNESS_PATH_AMBIGUOUS")
  }
  const manifest = manifestForFiles(files)
  return Object.freeze({
    project_root: canonicalRoot,
    relative_harness_root: relativeHarnessRoot,
    harness_version: calculateHarnessManifestDigest(manifest),
    manifest,
    files: Object.freeze(files),
  })
}

export async function exportBaselineSnapshot(
  runRoot: string,
  inventory: HarnessInventory,
  generatedControls: readonly GeneratedHarnessControl[] = [],
): Promise<HarnessSnapshot> {
  await validateInventoryUnchanged(inventory)
  return publishSnapshot(
    runRoot,
    "baseline",
    inventory.files,
    inventory.manifest,
    generatedControls,
    () => validateInventoryUnchanged(inventory),
  )
}

export async function materializeCandidateSnapshot(
  runRoot: string,
  baseline: HarnessSnapshot,
  proposalInput: ProposalArtifact,
  generatedControls: readonly GeneratedHarnessControl[] = [],
): Promise<HarnessSnapshot> {
  const proposal = ProposalArtifactSchema.parse(proposalInput)
  if (
    proposal.manifest.parent.harness_version !== baseline.harness_version ||
    canonicalJson(proposal.manifest.parent.manifest) !== canonicalJson(baseline.manifest)
  ) {
    throw new TypeError("PROPOSAL_PARENT_MISMATCH")
  }
  const { projectRoot } = await validateRunRoot(runRoot)
  const validatedBaseline = await validateDockerHarnessSnapshot(projectRoot, baseline.bind)
  const sourceFiles = await Promise.all(
    validatedBaseline.manifest.source_files.map(async (file) => {
      const exportedPath = file.path
      const harnessPath = `harness/${exportedPath}`
      const component = componentForHarnessPath(harnessPath)
      if (component === null) throw new TypeError("BASELINE_SOURCE_INVALID")
      const content = await readPublishedFile(join(validatedBaseline.sourcePath, exportedPath))
      return Object.freeze({
        path: harnessPath,
        component,
        content,
        digest: calculateHarnessFileDigest(content),
        bytes: Buffer.byteLength(content, "utf8"),
      })
    }),
  )
  const targetIndex = sourceFiles.findIndex((file) => file.path === proposal.target.path)
  if (targetIndex < 0) throw new TypeError("PROPOSAL_TARGET_MISSING")
  const target = sourceFiles[targetIndex]
  if (target === undefined || target.digest !== proposal.target.before_digest) {
    throw new TypeError("PROPOSAL_BEFORE_MISMATCH")
  }
  const afterContent = applySingleFileDiff(target.content, proposal.unified_diff, target.path)
  if (calculateHarnessFileDigest(afterContent) !== proposal.target.after_digest) {
    throw new TypeError("PROPOSAL_AFTER_MISMATCH")
  }
  sourceFiles[targetIndex] = Object.freeze({
    ...target,
    content: afterContent,
    digest: proposal.target.after_digest,
    bytes: Buffer.byteLength(afterContent, "utf8"),
  })
  const manifest = manifestForFiles(sourceFiles)
  if (
    canonicalJson(manifest) !== canonicalJson(proposal.manifest.candidate.manifest) ||
    calculateHarnessManifestDigest(manifest) !== proposal.manifest.candidate.harness_version
  ) {
    throw new TypeError("PROPOSAL_MANIFEST_MISMATCH")
  }
  return publishSnapshot(runRoot, "candidate", sourceFiles, manifest, generatedControls, () =>
    validateDockerHarnessSnapshot(projectRoot, baseline.bind),
  )
}

async function publishSnapshot(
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
): Promise<HarnessSnapshot> {
  const { projectRoot, sourceLeafRelative } = await validateRunRoot(runRoot, leaf)
  const target = join(runRoot, leaf)
  const temporary = join(runRoot, `.${leaf}.${process.pid}.${crypto.randomUUID()}.tmp`)
  const exportFiles = sourceFiles.map((file) => {
    const exportPath = file.path.slice("harness/".length)
    if (!validExportPath(exportPath)) throw new TypeError("HARNESS_EXPORT_PATH_INVALID")
    return Object.freeze({
      path: exportPath,
      content: file.content,
      digest: snapshotFileDigest(file.content),
      bytes: file.bytes,
    })
  })
  exportFiles.sort((left, right) => left.path.localeCompare(right.path))
  const sourceRecords = exportFiles.map(({ path, digest, bytes }) => ({ path, digest, bytes }))
  const controlFiles = generatedControls.map((control) => {
    if (
      !/^\.goppi-runtime\/[a-f0-9]{16,64}\/(?:models|settings)\.json$/.test(control.path) ||
      Buffer.byteLength(control.content, "utf8") > DOCKER_SNAPSHOT_MAX_FILE_BYTES
    ) {
      throw new TypeError("HARNESS_CONTROL_INVALID")
    }
    return Object.freeze({
      path: control.path,
      content: control.content,
      digest: snapshotFileDigest(control.content),
      bytes: Buffer.byteLength(control.content, "utf8"),
    })
  })
  controlFiles.sort((left, right) => left.path.localeCompare(right.path))
  if (
    new Set(controlFiles.map((file) => file.path)).size !== controlFiles.length ||
    sourceRecords.length + controlFiles.length > DOCKER_SNAPSHOT_MAX_FILES ||
    [...exportFiles, ...controlFiles].reduce((total, file) => total + file.bytes, 0) >
      DOCKER_SNAPSHOT_MAX_TOTAL_BYTES
  ) {
    throw new TypeError("HARNESS_CONTROL_INVALID")
  }
  const controlRecords = controlFiles.map(({ path, digest, bytes }) => ({ path, digest, bytes }))
  const snapshotManifest: DockerHarnessSnapshotManifest = Object.freeze({
    schema: "goppi.docker_harness_snapshot_manifest.v1",
    harness_version: calculateHarnessManifestDigest(manifest),
    manifest: HarnessManifestSchema.parse(manifest),
    source_files: Object.freeze(sourceRecords),
    generated_controls: Object.freeze(controlRecords),
  })
  const manifestContent = serializeDockerHarnessSnapshotManifest(snapshotManifest)
  const allRecords: DockerHarnessSnapshotFile[] = [
    ...sourceRecords,
    ...controlRecords,
    {
      path: DOCKER_SNAPSHOT_MANIFEST,
      digest: snapshotFileDigest(manifestContent),
      bytes: Buffer.byteLength(manifestContent, "utf8"),
    },
  ].sort((left, right) => left.path.localeCompare(right.path))
  if (
    allRecords.length > DOCKER_SNAPSHOT_MAX_FILES ||
    allRecords.some((file) => file.bytes > DOCKER_SNAPSHOT_MAX_FILE_BYTES) ||
    allRecords.reduce((total, file) => total + file.bytes, 0) > DOCKER_SNAPSHOT_MAX_TOTAL_BYTES
  ) {
    throw new TypeError("HARNESS_SNAPSHOT_LIMIT_EXCEEDED")
  }
  const bind = Object.freeze({
    source_leaf_relative: sourceLeafRelative,
    source_digest: calculateDockerHarnessSnapshotDigest(allRecords),
    target: "/goppi/harness" as const,
    mode: "readonly" as const,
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
      for (const file of exportFiles) await writePublishedFile(temporary, file.path, file.content)
      for (const file of controlFiles) await writePublishedFile(temporary, file.path, file.content)
      await writePublishedFile(temporary, DOCKER_SNAPSHOT_MANIFEST, manifestContent)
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
  const validated = await validateDockerHarnessSnapshot(projectRoot, bind)
  if (
    validated.manifest.harness_version !== snapshotManifest.harness_version ||
    canonicalJson(validated.manifest.manifest) !== canonicalJson(manifest)
  ) {
    throw new TypeError("HARNESS_SNAPSHOT_PUBLICATION_INVALID")
  }
  if (occupiedTarget) await syncDirectory(runRoot)
  return Object.freeze({
    bind,
    harness_version: snapshotManifest.harness_version,
    manifest: snapshotManifest.manifest,
    files: Object.freeze(
      sourceFiles.map(({ path, digest, bytes }) => Object.freeze({ path, digest, bytes })),
    ),
  })
}

export async function validateRunRoot(
  runRoot: string,
  leaf?: "baseline" | "candidate",
): Promise<Readonly<{ projectRoot: string; sourceLeafRelative: string }>> {
  const canonicalRunRoot = await realpath(runRoot)
  const workspaces = dirname(canonicalRunRoot)
  const goppi = dirname(workspaces)
  const projectRoot = dirname(goppi)
  const namespace = basename(canonicalRunRoot)
  if (
    basename(workspaces) !== "workspaces" ||
    basename(goppi) !== ".goppi" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(namespace)
  ) {
    throw new TypeError("HARNESS_RUN_ROOT_INVALID")
  }
  for (const directory of [goppi, workspaces, canonicalRunRoot]) {
    const value = await stat(directory)
    if (!value.isDirectory() || value.uid !== effectiveUid() || (value.mode & 0o777) !== 0o700) {
      throw new TypeError("HARNESS_RUN_ROOT_INVALID")
    }
  }
  return {
    projectRoot,
    sourceLeafRelative: `.goppi/workspaces/${namespace}/${leaf ?? "baseline"}`,
  }
}

export async function validateInventoryUnchanged(inventory: HarnessInventory): Promise<void> {
  const fresh = await inventoryHarness(inventory.project_root, inventory.relative_harness_root)
  if (
    fresh.harness_version !== inventory.harness_version ||
    fresh.files.length !== inventory.files.length ||
    fresh.files.some((file, index) => {
      const expected = inventory.files[index]
      return (
        expected === undefined ||
        file.path !== expected.path ||
        file.content !== expected.content ||
        file.source.dev !== expected.source.dev ||
        file.source.ino !== expected.source.ino ||
        file.source.mtimeNs !== expected.source.mtimeNs
      )
    })
  ) {
    throw new TypeError("HARNESS_SOURCE_CHANGED")
  }
}

async function readInventoryFile(
  path: string,
  harnessPath: string,
  component: HarnessComponent,
  readBudget: ReadProjectByteBudget | undefined,
): Promise<HarnessInventoryFile> {
  const handle = await openNonBlockingNoFollow(path)
  try {
    const before = await handle.stat({ bigint: true })
    if (before.isFile() && before.nlink > 1n)
      throw new HarnessLinkError("HARNESS_FILE_INVALID", harnessPath)
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.uid !== BigInt(effectiveUid()) ||
      before.size > BigInt(DOCKER_SNAPSHOT_MAX_FILE_BYTES)
    ) {
      throw new TypeError("HARNESS_FILE_INVALID")
    }
    const expectedBytes = Number(before.size)
    const bytes =
      readBudget === undefined
        ? await readExpectedBytes(handle, expectedBytes)
        : await readBudgetedInventoryFile(handle, expectedBytes, readBudget)
    if (bytes.byteLength > DOCKER_SNAPSHOT_MAX_FILE_BYTES) {
      throw new TypeError("HARNESS_FILE_INVALID")
    }
    if (bytes.byteLength !== expectedBytes) throw new TypeError("HARNESS_FILE_CHANGED")
    const content = createExactUtf8Decoder().decode(bytes)
    const [after, current] = await Promise.all([
      handle.stat({ bigint: true }),
      stat(path, { bigint: true }),
    ])
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      after.dev !== current.dev ||
      after.ino !== current.ino ||
      current.uid !== BigInt(effectiveUid())
    ) {
      throw new TypeError("HARNESS_FILE_CHANGED")
    }
    return Object.freeze({
      path: harnessPath,
      component,
      content,
      digest: calculateHarnessFileDigest(content),
      bytes: bytes.byteLength,
      source: Object.freeze({
        dev: before.dev,
        ino: before.ino,
        size: before.size,
        mtimeNs: before.mtimeNs,
      }),
    })
  } finally {
    await handle.close()
  }
}

async function readBudgetedInventoryFile(
  handle: Awaited<ReturnType<typeof open>>,
  expectedBytes: number,
  budget: ReadProjectByteBudget,
): Promise<Buffer> {
  if (
    !Number.isSafeInteger(budget.remainingBytes) ||
    budget.remainingBytes < 0 ||
    budget.remainingBytes > DOCKER_SNAPSHOT_MAX_TOTAL_BYTES
  ) {
    throw new TypeError("READ_BUDGET_INVALID")
  }
  if (expectedBytes > budget.remainingBytes) throw new ProjectReadBudgetExceededError()
  budget.remainingBytes -= expectedBytes
  const bytes = await readExpectedBytes(handle, expectedBytes)
  if (bytes.byteLength > expectedBytes) {
    const limit = Math.min(DOCKER_SNAPSHOT_MAX_FILE_BYTES, expectedBytes + budget.remainingBytes)
    const current = await handle.stat({ bigint: true })
    if (current.size > BigInt(limit)) {
      if (limit < DOCKER_SNAPSHOT_MAX_FILE_BYTES) throw new ProjectReadBudgetExceededError()
      throw new TypeError("HARNESS_FILE_INVALID")
    }
    budget.remainingBytes -= Math.max(0, Number(current.size) - expectedBytes)
  }
  return bytes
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

async function stableDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const opened = await handle.stat({ bigint: true })
    const current = await stat(path, { bigint: true })
    if (
      !opened.isDirectory() ||
      opened.uid !== BigInt(effectiveUid()) ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      (await realpath(path)) !== path
    ) {
      throw new TypeError("HARNESS_DIRECTORY_INVALID")
    }
    return opened
  } finally {
    await handle.close()
  }
}

export async function writePublishedFile(
  root: string,
  relativePath: string,
  content: string,
): Promise<void> {
  const target = join(root, ...relativePath.split("/"))
  let current = root
  for (const segment of relativePath.split("/").slice(0, -1)) {
    current = join(current, segment)
    await mkdir(current, { mode: 0o755 }).catch((cause: unknown) => {
      if (!isExisting(cause)) throw cause
    })
    await chmod(current, 0o755)
  }
  const handle = await open(
    target,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o444,
  )
  try {
    await handle.writeFile(content, "utf8")
    await handle.chmod(0o444)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function syncPublishedTree(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true })
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    if (entry.isDirectory()) await syncPublishedTree(join(root, entry.name))
  }
  await syncDirectory(root)
}

export async function readPublishedFile(path: string): Promise<string> {
  const handle = await openNonBlockingNoFollow(path)
  try {
    const state = await handle.stat()
    if (
      !state.isFile() ||
      state.nlink !== 1 ||
      (state.mode & 0o777) !== 0o444 ||
      state.size > DOCKER_SNAPSHOT_MAX_FILE_BYTES
    ) {
      throw new TypeError("HARNESS_SNAPSHOT_FILE_INVALID")
    }
    const bytes = await readExpectedBytes(handle, state.size)
    if (bytes.byteLength !== state.size) {
      throw new TypeError("HARNESS_SNAPSHOT_FILE_INVALID")
    }
    return createExactUtf8Decoder().decode(bytes)
  } finally {
    await handle.close()
  }
}

export function manifestForFiles(
  files: readonly Pick<HarnessInventoryFile, "path" | "component" | "digest">[],
): HarnessManifest {
  const entries = Object.fromEntries(
    HARNESS_COMPONENTS.map((component) => [
      component,
      calculateComponentSnapshotDigest(
        files
          .filter((file) => file.component === component)
          .map(({ path, digest }) => ({ path, digest })),
      ),
    ]),
  )
  return HarnessManifestSchema.parse(entries)
}

export function applySingleFileDiff(content: string, diff: string, path: string): string {
  if (Buffer.byteLength(diff, "utf8") > 512_000 || !diff.endsWith("\n") || diff.includes("\0")) {
    throw new TypeError("PROPOSAL_DIFF_INVALID")
  }
  const lines = diff.slice(0, -1).split("\n")
  const header = lines[2]
  if (lines[0] !== `--- a/${path}` || lines[1] !== `+++ b/${path}` || header === undefined) {
    throw new TypeError("PROPOSAL_DIFF_INVALID")
  }
  const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(header)
  if (match === null || lines.slice(3).some((line) => line.startsWith("@@"))) {
    throw new TypeError("PROPOSAL_DIFF_INVALID")
  }
  const oldStart = Number(match[1])
  const oldCount = Number(match[2])
  const newStart = Number(match[3])
  const newCount = Number(match[4])
  if (oldStart !== newStart || oldStart < 1 || lines.length > 20_000) {
    throw new TypeError("PROPOSAL_DIFF_INVALID")
  }
  const hunk = lines.slice(3)
  if (hunk.length === 0 || hunk.some((line) => !/^[ +-]/.test(line))) {
    throw new TypeError("PROPOSAL_DIFF_INVALID")
  }
  const before = hunk.filter((line) => line[0] !== "+").map((line) => line.slice(1))
  const after = hunk.filter((line) => line[0] !== "-").map((line) => line.slice(1))
  if (before.length !== oldCount || after.length !== newCount) {
    throw new TypeError("PROPOSAL_DIFF_INVALID")
  }
  const contentLines = content.split("\n")
  const offset = oldStart - 1
  if (canonicalJson(contentLines.slice(offset, offset + oldCount)) !== canonicalJson(before)) {
    throw new TypeError("PROPOSAL_DIFF_CONTEXT_MISMATCH")
  }
  return [
    ...contentLines.slice(0, offset),
    ...after,
    ...contentLines.slice(offset + oldCount),
  ].join("\n")
}

function snapshotFileDigest(content: string): string {
  return calculateLengthPrefixedSha256(["goppi:docker-snapshot-file:v1", content])
}

function validHarnessRoot(value: string): boolean {
  return value === "harness"
}

function validExportPath(value: string): boolean {
  return (
    value.length > 0 &&
    value === posix.normalize(value) &&
    !value.startsWith("/") &&
    value.split("/").every(validLeafName)
  )
}

function validLeafName(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    ![...value].some((character) => {
      const code = character.charCodeAt(0)
      return code <= 31 || code === 127 || code === 0x2028 || code === 0x2029
    })
  )
}

function effectiveUid(): number {
  return process.geteuid?.() ?? process.getuid?.() ?? -1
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
