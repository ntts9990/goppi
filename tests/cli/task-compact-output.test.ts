import { EventEmitter } from "node:events"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { beforeEach, describe, expect, it, vi } from "vitest"
import { runHoldingTerminalSignals } from "../../src/cli/signal-cancellation.js"
import { runTaskCli, type TaskCliContext } from "../../src/cli/task.js"
import { compactTaskOutput, saveTaskOutputRecord } from "../../src/cli/task-compact-output.js"
import { TaskWorldAcceptanceRunSchema } from "../../src/contracts/task-world-task.js"
import { ownTemporaryRoot } from "../support/temporary-directory.js"

beforeEach(ownTemporaryRoot)

type Capture = { stdout: string; stderr: string }

function capture(): { output: Capture; context: TaskCliContext } {
  const output = { stdout: "", stderr: "" }
  return {
    output,
    context: {
      cwd: tmpdir(),
      stdout: (text) => {
        output.stdout += text
      },
      stderr: (text) => {
        output.stderr += text
      },
    },
  }
}

function pathFrom(output: string): string {
  const match = output.match(/^Record: (.+)$/mu)
  expect(match).not.toBeNull()
  return match?.[1] ?? ""
}

describe("compact task output", () => {
  it.each(["run", "evaluate", "check"] as const)(
    "starts %s failures with the same reason as JSON v2",
    async (action) => {
      const human = capture()
      const json = capture()
      const argv = [action, "--project", tmpdir()]
      expect(await runTaskCli([...argv, "--human"], human.context)).toBe(3)
      expect(await runTaskCli(argv, json.context)).toBe(3)
      const error = JSON.parse(json.output.stderr)
      expect(error.schema).toBe("goppi.cli_error.v2")
      expect(error.error.remediation).toEqual(expect.any(String))
      expect(human.output.stderr.split("\n")[0]).toBe(`ERROR: ${error.error.code}`)
      expect(human.output.stderr.trimEnd().split("\n")).toHaveLength(3)
      const path = pathFrom(human.output.stderr)
      const saved = JSON.parse(await readFile(path, "utf8"))
      expect(JSON.parse(saved.stderr)).toEqual(error)
      expect(saved.counts).toEqual({ cases: 0, passed: 0, failed: 0, unknown: 0 })
      expect((await stat(path)).mode & 0o777).toBe(0o600)
      expect((await stat(dirname(path))).mode & 0o777).toBe(0o700)
    },
  )

  it.each([
    ["run", { state: "handed_to_owner", attempt: { outcome: "completed" } }, 0, 1],
    [
      "evaluate",
      { acceptance_run: "observed_accept_local_unverified", evaluation_attempt_id: "acc-1" },
      0,
      1,
    ],
    [
      "check",
      { readiness: "blocked", workspace_integrity: "matches_record", acceptance_test_count: 2 },
      3,
      2,
    ],
  ] as const)(
    "summarizes %s and saves its complete result",
    async (action, result, exitCode, cases) => {
      const { output, context } = capture()
      const complete = `${JSON.stringify(result)}\n`
      expect(
        await compactTaskOutput(action, context, async (sink) => {
          sink.stdout(complete)
          return exitCode
        }),
      ).toBe(exitCode)
      expect(output.stderr).toBe("")
      expect(output.stdout.trimEnd().split("\n")).toHaveLength(3)
      expect(output.stdout).toContain(`Cases: ${cases};`)
      const saved = JSON.parse(await readFile(pathFrom(output.stdout), "utf8"))
      expect(saved.stdout).toBe(complete)
      expect(saved.counts.cases).toBe(cases)
    },
  )

  it("keeps the reasons and verdicts of compact output unchanged under a Korean locale", async () => {
    const observe = async (locale: string) => {
      vi.stubEnv("LC_ALL", locale)
      try {
        const seen: unknown[] = []
        const note = async (code: number, output: Capture) => {
          const path = pathFrom(output.stdout + output.stderr)
          const saved = JSON.parse(await readFile(path, "utf8"))
          await rm(dirname(path), { recursive: true, force: true })
          seen.push({
            code,
            stdout: output.stdout.replace(path, "<record>"),
            stderr: output.stderr.replace(path, "<record>"),
            counts: saved.counts,
            reason: saved.reason,
          })
        }
        for (const action of ["run", "evaluate", "check"] as const) {
          const { output, context } = capture()
          await note(await runTaskCli([action, "--project", tmpdir(), "--human"], context), output)
        }
        for (const acceptance_run of TaskWorldAcceptanceRunSchema.options) {
          const { output, context } = capture()
          const code = await compactTaskOutput("evaluate", context, async (sink) => {
            sink.stdout(`${JSON.stringify({ acceptance_run, evaluation_attempt_id: "acc-1" })}\n`)
            return 0
          })
          expect(output.stdout).toContain(`EVALUATE: verdict ${acceptance_run};`)
          if (acceptance_run === "observed_reject")
            expect(output.stdout).toContain("Cases: 1; passed: 0; failed: 1; unknown: 0")
          await note(code, output)
        }
        return seen
      } finally {
        vi.unstubAllEnvs()
      }
    }
    expect(await observe("ko_KR.UTF-8")).toEqual(await observe("en_US.UTF-8"))
  })

  it.each(["run", "evaluate", "check"] as const)(
    "uses JSON v2 for invalid %s output options",
    async (action) => {
      for (const options of [
        ["--human", "--human"],
        ["--human", "--json-envelope"],
        ["--human", "--help"],
      ]) {
        const { output, context } = capture()
        expect(await runTaskCli([action, "--project", tmpdir(), ...options], context)).toBe(3)
        expect(output.stderr.split("\n")[0]).toBe("ERROR: task_usage_invalid")
        const saved = JSON.parse(await readFile(pathFrom(output.stderr), "utf8"))
        expect(JSON.parse(saved.stderr)).toMatchObject({
          schema: "goppi.cli_error.v2",
          error: { code: "task_usage_invalid", remediation: expect.any(String) },
        })
      }
      const short = capture()
      expect(await runTaskCli([action, "--human", "--help"], short.context)).toBe(3)
      expect(short.output.stderr.split("\n")[0]).toBe("ERROR: task_usage_invalid")
      const help = capture()
      expect(await runTaskCli([action, "--help"], help.context)).toBe(0)
      expect(help.output.stdout).toContain(`goppi task ${action}`)
    },
  )

  it("keeps the original JSON error and exit code when recording fails", async () => {
    const { output, context } = capture()
    const error = {
      schema: "goppi.cli_error.v2",
      error: { code: "credential_missing", remediation: "Set the credential." },
    }
    expect(
      await compactTaskOutput(
        "run",
        context,
        async (sink) => {
          sink.stderr(`${JSON.stringify(error)}\n`)
          return 3
        },
        async () => {
          throw new Error("disk full")
        },
      ),
    ).toBe(3)
    expect(output.stderr.split("\n")[0]).toBe("ERROR: credential_missing")
    expect(output.stderr).toContain("command_exit 3")
    expect(output.stderr).toContain("Record: unavailable (output_record_failed)")
    expect(output.stderr).toContain("fix Set the credential.")
    expect(output.stderr).not.toContain("inspect_record")
  })

  it("reports a missing record without changing a completed run or signal exit", async () => {
    const completed = capture()
    expect(
      await compactTaskOutput(
        "run",
        completed.context,
        async (sink) => {
          sink.stdout(
            `${JSON.stringify({ state: "handed_to_owner", attempt: { outcome: "completed" } })}\n`,
          )
          return 0
        },
        async () => {
          throw new Error("disk full")
        },
      ),
    ).toBe(0)
    expect(completed.output.stderr).toContain("ERROR: output_record_failed")
    expect(completed.output.stderr).toContain("command_exit 0; result attempt completed")

    const interrupted = capture()
    expect(
      await compactTaskOutput(
        "evaluate",
        interrupted.context,
        async (sink) => {
          sink.stderr("Interrupted before the evaluation started; nothing was sealed or run.\n")
          sink.failureReason?.("interrupted_before_evaluation")
          return 143
        },
        async () => {
          throw new Error("disk full")
        },
      ),
    ).toBe(143)
    expect(interrupted.output.stderr.split("\n")[0]).toBe("ERROR: interrupted_before_evaluation")
    expect(interrupted.output.stderr).toContain("command_exit 143")
  })

  it("uses the application reason for an incomplete model turn", async () => {
    const { output, context } = capture()
    expect(
      await compactTaskOutput("run", context, async (sink) => {
        sink.stdout(
          `${JSON.stringify({ state: "handed_to_owner", attempt: { outcome: "completed" } })}\n`,
        )
        sink.failureReason?.("sse_malformed")
        return 3
      }),
    ).toBe(3)
    expect(output.stderr.split("\n")[0]).toBe("ERROR: sse_malformed")
    expect(output.stderr).not.toContain("ERROR: completed")
  })

  it("does not replace an existing record", async () => {
    const directory = await mkdtemp(join(tmpdir(), "goppi-task-output-test-"))
    try {
      const path = join(directory, "record.json")
      await writeFile(path, "prior evidence\n", { mode: 0o600 })
      await expect(saveTaskOutputRecord("replacement\n", directory)).rejects.toMatchObject({
        code: "EEXIST",
      })
      expect(await readFile(path, "utf8")).toBe("prior evidence\n")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("rewrites an unpublished record when the final state changes during storage", async () => {
    let reads = 0
    const path = await saveTaskOutputRecord(() => (++reads === 1 ? "before\n" : "after\n"))
    expect(await readFile(path, "utf8")).toBe("after\n")
    expect(reads).toBeGreaterThanOrEqual(2)
  })

  it.each([
    ["run", "SIGINT", 130],
    ["run", "SIGTERM", 143],
    ["evaluate", "SIGINT", 130],
    ["evaluate", "SIGTERM", 143],
  ] as const)(
    "shows %s %s during execution and retains its record",
    async (action, signal, expectedCode) => {
      const source = new EventEmitter()
      const { output, context } = capture()
      const listeners: number[] = []
      let release: () => void = () => undefined
      let entered: () => void = () => undefined
      const ready = new Promise<void>((resolve) => {
        entered = resolve
      })
      const pending = new Promise<void>((resolve) => {
        release = resolve
      })
      const result = compactTaskOutput(
        action,
        { ...context, signalSource: source },
        async (sink) =>
          runHoldingTerminalSignals(
            action,
            sink.signalNotice ?? sink.stderr,
            async () => {
              entered()
              await pending
              sink.stdout(
                `${JSON.stringify({ state: "handed_to_owner", attempt: { outcome: "completed" } })}\n`,
              )
              return 0
            },
            source,
          ),
        async (content) => {
          listeners.push(source.listenerCount("SIGINT"), source.listenerCount("SIGTERM"))
          source.emit(signal)
          source.emit(signal)
          return saveTaskOutputRecord(content)
        },
      )
      await ready
      source.emit(signal)
      expect(output.stderr).toMatch(/^Stopping the /u)
      expect(output.stderr).not.toContain("ERROR:")
      source.emit(signal)
      expect(output.stderr.match(/Stopping the /gu)).toHaveLength(1)
      release()
      expect(await result).toBe(expectedCode)
      expect(listeners).toEqual([1, 1])
      expect(output.stderr).toContain(`\nERROR: interrupted_${signal.toLowerCase()}\n`)
      expect(output.stderr).not.toContain("output_record_failed")
      const path = pathFrom(output.stderr)
      const saved = JSON.parse(await readFile(path, "utf8"))
      expect(saved.exit_code).toBe(expectedCode)
      expect(saved.reason).toBe(`interrupted_${signal.toLowerCase()}`)
      expect(source.listenerCount("SIGINT")).toBe(0)
      expect(source.listenerCount("SIGTERM")).toBe(0)
    },
  )

  it.each([
    ["run", "SIGINT", 130],
    ["run", "SIGTERM", 143],
    ["evaluate", "SIGINT", 130],
    ["evaluate", "SIGTERM", 143],
  ] as const)("handles the first %s %s while saving", async (action, signal, expectedCode) => {
    const source = new EventEmitter()
    const { output, context } = capture()
    const listeners: number[] = []
    const result = await compactTaskOutput(
      action,
      { ...context, signalSource: source },
      async (sink) => {
        sink.stdout(
          `${JSON.stringify({ state: "handed_to_owner", attempt: { outcome: "completed" } })}\n`,
        )
        return 0
      },
      async (content) => {
        listeners.push(source.listenerCount("SIGINT"), source.listenerCount("SIGTERM"))
        source.emit(signal)
        listeners.push(source.listenerCount("SIGINT"), source.listenerCount("SIGTERM"))
        return saveTaskOutputRecord(content)
      },
    )
    expect(listeners).toEqual([1, 1, 1, 1])
    expect(result).toBe(expectedCode)
    expect(output.stderr).toContain("Saving the task record was interrupted")
    expect(output.stderr.match(/Saving the task record was interrupted/gu)).toHaveLength(1)
    expect(output.stderr).toContain(`ERROR: interrupted_${signal.toLowerCase()}\n`)
    expect(output.stderr).not.toContain("output_record_failed")
    const path = pathFrom(output.stderr)
    const saved = JSON.parse(await readFile(path, "utf8"))
    expect(saved.exit_code).toBe(expectedCode)
    expect(saved.execution_exit_code).toBe(0)
    expect(saved.reason).toBe(`interrupted_${signal.toLowerCase()}`)
    expect(saved.stderr).toContain("Saving the task record was interrupted")
    expect(source.listenerCount(signal)).toBe(0)
  })

  it.each([
    ["run", "SIGINT"],
    ["run", "SIGTERM"],
    ["evaluate", "SIGINT"],
    ["evaluate", "SIGTERM"],
  ] as const)(
    "fixes the %s output state before a first %s during final write",
    async (action, signal) => {
      const source = new EventEmitter()
      const { output, context } = capture()
      const listeners: number[] = []
      const write = (text: string) => {
        output.stdout += text
        listeners.push(source.listenerCount("SIGINT"), source.listenerCount("SIGTERM"))
        source.emit(signal)
      }
      expect(
        await compactTaskOutput(
          action,
          { ...context, signalSource: source, stdout: write },
          async (sink) => {
            sink.stdout(
              `${JSON.stringify({ state: "handed_to_owner", attempt: { outcome: "completed" } })}\n`,
            )
            return 0
          },
        ),
      ).toBe(0)
      expect(listeners).toEqual([1, 1])
      expect(output.stderr).toBe("")
      expect(output.stdout).not.toContain("output_record_failed")
      const saved = JSON.parse(await readFile(pathFrom(output.stdout), "utf8"))
      expect(saved.exit_code).toBe(0)
      expect(saved.reason).toBeNull()
      expect(source.listenerCount("SIGINT")).toBe(0)
      expect(source.listenerCount("SIGTERM")).toBe(0)
    },
  )
})
