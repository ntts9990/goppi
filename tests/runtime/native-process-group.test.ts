import { describe, expect, it, vi } from "vitest"
import { waitForNativeProcessGroupQuiescence } from "../../src/runtime/native-process-group.js"

describe("native process group quiescence", () => {
  it("waits beyond the former 250ms window before publishing cleanup", async () => {
    let probes = 0
    const started = performance.now()
    await expect(
      waitForNativeProcessGroupQuiescence(123, {
        maxAttempts: 40,
        pollMs: 10,
        probe: () => (++probes <= 30 ? "present" : "absent"),
      }),
    ).resolves.toBe("complete")
    expect(probes).toBe(31)
    expect(performance.now() - started).toBeGreaterThanOrEqual(250)
  })

  it("keeps cleanup pending after the bounded observation window", async () => {
    const probe = vi.fn(() => "present" as const)
    await expect(
      waitForNativeProcessGroupQuiescence(123, {
        maxAttempts: 3,
        pollMs: 0,
        probe,
      }),
    ).resolves.toBe("pending")
    expect(probe).toHaveBeenCalledTimes(3)
  })

  it("keeps cleanup pending when process-group liveness cannot be established", async () => {
    await expect(
      waitForNativeProcessGroupQuiescence(123, {
        probe: () => "unknown",
      }),
    ).resolves.toBe("pending")
  })
})
