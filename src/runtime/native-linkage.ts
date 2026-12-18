import { type FileHandle, realpath } from "node:fs/promises"
import { exactUtf8 } from "../content-addressing/exact-utf8.js"
import { openNonBlockingNoFollow } from "../project/file-descriptors.js"
import { SUPPORTED_NODE_TEXT } from "./node-version.js"

/** Random access to the bytes of one file, so a check reads only the headers it needs. */
export type ByteSource = Readonly<{
  size: number
  read: (offset: number, length: number) => Promise<Uint8Array>
}>

/**
 * Outcome of inspecting an executable's Mach-O load commands for location-dependent libraries.
 * `self_contained` is returned only when well-formed Mach-O headers (all slices of a universal
 * binary) were parsed and loaded no library relative to the executable's location; ELF binaries,
 * scripts, malformed headers and unreadable files return `unchecked`, and a file whose reading
 * failed with another operating-system error returns `unchecked` (`read_failed`) with its code.
 */
export type NativeLinkageInspection =
  | Readonly<{ readonly kind: "self_contained" }>
  | Readonly<{ readonly kind: "location_dependent"; readonly library: string }>
  | Readonly<{ readonly kind: "unchecked"; readonly reason: "not_mach_o" | "unreadable" }>
  | Readonly<{ readonly kind: "unchecked"; readonly reason: "read_failed"; readonly code: string }>

// <mach-o/loader.h> and <mach-o/fat.h>. Thin headers are written in the target's byte order;
// fat headers are always big-endian.
const MH_MAGIC = 0xfeedface
const MH_MAGIC_64 = 0xfeedfacf
const FAT_MAGIC = 0xcafebabe
const FAT_MAGIC_64 = 0xcafebabf
// Written out with LC_REQ_DYLD (0x80000000) already set, since `|` in JavaScript yields a signed
// number that never equals the unsigned command DataView reads.
const LC_LOAD_DYLIB = 0xc
const LC_LOAD_WEAK_DYLIB = 0x80000018
const LC_RPATH = 0x8000001c
const LC_REEXPORT_DYLIB = 0x8000001f
const LC_LAZY_LOAD_DYLIB = 0x20
const LC_LOAD_UPWARD_DYLIB = 0x80000023
const DYLIB_COMMANDS = new Set([
  LC_LOAD_DYLIB,
  LC_LOAD_WEAK_DYLIB,
  LC_REEXPORT_DYLIB,
  LC_LAZY_LOAD_DYLIB,
  LC_LOAD_UPWARD_DYLIB,
])
// More architectures than any universal binary carries; a larger count is not a fat header.
const MAX_FAT_ARCHITECTURES = 64
// Official Linux Node uses a dynamic string table of about 2 MiB.
const MAX_ELF_DYNAMIC_STRINGS_BYTES = 4 * 1024 * 1024
// dyld expands these from the directory of the file being loaded, so the library a copy of the
// executable loads is looked up next to the copy instead of next to the original.
const LOCATION_TOKENS = ["@executable_path", "@loader_path"] as const

/**
 * Inspects a Mach-O executable's load commands for libraries loaded relative to its own location.
 * A library is location-dependent when its install name starts with `@executable_path` or
 * `@loader_path`, or with `@rpath/` while one of the executable's run paths does: Homebrew's node
 * loads `@rpath/libnode.<abi>.dylib` through `@loader_path/../lib`. A private copy of such an
 * executable cannot load the library its original loads, so it fails to start or runs other code
 * than the original. Every slice of a universal binary is checked; files that are not well-formed
 * Mach-O (such as ELF binaries or scripts) return `unchecked` (`not_mach_o`).
 */
export async function inspectNativeLinkage(source: ByteSource): Promise<NativeLinkageInspection> {
  if (source.size < 8) return { kind: "unchecked", reason: "not_mach_o" }
  const headBytes = await source.read(0, 8)
  if (headBytes.byteLength < 8) return { kind: "unchecked", reason: "not_mach_o" }
  const head = view(headBytes)
  const fatMagic = head.getUint32(0, false)
  if (fatMagic !== FAT_MAGIC && fatMagic !== FAT_MAGIC_64)
    return inspectThinMachO(source, 0, source.size)
  const wide = fatMagic === FAT_MAGIC_64
  const count = head.getUint32(4, false)
  const entrySize = wide ? 32 : 20
  if (count === 0 || count > MAX_FAT_ARCHITECTURES || 8 + count * entrySize > source.size)
    return { kind: "unchecked", reason: "not_mach_o" }
  const tableBytes = await source.read(8, count * entrySize)
  if (tableBytes.byteLength < count * entrySize) return { kind: "unchecked", reason: "not_mach_o" }
  const table = view(tableBytes)
  let unchecked: NativeLinkageInspection | undefined
  for (let index = 0; index < count; index += 1) {
    const entry = index * entrySize
    const offset = wide
      ? safeNumber(table.getBigUint64(entry + 8, false))
      : table.getUint32(entry + 8, false)
    const size = wide
      ? safeNumber(table.getBigUint64(entry + 16, false))
      : table.getUint32(entry + 12, false)
    if (offset === undefined || size === undefined || offset + size > source.size)
      return { kind: "unchecked", reason: "not_mach_o" }
    const slice = await inspectThinMachO(source, offset, size)
    if (slice.kind === "location_dependent") return slice
    if (slice.kind === "unchecked") unchecked ??= slice
  }
  return unchecked ?? { kind: "self_contained" }
}

/**
 * The first library a Mach-O executable loads relative to its own location, or undefined when it
 * loads none, or is not a well-formed Mach-O file (an ELF file or a script is left to the system
 * that runs it).
 */
export async function locationDependentLibrary(source: ByteSource): Promise<string | undefined> {
  const inspection = await inspectNativeLinkage(source)
  return inspection.kind === "location_dependent" ? inspection.library : undefined
}

/**
 * {@link inspectNativeLinkage} of a file, reading only its headers. A file that is missing, not
 * permitted, or behind a non-directory or a link while resolving, opening, stating or reading it
 * returns `unchecked` (`unreadable`); another operating-system error, such as `EIO`, returns
 * `unchecked` (`read_failed`) with its code; an error without a system call (a Node.js `ERR_*`
 * error or a programming error) is thrown.
 */
export async function inspectFileNativeLinkage(path: string): Promise<NativeLinkageInspection> {
  let handle: FileHandle | undefined
  try {
    const opened = await openNonBlockingNoFollow(await realpath(path))
    handle = opened
    const stats = await opened.stat()
    if (!stats.isFile()) return { kind: "unchecked", reason: "not_mach_o" }
    return await inspectNativeLinkage({
      size: stats.size,
      read: async (offset, length) => {
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await opened.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      },
    })
  } catch (cause) {
    if (isUnreadableFileError(cause)) return { kind: "unchecked", reason: "unreadable" }
    const code = systemErrorCode(cause)
    if (code !== undefined) return { kind: "unchecked", reason: "read_failed", code }
    throw cause
  } finally {
    await handle?.close()
  }
}

/** A {@link ByteSource} over bytes already in memory. */
export function bytesSource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.byteLength,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  }
}

/** Load commands of one thin Mach-O image. Unsupported or malformed images are refused by callers. */
export async function readMachOLoadCommands(
  source: ByteSource,
): Promise<Readonly<{ libraries: readonly string[]; runPaths: readonly string[] }> | undefined> {
  if (source.size < 32) return undefined
  const first = view(await source.read(0, 8))
  if (first.byteLength < 8) return undefined
  const fatMagic = first.getUint32(0, false)
  if (fatMagic === FAT_MAGIC || fatMagic === FAT_MAGIC_64) {
    const wide = fatMagic === FAT_MAGIC_64
    const count = first.getUint32(4, false)
    const stride = wide ? 32 : 20
    if (count === 0 || count > MAX_FAT_ARCHITECTURES || 8 + count * stride > source.size)
      return undefined
    const table = view(await source.read(8, count * stride))
    if (table.byteLength !== count * stride) return undefined
    const targetCpu =
      process.arch === "arm64" ? 0x0100000c : process.arch === "x64" ? 0x01000007 : -1
    for (let index = 0; index < count; index += 1) {
      const at = index * stride
      if (table.getUint32(at, false) !== targetCpu) continue
      const offset = wide
        ? safeNumber(table.getBigUint64(at + 8, false))
        : table.getUint32(at + 8, false)
      const size = wide
        ? safeNumber(table.getBigUint64(at + 16, false))
        : table.getUint32(at + 12, false)
      if (offset === undefined || size === undefined || offset + size > source.size)
        return undefined
      return readMachOLoadCommands({ size, read: (at, length) => source.read(offset + at, length) })
    }
    return undefined
  }
  const header = view(await source.read(0, 32))
  if (header.byteLength < 32) return undefined
  const order = byteOrder(header.getUint32(0, true))
  if (order === undefined) return undefined
  const headerSize = order.wide ? 32 : 28
  const count = header.getUint32(16, order.little)
  const size = header.getUint32(20, order.little)
  if (count > 4096 || size > 16 * 1024 * 1024 || headerSize + size > source.size) return undefined
  const commands = view(await source.read(headerSize, size))
  if (commands.byteLength !== size) return undefined
  const libraries: string[] = []
  const runPaths: string[] = []
  let offset = 0
  for (let index = 0; index < count; index += 1) {
    if (offset + 8 > size) return undefined
    const command = commands.getUint32(offset, order.little)
    const commandSize = commands.getUint32(offset + 4, order.little)
    if (commandSize < 8 || offset + commandSize > size) return undefined
    if (DYLIB_COMMANDS.has(command) || command === LC_RPATH) {
      const name = commandString(commands, offset, commandSize, order.little)
      if (name === undefined) return undefined
      ;(command === LC_RPATH ? runPaths : libraries).push(name)
    }
    offset += commandSize
  }
  if (offset !== size) return undefined
  return { libraries, runPaths }
}

/** Reads ELF PT_DYNAMIC names and search paths without executing a host utility. */
export async function readELFLoadCommands(source: ByteSource): Promise<
  | Readonly<{
      libraries: readonly string[]
      runPaths: readonly string[]
      inheritRunPaths: boolean
    }>
  | undefined
> {
  if (source.size < 64) return undefined
  const headerBytes = await source.read(0, 64)
  if (
    headerBytes.byteLength < 64 ||
    Buffer.from(headerBytes.subarray(0, 4)).toString("hex") !== "7f454c46"
  )
    return undefined
  const wide = headerBytes[4] === 2
  const little = headerBytes[5] === 1
  if ((!wide && headerBytes[4] !== 1) || (!little && headerBytes[5] !== 2)) return undefined
  const header = view(headerBytes)
  const number = (data: DataView, offset: number, width: 4 | 8): number | undefined =>
    width === 4 ? data.getUint32(offset, little) : safeNumber(data.getBigUint64(offset, little))
  const tableOffset = number(header, wide ? 32 : 28, wide ? 8 : 4)
  const entrySize = header.getUint16(wide ? 54 : 42, little)
  const count = header.getUint16(wide ? 56 : 44, little)
  if (
    tableOffset === undefined ||
    count > 256 ||
    entrySize < (wide ? 56 : 32) ||
    tableOffset + entrySize * count > source.size
  )
    return undefined
  const table = view(await source.read(tableOffset, entrySize * count))
  if (table.byteLength !== entrySize * count) return undefined
  const loads: Array<{ offset: number; address: number; size: number }> = []
  let dynamic: { offset: number; size: number } | undefined
  for (let index = 0; index < count; index += 1) {
    const start = index * entrySize
    const type = table.getUint32(start, little)
    const offset = number(table, start + (wide ? 8 : 4), wide ? 8 : 4)
    const address = number(table, start + (wide ? 16 : 8), wide ? 8 : 4)
    const size = number(table, start + (wide ? 32 : 16), wide ? 8 : 4)
    if (offset === undefined || address === undefined || size === undefined) return undefined
    if (type === 1) loads.push({ offset, address, size })
    if (type === 2) dynamic = { offset, size }
  }
  if (dynamic === undefined) return { libraries: [], runPaths: [], inheritRunPaths: false }
  if (dynamic.size > 1024 * 1024 || dynamic.offset + dynamic.size > source.size) return undefined
  const entries = view(await source.read(dynamic.offset, dynamic.size))
  if (entries.byteLength !== dynamic.size) return undefined
  const needed: number[] = []
  let runPath: number | undefined
  let rPath: number | undefined
  let stringAddress: number | undefined
  let stringSize: number | undefined
  const stride = wide ? 16 : 8
  for (let offset = 0; offset + stride <= entries.byteLength; offset += stride) {
    const tag = number(entries, offset, wide ? 8 : 4)
    const value = number(entries, offset + (wide ? 8 : 4), wide ? 8 : 4)
    if (tag === undefined || value === undefined) return undefined
    if (tag === 0) break
    if (tag === 1) needed.push(value)
    if (tag === 5) stringAddress = value
    if (tag === 10) stringSize = value
    if (tag === 15) rPath = value
    if (tag === 29) runPath = value
  }
  if (
    stringAddress === undefined ||
    stringSize === undefined ||
    stringSize > MAX_ELF_DYNAMIC_STRINGS_BYTES
  )
    return undefined
  const segment = loads.find(
    (item) =>
      stringAddress >= item.address && stringAddress + stringSize <= item.address + item.size,
  )
  if (segment === undefined) return undefined
  const stringsOffset = segment.offset + stringAddress - segment.address
  if (stringsOffset + stringSize > source.size) return undefined
  const strings = await source.read(stringsOffset, stringSize)
  if (strings.byteLength !== stringSize) return undefined
  const stringAt = (offset: number): string | undefined => {
    if (offset >= strings.byteLength) return undefined
    const end = strings.indexOf(0, offset)
    return end < 0 ? undefined : (exactUtf8(strings.subarray(offset, end)) ?? undefined)
  }
  const libraries = needed.map(stringAt)
  const paths = stringAt(runPath ?? rPath ?? 0)
  if (
    libraries.some((item) => item === undefined) ||
    ((runPath !== undefined || rPath !== undefined) && paths === undefined)
  )
    return undefined
  return {
    libraries: libraries as string[],
    runPaths: runPath === undefined && rPath === undefined ? [] : (paths ?? "").split(":"),
    inheritRunPaths: runPath === undefined && rPath !== undefined,
  }
}

async function inspectThinMachO(
  source: ByteSource,
  start: number,
  size: number,
): Promise<NativeLinkageInspection> {
  if (size < 28) return { kind: "unchecked", reason: "not_mach_o" }
  const headerBytes = await source.read(start, Math.min(size, 32))
  if (headerBytes.byteLength < 28) return { kind: "unchecked", reason: "not_mach_o" }
  const header = view(headerBytes)
  const order = byteOrder(header.getUint32(0, true))
  if (order === undefined) return { kind: "unchecked", reason: "not_mach_o" }
  const headerSize = order.wide ? 32 : 28
  if (header.byteLength < headerSize) return { kind: "unchecked", reason: "not_mach_o" }
  const count = header.getUint32(16, order.little)
  const commandsSize = header.getUint32(20, order.little)
  if (headerSize + commandsSize > size) return { kind: "unchecked", reason: "not_mach_o" }
  const commands = view(await source.read(start + headerSize, commandsSize))
  if (commands.byteLength !== commandsSize) return { kind: "unchecked", reason: "not_mach_o" }
  const libraries: string[] = []
  const runPaths: string[] = []
  let offset = 0
  for (let index = 0; index < count; index += 1) {
    if (offset + 8 > commandsSize) return { kind: "unchecked", reason: "not_mach_o" }
    const command = commands.getUint32(offset, order.little)
    const commandSize = commands.getUint32(offset + 4, order.little)
    if (commandSize < 8 || offset + commandSize > commandsSize)
      return { kind: "unchecked", reason: "not_mach_o" }
    if (DYLIB_COMMANDS.has(command) || command === LC_RPATH) {
      const text = commandString(commands, offset, commandSize, order.little)
      if (text === undefined) return { kind: "unchecked", reason: "not_mach_o" }
      ;(command === LC_RPATH ? runPaths : libraries).push(text)
    }
    offset += commandSize
  }
  const relativeRunPath = runPaths.some(startsAtLocation)
  const library = libraries.find(
    (entry) => startsAtLocation(entry) || (relativeRunPath && entry.startsWith("@rpath/")),
  )
  return library === undefined
    ? { kind: "self_contained" }
    : { kind: "location_dependent", library }
}

/** The `lc_str` at offset 8 of a load command: a NUL-terminated string inside the command. */
function commandString(
  commands: DataView,
  offset: number,
  commandSize: number,
  little: boolean,
): string | undefined {
  if (commandSize < 12) return undefined
  const textOffset = commands.getUint32(offset + 8, little)
  if (textOffset < 12 || textOffset >= commandSize) return undefined
  const bytes = new Uint8Array(
    commands.buffer,
    commands.byteOffset + offset + textOffset,
    commandSize - textOffset,
  )
  const end = bytes.indexOf(0)
  return decodeName(bytes.subarray(0, end === -1 ? bytes.byteLength : end))
}

/** UTF-8 when well formed; otherwise one character per byte, so no prefix check is fooled. */
function decodeName(bytes: Uint8Array): string {
  return exactUtf8(bytes) ?? Buffer.from(bytes).toString("latin1")
}

function byteOrder(magic: number): Readonly<{ little: boolean; wide: boolean }> | undefined {
  if (magic === MH_MAGIC || magic === MH_MAGIC_64)
    return { little: true, wide: magic === MH_MAGIC_64 }
  const swapped = Buffer.alloc(4)
  swapped.writeUInt32LE(magic)
  const reversed = swapped.readUInt32BE()
  if (reversed === MH_MAGIC || reversed === MH_MAGIC_64)
    return { little: false, wide: reversed === MH_MAGIC_64 }
  return undefined
}

/** `@loader_path` alone, as Homebrew's node writes its first run path, or a path below it. */
function startsAtLocation(path: string): boolean {
  return LOCATION_TOKENS.some((token) => path === token || path.startsWith(`${token}/`))
}

// What resolving and opening the running Node.js with O_NOFOLLOW can meet when its file was
// removed, replaced by a link, or made unreadable; an I/O or programming error is not one of them.
const UNREADABLE_FILE_CODES: ReadonlySet<unknown> = new Set([
  "EACCES",
  "ELOOP",
  "ENOENT",
  "ENOTDIR",
  "EPERM",
])

function isUnreadableFileError(cause: unknown): boolean {
  return cause instanceof Error && UNREADABLE_FILE_CODES.has(Reflect.get(cause, "code"))
}

/**
 * The errno name of an error a system call returned, or `UNKNOWN` when libuv had no name for it;
 * Node.js's own `ERR_*` errors name none.
 */
function systemErrorCode(cause: unknown): string | undefined {
  if (!(cause instanceof Error) || typeof Reflect.get(cause, "syscall") !== "string")
    return undefined
  const code = Reflect.get(cause, "code")
  return typeof code === "string" && /^(?:E[A-Z0-9]{1,31}|UNKNOWN)$/u.test(code) ? code : undefined
}

function safeNumber(value: bigint): number | undefined {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/**
 * What to look at when reading an executable failed with this `read_failed` code: the open-file
 * limit for `EMFILE` (this process) and `ENFILE` (the system), otherwise the file and its disk.
 */
export function readFailureAdvice(code: string): string {
  return code === "EMFILE" || code === "ENFILE"
    ? "too many files are open, so close files other programs hold open or raise the limit (ulimit -n) and retry"
    : "check that file and the disk it is on"
}

/**
 * Why native execution cannot use this Node.js and what to run instead, for `goppi try` and
 * `goppi doctor`. Every native goppi process (runner, verifier, profile reader) runs the Node.js
 * that runs goppi.
 */
export function locationDependentNodeRemediation(executable: string, library: string): string {
  return `This Node.js (${executable}) loads ${library} from a path relative to its own location, as Homebrew's node does. Native execution runs a private copy of the Node.js executable, so that the bytes that run are the bytes goppi checked, and that copy cannot load the library. Run goppi with a self-contained ${SUPPORTED_NODE_TEXT} binary from nodejs.org, nvm or fnm.`
}
