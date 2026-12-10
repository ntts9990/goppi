import { constants } from "node:fs"
import { lstat, open, readdir, realpath } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createExactUtf8Decoder } from "../../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { openNonBlockingNoFollow } from "../../project/file-descriptors.js"
import {
  NATIVE_SNAPSHOT_MAX_FILE_BYTES,
  NATIVE_SNAPSHOT_MAX_FILES,
  NATIVE_SNAPSHOT_MAX_TOTAL_BYTES,
  type NativeHarnessSnapshotFile,
} from "./native-snapshot-contracts.js"
export async function readSnapshotFiles(
  root: string,
): Promise<readonly NativeHarnessSnapshotFile[]> {
  const files: NativeHarnessSnapshotFile[] = []
  let totalBytes = 0
  const walk = async (directory: string, relativeDirectory: string): Promise<void> => {
    await validateDirectory(directory, 0o755)
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (!validLeafName(entry.name)) throw new TypeError("NATIVE_SNAPSHOT_ENTRY_INVALID")
      const child = join(directory, entry.name)
      const relativePath =
        relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(child, relativePath)
        continue
      }
      if (!entry.isFile()) throw new TypeError("NATIVE_SNAPSHOT_ENTRY_INVALID")
      const content = await readStableUtf8File(child, 0o444)
      const bytes = Buffer.byteLength(content, "utf8")
      totalBytes += bytes
      if (
        files.length >= NATIVE_SNAPSHOT_MAX_FILES ||
        bytes > NATIVE_SNAPSHOT_MAX_FILE_BYTES ||
        totalBytes > NATIVE_SNAPSHOT_MAX_TOTAL_BYTES
      ) {
        throw new TypeError("NATIVE_SNAPSHOT_LIMIT_EXCEEDED")
      }
      files.push(
        Object.freeze({
          path: relativePath,
          digest: calculateLengthPrefixedSha256(["goppi:native-snapshot-file:v1", content]),
          bytes,
        }),
      )
    }
    await validateDirectory(directory, 0o755)
  }
  await walk(root, "")
  if (new Set(files.map((file) => file.path.toLocaleLowerCase("en-US"))).size !== files.length) {
    throw new TypeError("NATIVE_SNAPSHOT_PATH_AMBIGUOUS")
  }
  return Object.freeze(files)
}

export async function readStableUtf8File(path: string, expectedMode: number): Promise<string> {
  const handle = await openNonBlockingNoFollow(path)
  try {
    const before = await handle.stat({ bigint: true })
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.uid !== BigInt(effectiveUid()) ||
      (before.mode & 0o777n) !== BigInt(expectedMode) ||
      before.size > BigInt(NATIVE_SNAPSHOT_MAX_FILE_BYTES)
    ) {
      throw new TypeError("NATIVE_SNAPSHOT_FILE_INVALID")
    }
    const expectedBytes = Number(before.size)
    const bytes = await readExpectedBytes(handle, expectedBytes)
    if (bytes.byteLength > NATIVE_SNAPSHOT_MAX_FILE_BYTES) {
      throw new TypeError("NATIVE_SNAPSHOT_FILE_INVALID")
    }
    if (bytes.byteLength !== expectedBytes) {
      throw new TypeError("NATIVE_SNAPSHOT_FILE_CHANGED")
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
      throw new TypeError("NATIVE_SNAPSHOT_FILE_CHANGED")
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
      throw new TypeError("NATIVE_SNAPSHOT_DIRECTORY_INVALID")
    }
  } finally {
    await handle.close()
  }
}

export async function validatePrivateParents(
  projectRoot: string,
  sourcePath: string,
): Promise<void> {
  const leafParent = dirname(sourcePath)
  const workspaces = dirname(leafParent)
  const goppi = dirname(workspaces)
  if (
    basename(goppi) !== ".goppi" ||
    basename(workspaces) !== "workspaces" ||
    dirname(goppi) !== projectRoot
  ) {
    throw new TypeError("NATIVE_SNAPSHOT_PATH_INVALID")
  }
  for (const directory of [goppi, workspaces, leafParent]) await validateDirectory(directory, 0o700)
  await validateDirectory(sourcePath, 0o755)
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
