import { describe, expect, it } from "vitest"
import { readELFLoadCommands } from "../../src/runtime/native-linkage.js"
import { bytesSource } from "../support/bytes-source.js"

describe("ELF dynamic load commands", () => {
  it("reads DT_NEEDED and a location-relative DT_RUNPATH from PT_DYNAMIC", async () => {
    const bytes = Buffer.alloc(512)
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(bytes)
    bytes.writeBigUInt64LE(64n, 32)
    bytes.writeUInt16LE(56, 54)
    bytes.writeUInt16LE(2, 56)
    bytes.writeUInt32LE(1, 64)
    bytes.writeBigUInt64LE(0x400000n, 64 + 16)
    bytes.writeBigUInt64LE(512n, 64 + 32)
    bytes.writeUInt32LE(2, 120)
    bytes.writeBigUInt64LE(176n, 120 + 8)
    bytes.writeBigUInt64LE(0x4000b0n, 120 + 16)
    bytes.writeBigUInt64LE(80n, 120 + 32)
    const strings = Buffer.from("\0libnode.so\0$ORIGIN/../lib\0")
    strings.copy(bytes, 300)
    for (const [index, tag, value] of [
      [0, 1, 1],
      [1, 5, 0x40012c],
      [2, 10, strings.length],
      [3, 29, 12],
      [4, 0, 0],
    ] as const) {
      bytes.writeBigUInt64LE(BigInt(tag), 176 + index * 16)
      bytes.writeBigUInt64LE(BigInt(value), 184 + index * 16)
    }
    expect(await readELFLoadCommands(bytesSource(bytes))).toEqual({
      libraries: ["libnode.so"],
      runPaths: ["$ORIGIN/../lib"],
      inheritRunPaths: false,
    })
  })

  it("accepts the official Linux Node string table size while enforcing file and size bounds", async () => {
    const makeELF = (stringSize: number, fileSize: number) => {
      const bytes = Buffer.alloc(fileSize)
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(bytes)
      bytes.writeBigUInt64LE(64n, 32)
      bytes.writeUInt16LE(56, 54)
      bytes.writeUInt16LE(2, 56)
      bytes.writeUInt32LE(1, 64)
      bytes.writeBigUInt64LE(0x400000n, 64 + 16)
      bytes.writeBigUInt64LE(BigInt(300 + stringSize), 64 + 32)
      bytes.writeUInt32LE(2, 120)
      bytes.writeBigUInt64LE(176n, 128)
      bytes.writeBigUInt64LE(0x4000b0n, 136)
      bytes.writeBigUInt64LE(80n, 152)
      Buffer.from("\0libnode.so\0$ORIGIN/../lib\0").copy(bytes, 300)
      for (const [index, tag, value] of [
        [0, 1, 1],
        [1, 5, 0x40012c],
        [2, 10, stringSize],
        [3, 29, 12],
        [4, 0, 0],
      ] as const) {
        bytes.writeBigUInt64LE(BigInt(tag), 176 + index * 16)
        bytes.writeBigUInt64LE(BigInt(value), 184 + index * 16)
      }
      return bytesSource(bytes)
    }
    const officialSize = 0x1f8998
    expect(await readELFLoadCommands(makeELF(officialSize, 300 + officialSize))).toEqual({
      libraries: ["libnode.so"],
      runPaths: ["$ORIGIN/../lib"],
      inheritRunPaths: false,
    })
    expect(await readELFLoadCommands(makeELF(officialSize, 512))).toBeUndefined()
    expect(await readELFLoadCommands(makeELF(4 * 1024 * 1024 + 1, 512))).toBeUndefined()
  })
})
