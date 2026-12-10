import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import { parseTryArguments } from "../../src/cli/try-options.js"

describe("native command selectors", () => {
  it("defaults try to native when no backend is supplied", () => {
    // Given / When
    const options = parseTryArguments([])
    // Then
    expect(options.backend).toBe("native")
    expect(parseTryArguments(["--backend", "docker"]).backend).toBe("docker")
  })
  it("rejects mixed backend selectors before mutation", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-native-mixed-"))
    let output = ""
    const service = createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: createLocalCommandPort({}),
    })
    try {
      // When
      const exit = await runCli(
        ["cycle", "--plan", "native", "--docker-plan", "docker", "--run", "test", "--json"],
        {
          cwd: root,
          env: {},
          platform: process.platform,
          nodeVersion: process.versions.node,
          stdout: (text) => {
            output += text
          },
          stderr: () => {},
        },
        service,
      )
      // Then
      expect(exit).toBe(3)
      expect(JSON.parse(output).data.failure_code).toBe("LOCAL_PLAN_SELECTOR_CONFLICT")
      expect(await readdir(root)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("refuses pause scopes on the Docker selector before project access", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-docker-pause-"))
    let output = ""
    const service = createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: createLocalCommandPort({}),
    })
    try {
      const exit = await runCli(
        [
          "cycle",
          "--docker-plan",
          "docker",
          "--run",
          "test",
          "--pause-after",
          "same_batch",
          "--json",
        ],
        {
          cwd: root,
          env: {},
          platform: process.platform,
          nodeVersion: process.versions.node,
          stdout: (text) => {
            output += text
          },
          stderr: () => {},
        },
        service,
      )
      expect(exit).toBe(3)
      expect(JSON.parse(output).data.failure_code).toBe("LOCAL_COMMAND_INPUT_INVALID")
      expect(await readdir(root)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
