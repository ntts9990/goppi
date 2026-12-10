/**
 * Synthetic Mach-O executables, built byte by byte after <mach-o/loader.h> and <mach-o/fat.h>, so
 * linkage checks run on any platform without a compiler, Homebrew or install_name_tool.
 */

export type MachOLoadCommand = Readonly<{
  kind: "dylib" | "weak_dylib" | "reexport_dylib" | "lazy_dylib" | "upward_dylib" | "rpath"
  path: string
}>

const COMMANDS = {
  dylib: 0xc,
  weak_dylib: 0x80000018,
  reexport_dylib: 0x8000001f,
  lazy_dylib: 0x20,
  upward_dylib: 0x80000023,
  rpath: 0x8000001c,
} as const

/** Load commands like those of Homebrew's node 26.7.0 (`otool -l`), shortened. */
export const HOMEBREW_NODE_COMMANDS: readonly MachOLoadCommand[] = [
  { kind: "dylib", path: "@rpath/libnode.147.dylib" },
  { kind: "dylib", path: "/opt/homebrew/opt/libuv/lib/libuv.1.dylib" },
  { kind: "dylib", path: "/usr/lib/libSystem.B.dylib" },
  { kind: "rpath", path: "@loader_path" },
  { kind: "rpath", path: "@loader_path/../lib" },
]

/** Load commands like those of the official nodejs.org binary: absolute system libraries only. */
export const OFFICIAL_NODE_COMMANDS: readonly MachOLoadCommand[] = [
  {
    kind: "dylib",
    path: "/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation",
  },
  { kind: "dylib", path: "/usr/lib/libc++.1.dylib" },
  { kind: "dylib", path: "/usr/lib/libSystem.B.dylib" },
]

/** A thin MH_EXECUTE file with the given load commands; 64-bit little-endian unless asked. */
export function machOExecutable(
  commands: readonly MachOLoadCommand[],
  options: Readonly<{ bits?: 32 | 64; bigEndian?: boolean }> = {},
): Buffer {
  const wide = (options.bits ?? 64) === 64
  const little = options.bigEndian !== true
  const body = Buffer.concat(commands.map((command) => loadCommand(command, little)))
  const header = Buffer.alloc(wide ? 32 : 28)
  const write = (value: number, offset: number) =>
    little ? header.writeUInt32LE(value, offset) : header.writeUInt32BE(value, offset)
  write(wide ? 0xfeedfacf : 0xfeedface, 0)
  write(0x0100000c, 4) // CPU_TYPE_ARM64
  write(0, 8)
  write(2, 12) // MH_EXECUTE
  write(commands.length, 16)
  write(body.byteLength, 20)
  write(0, 24)
  // Code after the load commands, as in a real executable.
  return Buffer.concat([header, body, Buffer.alloc(64, 0xd5)])
}

/** A universal binary holding the given thin files, with fat_arch or fat_arch_64 entries. */
export function universalBinary(
  slices: readonly Buffer[],
  options: Readonly<{ wide?: boolean }> = {},
): Buffer {
  const wide = options.wide === true
  const entrySize = wide ? 32 : 20
  const header = Buffer.alloc(8 + slices.length * entrySize)
  header.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0)
  header.writeUInt32BE(slices.length, 4)
  const parts: Buffer[] = [header]
  let offset = align(header.byteLength)
  parts.push(Buffer.alloc(offset - header.byteLength))
  slices.forEach((slice, index) => {
    const entry = 8 + index * entrySize
    header.writeUInt32BE(0x0100000c, entry)
    if (wide) {
      header.writeBigUInt64BE(BigInt(offset), entry + 8)
      header.writeBigUInt64BE(BigInt(slice.byteLength), entry + 16)
      header.writeUInt32BE(12, entry + 24)
    } else {
      header.writeUInt32BE(offset, entry + 8)
      header.writeUInt32BE(slice.byteLength, entry + 12)
      header.writeUInt32BE(12, entry + 16)
    }
    const padded = align(slice.byteLength)
    parts.push(slice, Buffer.alloc(padded - slice.byteLength))
    offset += padded
  })
  return Buffer.concat(parts)
}

function loadCommand(command: MachOLoadCommand, little: boolean): Buffer {
  // dylib_command keeps its name after a timestamp and two versions; rpath_command right away.
  const textOffset = command.kind === "rpath" ? 12 : 24
  const text = Buffer.from(`${command.path}\0`, "utf8")
  const size = Math.ceil((textOffset + text.byteLength) / 8) * 8
  const bytes = Buffer.alloc(size)
  const write = (value: number, offset: number) =>
    little ? bytes.writeUInt32LE(value, offset) : bytes.writeUInt32BE(value, offset)
  write(COMMANDS[command.kind], 0)
  write(size, 4)
  write(textOffset, 8)
  text.copy(bytes, textOffset)
  return bytes
}

function align(size: number): number {
  return Math.ceil(size / 4096) * 4096
}
