import { beforeEach, describe, expect, it, vi } from "vitest"
import { capturedStream } from "../../runtime/captured-output.js"

const dockerCli = vi.hoisted(() => ({
  resolveDockerExecutable: vi.fn(),
  runDockerCli: vi.fn(),
}))

vi.mock("../../../src/runtime/docker-cli.js", () => dockerCli)

import { inspectLocalDockerImages } from "../../../src/application/live-execution/command.js"

const IMAGE = `node@sha256:${"a".repeat(64)}`

describe("local Docker image preflight", () => {
  beforeEach(() => {
    dockerCli.resolveDockerExecutable.mockReset()
    dockerCli.runDockerCli.mockReset()
    dockerCli.resolveDockerExecutable.mockReturnValue("/usr/bin/docker")
  })

  it("reports the bounded image inspection timeout separately from image absence", async () => {
    dockerCli.runDockerCli.mockResolvedValue({
      kind: "timeout",
      stdout: capturedStream(""),
      stderr: capturedStream(""),
    })

    const failure = await inspectLocalDockerImages([IMAGE], undefined).catch(
      (cause: unknown) => cause,
    )

    expect(failure).toMatchObject({ code: "DOCKER_IMAGE_INSPECTION_TIMEOUT" })
    expect(dockerCli.runDockerCli).toHaveBeenCalledWith({
      executable: "/usr/bin/docker",
      argv: ["image", "inspect", IMAGE, "--format", "{{json .RepoDigests}}"],
      timeoutMs: 10_000,
      outputLimitBytes: 65_536,
    })
  })

  it("reports a Docker CLI spawn failure as an inspection failure", async () => {
    dockerCli.runDockerCli.mockResolvedValue({
      kind: "spawn_error",
      code: "EACCES",
      stdout: capturedStream(""),
      stderr: capturedStream(""),
    })

    const failure = await inspectLocalDockerImages([IMAGE], undefined).catch(
      (cause: unknown) => cause,
    )

    expect(failure).toMatchObject({ code: "DOCKER_IMAGE_INSPECTION_FAILED" })
  })

  it("does not infer image absence from a completed nonzero daemon failure", async () => {
    dockerCli.runDockerCli.mockResolvedValue({
      kind: "completed",
      exitCode: 1,
      stdout: capturedStream(""),
      stderr: capturedStream("Cannot connect to the Docker daemon"),
    })

    const failure = await inspectLocalDockerImages([IMAGE], undefined).catch(
      (cause: unknown) => cause,
    )

    expect(failure).toMatchObject({ code: "DOCKER_IMAGE_INSPECTION_FAILED" })
  })
})
