import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  inspectFileNativeLinkage,
  inspectNativeLinkage,
  locationDependentLibrary,
} from "../../src/runtime/native-linkage.js"
import { bytesSource } from "../support/bytes-source.js"
import {
  HOMEBREW_NODE_COMMANDS,
  type MachOLoadCommand,
  machOExecutable,
  OFFICIAL_NODE_COMMANDS,
  universalBinary,
} from "../support/mach-o-fixture.js"

const check = (bytes: Uint8Array) => locationDependentLibrary(bytesSource(bytes))
const inspect = (bytes: Uint8Array) => inspectNativeLinkage(bytesSource(bytes))

describe("location-dependent Mach-O linkage", () => {
  it("names the library Homebrew's node loads next to itself", async () => {
    expect(await check(machOExecutable(HOMEBREW_NODE_COMMANDS))).toBe("@rpath/libnode.147.dylib")
  })

  it("passes an executable that loads only absolute libraries, like the official node", async () => {
    const bytes = machOExecutable(OFFICIAL_NODE_COMMANDS)
    expect(await check(bytes)).toBeUndefined()
    expect(await inspect(bytes)).toEqual({ kind: "self_contained" })
  })

  it.each<readonly [string, readonly MachOLoadCommand[], string | undefined]>([
    [
      "@executable_path",
      [{ kind: "dylib", path: "@executable_path/../lib/a.dylib" }],
      "@executable_path/../lib/a.dylib",
    ],
    ["@loader_path", [{ kind: "dylib", path: "@loader_path/a.dylib" }], "@loader_path/a.dylib"],
    [
      "a weak library",
      [{ kind: "weak_dylib", path: "@loader_path/w.dylib" }],
      "@loader_path/w.dylib",
    ],
    [
      "a re-exported library",
      [{ kind: "reexport_dylib", path: "@loader_path/r.dylib" }],
      "@loader_path/r.dylib",
    ],
    [
      "a lazy library",
      [{ kind: "lazy_dylib", path: "@loader_path/l.dylib" }],
      "@loader_path/l.dylib",
    ],
    [
      "an upward library",
      [{ kind: "upward_dylib", path: "@loader_path/u.dylib" }],
      "@loader_path/u.dylib",
    ],
    [
      "@rpath through @executable_path",
      [
        { kind: "rpath", path: "@executable_path/../Frameworks" },
        { kind: "dylib", path: "@rpath/b.dylib" },
      ],
      "@rpath/b.dylib",
    ],
    [
      "@rpath through a relative and an absolute run path",
      [
        { kind: "dylib", path: "@rpath/b.dylib" },
        { kind: "rpath", path: "/opt/lib" },
        { kind: "rpath", path: "@loader_path/../lib" },
      ],
      "@rpath/b.dylib",
    ],
    [
      "@rpath through an absolute run path only",
      [
        { kind: "dylib", path: "@rpath/b.dylib" },
        { kind: "rpath", path: "/opt/lib" },
      ],
      undefined,
    ],
    [
      "a relative run path no library uses",
      [
        { kind: "dylib", path: "/usr/lib/libSystem.B.dylib" },
        { kind: "rpath", path: "@loader_path/../lib" },
      ],
      undefined,
    ],
    [
      "a name that only resembles the token",
      [{ kind: "dylib", path: "@loader_pathology/a.dylib" }],
      undefined,
    ],
  ])("decides %s", async (_name, commands, expected) => {
    expect(await check(machOExecutable(commands))).toBe(expected)
  })

  it("reads 32-bit and big-endian headers", async () => {
    expect(await check(machOExecutable(HOMEBREW_NODE_COMMANDS, { bits: 32 }))).toBe(
      "@rpath/libnode.147.dylib",
    )
    expect(await check(machOExecutable(HOMEBREW_NODE_COMMANDS, { bigEndian: true }))).toBe(
      "@rpath/libnode.147.dylib",
    )
  })

  it.each([false, true])(
    "checks every slice of a universal binary (fat_arch_64: %s)",
    async (wide) => {
      const clean = machOExecutable(OFFICIAL_NODE_COMMANDS)
      const dependent = machOExecutable(HOMEBREW_NODE_COMMANDS)
      const malformed = dependent.subarray(0, 40)
      expect(await check(universalBinary([clean, clean], { wide }))).toBeUndefined()
      expect(await inspect(universalBinary([clean, clean], { wide }))).toEqual({
        kind: "self_contained",
      })
      expect(await check(universalBinary([clean, dependent], { wide }))).toBe(
        "@rpath/libnode.147.dylib",
      )
      expect(await inspect(universalBinary([clean, dependent], { wide }))).toEqual({
        kind: "location_dependent",
        library: "@rpath/libnode.147.dylib",
      })
      expect(await inspect(universalBinary([clean, malformed], { wide }))).toEqual({
        kind: "unchecked",
        reason: "not_mach_o",
      })
    },
  )

  it("leaves files that are not well-formed Mach-O to the system that runs them", async () => {
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.alloc(57)])
    const dependent = machOExecutable(HOMEBREW_NODE_COMMANDS)
    const truncated = dependent.subarray(0, 40)
    const oversizedCount = Buffer.from(dependent)
    oversizedCount.writeUInt32LE(1000, 16)
    const zeroSizedCommand = Buffer.from(dependent)
    zeroSizedCommand.writeUInt32LE(0, 32 + 4)
    const javaClass = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 0x41, 0, 0])
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.from("#!/bin/sh\nexit 0\n"),
      elf,
      truncated,
      oversizedCount,
      zeroSizedCommand,
      javaClass,
    ]) {
      expect(await check(bytes)).toBeUndefined()
      expect(await inspect(bytes)).toEqual({ kind: "unchecked", reason: "not_mach_o" })
    }
  })

  it("reads a file through its headers", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-linkage-"))
    try {
      const dependentPath = join(root, "node")
      await writeFile(
        dependentPath,
        universalBinary([
          machOExecutable(OFFICIAL_NODE_COMMANDS),
          machOExecutable(HOMEBREW_NODE_COMMANDS),
        ]),
        { mode: 0o755 },
      )
      const selfContainedPath = join(root, "official-node")
      await writeFile(selfContainedPath, machOExecutable(OFFICIAL_NODE_COMMANDS), { mode: 0o755 })
      expect(await inspectFileNativeLinkage(dependentPath)).toEqual({
        kind: "location_dependent",
        library: "@rpath/libnode.147.dylib",
      })
      expect(await inspectFileNativeLinkage(selfContainedPath)).toEqual({
        kind: "self_contained",
      })
      expect((await inspectFileNativeLinkage("/bin/sh")).kind).not.toBe("location_dependent")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports unreadable or missing files as unchecked instead of throwing", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-linkage-unreadable-"))
    const unreadable = join(root, "execute-only-node")
    try {
      await writeFile(unreadable, machOExecutable(HOMEBREW_NODE_COMMANDS), { mode: 0o755 })
      await chmod(unreadable, 0o111)
      if (process.geteuid?.() !== 0) {
        expect(await inspectFileNativeLinkage(unreadable)).toEqual({
          kind: "unchecked",
          reason: "unreadable",
        })
      }
      expect(await inspectFileNativeLinkage(join(root, "missing-node"))).toEqual({
        kind: "unchecked",
        reason: "unreadable",
      })
    } finally {
      await chmod(unreadable, 0o600).catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  })
})
