import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, open, realpath, unlink } from "node:fs/promises"
import { hostname } from "node:os"
import { dirname, join } from "node:path"
import { z } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import {
  ensurePrivateProjectDirectory,
  readProjectFile,
  resolveProjectArtifactPath,
} from "../project/artifacts.js"
import { openNonBlockingNoFollow } from "../project/file-descriptors.js"
import { writeImmutableProjectJson } from "../project/immutable-artifacts.js"
import {
  canonicalProjectRoot,
  isMissing,
  publishPrivateFileNoReplace,
  syncDirectory,
  verifyPrivateDirectory,
} from "../project/private-filesystem.js"
import {
  calculateNativeExecutableClosureDigest,
  type NativeExecutableMaterial,
  NativeMaterialError,
} from "./native-material.js"

/**
 * The name a snapshot runs under, which multi-call executables read to pick their function: one
 * POSIX.1-2024 filename (XBD 3.146), 1 to {NAME_MAX} bytes of well-formed UTF-8 without <slash>
 * or <NUL>, and neither dot nor dot-dot, which name directories. POSIX counts NAME_MAX in bytes:
 * Linux file systems take 255 bytes, and APFS 255 UTF-8 characters, which 255 bytes always fit.
 */
const executableNameSchema = z
  .string()
  .refine(
    (name) =>
      name.isWellFormed() &&
      name.length > 0 &&
      Buffer.byteLength(name, "utf8") <= 255 &&
      name !== "." &&
      name !== ".." &&
      !name.includes("/") &&
      !name.includes("\0"),
  )
const manifestV2Schema = z
  .object({
    schema: z.literal("goppi.native_executable_snapshot.v2"),
    digest: DigestSchema,
    name: executableNameSchema,
    size_bytes: z
      .number()
      .int()
      .positive()
      .max(256 * 1024 * 1024),
  })
  .strict()
const librarySchema = z
  .object({
    path: z.string().regex(/^(?:bin|lib)\/[A-Za-z0-9._/+@-]+$/),
    digest: DigestSchema,
    size_bytes: z
      .number()
      .int()
      .positive()
      .max(256 * 1024 * 1024),
  })
  .strict()
  .refine((value) =>
    value.path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
  )
const manifestSchema = z.union([
  manifestV2Schema,
  manifestV2Schema
    .extend({
      schema: z.literal("goppi.native_executable_snapshot.v3"),
      libraries: z.array(librarySchema).max(256),
    })
    .strict(),
])
const reservationSchema = z
  .object({
    schema: z.literal("goppi.native_executable_publication.v2"),
    digest: DigestSchema,
    name: executableNameSchema,
    owner_pid: z.number().int().positive(),
    owner_hostname: z.string(),
    instance_id: z.string().uuid(),
  })
  .strict()
  .readonly()
/** Returns a private snapshot of the bytes whose last path component is the requested name. */
export async function cacheNativeExecutable(
  projectRoot: string,
  input: Readonly<{ digest: string; name: string; material: NativeExecutableMaterial }>,
): Promise<string> {
  const digest = DigestSchema.parse(input.digest)
  const parsedName = executableNameSchema.safeParse(input.name)
  if (!parsedName.success) throw new NativeMaterialError("INVALID_REQUEST")
  const name = parsedName.data
  const libraries = input.material.libraries ?? []
  if (libraries.reduce((size, library) => size + library.bytes.byteLength, 0) > 512 * 1024 * 1024)
    throw new NativeMaterialError("INVALID_REQUEST")
  if (
    libraries.some(
      (library, index) =>
        !librarySchema.safeParse({
          path: library.path,
          digest: library.digest,
          size_bytes: library.bytes.byteLength,
        }).success ||
        (index > 0 && library.path <= (libraries[index - 1]?.path ?? "")) ||
        library.path === `bin/${name}`,
    )
  )
    throw new NativeMaterialError("INVALID_REQUEST")
  if (
    calculateNativeExecutableClosureDigest(hash(input.material.bytes), libraries) !== digest ||
    (input.material.contentDigest !== undefined && input.material.contentDigest !== digest) ||
    libraries.some((library) => hash(library.bytes) !== library.digest)
  )
    throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
  const root = await canonicalProjectRoot(projectRoot)
  // One entry per (digest, name) under a fixed-length key. The snapshot is the only entry of its
  // own directory, so no name can meet the entry's manifest, publication or staging files.
  const key = calculateLengthPrefixedSha256([
    libraries.length === 0
      ? "goppi:native-executable-snapshot-path:v1"
      : "goppi:native-executable-snapshot-path:v2",
    digest,
    name,
  ])
  const relative = `.goppi/native-runtime/executables/${key.slice(7)}`
  const snapshotDirectory = await ensurePrivateProjectDirectory(root, `${relative}/bin`)
  const directory = await resolveProjectArtifactPath(root, relative)
  const executable = join(snapshotDirectory, name)
  const manifestPath = `${relative}/manifest.json`
  const validate = async (): Promise<string> => {
    const manifest = manifestSchema.parse(await optionalJson(root, manifestPath))
    if (
      manifest.digest !== digest ||
      manifest.name !== name ||
      manifest.size_bytes !== input.material.bytes.byteLength ||
      (manifest.schema === "goppi.native_executable_snapshot.v3"
        ? JSON.stringify(manifest.libraries) !==
          JSON.stringify(
            libraries.map((library) => ({
              path: library.path,
              digest: library.digest,
              size_bytes: library.bytes.byteLength,
            })),
          )
        : libraries.length !== 0)
    )
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    await validateCachedBytes({
      directory: snapshotDirectory,
      executable,
      digest: hash(input.material.bytes),
      size: manifest.size_bytes,
    })
    for (const library of libraries) {
      const target = join(directory, library.path)
      await validateCachedBytes({
        directory: dirname(target),
        executable: target,
        digest: library.digest,
        size: library.bytes.byteLength,
      })
    }
    return executable
  }
  if ((await optionalJson(root, manifestPath)) !== null) return validate()
  const reservationPath = `${relative}/publication.json`
  const publication = {
    schema: "goppi.native_executable_publication.v2",
    digest,
    name,
    owner_pid: process.pid,
    owner_hostname: hostname(),
    instance_id: randomUUID(),
  }
  const reserved = await publishPrivateFileNoReplace({
    target: await resolveProjectArtifactPath(root, reservationPath),
    artifact: "publication.json",
    content: `${canonicalJson(publication)}\n`,
  })
  if (reserved === "created") {
    await publishBinary(directory, executable, input.material.bytes)
    for (const library of libraries) {
      const target = join(directory, library.path)
      await ensurePrivateProjectDirectory(root, `${relative}/${dirname(library.path)}`)
      await publishBinary(directory, target, library.bytes)
    }
    await writeImmutableProjectJson(root, manifestPath, {
      schema:
        libraries.length === 0
          ? "goppi.native_executable_snapshot.v2"
          : "goppi.native_executable_snapshot.v3",
      digest,
      name,
      size_bytes: input.material.bytes.byteLength,
      ...(libraries.length === 0
        ? {}
        : {
            libraries: libraries.map((library) => ({
              path: library.path,
              digest: library.digest,
              size_bytes: library.bytes.byteLength,
            })),
          }),
    })
    return validate()
  }
  const owner = reservationSchema.parse(await optionalJson(root, reservationPath))
  if (owner.digest !== digest || owner.name !== name || owner.owner_hostname !== hostname())
    throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
  // A competing live publication is bounded. An interrupted cache never becomes an executable.
  const deadline = performance.now() + 10_000
  while (performance.now() < deadline) {
    if ((await optionalJson(root, manifestPath)) !== null) return validate()
    try {
      process.kill(owner.owner_pid, 0)
    } catch (cause) {
      if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ESRCH")
        throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
      throw cause
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
}
/** Stages the bytes in the entry directory and links them as the target, alone in its directory. */
async function publishBinary(directory: string, target: string, bytes: Uint8Array): Promise<void> {
  const snapshotDirectory = dirname(target)
  await verifyPrivateDirectory(directory, "native-executable-cache")
  const temporary = join(directory, `staging-${randomUUID()}`)
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o700,
  )
  const identity = await handle.stat()
  let unlinked = false
  try {
    await handle.writeFile(bytes)
    await handle.chmod(0o500)
    await handle.sync()
    await verifyPrivateDirectory(directory, "native-executable-cache")
    await verifyPrivateDirectory(snapshotDirectory, "native-executable-cache")
    const current = await lstat(temporary)
    if (
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      current.nlink !== 1 ||
      current.size !== bytes.byteLength
    )
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    await link(temporary, target)
    const published = await lstat(target)
    const retained = await handle.stat()
    if (
      published.dev !== identity.dev ||
      published.ino !== identity.ino ||
      published.nlink !== 2 ||
      retained.nlink !== 2
    )
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    await unlink(temporary)
    unlinked = true
    if ((await handle.stat()).nlink !== 1)
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    await syncDirectory(snapshotDirectory)
    await syncDirectory(directory)
  } finally {
    try {
      if (!unlinked) await removeOwnedStaging({ temporary, dev: identity.dev, ino: identity.ino })
    } finally {
      await handle.close()
    }
  }
}
async function validateCachedBytes(
  input: Readonly<{ directory: string; executable: string; digest: string; size: number }>,
): Promise<void> {
  await verifyPrivateDirectory(input.directory, "native-executable-cache")
  if ((await realpath(input.executable)) !== input.executable)
    throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
  const handle = await openNonBlockingNoFollow(input.executable)
  try {
    const before = await handle.stat({ bigint: true })
    const uid = BigInt(process.geteuid?.() ?? process.getuid?.() ?? -1)
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.uid !== uid ||
      (before.mode & 0o777n) !== 0o500n ||
      before.size !== BigInt(input.size)
    )
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    const digest = createHash("sha256")
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, input.size + 1))
    let bytesRead = 0
    while (bytesRead <= input.size) {
      const read = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, input.size + 1 - bytesRead),
        bytesRead,
      )
      if (read.bytesRead === 0) break
      digest.update(chunk.subarray(0, read.bytesRead))
      bytesRead += read.bytesRead
    }
    const [after, current] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(input.executable, { bigint: true }),
    ])
    if (
      bytesRead !== input.size ||
      `sha256:${digest.digest("hex")}` !== input.digest ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      after.dev !== current.dev ||
      after.ino !== current.ino ||
      current.isSymbolicLink() ||
      current.nlink !== 1n ||
      current.uid !== uid ||
      (current.mode & 0o777n) !== 0o500n
    )
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    await verifyPrivateDirectory(input.directory, "native-executable-cache")
  } finally {
    await handle.close()
  }
}
async function optionalJson(root: string, path: string): Promise<unknown | null> {
  try {
    const text = await readProjectFile(root, path, { maxBytes: 64 * 1024 })
    const value: unknown = JSON.parse(text)
    if (text !== `${canonicalJson(value)}\n`)
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    return value
  } catch (cause) {
    if (isMissing(cause)) return null
    throw cause
  }
}
function hash(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

async function removeOwnedStaging(
  input: Readonly<{ temporary: string; dev: number; ino: number }>,
): Promise<void> {
  const current = await lstat(input.temporary)
  if (
    current.dev !== input.dev ||
    current.ino !== input.ino ||
    !current.isFile() ||
    current.nlink > 2
  )
    throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
  await unlink(input.temporary)
}
