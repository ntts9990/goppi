import { afterEach, describe, expect, it, vi } from "vitest"
import { waitForNativeProcessGroupQuiescence } from "../../src/runtime/native-process-group.js"

/** What `kill` gives, one item for each call; the last one stays. */
function killGives(...codes: readonly string[]) {
  let call = 0
  return vi.spyOn(process, "kill").mockImplementation(() => {
    const code = codes[Math.min(call++, codes.length - 1)]
    throw Object.assign(new Error(code), { code })
  })
}

afterEach(() => vi.restoreAllMocks())

describe("native process group quiescence", () => {
  // macOS gives EPERM for a group whose processes all ended and are not reaped yet.
  it("waits while kill is not permitted, and completes when the group is gone", async () => {
    const kill = killGives("EPERM", "EPERM", "ESRCH")
    await expect(waitForNativeProcessGroupQuiescence(123, { pollMs: 0 })).resolves.toBe("complete")
    expect(kill.mock.calls).toEqual(Array(3).fill([-123, 0]))
  })

  it.each([
    { code: "EPERM", calls: 4 },
    { code: "EINVAL", calls: 1 },
  ])("keeps cleanup pending when kill gives only $code", async ({ code, calls }) => {
    const kill = killGives(code)
    await expect(
      waitForNativeProcessGroupQuiescence(123, { maxAttempts: 4, pollMs: 0 }),
    ).resolves.toBe("pending")
    expect(kill).toHaveBeenCalledTimes(calls)
  })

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
