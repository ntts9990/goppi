import { describe, expect, it, vi } from "vitest"

const open = vi.hoisted(() => vi.fn())
vi.mock("../../src/project/file-descriptors.js", () => ({ openNonBlockingNoFollow: open }))

import { inspectFileNativeLinkage } from "../../src/runtime/native-linkage.js"

function coded(code: string, syscall?: string): Error {
  return Object.assign(new Error(`${code}: injected`), { code, ...(syscall && { syscall }) })
}

/** A handle whose read fails with `failure`, so the error arrives after the file was opened. */
function failingHandle(failure: unknown) {
  const close = vi.fn(async () => {})
  return {
    close,
    handle: {
      stat: async () => ({ isFile: () => true, size: 4096 }),
      read: async () => {
        throw failure
      },
      close,
    },
  }
}

describe("native linkage of a file that fails to open or read", () => {
  it.each(["EACCES", "ELOOP", "ENOENT", "ENOTDIR", "EPERM"])(
    "reports %s as unreadable",
    async (code) => {
      open.mockRejectedValueOnce(coded(code, "open"))
      expect(await inspectFileNativeLinkage(process.execPath)).toEqual({
        kind: "unchecked",
        reason: "unreadable",
      })
      const { close, handle } = failingHandle(coded(code, "read"))
      open.mockResolvedValueOnce(handle)
      expect(await inspectFileNativeLinkage(process.execPath)).toEqual({
        kind: "unchecked",
        reason: "unreadable",
      })
      expect(close).toHaveBeenCalledOnce()
    },
  )

  it.each(["EIO", "EMFILE", "ENAMETOOLONG", "UNKNOWN"])(
    "reports %s from a system call as a failed read naming its code",
    async (code) => {
      const failed = { kind: "unchecked", reason: "read_failed", code }
      open.mockRejectedValueOnce(coded(code, "open"))
      expect(await inspectFileNativeLinkage(process.execPath)).toEqual(failed)
      const { close, handle } = failingHandle(coded(code, "read"))
      open.mockResolvedValueOnce(handle)
      expect(await inspectFileNativeLinkage(process.execPath)).toEqual(failed)
      expect(close).toHaveBeenCalledOnce()
    },
  )

  it.each<readonly [string, unknown]>([
    ["an errno name no system call returned", coded("EIO")],
    ["an unmapped error no system call returned", coded("UNKNOWN")],
    ["a Node.js argument error", coded("ERR_OUT_OF_RANGE", "read")],
    ["an error without a code", new Error("no code")],
    ["a programming error", new TypeError("not a function")],
  ])("rethrows %s instead of reporting it as a file problem", async (_name, failure) => {
    open.mockRejectedValueOnce(failure)
    await expect(inspectFileNativeLinkage(process.execPath)).rejects.toBe(failure)
    const { close, handle } = failingHandle(failure)
    open.mockResolvedValueOnce(handle)
    await expect(inspectFileNativeLinkage(process.execPath)).rejects.toBe(failure)
    expect(close).toHaveBeenCalledOnce()
  })
})
