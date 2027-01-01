import type { Stats } from "node:fs"
import { lstat, opendir } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"

import { openNonBlockingNoFollow } from "./file-descriptors.js"

export class StableDirectoryReadError extends Error {
  readonly name = "StableDirectoryReadError"

  constructor(
    readonly code: "INPUT_INVALID" | "LIMIT_EXCEEDED",
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export type StableDirectoryFile<Name extends string> = Readonly<{
  name: Name
  maxBytes: number
}>

export type StableDirectoryRead<Name extends string> = Readonly<{
  bytes: Readonly<Record<Name, Buffer>>
  privateDefaultsMatch: boolean
  assertWithinDeadline: () => void
  assertUnchanged: () => Promise<void>
}>

export async function readStableDirectory<Name extends string>(
  input: Readonly<{
    root: string
    files: readonly StableDirectoryFile<Name>[]
    maxBytes: number
    maxReadMs: number
  }>,
  injected: Readonly<{
    afterRead?: (name: Name) => void | Promise<void>
  }> = {},
): Promise<StableDirectoryRead<Name>> {
  const deadline = performance.now() + input.maxReadMs
  const assertWithinDeadline = () => checkDeadline(deadline)
  try {
    validateInput(input)
    assertWithinDeadline()
    const rootBefore = await lstat(input.root)
    if (rootBefore.isSymbolicLink() || !rootBefore.isDirectory())
      throw new StableDirectoryReadError("INPUT_INVALID")
    const expectedNames = input.files.map(({ name }) => name)
    await assertExactNames(input.root, expectedNames, assertWithinDeadline)
    const bytes = {} as Record<Name, Buffer>
    const fileStats = new Map<Name, Stats>()
    let remaining = input.maxBytes
    let privateDefaultsMatch = ownerMatches(rootBefore) && (rootBefore.mode & 0o777) === 0o700
    for (const file of input.files) {
      assertWithinDeadline()
      const read = await readStableFile(
        input.root,
        file.name,
        Math.min(file.maxBytes, remaining),
        assertWithinDeadline,
      )
      remaining -= read.bytes.byteLength
      bytes[file.name] = read.bytes
      fileStats.set(file.name, read.stats)
      privateDefaultsMatch &&= ownerMatches(read.stats) && (read.stats.mode & 0o777) === 0o600
      await injected.afterRead?.(file.name)
    }
    const assertUnchanged = async () => {
      try {
        assertWithinDeadline()
        await assertExactNames(input.root, expectedNames, assertWithinDeadline)
        const rootAfter = await lstat(input.root)
        if (!sameStableDirectory(rootBefore, rootAfter))
          throw new StableDirectoryReadError("INPUT_INVALID")
        for (const { name } of input.files) {
          assertWithinDeadline()
          const current = await lstat(join(input.root, name))
          const before = fileStats.get(name)
          if (before === undefined || !sameStableFile(before, current))
            throw new StableDirectoryReadError("INPUT_INVALID")
        }
      } catch (cause) {
        rethrowReadError(cause)
      }
    }
    await assertUnchanged()
    return Object.freeze({
      bytes: Object.freeze(bytes),
      privateDefaultsMatch,
      assertWithinDeadline,
      assertUnchanged,
    })
  } catch (cause) {
    rethrowReadError(cause)
  }
}

function rethrowReadError(cause: unknown): never {
  if (cause instanceof StableDirectoryReadError) throw cause
  if (cause instanceof RangeError || (cause instanceof Error && cause.message.includes("LIMIT")))
    throw new StableDirectoryReadError("LIMIT_EXCEEDED", { cause })
  if (isInputFailure(cause)) throw new StableDirectoryReadError("INPUT_INVALID", { cause })
  throw cause
}

function validateInput<Name extends string>(
  input: Readonly<{
    root: string
    files: readonly StableDirectoryFile<Name>[]
    maxBytes: number
    maxReadMs: number
  }>,
): void {
  const names = input.files.map(({ name }) => name)
  if (
    process.platform === "win32" ||
    !isAbsolute(input.root) ||
    resolve(input.root) !== input.root ||
    names.length === 0 ||
    new Set(names).size !== names.length ||
    names.some(
      (name) => name.length === 0 || name === "." || name === ".." || name.includes("/"),
    ) ||
    !Number.isInteger(input.maxBytes) ||
    input.maxBytes <= 0 ||
    !Number.isInteger(input.maxReadMs) ||
    input.maxReadMs <= 0 ||
    input.files.some(({ maxBytes }) => !Number.isInteger(maxBytes) || maxBytes < 0)
  )
    throw new StableDirectoryReadError("INPUT_INVALID")
}

async function assertExactNames<Name extends string>(
  root: string,
  expectedNames: readonly Name[],
  assertWithinDeadline: () => void,
): Promise<void> {
  const allowed = new Set<string>(expectedNames)
  const names: string[] = []
  assertWithinDeadline()
  const directory = await opendir(root)
  try {
    for await (const entry of directory) {
      assertWithinDeadline()
      names.push(entry.name)
      if (names.length > expectedNames.length || !allowed.has(entry.name) || !entry.isFile())
        throw new StableDirectoryReadError("INPUT_INVALID")
    }
  } finally {
    await directory.close().catch(() => undefined)
  }
  const sorted = names.toSorted()
  if (!sameOrdered(sorted, expectedNames.toSorted()))
    throw new StableDirectoryReadError("INPUT_INVALID")
}

export async function readStableFile<Name extends string>(
  root: string,
  name: Name,
  maxBytes: number,
  assertWithinDeadline: () => void,
): Promise<Readonly<{ bytes: Buffer; stats: Stats }>> {
  if (maxBytes < 0) throw new StableDirectoryReadError("LIMIT_EXCEEDED")
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\"))
    throw new StableDirectoryReadError("INPUT_INVALID")
  const path = join(root, name)
  const handle = await openNonBlockingNoFollow(path)
  try {
    assertWithinDeadline()
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1) throw new StableDirectoryReadError("INPUT_INVALID")
    if (before.size > maxBytes) throw new StableDirectoryReadError("LIMIT_EXCEEDED")
    const bytes = Buffer.allocUnsafe(before.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      assertWithinDeadline()
      const read = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (read.bytesRead === 0) break
      offset += read.bytesRead
    }
    if (offset > before.size) throw new StableDirectoryReadError("INPUT_INVALID")
    const after = await handle.stat()
    const pathAfter = await lstat(path)
    if (!sameStableFile(before, after) || !sameStableFile(before, pathAfter))
      throw new StableDirectoryReadError("INPUT_INVALID")
    return Object.freeze({ bytes: bytes.subarray(0, offset), stats: before })
  } finally {
    await handle.close()
  }
}

function ownerMatches(stats: Stats): boolean {
  return process.geteuid?.() === stats.uid
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

export function sameStableDirectory(left: Stats, right: Stats): boolean {
  return (
    sameIdentity(left, right) &&
    right.isDirectory() &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}

export function sameStableFile(left: Stats, right: Stats): boolean {
  return (
    sameIdentity(left, right) &&
    right.isFile() &&
    right.nlink === 1 &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}

function checkDeadline(deadline: number): void {
  if (performance.now() > deadline) throw new StableDirectoryReadError("LIMIT_EXCEEDED")
}

function sameOrdered(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function isInputFailure(cause: unknown): boolean {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code
  return ["EACCES", "ELOOP", "ENOENT", "ENOTDIR", "EPERM"].includes(code ?? "")
}
