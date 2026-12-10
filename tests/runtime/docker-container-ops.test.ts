import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DockerCliRequest, DockerCliResult } from "../../src/runtime/docker-cli.js"
import {
  type DockerOwnedPiContainerDiscovery,
  discoverOwnedPiContainer,
} from "../../src/runtime/docker-container-ops.js"
import type { DockerReservationV5 } from "../../src/runtime/docker-store.js"
import { capturedStream } from "./captured-output.js"

const cli = vi.hoisted(() => ({
  calls: [] as DockerCliRequest[],
  results: [] as DockerCliResult[],
}))

vi.mock("../../src/runtime/docker-cli.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/runtime/docker-cli.js")>()
  return {
    ...original,
    runDockerCli: async (request: DockerCliRequest): Promise<DockerCliResult> => {
      cli.calls.push(request)
      const result = cli.results.shift()
      if (result === undefined) throw new Error("missing scripted Docker CLI result")
      return result
    },
  }
})

const reservation = Object.freeze({
  schema: "goppi.docker_attempt_reservation.v5",
  attempt_id: "attempt-1",
  request_digest: `sha256:${"a".repeat(64)}`,
  image_repo_digest: `example.invalid/image@sha256:${"b".repeat(64)}`,
  image_id: `sha256:${"c".repeat(64)}`,
  platform: "linux",
  architecture: "arm64",
  container_name: "goppi-candidate",
  project_scope_id: "project-1",
  owner: Object.freeze({ pid: 123, hostname: "host", instance_id: "owner-1" }),
}) as DockerReservationV5
const ID = "d".repeat(64)
const OTHER_ID = "e".repeat(64)

beforeEach(() => {
  cli.calls.length = 0
  cli.results.length = 0
})

describe("owned Pi container discovery", () => {
  it("uses all six exact label filters and accepts one LF-terminated full ID", async () => {
    cli.results.push(completed(`${ID}\n`))

    await expect(discover()).resolves.toEqual({ kind: "singleton", id: ID })
    expect(cli.calls).toEqual([
      {
        executable: "/trusted/docker",
        argv: [
          "container",
          "ls",
          "--all",
          "--no-trunc",
          "--quiet",
          "--filter",
          "label=dev.goppi.managed=true",
          "--filter",
          "label=dev.goppi.attempt=attempt-1",
          "--filter",
          `label=dev.goppi.request-digest=${reservation.request_digest}`,
          "--filter",
          "label=dev.goppi.owner-instance=owner-1",
          "--filter",
          "label=dev.goppi.project-scope=project-1",
          "--filter",
          "label=dev.goppi.role=candidate",
        ],
        timeoutMs: 4_321,
        outputLimitBytes: 132,
      },
    ])
  })

  it("accepts one CRLF-terminated full ID and distinguishes blank output", async () => {
    cli.results.push(completed(`${ID}\r\n`), completed(""))

    await expect(discover()).resolves.toEqual({ kind: "singleton", id: ID })
    await expect(discover()).resolves.toEqual({ kind: "none" })
  })

  it.each([
    ["two distinct IDs", `${ID}\n${OTHER_ID}\n`],
    ["duplicate IDs", `${ID}\n${ID}\n`],
    ["missing final newline", ID],
    ["short ID", `${ID.slice(1)}\n`],
    ["uppercase ID", `${ID.toUpperCase()}\n`],
    ["leading whitespace", ` ${ID}\n`],
    ["three IDs", `${ID}\n${OTHER_ID}\n${"f".repeat(64)}\n`],
  ])("leaves %s unresolved", async (_case, stdout) => {
    cli.results.push(completed(stdout))
    await expect(discover()).resolves.toEqual({ kind: "unresolved" })
  })

  it.each([
    ["nonempty stderr", completed(`${ID}\n`, "warning\n")],
    ["nonzero exit", completed(`${ID}\n`, "", 1)],
    ["timeout", failed("timeout")],
    ["output limit", failed("output_limit")],
    ["spawn error", spawnFailed()],
    ["invalid UTF-8", completedBytes(Uint8Array.of(0xff))],
  ])("leaves %s unresolved", async (_case, result) => {
    cli.results.push(result)
    await expect(discover()).resolves.toEqual({ kind: "unresolved" })
  })
})

function discover(): Promise<DockerOwnedPiContainerDiscovery> {
  return discoverOwnedPiContainer({
    executable: "/trusted/docker",
    reservation,
    role: "candidate",
    timeoutMs: 4_321,
  })
}

function completed(stdout: string, stderr = "", exitCode = 0): DockerCliResult {
  return {
    kind: "completed",
    exitCode,
    stdout: capturedStream(stdout),
    stderr: capturedStream(stderr),
  }
}

function completedBytes(stdout: Uint8Array): DockerCliResult {
  return {
    kind: "completed",
    exitCode: 0,
    stdout: capturedStream(stdout),
    stderr: capturedStream(""),
  }
}

function failed(kind: "timeout" | "output_limit"): DockerCliResult {
  return { kind, stdout: capturedStream(""), stderr: capturedStream("") }
}

function spawnFailed(): DockerCliResult {
  return {
    kind: "spawn_error",
    code: "ENOENT",
    stdout: capturedStream(""),
    stderr: capturedStream(""),
  }
}
