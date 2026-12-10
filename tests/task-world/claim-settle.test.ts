import { describe, expect, it, vi } from "vitest"

import {
  awaitTaskWorldAttemptShown,
  TASK_WORLD_CLAIM_SETTLE_MS,
} from "../../src/application/task-world/execution-run-live.js"
import {
  type TaskWorldExecutionGate,
  TaskWorldExecutionGateSchema,
} from "../../src/contracts/task-world-task.js"

/** The gates a journal shows; every other gate is an attempt not shown yet. */
const SHOWN: ReadonlySet<TaskWorldExecutionGate> = new Set([
  "attempt_in_progress",
  "attempt_owner_other_host",
  "attempt_recovery_needed",
  "attempt_recorded",
])

/** A task view reader that answers `gates` in turn, then the last one, and counts its reads. */
function reader(gates: readonly TaskWorldExecutionGate[]) {
  const counted = { reads: 0 }
  const read = async () => {
    const gate = gates[Math.min(counted.reads, gates.length - 1)] as TaskWorldExecutionGate
    counted.reads += 1
    return { gate }
  }
  return { read, counted }
}

async function elapsed(wait: Promise<void>): Promise<number> {
  const started = performance.now()
  await wait
  return performance.now() - started
}

describe("the wait of a run that lost the claim", () => {
  it("ends as soon as the winner's attempt shows itself in a journal", async () => {
    const { read, counted } = reader([
      "grant_consumed_claim_unrecorded",
      "grant_claimed_not_started",
      "attempt_in_progress",
    ])
    const ms = await elapsed(awaitTaskWorldAttemptShown(read, { boundMs: 10_000, pollMs: 1 }))
    expect(counted.reads).toBe(3)
    expect(ms).toBeLessThan(5_000)
  })

  it("waits no longer than its bound for an attempt that never shows", async () => {
    const { read, counted } = reader(["grant_claimed_not_started"])
    const ms = await elapsed(awaitTaskWorldAttemptShown(read, { boundMs: 60, pollMs: 10 }))
    expect(ms).toBeGreaterThanOrEqual(55)
    expect(ms).toBeLessThan(5_000)
    expect(counted.reads).toBeGreaterThan(1)
  })

  it("bounds a read that never settles by the full 15-second default", async () => {
    vi.useFakeTimers()
    try {
      let reads = 0
      const waiting = awaitTaskWorldAttemptShown(
        () => {
          reads += 1
          return new Promise<never>(() => {})
        },
        { boundMs: TASK_WORLD_CLAIM_SETTLE_MS },
      )

      await vi.advanceTimersByTimeAsync(TASK_WORLD_CLAIM_SETTLE_MS)
      await expect(waiting).resolves.toBeUndefined()
      expect(reads).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops an in-flight wait on abort and consumes a late reader rejection", async () => {
    const controller = new AbortController()
    let rejectRead: ((error: Error) => void) | undefined
    let reads = 0
    const waiting = awaitTaskWorldAttemptShown(
      () => {
        reads += 1
        return new Promise<never>((_resolve, reject) => {
          rejectRead = reject
        })
      },
      { boundMs: 60_000, signal: controller.signal },
    )

    await Promise.resolve()
    expect(reads).toBe(1)
    controller.abort()
    await expect(waiting).resolves.toBeUndefined()
    if (rejectRead === undefined) throw new Error("reader did not start")
    rejectRead(new Error("late read rejection"))
    await Promise.resolve()
    await Promise.resolve()
    expect(reads).toBe(1)
  })

  it("ignores a reader that resolves after the wait deadline", async () => {
    vi.useFakeTimers()
    try {
      let resolveRead: ((value: { gate: TaskWorldExecutionGate }) => void) | undefined
      let reads = 0
      const waiting = awaitTaskWorldAttemptShown(
        () => {
          reads += 1
          return new Promise<{ gate: TaskWorldExecutionGate }>((resolve) => {
            resolveRead = resolve
          })
        },
        { boundMs: 60 },
      )

      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(60)
      await expect(waiting).resolves.toBeUndefined()
      if (resolveRead === undefined) throw new Error("reader did not start")
      resolveRead({ gate: "attempt_recorded" })
      await Promise.resolve()
      await Promise.resolve()
      expect(reads).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["resolve", "reject"] as const)(
    "ignores an in-flight reader that settles exactly at the deadline by %s",
    async (settlement) => {
      vi.useFakeTimers()
      const clock = vi.spyOn(performance, "now")
      let nowMs = 0
      clock.mockImplementation(() => nowMs)
      try {
        let resolveRead: ((value: { gate: TaskWorldExecutionGate }) => void) | undefined
        let rejectRead: ((error: Error) => void) | undefined
        const waiting = awaitTaskWorldAttemptShown(
          () =>
            new Promise<{ gate: TaskWorldExecutionGate }>((resolve, reject) => {
              resolveRead = resolve
              rejectRead = reject
            }),
          { boundMs: 60 },
        )

        if (resolveRead === undefined || rejectRead === undefined)
          throw new Error("reader did not start")
        nowMs = 60
        if (settlement === "resolve") resolveRead({ gate: "attempt_recorded" })
        else rejectRead(new Error("reader rejected at deadline"))
        await expect(waiting).resolves.toBeUndefined()
      } finally {
        clock.mockRestore()
        vi.useRealTimers()
      }
    },
  )

  it("sends a synchronous reader throw through the deadline arbitration", async () => {
    vi.useFakeTimers()
    const clock = vi.spyOn(performance, "now")
    let nowMs = 0
    clock.mockImplementation(() => nowMs)
    try {
      let reads = 0
      const waiting = awaitTaskWorldAttemptShown(
        () => {
          reads += 1
          throw new Error("reader threw synchronously")
        },
        { boundMs: 60 },
      )

      nowMs = 60
      await expect(waiting).resolves.toBeUndefined()
      expect(reads).toBe(1)
    } finally {
      clock.mockRestore()
      vi.useRealTimers()
    }
  })

  it("ends at once on a signal, and reads nothing once the signal has arrived", async () => {
    const controller = new AbortController()
    const { read, counted } = reader(["grant_claimed_not_started"])
    // Without the signal the first pause alone would take a minute.
    const waiting = awaitTaskWorldAttemptShown(read, {
      boundMs: 120_000,
      pollMs: 60_000,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 20)
    expect(await elapsed(waiting)).toBeLessThan(10_000)
    expect(counted.reads).toBe(1)

    const late = reader(["grant_claimed_not_started"])
    await awaitTaskWorldAttemptShown(late.read, { boundMs: 10_000, signal: controller.signal })
    expect(late.counted.reads).toBe(0)
  })

  it("takes only a journaled gate for a shown attempt", async () => {
    // Each gate is followed by a shown one, so the wait ends after one read or two, never by time.
    for (const gate of TaskWorldExecutionGateSchema.options) {
      const { read, counted } = reader([gate, "attempt_in_progress"])
      await awaitTaskWorldAttemptShown(read, { boundMs: 60_000, pollMs: 1 })
      expect(counted.reads, gate).toBe(SHOWN.has(gate) ? 1 : 2)
    }
  })
})
