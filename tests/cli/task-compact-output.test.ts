import { EventEmitter } from "node:events"
import { readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { saveTaskOutputRecord } from "../../src/application/assembly/task-output-record.js"
import { runHoldingTerminalSignals } from "../../src/cli/signal-cancellation.js"
import { runTaskCli, type TaskCliContext } from "../../src/cli/task.js"
import { compactTaskOutput } from "../../src/cli/task-compact-output.js"
import {
  TaskWorldAttemptEvaluationReasonSchema,
  TaskWorldAttemptEvaluationRefusalSchema,
  TaskWorldExecutorRefusalReasonSchema,
  TaskWorldPatchIneligibilitySchema,
} from "../../src/contracts/task-world-attempt-evaluation.js"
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

/** The output of an error whose record is replaced by a fixed name, by line. */
function errorLines(output: string): string[] {
  return output
    .replace(/^Record: .+$/mu, "Record: <record>")
    .trimEnd()
    .split("\n")
}

describe("compact task output", () => {
  // The remedy line follows the locale, so no assertion here may depend on the developer's.
  beforeEach(() => {
    vi.stubEnv("LC_ALL", "en_US.UTF-8")
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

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
      const lines = human.output.stderr.trimEnd().split("\n")
      expect(lines).toHaveLength(4)
      expect(lines[3]).toMatch(/^Fix: Check --project/u)
      const path = pathFrom(human.output.stderr)
      const saved = JSON.parse(await readFile(path, "utf8"))
      expect(JSON.parse(saved.stderr)).toEqual(error)
      expect(`Fix: ${saved.remedy}`).toBe(lines[3])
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
      expect(saved.remedy).toBeNull()
    },
  )

  it.each(["authentication (status code 401)", undefined])(
    "shows the provider error that a run names: %s",
    async (error) => {
      const { output, context } = capture()
      const result = { state: "handed_to_owner", attempt: { outcome: "completed" } }
      const code = await compactTaskOutput("run", context, async (sink) => {
        sink.stdout(`${JSON.stringify(result)}\n`)
        if (error !== undefined) sink.providerError?.(error)
        return 3
      })
      expect(code).toBe(3)
      if (error === undefined) expect(output.stderr).not.toContain("provider_error")
      else expect(output.stderr).toContain(`; provider_error ${error}; next inspect_record`)
      expect(output.stderr.trimEnd().split("\n").at(-1)).toMatch(/^Fix: /u)
    },
  )

  it("changes only the remedy line of compact output under a Korean locale", async () => {
    const observe = async (locale: string) => {
      vi.stubEnv("LC_ALL", locale)
      try {
        const seen: unknown[] = []
        const remedies: string[] = []
        const note = async (code: number, output: Capture) => {
          const path = pathFrom(output.stdout + output.stderr)
          const saved = JSON.parse(await readFile(path, "utf8"))
          await rm(dirname(path), { recursive: true, force: true })
          const lines = output.stderr === "" ? [] : errorLines(output.stderr)
          remedies.push(...lines.slice(3))
          seen.push({
            code,
            stdout: output.stdout.replace(path, "<record>"),
            stderr: lines.slice(0, 3),
            counts: saved.counts,
            reason: saved.reason,
          })
        }
        for (const action of ["run", "evaluate", "check"] as const) {
          const { output, context } = capture()
          await note(await runTaskCli([action, "--project", tmpdir(), "--human"], context), output)
        }
        // Failures with counts of their own: a dispatched run, and evaluations with and without one.
        for (const [action, value, hint] of [
          ["run", { attempt: { outcome: "timeout" }, next_action: "x" }, "timeout"],
          ["evaluate", { refusals: ["attempt_not_eligible"], reason_code: "scope_violation" }],
          ["evaluate", { evaluation_attempt_id: "acc-1", reason_code: "docker_unavailable" }],
        ] as const) {
          const { output, context } = capture()
          const code = await compactTaskOutput(action, context, async (sink) => {
            sink.stdout(`${JSON.stringify(value)}\n`)
            if (hint !== undefined) sink.failureReason?.(hint)
            return 3
          })
          await note(code, output)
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
        return { seen, remedies }
      } finally {
        vi.unstubAllEnvs()
      }
    }
    const korean = await observe("ko_KR.UTF-8")
    const english = await observe("en_US.UTF-8")
    expect(korean.seen).toEqual(english.seen)
    expect(english.remedies).toHaveLength(6)
    expect(korean.remedies).toHaveLength(6)
    for (const line of english.remedies) expect(line).toMatch(/^Fix: [ -~]+\.$/u)
    for (const line of korean.remedies) expect(line).toMatch(/^고칠 방법: .*[가-힣].*\.$/u)
  })

  it.each([
    [{ LC_ALL: "ko_KR.UTF-8", LC_MESSAGES: "C", LANG: "en_US.UTF-8" }, "고칠 방법: "],
    [{ LC_ALL: "en_US.UTF-8", LC_MESSAGES: "ko_KR.UTF-8", LANG: "ko_KR.UTF-8" }, "Fix: "],
    [{ LC_ALL: "", LC_MESSAGES: "ko", LANG: "en_US.UTF-8" }, "고칠 방법: "],
    [{ LC_ALL: "", LC_MESSAGES: "", LANG: "ko_KR.UTF-8" }, "고칠 방법: "],
    [{ LC_ALL: "C", LC_MESSAGES: "", LANG: "ko_KR.UTF-8" }, "Fix: "],
    [{ LC_ALL: "", LC_MESSAGES: "", LANG: "" }, "Fix: "],
    [{ LC_ALL: "", LC_MESSAGES: "", LANG: "kok_IN" }, "Fix: "],
  ])("labels the remedy by the locale %j", async (locale, label) => {
    for (const [name, value] of Object.entries(locale)) vi.stubEnv(name, value)
    const { output, context } = capture()
    expect(await runTaskCli(["check", "--human"], context)).toBe(3)
    const lines = errorLines(output.stderr)
    expect(lines).toHaveLength(4)
    expect(lines[0]).toBe("ERROR: task_usage_invalid")
    expect(lines[3]?.startsWith(label)).toBe(true)
  })

  /** What one evaluation result prints as its reason and remedy, and what its record holds. */
  async function evaluationScreen(result: Record<string, unknown>) {
    const { output, context } = capture()
    let saved = ""
    const code = await compactTaskOutput(
      "evaluate",
      context,
      async (sink) => {
        sink.stdout(`${JSON.stringify({ evaluation_attempt_id: "acc-1", ...result })}\n`)
        return 3
      },
      async (content) => {
        saved = content()
        return "record.json"
      },
    )
    expect(code).toBe(3)
    const lines = output.stderr.trimEnd().split("\n")
    expect(lines).toHaveLength(4)
    const { reason, remedy } = JSON.parse(saved)
    expect(lines[0]).toBe(`ERROR: ${reason}`)
    expect(lines[3]).toBe(`Fix: ${remedy}`)
    return { reason, remedy, counts: lines[1] }
  }

  it("names the refusal of this evaluation, not the stored reason of an earlier one", async () => {
    const screen = await evaluationScreen({
      reason_code: "docker_unavailable",
      refusals: ["evaluation_root_invalid"],
    })
    expect(screen.reason).toBe("evaluation_root_invalid")
    expect(screen.remedy).toContain("mkdir -m 700")
    expect(screen.counts).toBe("Cases: 1; passed: 0; failed: 0; unknown: 1")
  })

  it("keeps the stored reason that says more than a wide refusal", async () => {
    const screen = await evaluationScreen({
      reason_code: "scope_violation",
      refusals: ["attempt_not_eligible"],
    })
    expect(screen.reason).toBe("scope_violation")
    expect(screen.remedy).toContain("allowed_new_paths")
  })

  it.each(TaskWorldExecutorRefusalReasonSchema.options.map((code) => code.toUpperCase()))(
    "names %s, which stopped this call, not a test whose start an earlier call did not see",
    async (executor_code) => {
      const code = executor_code.toLowerCase()
      const screen = await evaluationScreen({
        reason_code: "evaluation_infrastructure_unobserved",
        executor_code,
        refusals: [],
      })
      expect(screen.reason).toBe(code)
      // The same sentence as in a first call, whose stored reason is the executor's own code.
      const first = await evaluationScreen({ reason_code: code, executor_code, refusals: [] })
      expect(screen).toEqual(first)
      // The judge can be stopped after its exercise ended; no reason is stored then.
      expect(await evaluationScreen({ reason_code: null, executor_code, refusals: [] })).toEqual(
        first,
      )
      if (executor_code === "IMAGE_UNAVAILABLE") expect(screen.remedy).toContain("docker pull")
    },
  )

  it.each([
    "WORKSPACE_SOURCE_INVALID",
    "CONTROLS_SOURCE_INVALID",
    "TEST_SOURCE_INVALID",
    "MOUNT_POLICY_MISMATCH",
  ])("tells the limit of test runs with %s, which can use one up", async (executor_code) => {
    const { remedy } = await evaluationScreen({
      reason_code: "evaluation_infrastructure_unobserved",
      executor_code,
      refusals: [],
    })
    expect(remedy).toContain("at most three test runs")
  })

  it("names the refusal when Docker also stopped the test, and damaged evidence before both", async () => {
    const both = {
      refusals: ["evaluation_record_unavailable"],
      executor_code: "DOCKER_UNAVAILABLE",
    }
    const record = await evaluationScreen({ ...both, reason_code: "docker_unavailable" })
    expect(record.reason).toBe("evaluation_record_unavailable")
    const damaged = await evaluationScreen({ ...both, reason_code: "evaluation_evidence_invalid" })
    expect(damaged.reason).toBe("evaluation_evidence_invalid")
    expect(damaged.remedy).toContain("Keep the --project directory unchanged")
  })

  it("names a test whose start was not seen when nothing else stopped this call", async () => {
    const screen = await evaluationScreen({
      reason_code: "evaluation_infrastructure_unobserved",
      executor_code: null,
      refusals: [],
    })
    expect(screen.reason).toBe("evaluation_infrastructure_unobserved")
  })

  it("speaks about one reason for every refusal and stored reason", async () => {
    // Every other pair names the refusal: it stopped this command.
    const storedSaysMore = new Set([
      ...TaskWorldPatchIneligibilitySchema.options.map((code) => `attempt_not_eligible ${code}`),
      "evaluation_record_unavailable evaluation_evidence_invalid",
    ])
    const remedyOf = new Map<string, string>()
    for (const code of TaskWorldAttemptEvaluationReasonSchema.options)
      remedyOf.set(code, (await evaluationScreen({ reason_code: code, refusals: [] })).remedy)
    for (const code of TaskWorldAttemptEvaluationRefusalSchema.options)
      remedyOf.set(code, (await evaluationScreen({ reason_code: null, refusals: [code] })).remedy)
    for (const refusal of TaskWorldAttemptEvaluationRefusalSchema.options)
      for (const stored of TaskWorldAttemptEvaluationReasonSchema.options) {
        const pair = `${refusal} ${stored}`
        const { reason, remedy } = await evaluationScreen({
          reason_code: stored,
          refusals: [refusal],
        })
        expect(reason, pair).toBe(storedSaysMore.has(pair) ? stored : refusal)
        expect(remedy, pair).toBe(remedyOf.get(reason))
      }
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
        expect(errorLines(output.stderr)[3]).toContain("--json-envelope")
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
    expect(output.stderr).not.toContain("inspect_record")
    const lines = errorLines(output.stderr)
    expect(lines).toHaveLength(4)
    expect(lines[1]).not.toContain("Set the credential.")
    expect(lines[3]).toMatch(/^Fix: Put the provider key in the environment variable/u)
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
    expect(errorLines(completed.output.stderr)).toHaveLength(4)
    expect(errorLines(completed.output.stderr)[3]).toContain("TMPDIR")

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
    expect(errorLines(interrupted.output.stderr)[3]).toBe(
      "Fix: Run the same goppi task evaluate command again. No test started.",
    )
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

  it("names the spent budget of an attempt that then timed out", async () => {
    const { output, context } = capture()
    await compactTaskOutput("run", context, async (sink) => {
      sink.stdout(
        `${JSON.stringify({
          state: "handed_to_owner",
          attempt: { outcome: "timeout" },
          model_completion: { state: "incomplete", reason: "request_limit_reached" },
          next_action: "inspect_attempt_result",
        })}\n`,
      )
      sink.failureReason?.("timeout")
      return 3
    })
    const lines = errorLines(output.stderr)
    expect(lines[0]).toBe("ERROR: timeout")
    expect(lines[3]).toContain("max_gateway_requests")
  })

  // The gateway's reasons come from its own tests (task-world-pi-live-gateway.test.ts).
  it.each([
    [
      "tunnel_refused",
      /^Fix: Check endpoint in the policy file and your network: no request reached/u,
    ],
    ["tls_failed", /^Fix: Check endpoint .* certificate: no request reached/u],
    ["relay_connect_failed", /^Fix: Check that Docker runs .* before it left Docker/u],
    ["closed_before_headers", /^Fix: A request was sent, .* usage page/u],
    ["timeout", /^Fix: Check the provider's status and usage page.* workload_timeout_ms/u],
    ["send_failed", /^Fix: A request was sent, .* usage page/u],
  ])("says what stopped a contact that ended with %s", async (reason, remedy) => {
    const { output, context } = capture()
    await compactTaskOutput("run", context, async (sink) => {
      sink.stdout(
        `${JSON.stringify({
          state: "handed_to_owner",
          attempt: { outcome: "completed" },
          provider_contact: { state: "contact_unknown_after_forward", request: 1, reason },
          model_completion: { state: "not_reached" },
          next_action: "inspect_attempt_result",
        })}\n`,
      )
      sink.failureReason?.("contact_unknown_after_forward")
      return 3
    })
    const lines = errorLines(output.stderr)
    expect(lines[0]).toBe("ERROR: contact_unknown_after_forward")
    expect(lines[3]).toMatch(remedy)
  })

  it("sends nobody to a record that could not be saved", async () => {
    const show = async (error: object, save?: () => Promise<string>) => {
      const { output, context } = capture()
      await compactTaskOutput(
        "run",
        context,
        async (sink) => {
          sink.stderr(
            `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { remediation: "Correct it.", ...error } })}\n`,
          )
          return 3
        },
        save,
      )
      return output.stderr.trimEnd().split("\n")
    }
    for (const error of [
      {
        code: "authorization_state_unknown",
        cause: "host_state_unsafe",
        location: ".local/state/goppi/authorizations",
      },
      { code: "authorization_state_unknown", cause: "host_state_unsafe", location: ".local" },
      { code: "pi_image_mismatch", reported_repo_digests: [`pi@sha256:${"a".repeat(64)}`] },
      { code: "gateway_image_mismatch", reported_repo_digests: [`node@sha256:${"a".repeat(64)}`] },
    ]) {
      expect((await show(error))[3]).toMatch(/in the record/u)
      const lines = await show(error, async () => {
        throw new Error("disk full")
      })
      expect(lines[2]).toBe("Record: unavailable (output_record_failed)")
      expect(lines[3]).toMatch(/^Fix: Free some disk space or set TMPDIR .* same command again/u)
    }
  })

  it("does not replace an existing record", async () => {
    const path = await saveTaskOutputRecord("replacement\n")
    await rm(path)
    await writeFile(path, "prior evidence\n", { mode: 0o600 })
    const replacement = await saveTaskOutputRecord("replacement\n")
    expect(replacement).not.toBe(path)
    expect(await readFile(replacement, "utf8")).toBe("replacement\n")
    expect(await readFile(path, "utf8")).toBe("prior evidence\n")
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
    expect(output.stderr.trimEnd().split("\n").at(-1)).toBe(`Fix: ${saved.remedy}`)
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
