import { type ChildProcess, spawn } from "node:child_process"

import { afterEach, beforeEach } from "vitest"

/**
 * Records Docker's attach and start events for Goppi's containers while each test runs, and prints
 * every container's attach-to-start hold when the test fails, so a slow start is told apart from a
 * wrong result. Call it inside a `describe` that runs against real Docker.
 */
export function recordStartHolds(
  dockerExecutable = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker",
): void {
  let recorder: ChildProcess | undefined
  let lines = ""
  let failure: string | undefined
  beforeEach(({ onTestFailed }) => {
    lines = ""
    failure = undefined
    recorder = spawn(
      dockerExecutable,
      [
        "events",
        "--filter",
        "label=dev.goppi.managed=true",
        "--filter",
        "event=attach",
        "--filter",
        "event=start",
        "--format",
        "{{json .}}",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    )
    recorder.stdout?.on("data", (chunk: Buffer) => {
      lines += chunk.toString("utf8")
    })
    // A recorder that cannot run leaves the test as it is and says so if the test fails.
    recorder.on("error", (error) => {
      failure = error.message
    })
    onTestFailed(() => {
      console.error(
        failure === undefined
          ? `attach-to-start holds: ${JSON.stringify(startHolds(lines))}`
          : `attach-to-start holds not recorded: ${failure}`,
      )
    })
  })
  afterEach(() => {
    recorder?.kill("SIGKILL")
    recorder = undefined
  })
}

/**
 * Each container's attach-to-start hold in ms by Docker's clock, or null when it never started,
 * read from the Engine API's fields: `Type`, `Action`, `Actor.ID` and `timeNano`. A `timeNano` read
 * as a JSON number is off by under a microsecond, which changes a hold's ms only next to a boundary.
 */
export function startHolds(lines: string): Readonly<Record<string, number | null>> {
  const attached = new Map<string, number>()
  const holds: Record<string, number | null> = {}
  for (const line of lines.split("\n")) {
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof event !== "object" || event === null) continue
    const { Type, Action, Actor, timeNano } = event as Record<string, unknown>
    const id =
      typeof Actor === "object" && Actor !== null ? (Actor as Record<string, unknown>)["ID"] : null
    if (Type !== "container" || typeof id !== "string" || typeof timeNano !== "number") continue
    const container = id.slice(0, 12)
    if (Action === "attach") {
      attached.set(container, timeNano)
      holds[container] = null
    } else if (Action === "start") {
      const from = attached.get(container)
      if (from !== undefined) holds[container] = Math.floor((timeNano - from) / 1_000_000)
    }
  }
  return holds
}
