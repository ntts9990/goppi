import { createHash } from "node:crypto"
import { chmod, type FileHandle, lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { openNonBlockingNoFollow } from "../project/file-descriptors.js"

const CONFIGURED_VERIFIER_DOMAIN = "goppi:configured-verifier:v1"
const PRIVATE_VERIFIER_COPY_PREFIX = "goppi-verifier-"
const PRIVATE_VERIFIER_COPY_NAME = "verifier"

type ConfiguredVerifier = Readonly<{
  readonly executableRealpath: string
  readonly executableBytes: Uint8Array
}>

type CapturedVerifierCopy = Readonly<{
  readonly executable: string
  readonly configuredDigest: string
  readonly remove: () => Promise<void>
}>

export async function calculateConfiguredVerifierDigest(
  input: Readonly<{
    readonly executable: string
    readonly argv: readonly string[]
    readonly verifierBody: string
  }>,
): Promise<string> {
  const verifier = await readConfiguredVerifier(input.executable)
  return configuredVerifierDigest(verifier, input.argv, input.verifierBody)
}

/**
 * Captures the configured executable before verification starts.
 *
 * The private copy prevents a later replacement of the configured pathname from changing the
 * executable passed to the trusted execution boundary. It is not an OS-level same-UID
 * immutability guarantee; production execution remains unavailable without an isolated backend.
 */
export async function createCapturedVerifierCopy(
  input: Readonly<{
    readonly executable: string
    readonly argv: readonly string[]
    readonly verifierBody: string
  }>,
): Promise<CapturedVerifierCopy> {
  const verifier = await readConfiguredVerifier(input.executable)
  const directory = await mkdtemp(join(tmpdir(), PRIVATE_VERIFIER_COPY_PREFIX))
  try {
    await chmod(directory, 0o700)
    const executable = join(directory, PRIVATE_VERIFIER_COPY_NAME)
    await writeFile(executable, verifier.executableBytes, { mode: 0o700 })
    await chmod(executable, 0o500)
    await chmod(directory, 0o500)
    return {
      executable,
      configuredDigest: configuredVerifierDigest(verifier, input.argv, input.verifierBody),
      remove: async () => {
        await chmod(directory, 0o700)
        await rm(directory, { force: true, recursive: true })
      },
    }
  } catch (error) {
    await chmod(directory, 0o700)
    await rm(directory, { force: true, recursive: true })
    throw error
  }
}

async function readConfiguredVerifier(executable: string): Promise<ConfiguredVerifier> {
  const executableRealpath = await realpath(executable)
  const handle = await openNonBlockingNoFollow(executableRealpath)
  try {
    const before = await handle.stat()
    if (!before.isFile()) throw new TypeError("CONFIGURED_VERIFIER_EXECUTABLE_INVALID")
    const executableBytes = await readExpectedBytes(handle, before.size)
    const [after, current] = await Promise.all([handle.stat(), lstat(executableRealpath)])
    if (
      !after.isFile() ||
      current.isSymbolicLink() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      after.dev !== current.dev ||
      after.ino !== current.ino
    )
      throw new TypeError("CONFIGURED_VERIFIER_EXECUTABLE_INVALID")
    return { executableRealpath, executableBytes }
  } finally {
    await handle.close()
  }
}

async function readExpectedBytes(handle: FileHandle, expectedBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let bytesRead = 0
  while (bytesRead <= expectedBytes) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, expectedBytes + 1 - bytesRead))
    const read = await handle.read(chunk, 0, chunk.length, bytesRead)
    if (read.bytesRead === 0) break
    chunks.push(chunk.subarray(0, read.bytesRead))
    bytesRead += read.bytesRead
  }
  if (bytesRead !== expectedBytes) throw new TypeError("CONFIGURED_VERIFIER_EXECUTABLE_INVALID")
  return Buffer.concat(chunks, bytesRead)
}

function configuredVerifierDigest(
  verifier: ConfiguredVerifier,
  argv: readonly string[],
  verifierBody: string,
): string {
  const executableDigest = `sha256:${createHash("sha256")
    .update(verifier.executableBytes)
    .digest("hex")}`
  return calculateLengthPrefixedSha256([
    CONFIGURED_VERIFIER_DOMAIN,
    canonicalJson({
      executableRealpath: verifier.executableRealpath,
      executableDigest,
      argv,
      verifierBody,
    }),
  ])
}
