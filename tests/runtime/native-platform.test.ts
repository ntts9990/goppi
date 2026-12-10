import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { NativeProcessRequest } from "../../src/runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import * as nativePlatform from "../../src/runtime/native-platform.js"

describe("native execution eligibility", () => {
  it("does not infer support for unknown or noncanonical platform values", () => {
    for (const platform of ["future-os", "", "Linux", "darwin ", "wsl2", "win32"])
      expect(nativePlatform.isSupportedNativePlatform(platform)).toBe(false)
  })

  it("refuses execution and recovery before creating state or resolving private inputs", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-platform-refusal-"))
    const eligible = vi.spyOn(nativePlatform, "isSupportedNativePlatform").mockReturnValue(false)
    const snapshotValidator = vi.fn(async () => ({ sourcePath: root }))
    const privateEnvironment = vi.fn(() => ({ PRIVATE_TOKEN: "must-not-be-resolved" }))
    try {
      const executor = createLocalNativeExecutor({ projectRoot: root, snapshotValidator })
      const refusal = {
        kind: "unavailable",
        code: "NATIVE_PLATFORM_UNSUPPORTED",
        retryable: false,
      }

      // Host admission precedes even malformed request inspection.
      await expect(
        executor.execute({} as NativeProcessRequest, { privateEnvironment }),
      ).resolves.toEqual(refusal)
      await expect(executor.recover("attempt")).resolves.toEqual(refusal)

      expect(eligible).toHaveBeenCalledWith(process.platform)
      expect(snapshotValidator).not.toHaveBeenCalled()
      expect(privateEnvironment).not.toHaveBeenCalled()
      expect(await readdir(root)).toEqual([])
    } finally {
      eligible.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })
})
