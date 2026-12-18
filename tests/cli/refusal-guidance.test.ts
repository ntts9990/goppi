import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import { CliErrorV2Schema } from "../../src/application/command-presentation.js"
import { runCli } from "../../src/cli/run.js"
import { runTaskCli } from "../../src/cli/task.js"
import { runWorldCli } from "../../src/cli/world.js"
import { runWorldMakeWorkspaceCli } from "../../src/cli/world-make-workspace.js"
import { runWorldPredictCli } from "../../src/cli/world-predict.js"
import { runWorldSelectFilesCli } from "../../src/cli/world-select-files.js"

function output() {
  let stdout = ""
  let stderr = ""
  return {
    context: {
      cwd: "/synthetic-project",
      stdout: (text: string) => {
        stdout += text
      },
      stderr: (text: string) => {
        stderr += text
      },
    },
    read: () => ({ stdout, stderr }),
  }
}

describe("CLI refusal guidance", () => {
  it.each([
    [
      "world",
      (context: ReturnType<typeof output>["context"]) =>
        runWorldCli(["draft", "--bad=private"], context),
      "goppi world --help",
    ],
    [
      "predict",
      (context: ReturnType<typeof output>["context"]) =>
        runWorldPredictCli(["--bad=private"], context),
      "goppi world predict --help",
    ],
    [
      "select-files",
      (context: ReturnType<typeof output>["context"]) =>
        runWorldSelectFilesCli(["--bad=private"], context),
      "goppi world select-files --help",
    ],
    [
      "make-workspace",
      (context: ReturnType<typeof output>["context"]) =>
        runWorldMakeWorkspaceCli(["--bad=private"], context),
      "goppi world make-workspace --help",
    ],
  ])("%s usage JSON gives a command and no input echo", (_name, run, command) => {
    const result = output()
    expect(run(result.context)).toBe(3)
    const printed = result.read()
    expect(printed.stdout).toBe("")
    expect(printed.stderr).not.toContain("private")
    const error = JSON.parse(printed.stderr)
    expect(error.schema).toBe("goppi.cli_error.v2")
    expect(CliErrorV2Schema.safeParse(error).success).toBe(true)
    expect(error.error.remediation).toContain(command)
  })

  it("packages the exact strict v2 error schema", async () => {
    const document = JSON.parse(
      await readFile(
        new URL("../../resources/cli-error/cli_error.v2.schema.json", import.meta.url),
        "utf8",
      ),
    )
    expect(document).toEqual(z.toJSONSchema(CliErrorV2Schema))
    expect(document.additionalProperties).toBe(false)
    expect(document.properties.error.additionalProperties).toBe(false)
    expect(
      CliErrorV2Schema.safeParse({
        schema: "goppi.cli_error.v2",
        error: { code: "task_not_found", remediation: "Inspect the task.", private_input: "no" },
      }).success,
    ).toBe(false)
    expect(
      CliErrorV2Schema.safeParse({
        schema: "goppi.cli_error.v2",
        error: {
          code: "host_unsupported",
          remediation: "Check the local host prerequisites and pinned images before retrying.",
          host_capability: {
            state: "not_checked",
            duration_ms: null,
            cleanup: "not_needed",
            private_input: "no",
          },
        },
      }).success,
    ).toBe(false)
  })

  it("world and task human usage points to the same help path as JSON", async () => {
    const worldJson = output()
    const worldHuman = output()
    expect(runWorldPredictCli([], worldJson.context)).toBe(3)
    expect(runWorldPredictCli(["--human"], worldHuman.context)).toBe(3)
    expect(JSON.parse(worldJson.read().stderr).error.remediation).toContain(
      "goppi world predict --help",
    )
    expect(worldHuman.read().stderr).toContain("goppi world predict --help")

    const taskJson = output()
    const taskHuman = output()
    expect(await runTaskCli(["result"], taskJson.context)).toBe(3)
    expect(await runTaskCli(["result", "--human"], taskHuman.context)).toBe(3)
    expect(JSON.parse(taskJson.read().stderr).error.remediation).toContain("goppi task --help")
    expect(taskHuman.read().stderr).toContain("goppi task --help")
  })

  it.each(["doctor", "report"] as const)(
    "%s upper refusal keeps its exit state and gives the required syntax",
    async (command) => {
      const json = output()
      const human = output()
      const system = { env: {}, platform: process.platform, nodeVersion: process.versions.node }
      const bad = command === "doctor" ? ["unexpected"] : ["--bad=private"]
      const jsonExit = await runCli([command, ...bad], { ...json.context, ...system })
      const humanExit = await runCli([command, ...bad, "--human"], {
        ...human.context,
        ...system,
      })
      expect(jsonExit).toBeGreaterThan(0)
      expect(humanExit).toBe(jsonExit)
      expect(json.read().stdout).not.toContain("private")
      expect(human.read().stdout).not.toContain("private")
      const data = JSON.parse(json.read().stdout)
      expect((command === "doctor" ? data : data.data).remediation).toContain(`goppi ${command}`)
      expect(human.read().stdout).toContain(
        `Remediation: Check the required options: goppi ${command}`,
      )
    },
  )
})
