import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { exerciseNativePiTransport } from "../e2e/native-pi-transport.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
describe("native Pi SDK launcher", () => {
  it.each(["failure", "cancel"])(
    "settles %s with terminal JSON and public runtime disposal",
    (mode) => {
      const result = spawnSync(process.execPath, ["tests/e2e/native-pi-transport.mjs"], {
        cwd: root,
        env: {
          ...process.env,
          GOPPI_NATIVE_PI_LAUNCHER: fileURLToPath(
            new URL("../../src/runtime/native-pi-launcher-v3.ts", import.meta.url),
          ),
          GOPPI_NATIVE_PI_TRANSPORT_MODE: mode,
        },
        encoding: "utf8",
        timeout: 25000,
      })
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({
        mode,
        disposed_once: true,
        exit_code: mode === "cancel" ? 143 : 0,
      })
    },
  )

  it("preserves piped Unicode and trailing newlines without changing stdin terminal state", () => {
    const result = spawnSync(process.execPath, ["tests/e2e/native-pi-transport.mjs"], {
      cwd: root,
      env: {
        ...process.env,
        GOPPI_NATIVE_PI_LAUNCHER: fileURLToPath(
          new URL("../../src/runtime/native-pi-launcher-v3.ts", import.meta.url),
        ),
      },
      encoding: "utf8",
      timeout: 25000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      loopback_requests: 2,
      installed_trace_binding: { llm_spans: 2, tool_spans: 1, tool_status: "ok" },
      unicode_and_trailing_newlines: true,
    })
  })

  it("refuses a reasoning level that Pi would replace with another level", async () => {
    await expect(
      exerciseNativePiTransport(root, undefined, {
        launcherPath: fileURLToPath(
          new URL("../../src/runtime/native-pi-launcher-v3.ts", import.meta.url),
        ),
        thinkingLevel: "max",
      }),
    ).rejects.toThrow("NATIVE_PI_THINKING_LEVEL_UNAVAILABLE")
  })
})
