import { readFileSync } from "node:fs"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DockerCliRequest, DockerCliResult } from "../../src/runtime/docker-cli.js"
import {
  END_ATTEMPT_DOCKER_CALLS,
  LATE_OOM_REPORT_WAIT_MS,
  observeAttachedStart,
  runAttachedStart,
} from "../../src/runtime/docker-container-ops.js"
import { capturedStream, outputBytes } from "./captured-output.js"

type PendingCall = Readonly<{
  request: DockerCliRequest
  resolve: (result: DockerCliResult) => void
}>

// Every Docker call waits for the test to answer it and timers are fake, so each ordering is set by
// the test rather than by process timing. A call other than the attached start ends as `aborted`
// when its signal aborts, as the real runner does.
const cli = vi.hoisted(() => ({
  calls: [] as PendingCall[],
  waiting: [] as ((call: PendingCall) => boolean)[],
  intents: 0,
}))

vi.mock("../../src/runtime/docker-cli.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/runtime/docker-cli.js")>()
  return {
    ...original,
    runDockerCli: (request: DockerCliRequest) =>
      new Promise<DockerCliResult>((resolve) => {
        const aborted = {
          kind: "aborted",
          stdout: capturedStream(""),
          stderr: capturedStream(""),
        } as const
        // The start intent is journaled before the start is sent, never after.
        if (request.argv[0] === "start") expect(cli.intents).toBe(1)
        if (request.argv[0] !== "start") {
          if (request.signal?.aborted) {
            resolve(aborted)
            return
          }
          request.signal?.addEventListener("abort", () => resolve(aborted), { once: true })
        }
        const call = { request, resolve }
        const taker = cli.waiting.findIndex((take) => take(call))
        if (taker < 0) cli.calls.push(call)
        else cli.waiting.splice(taker, 1)
      }),
  }
})

/** Real `docker events --format '{{json .}}'` lines (Docker Engine 29.9.2) for one container. */
const fixture = JSON.parse(
  readFileSync(new URL("./docker-engine-events.fixture.json", import.meta.url), "utf8"),
) as Readonly<{ container_id: string; lines: readonly string[] }>
const CONTAINER = fixture.container_id
/** Real lines (Docker Engine 29.9.2) for another container that the kernel's OOM killer killed. */
const oomFixture = JSON.parse(
  readFileSync(new URL("./docker-engine-oom-events.fixture.json", import.meta.url), "utf8"),
) as Readonly<{ container_id: string; lines: readonly string[] }>
const CREATED = "2026-11-14T13:02:10.916Z"
const ZERO = "0001-01-01T00:00:00Z"
const ABORTED = { kind: "aborted", stdout: capturedStream(""), stderr: capturedStream("") } as const
const NEVER_STARTED = {}
const STARTED = { started_at: "2026-11-14T13:02:11.000Z", finished_at: "2026-11-14T13:02:12.000Z" }
const KILLED = { exit_code: 137, ...STARTED }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  cli.intents = 0
})

afterEach(() => {
  // No timer outlives a start: the start wait, the deadline and every bounded wait are cleared.
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
  // Every Docker call the start made was answered: none ran unseen, such as an inspection mid-run.
  expect(cli.calls.map((call) => command(call.request.argv))).toEqual([])
  cli.calls.length = 0
  cli.waiting.length = 0
})

describe("attached start armed by Docker's start event (scripted Docker CLI)", () => {
  it("publishes an eligible start only after the local start subprocess spawns", async () => {
    const observed = vi.fn(async () => "observed" as const)
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000, onStartObserved: observed })
    const events = await subscribe()
    const attach = await nextCall("start")
    expect(observed).not.toHaveBeenCalled()
    attach.request.onSpawnSuccess?.()
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(0)
    expect(observed).toHaveBeenCalledTimes(1)
    events.request.onStdoutChunk?.(eventLine("die"), "0")
    attach.resolve(answer(""))
    ;(await nextCall("inspect")).resolve(inspected({ exit_code: 0, ...STARTED }))
    expect(await run).toMatchObject({
      kind: "ended",
      startIssued: true,
      startEventObserved: true,
      startObservationFailed: false,
    })
  })

  it("awaits one durable start publication before terminal inspection", async () => {
    const publication = Promise.withResolvers<
      "observed" | "daemon_unconfirmed" | "storage_failed"
    >()
    const observed = vi.fn(() => publication.promise)
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000, onStartObserved: observed })
    const events = await subscribe()
    const attach = await nextCall("start")
    attach.request.onSpawnSuccess?.()
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    events.request.onStdoutChunk?.(eventLine("die"), "0")
    attach.resolve(answer(""))
    await vi.advanceTimersByTimeAsync(0)
    expect(observed).toHaveBeenCalledTimes(1)
    expect(cli.calls.some((call) => command(call.request.argv) === "inspect")).toBe(false)
    publication.resolve("observed")
    ;(await nextCall("inspect")).resolve(inspected({ exit_code: 0, ...STARTED }))
    expect(await run).toMatchObject({
      kind: "ended",
      startObservationFailure: null,
    })
  })

  it("stops spending without live observation when a start event precedes local issuance", async () => {
    const observed = vi.fn(async () => "observed" as const)
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000, onStartObserved: observed })
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(0)
    expect(attach.request.signal?.aborted).toBe(true)
    attach.resolve(ABORTED)
    ;(await nextCall("kill")).resolve(notRunning())
    ;(await nextCall("inspect")).resolve(inspected({ exit_code: 137, ...STARTED }))
    expect(await run).toMatchObject({
      kind: "ended",
      startIssued: false,
      startEventObserved: false,
      startObservationFailed: true,
      startObservationFailure: "ineligible",
    })
    expect(observed).not.toHaveBeenCalled()
    expect(events.request.signal?.aborted).toBe(true)
  })

  it("stops owned spending when durable start storage fails", async () => {
    const observed = vi.fn(async () => "storage_failed" as const)
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000, onStartObserved: observed })
    const events = await subscribe()
    const attach = await nextCall("start")
    attach.request.onSpawnSuccess?.()
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(0)
    expect(attach.request.signal?.aborted).toBe(true)
    attach.resolve(ABORTED)
    ;(await nextCall("kill")).resolve(notRunning())
    ;(await nextCall("inspect")).resolve(inspected({ exit_code: 137, ...STARTED }))
    expect(await run).toMatchObject({
      kind: "ended",
      startIssued: true,
      startEventObserved: true,
      startObservationFailed: true,
      startObservationFailure: "storage_failed",
    })
    expect(observed).toHaveBeenCalledTimes(1)
    expect(events.request.signal?.aborted).toBe(true)
  })

  it("does no terminal Docker call after daemon confirmation poisons the session", async () => {
    const observed = vi.fn(async () => "daemon_unconfirmed" as const)
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000, onStartObserved: observed })
    const events = await subscribe()
    const attach = await nextCall("start")
    attach.request.onSpawnSuccess?.()
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(0)
    attach.resolve(ABORTED)
    expect(await run).toMatchObject({
      kind: "unconfirmed",
      startObservationFailure: "daemon_unconfirmed",
    })
    expect(events.request.signal?.aborted).toBe(true)
  })

  it("does not write intent or live observation for a replayed pre-beforeStart event", async () => {
    const observed = vi.fn(async () => "observed" as const)
    const beforeStart = vi.fn(async () => {})
    const run = start({
      workloadTimeoutMs: 1_000,
      cliTimeoutMs: 5_000,
      onStartObserved: observed,
      beforeStart,
    })
    const events = await nextCall("events")
    events.request.onStdoutChunk?.(Buffer.concat([eventLine("create"), eventLine("start")]), "0")
    ;(await nextCall("inspect")).resolve(inspected(STARTED))
    expect(await run).toMatchObject({
      startIssued: false,
      startEventObserved: false,
      startObservationFailure: "ineligible",
    })
    expect(beforeStart).not.toHaveBeenCalled()
    expect(observed).not.toHaveBeenCalled()
    expect(cli.calls.some((call) => command(call.request.argv) === "start")).toBe(false)
  })

  it("keeps a pre-spawn start failure ineligible for live observation", async () => {
    const observed = vi.fn(async () => "observed" as const)
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000, onStartObserved: observed })
    const events = await subscribe()
    const attach = await nextCall("start")
    attach.resolve({
      kind: "spawn_error",
      code: "ENOENT",
      stdout: capturedStream(""),
      stderr: capturedStream(""),
    })
    ;(await nextCall("inspect")).resolve(inspected(NEVER_STARTED))
    await removeAndConfirmMissing()
    events.request.onStdoutChunk?.(eventLine("destroy"), "0")
    expect(await run).toMatchObject({
      startIssued: false,
      startEventObserved: false,
      startObservationFailure: "ineligible",
    })
    expect(observed).not.toHaveBeenCalled()
  })

  it("arms the workload deadline when the start event arrives, not when the attach begins", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    // Docker takes 4 s to start the container: none of it counts toward the 1 s limit.
    await vi.advanceTimersByTimeAsync(4_000)
    expect(attach.request.signal?.aborted).toBe(false)
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(999)
    expect(attach.request.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(attach.request.signal?.aborted).toBe(true)
    // The watcher stays open for the die event until the run ends.
    expect(events.request.signal?.aborted).toBe(false)
    attach.resolve({ kind: "aborted", stdout: capturedStream("o"), stderr: capturedStream("") })
    await endAfterKill(KILLED)
    // The deadline this executor armed stopped the run: a timeout, with the output it stopped.
    const ended = await run
    expect(ended).toMatchObject({
      kind: "ended",
      reason: "timeout",
      process: { kind: "timeout" },
      cli: { kind: "aborted" },
    })
    expect(
      ended.kind === "ended" && ended.output !== null ? outputBytes(ended.output) : null,
    ).toEqual({ stdout: Buffer.from("o"), stderr: Buffer.alloc(0) })
    expect(events.request.signal?.aborted).toBe(true)
  })

  it("arms on a start event that arrives just before the start wait ends", async () => {
    // The start wait is the larger of the 5 s CLI and 1 s workload limits.
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    await vi.advanceTimersByTimeAsync(4_999)
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(999)
    expect(attach.request.signal?.aborted).toBe(false)
    events.request.onStdoutChunk?.(eventLine("die"), "0")
    attach.resolve(answer(""))
    ;(await nextCall("inspect")).resolve(inspected({ exit_code: 0, ...STARTED }))
    expect(await run).toMatchObject({ kind: "ended", reason: "completed", cli: answer("") })
  })

  it("bounds the start by the caller's own start wait, whatever the workload limit is", async () => {
    const run = start({ workloadTimeoutMs: 600_000, cliTimeoutMs: 1_000, startWaitMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    expect(attach.request.timeoutMs).toBe(605_000)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(attach.request.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(attach.request.signal?.aborted).toBe(true)
    attach.resolve(ABORTED)
    await endRemoved()
    events.request.onStdoutChunk?.(eventLine("destroy"), "0")
    expect(await run).toMatchObject({ kind: "ended", reason: "start_failed" })
  })

  it("reports a deadline that fired before the caller's abort as a timeout", async () => {
    const caller = new AbortController()
    const run = start({ workloadTimeoutMs: 50, cliTimeoutMs: 1_000, signal: caller.signal })
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(100)
    expect(attach.request.signal?.aborted).toBe(true)
    caller.abort()
    attach.resolve(ABORTED)
    await endAfterKill(KILLED)
    expect(await run).toMatchObject({ kind: "ended", reason: "timeout" })
  })

  it("reports a caller's abort before the deadline as aborted", async () => {
    const caller = new AbortController()
    const run = start({ workloadTimeoutMs: 50, cliTimeoutMs: 1_000, signal: caller.signal })
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    caller.abort()
    // The workload deadline fires while the attached CLI is still being stopped.
    await vi.advanceTimersByTimeAsync(100)
    attach.resolve(ABORTED)
    await endAfterKill(KILLED)
    expect(await run).toMatchObject({ kind: "ended", reason: "aborted" })
  })

  it("reports an output consumer's abort before the deadline as aborted", async () => {
    const run = start({
      workloadTimeoutMs: 50,
      cliTimeoutMs: 1_000,
      onStdoutChunk: () => {
        throw new TypeError("consumer stopped")
      },
    })
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    // The real runner stops the attached CLI as `aborted` when the consumer throws.
    expect(() => attach.request.onStdoutChunk?.(Uint8Array.of(0x6f), "0")).toThrow(
      "consumer stopped",
    )
    await vi.advanceTimersByTimeAsync(100)
    attach.resolve(ABORTED)
    await endAfterKill(KILLED)
    expect(await run).toMatchObject({ kind: "ended", reason: "aborted" })
  })

  it("reads only this container's events in Engine 29's shape", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await nextCall("events")
    // A line may arrive in pieces.
    const create = eventLine("create")
    events.request.onStdoutChunk?.(create.subarray(0, 100), "0")
    events.request.onStdoutChunk?.(create.subarray(100), "0")
    const attach = await nextCall("start")
    const other = (action: string) =>
      eventLine(action).toString("utf8").trim().replaceAll(CONTAINER, "e".repeat(64))
    const ignored = [
      // The pre-Engine 29 fields (`status`, `id`, `from`) alone, which Engine 29 no longer sends.
      JSON.stringify({ status: "start", id: CONTAINER, from: "node", time: 1794661047 }),
      JSON.stringify({ status: "die", id: CONTAINER, from: "node", time: 1794661047 }),
      // Another container's start and die, and this container's attach event.
      other("start"),
      other("die"),
      eventLine("attach").toString("utf8").trim(),
    ]
    for (const line of ignored) events.request.onStdoutChunk?.(Buffer.from(`${line}\n`), "0")
    await vi.advanceTimersByTimeAsync(1_000)
    expect(attach.request.signal?.aborted).toBe(false)
    const started = eventLine("start")
    events.request.onStdoutChunk?.(started.subarray(0, 37), "0")
    events.request.onStdoutChunk?.(started.subarray(37), "0")
    await vi.advanceTimersByTimeAsync(1_000)
    expect(attach.request.signal?.aborted).toBe(true)
    attach.resolve(ABORTED)
    await endAfterKill(KILLED)
    expect(await run).toMatchObject({ kind: "ended", reason: "timeout" })
  })

  it("bounds the watcher by Docker's clock from the container's creation", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000, dockerCallsBeforeStart: 3 })
    const events = await nextCall("events")
    // An orphaned watcher ends at --until: Created plus the 5 s start wait, the 1 s workload limit,
    // the 5 s CLI limit of the caller's three calls, the handshake, the end's, the last wait and
    // the look for a late OOM report, and that look's wait.
    const calls = 3 + 1 + END_ATTEMPT_DOCKER_CALLS + 1 + 1
    expect(events.request.argv).toEqual([
      "events",
      "--since",
      CREATED,
      "--until",
      new Date(
        Date.parse(CREATED) + 5_000 + 1_000 + calls * 5_000 + LATE_OOM_REPORT_WAIT_MS,
      ).toISOString(),
      "--filter",
      `container=${CONTAINER}`,
      ...["create", "start", "oom", "die", "destroy"].flatMap((event) => [
        "--filter",
        `event=${event}`,
      ]),
      "--format",
      "{{json .}}",
    ])
    events.request.onStdoutChunk?.(eventLine("create"), "0")
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(Buffer.concat([eventLine("start"), eventLine("die")]), "0")
    attach.resolve(answer(""))
    ;(await nextCall("inspect")).resolve(inspected({ exit_code: 0, ...STARTED }))
    expect(await run).toMatchObject({ kind: "ended", reason: "completed" })
  })
})

describe("workload deadline ended by Docker's die event (scripted Docker CLI)", () => {
  it("completes a workload that ends before its deadline while its attach is still returning", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(960)
    // The process exits 40 ms before its limit; the attached CLI takes its time to return.
    events.request.onStdoutChunk?.(eventLine("die"), "0")
    await vi.advanceTimersByTimeAsync(500)
    expect(attach.request.signal?.aborted).toBe(false)
    attach.resolve(answer("ok"))
    ;(await nextCall("inspect")).resolve(inspected({ exit_code: 0, ...STARTED }))
    const ended = await run
    expect(ended).toMatchObject({
      kind: "ended",
      reason: "completed",
      process: { kind: "completed", exitCode: 0 },
    })
    expect(ended.kind === "ended" ? ended.output?.stdout.exactText() : undefined).toBe("ok")
  })

  it("times out a workload whose deadline fires before its die event", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(1_000)
    expect(attach.request.signal?.aborted).toBe(true)
    // The die event that follows the stop does not undo it.
    events.request.onStdoutChunk?.(eventLine("die"), "0")
    attach.resolve(ABORTED)
    await endAfterKill(KILLED)
    expect(await run).toMatchObject({ kind: "ended", reason: "timeout" })
  })

  it.each([
    { label: "after the start event", events: ["start"], end: "killed", reason: "timeout" },
    {
      label: "after the die event",
      events: ["start", "die"],
      end: "killed",
      reason: "transport_failed",
    },
    { label: "before any start event", events: [], end: "removed", reason: "start_failed" },
  ] as const)(
    "reads the attached CLI's own cap $label as this executor's stop",
    async ({ events: lines, end, reason }) => {
      const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
      const events = await subscribe()
      const attach = await nextCall("start")
      for (const action of lines) events.request.onStdoutChunk?.(eventLine(action), "0")
      await vi.advanceTimersByTimeAsync(0)
      // The CLI's own cap, the start wait plus the workload limit, ends the attach first.
      attach.resolve({ kind: "timeout", stdout: capturedStream(""), stderr: capturedStream("") })
      if (end === "killed") await endAfterKill(KILLED)
      else {
        await endRemoved()
        await vi.advanceTimersByTimeAsync(0)
        events.request.onStdoutChunk?.(eventLine("destroy"), "0")
      }
      expect(await run).toMatchObject({ kind: "ended", reason })
    },
  )

  it("arms nothing for a start event that arrives after its attach has returned", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    attach.resolve(answer("ok"))
    const look = await nextCall("inspect")
    // The start event reaches the watcher only now, after the attach returned.
    events.request.onStdoutChunk?.(eventLine("start"), "0")
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
    look.resolve(inspected({ exit_code: 0, ...STARTED }))
    expect(await run).toMatchObject({ kind: "ended", reason: "completed" })
  })
})

// Docker sets OOMKilled only when it handles containerd's OOM event, apart from the exit and
// possibly after it (moby daemon/monitor.go), so a look right after the die event can miss an OOM
// kill, and removing the container discards the report.
describe("a kill this executor did not send (scripted Docker CLI)", () => {
  it("waits for Docker's late oom event and takes it as the report of the kill", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const concluded = settlement(run)
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(Buffer.concat([eventLine("start"), eventLine("die")]), "0")
    attach.resolve(exited(137))
    ;(await nextCall("inspect")).resolve(inspected(KILLED))
    await vi.advanceTimersByTimeAsync(LATE_OOM_REPORT_WAIT_MS - 1)
    expect(concluded()).toBe(false)
    // The event ends the wait and is the report itself: moby 23 and earlier write only the event
    // for a kill handled after the exit, so no further look is made.
    events.request.onStdoutChunk?.(oomEventLine(), "0")
    expect(await run).toMatchObject({
      kind: "ended",
      reason: "oom",
      state: { oomKilled: true, exitCode: 137, startedAt: STARTED.started_at },
      process: { kind: "completed", exitCode: 137 },
    })
  })

  it("takes the report from a second look when its watcher ended without an oom event", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(Buffer.concat([eventLine("start"), eventLine("die")]), "0")
    attach.resolve(exited(137))
    // The watcher's stream ends before the end is concluded, as at its --until.
    events.resolve(answer(""))
    ;(await nextCall("inspect")).resolve(inspected(KILLED))
    await vi.advanceTimersByTimeAsync(LATE_OOM_REPORT_WAIT_MS)
    ;(await nextCall("inspect")).resolve(inspected({ ...KILLED, oom_killed: true }))
    expect(await run).toMatchObject({ kind: "ended", reason: "oom", state: { oomKilled: true } })
  })

  it("records a kill whose OOM report does not come within the wait as killed_cause_unknown", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const concluded = settlement(run)
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(Buffer.concat([eventLine("start"), eventLine("die")]), "0")
    attach.resolve(exited(137, "partial"))
    ;(await nextCall("inspect")).resolve(inspected(KILLED))
    await vi.advanceTimersByTimeAsync(LATE_OOM_REPORT_WAIT_MS - 1)
    expect(concluded()).toBe(false)
    expect(cli.calls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    ;(await nextCall("inspect")).resolve(inspected(KILLED))
    const ended = await run
    // Exit 137 is SIGKILL's status, which this executor did not send and Docker did not explain:
    // no completion, though the streams are still the ones the run wrote.
    expect(ended).toMatchObject({
      kind: "ended",
      reason: "killed_cause_unknown",
      state: { oomKilled: false, exitCode: 137, startedAt: STARTED.started_at },
      process: { kind: "completed", exitCode: 137 },
    })
    expect(ended.kind === "ended" ? ended.output?.stdout.exactText() : undefined).toBe("partial")
  })

  it.each([
    { label: "fails", look: () => busy() },
    { label: "finds the container gone", look: () => missing() },
    {
      // Another client's start is a new run with its own start time and OOM flag.
      label: "shows an OOM kill in a run started again",
      look: () =>
        inspected({ running: true, oom_killed: true, started_at: "2026-11-14T13:02:20.000Z" }),
    },
    {
      label: "shows another ended run's OOM kill",
      look: () =>
        inspected({
          ...KILLED,
          oom_killed: true,
          started_at: "2026-11-14T13:02:20.000Z",
          finished_at: "2026-11-14T13:02:21.000Z",
        }),
    },
  ])("keeps the kill's cause unknown when the second look $label", async ({ look }) => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    events.request.onStdoutChunk?.(Buffer.concat([eventLine("start"), eventLine("die")]), "0")
    attach.resolve(exited(137))
    ;(await nextCall("inspect")).resolve(inspected(KILLED))
    await vi.advanceTimersByTimeAsync(LATE_OOM_REPORT_WAIT_MS)
    ;(await nextCall("inspect")).resolve(look())
    // Only Docker's report for the run already seen ending can explain that end.
    expect(await run).toMatchObject({
      kind: "ended",
      reason: "killed_cause_unknown",
      state: { running: false, oomKilled: false, exitCode: 137, startedAt: STARTED.started_at },
    })
  })

  it("concludes at once an OOM kill Docker reports with its exit", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    // The order Docker usually reports: the OOM kill, then the die event.
    events.request.onStdoutChunk?.(
      Buffer.concat([eventLine("start"), oomEventLine(), eventLine("die")]),
      "0",
    )
    attach.resolve(exited(137))
    ;(await nextCall("inspect")).resolve(inspected({ ...KILLED, oom_killed: true }))
    expect(await run).toMatchObject({ kind: "ended", reason: "oom" })
  })

  it("gives a v5 candidate's kill the same wait without an event watcher", async () => {
    const run = observeAttachedStart("/scripted-docker", CONTAINER, exited(137), 5_000)
    const concluded = settlement(run)
    ;(await nextCall("inspect")).resolve(inspected(KILLED))
    await vi.advanceTimersByTimeAsync(LATE_OOM_REPORT_WAIT_MS - 1)
    expect(concluded()).toBe(false)
    expect(cli.calls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    ;(await nextCall("inspect")).resolve(inspected({ ...KILLED, oom_killed: true }))
    expect(await run).toMatchObject({ kind: "ended", reason: "oom", state: { oomKilled: true } })
  })
})

describe("attached start without Docker's start event (scripted Docker CLI)", () => {
  it.each([
    { label: "never started by its last look", docker: "never" },
    { label: "started", docker: "started" },
  ] as const)(
    "stops at once when the watcher ends before the start event ($label)",
    async ({ docker }) => {
      const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
      const events = await subscribe()
      const attach = await nextCall("start")
      events.resolve({
        kind: "completed",
        exitCode: 1,
        stdout: capturedStream(""),
        stderr: capturedStream(""),
      })
      // No timer has run: the watcher's end alone stops the run.
      await vi.advanceTimersByTimeAsync(0)
      expect(attach.request.signal?.aborted).toBe(true)
      attach.resolve(ABORTED)
      if (docker === "started") await endAfterKill(KILLED)
      else await endRemoved()
      // Without the watcher nothing proves Docker never started it, and the workload had no limit.
      expect(await run).toMatchObject({ kind: "ended", reason: "transport_failed" })
    },
  )

  it("sends no start when the watcher does not replay the create event within the CLI limit", async () => {
    // The 10 s workload limit makes the start wait 10 s; the handshake still waits only 2 s.
    const run = start({ workloadTimeoutMs: 10_000, cliTimeoutMs: 2_000 })
    const events = await nextCall("events")
    await vi.advanceTimersByTimeAsync(1_999)
    expect(events.request.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    // No start was sent or journaled, so the never-started container ends without a kill or rm.
    ;(await nextCall("inspect")).resolve(inspected(NEVER_STARTED))
    expect(await run).toMatchObject({
      kind: "ended",
      reason: "start_failed",
      process: { kind: "spawn_error", code: "CONTAINER_START_FAILED" },
      output: null,
    })
    expect(events.request.signal?.aborted).toBe(true)
    expect(cli.intents).toBe(0)
  })

  it("sends no start when the watcher ends before the create event", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await nextCall("events")
    events.resolve({
      kind: "completed",
      exitCode: 1,
      stdout: capturedStream(""),
      stderr: capturedStream(""),
    })
    ;(await nextCall("inspect")).resolve(inspected(NEVER_STARTED))
    expect(await run).toMatchObject({ kind: "ended", reason: "start_failed" })
    expect(cli.intents).toBe(0)
  })

  it("sends no start once the watcher has ended after the create event", async () => {
    const intent = Promise.withResolvers<void>()
    const run = start({
      workloadTimeoutMs: 1_000,
      cliTimeoutMs: 5_000,
      beforeStart: async () => {
        cli.intents += 1
        await intent.promise
      },
    })
    const events = await subscribe()
    // The watcher ends while the start intent is journaled.
    events.resolve({
      kind: "completed",
      exitCode: 0,
      stdout: capturedStream(""),
      stderr: capturedStream(""),
    })
    intent.resolve()
    ;(await nextCall("inspect")).resolve(inspected(NEVER_STARTED))
    expect(await run).toMatchObject({ kind: "ended", reason: "start_failed" })
    expect(cli.intents).toBe(1)
  })

  it("sends no start and journals nothing without a look that found the container", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000, createdAt: null })
    ;(await nextCall("inspect")).resolve(inspected(NEVER_STARTED))
    expect(await run).toMatchObject({ kind: "ended", reason: "start_failed" })
    expect(cli.intents).toBe(0)
  })

  it.each(["before the start", "while the watcher replays the creation"] as const)(
    "starts nothing and vouches for no output for a caller that aborts %s",
    async (when) => {
      const caller = new AbortController()
      if (when === "before the start") caller.abort()
      const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000, signal: caller.signal })
      // An aborted caller gets no watcher; one that aborts during the handshake gets it closed.
      const events = when === "before the start" ? undefined : await nextCall("events")
      caller.abort()
      // Only the end is observed: no journal entry or start.
      ;(await nextCall("inspect")).resolve(inspected(NEVER_STARTED))
      expect(await run).toMatchObject({
        kind: "ended",
        reason: "aborted",
        cli: ABORTED,
        output: null,
      })
      expect(events?.request.signal?.aborted ?? true).toBe(true)
      expect(cli.intents).toBe(0)
    },
  )

  it("sends no start for a caller that aborts while the start intent is journaled", async () => {
    const caller = new AbortController()
    const run = start({
      workloadTimeoutMs: 1_000,
      cliTimeoutMs: 5_000,
      signal: caller.signal,
      beforeStart: async () => {
        cli.intents += 1
        caller.abort()
      },
    })
    const events = await subscribe()
    // The intent is journaled, but no start follows it, so the run vouches for no output.
    ;(await nextCall("inspect")).resolve(inspected(NEVER_STARTED))
    expect(await run).toMatchObject({
      kind: "ended",
      reason: "aborted",
      cli: ABORTED,
      output: null,
    })
    expect(events.request.signal?.aborted).toBe(true)
    expect(cli.intents).toBe(1)
  })

  it("sends no start when the start intent cannot be journaled, and closes the watcher", async () => {
    const run = start({
      workloadTimeoutMs: 1_000,
      cliTimeoutMs: 5_000,
      beforeStart: async () => {
        throw new TypeError("journal write failed")
      },
    })
    const events = await subscribe()
    await expect(run).rejects.toThrow("journal write failed")
    expect(events.request.signal?.aborted).toBe(true)
  })

  it.each([
    {
      label: "records a start Docker processed before the removal as started",
      lines: ["start", "die", "destroy"],
      reason: "transport_failed",
    },
    {
      label: "records a container removed without a start as never started",
      lines: ["destroy"],
      reason: "start_failed",
    },
    {
      label: "does not conclude a start failure when the watcher shows neither",
      lines: [],
      reason: "transport_failed",
    },
  ] as const)("$label after the start wait", async ({ lines, reason }) => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    await vi.advanceTimersByTimeAsync(5_000)
    expect(attach.request.signal?.aborted).toBe(true)
    attach.resolve(ABORTED)
    ;(await nextCall("kill")).resolve(notRunning())
    ;(await nextCall("inspect")).resolve(inspected(NEVER_STARTED))
    // Docker starts the container between the last look and the removal, which kills it; the
    // events reach the watcher only after the removal has returned.
    await removeAndConfirmMissing()
    await vi.advanceTimersByTimeAsync(0)
    for (const action of lines) events.request.onStdoutChunk?.(eventLine(action), "0")
    // Without a start or destroy event, the wait for one ends after the Docker CLI limit.
    await vi.advanceTimersByTimeAsync(lines.length === 0 ? 5_000 : 0)
    expect(await run).toMatchObject({
      kind: "ended",
      reason,
      state: { startedAt: null, running: false },
      output: null,
    })
    // The watcher stayed open through the end and is closed with the start.
    expect(events.request.signal?.aborted).toBe(true)
  })

  it.each([
    { label: "returns on its own", stop: "attach", startError: true, reason: "start_failed" },
    {
      label: "outlasts the start wait",
      stop: "start wait",
      startError: true,
      reason: "start_failed",
    },
    {
      label: "returns without Docker's start error",
      stop: "attach",
      startError: false,
      reason: "transport_failed",
    },
  ] as const)(
    "takes a die event without a start as proof of no start only with Docker's start error, when its attach $label",
    async ({ stop, startError, reason }) => {
      const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
      const events = await subscribe()
      const attach = await nextCall("start")
      // A start that fails once its task exists can report die without start. The die event ends
      // only a deadline it armed, so the 5 s start wait still bounds an attach that does not return.
      events.request.onStdoutChunk?.(eventLine("die"), "0")
      await vi.advanceTimersByTimeAsync(4_999)
      expect(attach.request.signal?.aborted).toBe(false)
      if (stop === "start wait") {
        await vi.advanceTimersByTimeAsync(1)
        expect(attach.request.signal?.aborted).toBe(true)
        attach.resolve(ABORTED)
        ;(await nextCall("kill")).resolve(notRunning())
      } else {
        const stderr = "Error response from daemon: failed to create task\n"
        attach.resolve({
          kind: "completed",
          exitCode: 1,
          stdout: capturedStream(""),
          stderr: capturedStream(stderr),
        })
      }
      // Docker reports no start, with or without its start error; the container is removed.
      ;(await nextCall("inspect")).resolve(
        inspected(startError ? { start_error: true, exit_code: 128 } : NEVER_STARTED),
      )
      await removeAndConfirmMissing()
      expect(await run).toMatchObject({ kind: "ended", reason, output: null })
    },
  )

  it("takes a removal without a start event as proof even when Docker could not be looked at", async () => {
    const run = start({ workloadTimeoutMs: 1_000, cliTimeoutMs: 5_000 })
    const events = await subscribe()
    const attach = await nextCall("start")
    await vi.advanceTimersByTimeAsync(5_000)
    attach.resolve(ABORTED)
    ;(await nextCall("kill")).resolve(notRunning())
    // Every look fails, so only the removal confirms the end and no container state is known.
    ;(await nextCall("inspect")).resolve(busy())
    await removeAndConfirmMissing()
    await vi.advanceTimersByTimeAsync(0)
    events.request.onStdoutChunk?.(eventLine("destroy"), "0")
    expect(await run).toMatchObject({ kind: "ended", reason: "start_failed", state: null })
  })
})

function start(
  options: Readonly<{
    workloadTimeoutMs: number
    cliTimeoutMs: number
    startWaitMs?: number
    createdAt?: string | null
    dockerCallsBeforeStart?: number
    beforeStart?: () => Promise<void>
    signal?: AbortSignal
    onStdoutChunk?: (chunk: Uint8Array, observedAtUnixNano: string) => void
    onStartObserved?: () => Promise<"observed" | "daemon_unconfirmed" | "storage_failed">
  }>,
) {
  return runAttachedStart({
    executable: "/scripted-docker",
    containerId: CONTAINER,
    createdAt: CREATED,
    dockerCallsBeforeStart: 1,
    beforeStart: async () => {
      cli.intents += 1
    },
    stdin: "",
    outputLimitBytes: 1_024,
    ...options,
  })
}

/** Answers the watcher's replay of the create event. */
async function subscribe(): Promise<PendingCall> {
  const events = await nextCall("events")
  events.request.onStdoutChunk?.(eventLine("create"), "0")
  return events
}

/** The end after an early attach end: the kill, then a look that finds the container stopped. */
async function endAfterKill(state: Readonly<Record<string, unknown>>): Promise<void> {
  ;(await nextCall("kill")).resolve(answer(CONTAINER))
  ;(await nextCall("inspect")).resolve(inspected(state))
}

/** The end of a never-started container: the kill, a look, and a confirmed removal. */
async function endRemoved(): Promise<void> {
  ;(await nextCall("kill")).resolve(notRunning())
  ;(await nextCall("inspect")).resolve(inspected(NEVER_STARTED))
  await removeAndConfirmMissing()
}

/** A successful removal counts only after the following look reports the container missing. */
async function removeAndConfirmMissing(): Promise<void> {
  ;(await nextCall("rm")).resolve(answer(CONTAINER))
  ;(await nextCall("inspect")).resolve(missing())
}

function nextCall(name: string): Promise<PendingCall> {
  const matches = (call: PendingCall) => command(call.request.argv) === name
  const index = cli.calls.findIndex(matches)
  const [queued] = index < 0 ? [] : cli.calls.splice(index, 1)
  if (queued !== undefined) return Promise.resolve(queued)
  return new Promise((resolve) => {
    cli.waiting.push((call) => {
      if (!matches(call)) return false
      resolve(call)
      return true
    })
  })
}

function command(argv: readonly string[]): string {
  return (argv[0] === "container" ? argv[1] : argv[0]) ?? ""
}

function eventLine(action: string): Buffer {
  const line = fixture.lines.find((candidate) => JSON.parse(candidate).Action === action)
  if (line === undefined) throw new Error(`no ${action} event in the fixture`)
  return Buffer.from(`${line}\n`)
}

/**
 * The captured `oom` line with its container ID replaced by this file's container: a watcher
 * takes a line as its container's by `Actor.ID`, and the rest keeps Engine 29.9.2's shape.
 */
function oomEventLine(): Buffer {
  const line = oomFixture.lines.find((candidate) => JSON.parse(candidate).Action === "oom")
  if (line === undefined) throw new Error("no oom event in the OOM fixture")
  return Buffer.from(`${line.replaceAll(oomFixture.container_id, CONTAINER)}\n`)
}

/** The attached CLI's answer when the container exits with `code`, which `docker start -a` relays. */
function exited(code: number, stdout = ""): DockerCliResult {
  return {
    kind: "completed",
    exitCode: code,
    stdout: capturedStream(stdout),
    stderr: capturedStream(""),
  }
}

/** Reads whether `run` has settled yet. */
function settlement(run: Promise<unknown>): () => boolean {
  let settled = false
  const done = (): void => {
    settled = true
  }
  void run.then(done, done)
  return () => settled
}

function inspected(state: Readonly<Record<string, unknown>>): DockerCliResult {
  return answer(
    JSON.stringify({
      id: CONTAINER,
      image_id: `sha256:${"1".repeat(64)}`,
      name: "/goppi-scripted",
      labels: {},
      running: false,
      exit_code: 0,
      oom_killed: false,
      start_error: false,
      started_at: ZERO,
      finished_at: ZERO,
      created_at: CREATED,
      ...state,
    }),
  )
}

function answer(stdout: string): DockerCliResult {
  return {
    kind: "completed",
    exitCode: 0,
    stdout: capturedStream(stdout),
    stderr: capturedStream(""),
  }
}

function busy(): DockerCliResult {
  const stderr = "Error response from daemon: busy\n"
  return {
    kind: "completed",
    exitCode: 1,
    stdout: capturedStream(""),
    stderr: capturedStream(stderr),
  }
}

function missing(): DockerCliResult {
  const stderr = `Error: No such object: ${CONTAINER}\n`
  return {
    kind: "completed",
    exitCode: 1,
    stdout: capturedStream(""),
    stderr: capturedStream(stderr),
  }
}

function notRunning(): DockerCliResult {
  const stderr = `Error response from daemon: container ${CONTAINER} is not running\n`
  return {
    kind: "completed",
    exitCode: 1,
    stdout: capturedStream(""),
    stderr: capturedStream(stderr),
  }
}
