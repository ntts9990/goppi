import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { CliErrorV2Schema } from "../../src/application/command-presentation.js"
import { runCli } from "../../src/cli/run.js"
import { runTaskCli } from "../../src/cli/task.js"
import { runTaskTestCli } from "../../src/cli/task-test.js"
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
  it("prints Korean error guidance on the task test user path without changing the code", async () => {
    vi.stubEnv("LC_ALL", "ko_KR.UTF-8")
    try {
      const machine = output()
      const human = output()
      expect(await runTaskTestCli(["create", "--bad=한글"], machine.context)).toBe(3)
      expect(await runTaskTestCli(["create", "--bad=한글", "--human"], human.context)).toBe(3)
      const error = CliErrorV2Schema.parse(JSON.parse(machine.read().stderr))
      expect(error.error.code).toBe("task_test_usage_invalid")
      expect(error.error.message).toBe("시험 명령의 입력이 올바르지 않습니다.")
      expect(error.error.remediation).toContain("goppi task test --help")
      expect(human.read().stderr.split("\n")[0]).toBe(`ERROR: ${error.error.code}`)
      expect(human.read().stderr).toContain(error.error.message)
      expect(human.read().stderr).toContain(`고칠 방법: ${error.error.remediation}`)
      expect(machine.read().stderr).not.toContain("--bad=한글")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("uses Korean guidance for a task test read failure", async () => {
    vi.stubEnv("LC_ALL", "ko_KR.UTF-8")
    try {
      const args = [
        "list",
        "--project",
        "/synthetic-missing-project",
        "--task",
        `task-${"a".repeat(32)}`,
      ]
      const machine = output()
      const human = output()
      expect(await runTaskTestCli(args, machine.context)).toBe(3)
      expect(await runTaskTestCli([...args, "--human"], human.context)).toBe(3)
      const error = CliErrorV2Schema.parse(JSON.parse(machine.read().stderr))
      expect(human.read().stderr.split("\n")[0]).toBe(`ERROR: ${error.error.code}`)
      expect(human.read().stderr).toContain(error.error.message)
      expect(human.read().stderr).toContain(`고칠 방법: ${error.error.remediation}`)
      expect(human.read().stderr).not.toContain("Could not")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("names the private input fault and correction in Korean without changing JSON v2 codes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-ko-test-input-"))
    vi.stubEnv("LC_ALL", "ko_KR.UTF-8")
    try {
      const invalidJson = join(root, "invalid.json")
      const invalidSchema = join(root, "schema.json")
      const openFile = join(root, "open.json")
      await writeFile(invalidJson, "{", { mode: 0o600 })
      await writeFile(invalidSchema, "{}", { mode: 0o600 })
      await writeFile(openFile, "{}", { mode: 0o600 })
      await chmod(openFile, 0o644)
      for (const [file, code, message, fix, mode] of [
        ["relative.json", "test_read_failed", "절대 경로", "--file", undefined],
        [`${root}/./schema.json`, "test_read_failed", "절대 경로 표기", "/./", undefined],
        [
          `${root}/../${basename(root)}/schema.json`,
          "test_read_failed",
          "절대 경로 표기",
          "/../",
          undefined,
        ],
        [`${root}//schema.json`, "test_read_failed", "절대 경로 표기", "연속된 /", undefined],
        [
          join(root, "missing.json"),
          "test_read_failed",
          "찾을 수 없습니다",
          "파일이 있는지",
          undefined,
        ],
        [openFile, "test_read_failed", "하나 이상의 권한", "chmod 600", 0o644],
        [openFile, "test_read_failed", "하나 이상의 권한", "chmod 600", 0o602],
        [openFile, "test_read_failed", "하나 이상의 권한", "chmod 600", 0o610],
        [invalidJson, "test_read_failed", "JSON 문법", "문법을 고친", undefined],
        [invalidSchema, "test_input_invalid", "형식이 올바르지", "필수 항목", undefined],
      ] as const) {
        if (mode !== undefined) await chmod(openFile, mode)
        const args = [
          "review",
          "--project",
          root,
          "--task",
          `task-${"a".repeat(32)}`,
          "--test",
          `test-${"b".repeat(32)}`,
          "--file",
          file,
        ]
        const machine = output()
        const human = output()
        expect(await runTaskTestCli(args, machine.context)).toBe(3)
        expect(await runTaskTestCli([...args, "--human"], human.context)).toBe(3)
        const error = CliErrorV2Schema.parse(JSON.parse(machine.read().stderr))
        expect(error.schema).toBe("goppi.cli_error.v2")
        expect(error.error.code).toBe(code)
        expect(error.error.message).toContain(message)
        expect(error.error.remediation).toContain(fix)
        expect(human.read().stderr.split("\n")[0]).toBe(`ERROR: ${error.error.code}`)
        expect(human.read().stderr).toContain(error.error.message)
        expect(human.read().stderr).toContain(`고칠 방법: ${error.error.remediation}`)
        expect(machine.read().stderr).not.toContain(file)
      }
    } finally {
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    }
  })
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
