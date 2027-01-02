import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import { PassThrough } from "node:stream"

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { type AgentResult, agentResultText } from "../../src/application/agent-result.js"
import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import { recoverTaskWorldPiAttempt } from "../../src/application/task-world/execution-run.js"
import {
  describeTaskWorldAttemptEvaluationResult,
  describeTaskWorldTaskResult,
  readTaskWorldTaskPrivateResult,
  readTaskWorldTaskResult,
} from "../../src/application/task-world/task-result.js"
import {
  describeTaskWorldTaskLookupFailure,
  hasTaskWorldTask,
} from "../../src/application/task-world/task-service.js"
import {
  type TaskSignalSource,
  taskCommandHoldsTerminalSignals,
} from "../../src/cli/signal-cancellation.js"
import { runTaskCli } from "../../src/cli/task.js"
import {
  type TaskWorldAttemptEvaluationResult,
  verifyTaskWorldAttemptEvaluationResult,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { TaskWorldTaskIdSchema } from "../../src/contracts/task-world-task.js"
import { sealTaskWorldTaskPrivateResult } from "../../src/contracts/task-world-task-private-result.js"
import type { TaskWorldTaskResult } from "../../src/contracts/task-world-task-result.js"
import { sealTaskWorldTaskResult } from "../../src/contracts/task-world-task-result.js"
import { fitsMcpFrame, MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { createGoppiMcpServer } from "../../src/mcp/tools.js"
import { printableJsonString } from "../../src/project/display-text.js"
import type { TaskWorldHostAuthorizationStore } from "../../src/runtime/task-world-host-authorization-store.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { ownTemporaryRoot } from "../support/temporary-directory.js"
import {
  SYNTHETIC_ACCEPTANCE,
  SYNTHETIC_PI_ATTEMPT,
  SYNTHETIC_TASK,
  syntheticTaskResult,
} from "./task-result-fixture.js"

// The hosts are checked against fixed application results: each prints what it is handed and
// the shared status reading, and recomputes nothing (S10).
vi.mock("../../src/application/task-world/task-result.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/application/task-world/task-result.js")>()),
  readTaskWorldTaskPrivateResult: vi.fn(),
  readTaskWorldTaskResult: vi.fn(),
}))
vi.mock("../../src/application/task-world/attempt-evaluation.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/application/task-world/attempt-evaluation.js")
  >()),
  evaluateTaskWorldPiAttempt: vi.fn(),
}))
vi.mock("../../src/application/task-world/task-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/application/task-world/task-service.js")>()),
  hasTaskWorldTask: vi.fn(),
}))
vi.mock("../../src/application/task-world/execution-run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/application/task-world/execution-run.js")>()),
  recoverTaskWorldPiAttempt: vi.fn(),
}))

const read = vi.mocked(readTaskWorldTaskResult)
const readPrivate = vi.mocked(readTaskWorldTaskPrivateResult)
const evaluate = vi.mocked(evaluateTaskWorldPiAttempt)
const exists = vi.mocked(hasTaskWorldTask)
const recover = vi.mocked(recoverTaskWorldPiAttempt)
// Control and format characters a terminal acts on, and line and paragraph separators.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
let project = ""

beforeAll(async () => {
  project = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-task-result-surfaces-"))
})
afterAll(async () => {
  await rm(project, { recursive: true, force: true })
})
beforeEach(ownTemporaryRoot)
beforeEach(() => {
  read.mockReset()
  readPrivate.mockReset()
  evaluate.mockReset()
  exists.mockReset()
  recover.mockReset()
  exists.mockResolvedValue(true)
})

async function cli(argv: readonly string[], signalSource?: TaskSignalSource) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runTaskCli(argv, {
    cwd: "/",
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    ...(signalSource === undefined ? {} : { signalSource }),
  })
  return { code, stdout: stdout.join(""), stderr: stderr.join("") }
}

/** A signal source that delivers `signal` as soon as a command starts holding the signals. */
function signalAtHold(
  signal: "SIGINT" | "SIGTERM",
): TaskSignalSource & { listeners: () => number } {
  const events = new EventEmitter()
  const source = {
    on: (name: "SIGINT" | "SIGTERM", listener: () => void) => {
      events.on(name, listener)
      if (name === signal) listener()
      return source
    },
    off: (name: "SIGINT" | "SIGTERM", listener: () => void) => events.off(name, listener),
    listeners: () => events.listenerCount("SIGINT") + events.listenerCount("SIGTERM"),
  }
  return source
}

/** A verified evaluation result for the synthetic task: a sealed patch whose test rejected it. */
function evaluation(fields: Partial<TaskWorldAttemptEvaluationResult>) {
  return verifyTaskWorldAttemptEvaluationResult({
    schema: "goppi.task_world_attempt_evaluation_result.v1",
    task_id: SYNTHETIC_TASK,
    attempt_id: SYNTHETIC_PI_ATTEMPT,
    evaluation_attempt_id: SYNTHETIC_ACCEPTANCE,
    execution_gate: "attempt_recorded",
    patch_receipt: "sealed",
    acceptance_run: "observed_reject",
    reason_code: "verifier_reject",
    refusals: [],
    executor_code: null,
    acceptance_authority: "local_controls_unverified",
    merge_authority: "none",
    verdict_integrity: "candidate_code_shares_test_process",
    next_action: "inspect_attempt_result",
    ...fields,
  })
}

/** The CLI's JSON error for a task whose records cannot be read. */
const UNREADABLE = `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_read_failed", task_id: SYNTHETIC_TASK, next_action: "preserve_evidence", remediation: "Preserve the project directory for diagnosis. Do not replace stored records." } })}\n`

async function compactRecord(output: { stdout: string; stderr: string }) {
  const path = `${output.stdout}${output.stderr}`.match(/^Record: (.+)$/mu)?.[1] ?? ""
  return JSON.parse(await readFile(path, "utf8"))
}

/** Runs `check` with the task named under a link to the project directory, then removes the link. */
async function throughProjectLink(check: (task: readonly string[]) => Promise<void>) {
  const link = `${project}-link`
  await symlink(project, link)
  try {
    await check(["--project", link, "--task", SYNTHETIC_TASK])
  } finally {
    await rm(link)
  }
}

/** One `goppi_get_task` call through a real stdio server in this process; the raw result. */
async function mcpCall(argumentsValue: Readonly<Record<string, unknown>>) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const frames: Record<string, unknown>[] = []
  let buffered = ""
  stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffered += chunk
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      frames.push(JSON.parse(buffered.slice(0, end)) as Record<string, unknown>)
      buffered = buffered.slice(end + 1)
    }
  })
  const handle = serveStdio(
    () =>
      createGoppiMcpServer({
        projectRoot: project,
        allowExecution: false,
        shutdownSignal: new AbortController().signal,
        track: async (operation) => operation,
      }),
    { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
  )
  try {
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "goppi_get_task",
          arguments: argumentsValue,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      })}\n`,
    )
    await vi.waitFor(() => expect(frames.some((frame) => frame["id"] === 1)).toBe(true), {
      timeout: 10_000,
    })
    const result = frames.find((frame) => frame["id"] === 1)?.["result"]
    if (typeof result !== "object" || result === null) throw new TypeError("MCP_RESULT_MISSING")
    return result as {
      content: readonly { type: string; text: string }[]
      structuredContent?: AgentResult
      isError?: boolean
    }
  } finally {
    await handle.close()
  }
}

function changedPaths(count: number): string[] {
  return Array.from(
    { length: count },
    (_unused, index) =>
      `src/module-${String(Math.floor(index / 100)).padStart(3, "0")}/file-${String(index).padStart(4, "0")}.ts`,
  )
}

const STATES: readonly TaskWorldTaskResult[] = [
  syntheticTaskResult("not_prepared", "not_applicable", "not_applicable"),
  syntheticTaskResult("attempt_recovery_needed", "not_applicable", "not_applicable"),
  syntheticTaskResult("attempt_recorded", "not_sealed", "not_applicable"),
  syntheticTaskResult("attempt_recorded", "not_eligible", "not_applicable", {
    reason_code: "scope_violation",
    delta: {
      status: "unattributed_workspace_delta",
      scope: "scope_violation",
      changed_paths: ["src/held.js", "src/state.js"],
      scope_violations: ["src/held.js"],
    },
  }),
  syntheticTaskResult("attempt_recorded", "sealed", "in_progress", {
    reason_code: "evaluation_infrastructure_unobserved",
  }),
  syntheticTaskResult("attempt_recorded", "sealed", "observed_accept_local_unverified", {
    reason_code: "verifier_accept",
  }),
  syntheticTaskResult("attempt_recorded", "sealed", "unknown", {
    reason_code: "evaluation_attempts_exhausted",
  }),
  syntheticTaskResult("execution_evidence_invalid", "unknown", "unknown", {
    attempt_id: null,
    provider: null,
  }),
]

describe("task result hosts print one application result (S10, S20)", () => {
  it.each(
    STATES.map((state) => [`${state.view.execution_gate} ${state.view.acceptance_run}`, state]),
  )("CLI task result, show, check and MCP goppi_get_task agree for %s", async (_label, state) => {
    read.mockResolvedValue(state)
    const base = ["--project", project, "--task", SYNTHETIC_TASK]
    const text = describeTaskWorldTaskResult(state, project)
    expect(await cli(["result", ...base])).toEqual({
      code: 0,
      stdout: `${JSON.stringify(state)}\n`,
      stderr: "",
    })
    expect(await cli(["result", ...base, "--human"])).toEqual({
      code: 0,
      stdout: `${text}\n`,
      stderr: "",
    })
    expect(await cli(["show", ...base])).toEqual({
      code: 0,
      stdout: `${JSON.stringify(state.view)}\n`,
      stderr: "",
    })
    expect(await cli(["show", ...base, "--human"])).toEqual({
      code: 0,
      stdout: `${text}\n`,
      stderr: "",
    })
    // Check rereads the workspace, and stays blocked whatever it finds.
    const checked = await cli(["check", ...base, "--human"])
    expect(checked.code).toBe(3)
    expect(checked.stderr).toBe("")
    expect(checked.stdout.trimEnd().split("\n")).toHaveLength(3)
    const recordPath = checked.stdout.match(/^Record: (.+)$/mu)?.[1] ?? ""
    const record = JSON.parse(await readFile(recordPath, "utf8"))
    expect(JSON.parse(record.stdout)).toEqual(state.view)
    // MCP returns the agent result: its subject is the read model, its summary the first line.
    const mcp = await mcpCall({ task_id: SYNTHETIC_TASK })
    expect(mcp.isError).toBeUndefined()
    expect(mcp.structuredContent?.subject).toEqual(state)
    expect(mcp.structuredContent?.summary).toBe(text.split("\n")[0])
    expect(mcp.content).toEqual([
      { type: "text", text: agentResultText(mcp.structuredContent as AgentResult) },
    ])
    expect(read.mock.calls).toEqual([
      [project, SYNTHETIC_TASK, false, {}],
      [project, SYNTHETIC_TASK, false, {}],
      [project, SYNTHETIC_TASK, false, {}],
      [project, SYNTHETIC_TASK, false, {}],
      [project, SYNTHETIC_TASK, true, {}],
      [project, SYNTHETIC_TASK, false, {}],
    ])
  })

  it("answers an unknown or unreadable task with one lookup text, an MCP tool error (Q-4)", async () => {
    const base = ["--project", project, "--task", SYNTHETIC_TASK]
    read.mockResolvedValue(null)
    const missing = describeTaskWorldTaskLookupFailure(SYNTHETIC_TASK, "not_found")
    expect(await cli(["result", ...base])).toEqual({
      code: 3,
      stdout: "",
      stderr: `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_not_found", task_id: SYNTHETIC_TASK, remediation: "Run goppi task list --project <evidence-directory> to find a stored task ID." } })}\n`,
    })
    expect(await cli(["result", ...base, "--human"])).toEqual({
      code: 3,
      stdout: "",
      stderr: `${missing}\n`,
    })
    readPrivate.mockResolvedValue(null)
    expect(await cli(["result", ...base, "--private"])).toEqual({
      code: 3,
      stdout: "",
      stderr: `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_not_found", task_id: SYNTHETIC_TASK, remediation: "Run goppi task list --project <evidence-directory> to find a stored task ID." } })}\n`,
    })
    // The tool error is the agent result whose summary is the lookup text.
    const missingResult = await mcpCall({ task_id: SYNTHETIC_TASK })
    expect(missingResult.isError).toBe(true)
    expect(missingResult.structuredContent).toMatchObject({
      status: "not_found",
      error: { code: "task_not_found" },
      summary: missing,
    })
    expect(missingResult.content).toEqual([
      { type: "text", text: agentResultText(missingResult.structuredContent as AgentResult) },
    ])
    const gatewayCanary = "goppi-gateway-error-canary"
    const gatewayCanaryBase64 = Buffer.from(gatewayCanary, "utf8").toString("base64")
    read.mockRejectedValue(
      new TypeError(`TASK_WORLD_TASK_DIGEST_INVALID ${gatewayCanary} ${gatewayCanaryBase64}`),
    )
    readPrivate.mockRejectedValue(
      new TypeError(
        `TASK_WORLD_TASK_PRIVATE_RESULT_DIGEST_INVALID ${gatewayCanary} ${gatewayCanaryBase64}`,
      ),
    )
    const unreadable = describeTaskWorldTaskLookupFailure(SYNTHETIC_TASK, "read_failed")
    const unreadableJson = await cli(["result", ...base])
    expect(unreadableJson).toEqual({
      code: 3,
      stdout: "",
      stderr: `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_read_failed", task_id: SYNTHETIC_TASK, next_action: "preserve_evidence", remediation: "Preserve the project directory for diagnosis. Do not replace stored records." } })}\n`,
    })
    const unreadableHuman = await cli(["result", ...base, "--human"])
    expect(unreadableHuman).toEqual({
      code: 3,
      stdout: "",
      stderr: `${unreadable}\n`,
    })
    const unreadableEnvelope = await cli(["result", ...base, "--json-envelope"])
    expect(unreadableEnvelope.code).toBe(3)
    const unreadablePrivate = await cli(["result", ...base, "--private"])
    expect(unreadablePrivate).toEqual({
      code: 3,
      stdout: "",
      stderr: `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_read_failed", task_id: SYNTHETIC_TASK, next_action: "preserve_evidence", remediation: "Preserve the project directory for diagnosis. Do not replace stored records." } })}\n`,
    })
    const unreadableResult = await mcpCall({ task_id: SYNTHETIC_TASK, check_workspace: true })
    expect(unreadableResult.isError).toBe(true)
    expect(unreadableResult.structuredContent).toMatchObject({
      status: "unavailable",
      error: { code: "task_read_failed" },
      summary: unreadable,
    })
    expect(unreadableResult.content).toEqual([
      { type: "text", text: agentResultText(unreadableResult.structuredContent as AgentResult) },
    ])
    for (const output of [
      unreadableJson,
      unreadableHuman,
      unreadableEnvelope,
      unreadablePrivate,
      unreadableResult,
    ])
      for (const canary of [gatewayCanary, gatewayCanaryBase64])
        expect(JSON.stringify(output)).not.toContain(canary)
  })

  it("refuses a task under a mutable ancestor link before reading or evaluating (F3, N1)", async () => {
    const parent = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-task-result-ancestor-"))
    const ancestor = join(parent, "temporary-root")
    await symlink(dirname(project), ancestor)
    const link = join(ancestor, basename(project))
    try {
      for (const projectRoot of [link, relative(process.cwd(), link)]) {
        const base = ["--project", projectRoot, "--task", SYNTHETIC_TASK]
        for (const action of ["result", "show", "check", "files"] as const) {
          expect(await cli([action, ...base])).toEqual({ code: 3, stdout: "", stderr: UNREADABLE })
        }
        expect(await cli(["result", ...base, "--private"])).toEqual({
          code: 3,
          stdout: "",
          stderr: UNREADABLE,
        })
        expect(await cli(["show", ...base, "--human"])).toEqual({
          code: 3,
          stdout: "",
          stderr: `${describeTaskWorldTaskLookupFailure(SYNTHETIC_TASK, "read_failed")}\n`,
        })
        const evaluated = await cli([
          "evaluate",
          ...base,
          "--workspace-root",
          "/evaluator-only",
          "--human",
        ])
        expect(evaluated.code).toBe(3)
        expect(evaluated.stdout).toBe("")
        expect(evaluated.stderr).toMatch(/^ERROR: task_read_failed\n/u)
        expect(JSON.parse((await compactRecord(evaluated)).stderr)).toEqual(JSON.parse(UNREADABLE))
      }
      expect(read).not.toHaveBeenCalled()
      expect(readPrivate).not.toHaveBeenCalled()
      expect(evaluate).not.toHaveBeenCalled()
      expect(exists).not.toHaveBeenCalled()
    } finally {
      await rm(ancestor)
      await rm(parent, { recursive: true, force: true })
    }
  })

  it.each(["/tmp", "/var/tmp"])(
    "keeps the static macOS alias %s but rejects a mutable link below it",
    async (aliasRoot) => {
      const physicalRoot = await realpath(aliasRoot)
      if (physicalRoot === aliasRoot) return
      const aliasProject = await mkdtemp(join(aliasRoot, "goppi-task-result-static-alias-"))
      const physicalProject = await realpath(aliasProject)
      try {
        const state = syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
          reason_code: "verifier_reject",
        })
        read.mockResolvedValue(state)
        for (const projectRoot of [aliasProject, physicalProject]) {
          expect(
            await cli(["show", "--project", projectRoot, "--task", SYNTHETIC_TASK]),
          ).toMatchObject({ code: 0, stderr: "" })
        }
        expect(read.mock.calls.map(([root]) => root)).toEqual([physicalProject, physicalProject])

        read.mockClear()
        const mutableLink = join(aliasProject, "mutable-link")
        await symlink(dirname(project), mutableLink, "dir")
        for (const projectRoot of [
          join(mutableLink, basename(project)),
          join(physicalProject, "mutable-link", basename(project)),
        ]) {
          expect(await cli(["show", "--project", projectRoot, "--task", SYNTHETIC_TASK])).toEqual({
            code: 3,
            stdout: "",
            stderr: UNREADABLE,
          })
        }
        expect(read).not.toHaveBeenCalled()
      } finally {
        await rm(aliasProject, { recursive: true, force: true })
      }
    },
  )

  it("refuses a project path that is itself a link before reading anything (N1)", async () => {
    read.mockResolvedValue(
      syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
        reason_code: "verifier_reject",
      }),
    )
    await throughProjectLink(async (task) => {
      for (const action of ["result", "show", "check"] as const) {
        expect(await cli([action, ...task])).toEqual({ code: 3, stdout: "", stderr: UNREADABLE })
        const human = await cli([action, ...task, "--human"])
        expect(human.code).toBe(3)
        expect(human.stdout).toBe("")
        if (action === "check") expect(human.stderr).toMatch(/^ERROR: task_read_failed\n/u)
        else
          expect(human.stderr).toBe(
            `${describeTaskWorldTaskLookupFailure(SYNTHETIC_TASK, "read_failed")}\n`,
          )
      }
      expect(await cli(["result", ...task, "--private"])).toEqual({
        code: 3,
        stdout: "",
        stderr: UNREADABLE,
      })
      // A command that reads the stores directly refuses the same path alike.
      expect(await cli(["files", ...task])).toEqual({ code: 3, stdout: "", stderr: UNREADABLE })
    })
    expect(read).not.toHaveBeenCalled()
    expect(readPrivate).not.toHaveBeenCalled()
  })

  it("refuses a project path that is itself a link before evaluating anything (N1)", async () => {
    evaluate.mockResolvedValue(evaluation({}))
    await throughProjectLink(async (task) => {
      const argv = ["evaluate", ...task, "--workspace-root", "/evaluator-only"]
      expect(await cli(argv)).toEqual({ code: 3, stdout: "", stderr: UNREADABLE })
      const human = await cli([...argv, "--human"])
      expect(human.code).toBe(3)
      expect(human.stdout).toBe("")
      expect(human.stderr).toMatch(/^ERROR: task_read_failed\n/u)
    })
    // Nothing was checked, sealed or run through the link.
    expect(exists).not.toHaveBeenCalled()
    expect(evaluate).not.toHaveBeenCalled()
  })

  it("never echoes a malformed task ID raw and reports it as no such task (L1, L2)", async () => {
    for (const id of ["task-\u202eabc", "task-a\u2028status=concluded", "task-\u009b2J"]) {
      const shown = printableJsonString(id)
      for (const action of ["result", "show", "evaluate"] as const) {
        const argv = [
          action,
          "--project",
          project,
          "--task",
          id,
          ...(action === "evaluate" ? ["--workspace-root", "/evaluator-only"] : []),
        ]
        const json = await cli(argv)
        expect(json.code).toBe(3)
        expect(json.stdout).toBe("")
        expect(json.stderr.slice(0, -1)).not.toMatch(UNPRINTABLE)
        // The escape is JSON's own: the parsed ID is the one given.
        expect(JSON.parse(json.stderr)).toEqual({
          schema: "goppi.cli_error.v2",
          error: {
            code: "task_not_found",
            task_id: id,
            remediation:
              "Run goppi task list --project <evidence-directory> to find a stored task ID.",
          },
        })
        const human = await cli([...argv, "--human"])
        expect(human.code).toBe(3)
        if (action === "evaluate") expect(human.stderr).toMatch(/^ERROR: task_not_found\n/u)
        else expect(human.stderr).toBe(`${describeTaskWorldTaskLookupFailure(id, "not_found")}\n`)
        expect(human.stderr.split("\n")[0]).not.toMatch(UNPRINTABLE)
        if (action !== "evaluate")
          expect(human.stderr).toContain(`No task ${shown} in this project`)
      }
      const privateResult = await cli(["result", "--project", project, "--task", id, "--private"])
      expect(JSON.parse(privateResult.stderr)).toEqual({
        schema: "goppi.cli_error.v2",
        error: {
          code: "task_not_found",
          task_id: id,
          remediation:
            "Run goppi task list --project <evidence-directory> to find a stored task ID.",
        },
      })
    }
    // A malformed ID names no stored task: nothing is read, checked or evaluated for it.
    expect(read).not.toHaveBeenCalled()
    expect(readPrivate).not.toHaveBeenCalled()
    expect(evaluate).not.toHaveBeenCalled()
    expect(exists).not.toHaveBeenCalled()
    // A command whose application refuses the ID, as the store refuses it, shows it escaped too.
    exists.mockImplementation(async (_root, id) => TaskWorldTaskIdSchema.parse(id) !== "")
    for (const id of ["task-\u202eabc", "task-a\u2028status=concluded", "task-\u009b2J"]) {
      const recovered = await cli(["recover", "--project", project, "--task", id, "--human"])
      expect(recovered.code).toBe(3)
      expect(recovered.stderr).toContain(`for task ${printableJsonString(id)}: task_input_invalid`)
      expect(recovered.stderr.slice(0, -1)).not.toMatch(UNPRINTABLE)
      const json = await cli(["recover", "--project", project, "--task", id])
      expect(json.stderr.slice(0, -1)).not.toMatch(UNPRINTABLE)
      expect(JSON.parse(json.stderr)).toMatchObject({ error: { task_id: id } })
    }
    expect(recover).not.toHaveBeenCalled()
    // A well-formed ID is shown as it is.
    expect(describeTaskWorldTaskLookupFailure(SYNTHETIC_TASK, "not_found")).toContain(
      `No task ${SYNTHETIC_TASK} in this project`,
    )
  })

  it("holds the signals through recover and starts no recovery after one arrived (F11)", async () => {
    const source = signalAtHold("SIGINT")
    const interrupted = await cli(
      ["recover", "--project", project, "--task", SYNTHETIC_TASK],
      source,
    )
    expect(interrupted.code).toBe(130)
    expect(interrupted.stdout).toBe("")
    const lines = interrupted.stderr.split("\n")
    expect(lines[0]).toMatch(/^Finishing the recovery: /u)
    expect(lines[1]).toBe(
      "Interrupted before the recovery started; nothing was stopped or recorded.",
    )
    expect(recover).not.toHaveBeenCalled()
    expect(source.listeners()).toBe(0)
  })

  it("holds the signals in exactly the commands the CLI entry holds them for (N3)", async () => {
    read.mockResolvedValue(null)
    const task = ["--project", project, "--task", SYNTHETIC_TASK]
    const commands: readonly (readonly [readonly string[], boolean])[] = [
      [["evaluate", ...task, "--workspace-root", "/evaluator-only"], true],
      [["recover", ...task], true],
      [
        [
          "test",
          "calibrate",
          ...task,
          "--test",
          `test-${"4".repeat(32)}`,
          "--workspace-root",
          "/evaluator-only",
          "--file",
          "/missing-calibration-input.json",
        ],
        true,
      ],
      [["result", ...task], false],
      [["show", ...task], false],
      [["check", ...task], false],
      [["files", ...task], false],
      [["list", "--project", project], false],
      [["test", "list", ...task], false],
    ]
    const observed = []
    for (const [argv] of commands) {
      // A signal delivered as soon as a command holds the signals ends only those that hold them;
      // each notice says how to end the process at once and what that leaves behind.
      const source = signalAtHold("SIGINT")
      const run = await cli(argv, source)
      observed.push({
        argv,
        entry_holds: taskCommandHoldsTerminalSignals(argv),
        command_holds: run.code === 130,
        names_forced_exit: run.stderr.split("\n")[0]?.includes("Ctrl-\\ (SIGQUIT) or kill -9"),
        listeners: source.listeners(),
      })
    }
    expect(observed).toEqual(
      commands.map(([argv, holds]) => ({
        argv,
        entry_holds: holds,
        command_holds: holds,
        names_forced_exit: holds,
        listeners: 0,
      })),
    )
  })
})

describe("task evaluate prints the application's result and exits by its status (S1, S10)", () => {
  it.each([
    ["concluded", 0, evaluation({})],
    ["concluded unknown", 0, evaluation({ acceptance_run: "unknown", reason_code: "aborted" })],
    [
      "pending",
      3,
      evaluation({
        acceptance_run: "in_progress",
        reason_code: null,
        next_action: "evaluate_attempt",
      }),
    ],
    [
      "blocked",
      3,
      evaluation({
        evaluation_attempt_id: null,
        patch_receipt: "not_sealed",
        acceptance_run: "not_applicable",
        reason_code: null,
        refusals: ["task_workspace_changed"],
        next_action: "repair_workspace",
      }),
    ],
    [
      "blocked by unverifiable evidence",
      3,
      evaluation({
        acceptance_run: "unknown",
        reason_code: "evaluation_evidence_invalid",
        refusals: ["evaluation_evidence_invalid"],
        next_action: "preserve_evidence",
      }),
    ],
  ] as const)("prints a %s result and exits %i", async (_label, exitCode, result) => {
    evaluate.mockResolvedValue(result)
    const argv = [
      "evaluate",
      "--project",
      project,
      "--task",
      SYNTHETIC_TASK,
      "--workspace-root",
      "/evaluator-only",
    ]
    expect(await cli(argv)).toEqual({
      code: exitCode,
      stdout: `${JSON.stringify(result)}\n`,
      stderr: "",
    })
    const human = await cli([...argv, "--docker", "/fake/docker", "--human"])
    expect(human.code).toBe(exitCode)
    const summary = exitCode === 0 ? human.stdout : human.stderr
    expect(summary.trimEnd().split("\n")).toHaveLength(exitCode === 0 ? 3 : 4)
    if (exitCode === 3) expect(summary).toMatch(/^ERROR: /u)
    const record = await compactRecord(human)
    expect(JSON.parse(record.stdout)).toEqual(result)
    expect(record.full_text).toBe(describeTaskWorldAttemptEvaluationResult(result, project))
    expect(evaluate.mock.calls.map(([input]) => input)).toEqual([
      {
        project_root: project,
        task_id: SYNTHETIC_TASK,
        workspace_root: "/evaluator-only",
        docker_executable: "docker",
      },
      {
        project_root: project,
        task_id: SYNTHETIC_TASK,
        workspace_root: "/evaluator-only",
        docker_executable: "/fake/docker",
      },
    ])
    for (const [, options] of evaluate.mock.calls)
      expect(options?.signal).toBeInstanceOf(AbortSignal)
  })

  it("parses evaluate and result strictly and checks only that the task exists", async () => {
    const base = ["--project", project, "--task", SYNTHETIC_TASK]
    for (const argv of [
      ["evaluate", ...base],
      ["evaluate", ...base, "--workspace-root", "/a", "--include", "src/"],
      ["result", ...base, "--docker", "docker"],
      ["result", ...base, "--workspace-root", "/a"],
      ["show", ...base, "--private"],
      ["check", ...base, "--private"],
      ["list", "--project", project, "--private"],
      ["result", ...base, "--private", "--json-envelope"],
      ["result", ...base, "--private", "--paths-offset", "0"],
      ["result", ...base, "--private", "--private"],
      ["result", "--project", project],
    ])
      expect(await cli(argv)).toEqual({
        code: 3,
        stdout: "",
        stderr: `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_usage_invalid", remediation: "Run goppi task --help and provide the required task or project options." } })}\n`,
      })
    expect(await cli(["result", ...base, "--private", "--human"])).toEqual({
      code: 3,
      stdout: "",
      stderr: "Invalid task arguments. Run goppi task --help.\n",
    })
    exists.mockResolvedValue(false)
    expect(await cli(["evaluate", ...base, "--workspace-root", "/evaluator-only"])).toEqual({
      code: 3,
      stdout: "",
      stderr: `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_not_found", task_id: SYNTHETIC_TASK, remediation: "Run goppi task list --project <evidence-directory> to find a stored task ID." } })}\n`,
    })
    expect(evaluate).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(readPrivate).not.toHaveBeenCalled()
  })

  it("prints evaluator-only candidate and gateway bytes only for result --private", async () => {
    const marker = Buffer.from([0xff, 0x00, 0xc3])
    const requestCanary = Buffer.from("goppi-gateway-request-canary", "utf8")
    const responseCanary = Buffer.from("goppi-gateway-response-canary", "utf8")
    const rawDigest = (bytes: Buffer) =>
      `sha256:${createHash("sha256").update(bytes).digest("hex")}`
    const recordDigest = `sha256:${"e".repeat(64)}`
    const baseResult = syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
      reason_code: "verifier_reject",
    })
    const { content_digest: _digest, ...publicPayload } = baseResult
    const publicResult = sealTaskWorldTaskResult({
      ...publicPayload,
      attempt_trace: {
        ...publicPayload.attempt_trace,
        candidate_output: {
          state: "recorded",
          size_bytes: marker.byteLength,
          sha256: recordDigest,
        },
        gateway_exchange: {
          state: "recorded",
          size_bytes: requestCanary.byteLength + responseCanary.byteLength,
          sha256: recordDigest,
          reason_code: null,
        },
      },
    })
    const privateResult = sealTaskWorldTaskPrivateResult({
      result: publicResult,
      candidate_output: {
        state: "recorded",
        stdout_base64: marker.toString("base64"),
        stderr_base64: "",
        stdout_arrivals: [[marker.byteLength, "1"]],
        arrivals: "complete",
        record_digest: recordDigest,
      },
      gateway_exchange: {
        state: "recorded",
        slots: [
          {
            request: 1,
            request_side: {
              state: "recorded",
              base64: requestCanary.toString("base64"),
              size_bytes: requestCanary.byteLength,
              sha256: rawDigest(requestCanary),
            },
            response_side: {
              state: "recorded",
              base64: responseCanary.toString("base64"),
              size_bytes: responseCanary.byteLength,
              sha256: rawDigest(responseCanary),
            },
          },
        ],
        record_digest: recordDigest,
      },
    })
    readPrivate.mockResolvedValue(privateResult)
    read.mockResolvedValue(publicResult)
    const base = ["--project", project, "--task", SYNTHETIC_TASK]
    const privateCli = await cli(["result", ...base, "--private"])
    expect(privateCli).toEqual({
      code: 0,
      stdout: `${JSON.stringify(privateResult)}\n`,
      stderr: "",
    })
    expect(privateCli.stdout).toContain(requestCanary.toString("base64"))
    expect(privateCli.stdout).toContain(responseCanary.toString("base64"))
    const publicCli = await cli(["result", ...base])
    const publicHuman = await cli(["result", ...base, "--human"])
    const publicEnvelope = await cli(["result", ...base, "--json-envelope"])
    const mcp = await mcpCall({ task_id: SYNTHETIC_TASK })
    for (const text of [
      publicCli.stdout,
      publicHuman.stdout,
      publicEnvelope.stdout,
      JSON.stringify(mcp),
    ])
      for (const canary of [
        marker.toString("base64"),
        requestCanary.toString("utf8"),
        responseCanary.toString("utf8"),
        requestCanary.toString("base64"),
        responseCanary.toString("base64"),
      ])
        expect(text).not.toContain(canary)
    expect(readPrivate).toHaveBeenCalledTimes(1)
    // Without the CLI's live dependencies it reads this account's own host records; with them, it
    // reads theirs, as the public read does.
    expect(readPrivate).toHaveBeenCalledWith(project, SYNTHETIC_TASK, {})
    const hostStore = Object.freeze({}) as unknown as TaskWorldHostAuthorizationStore
    await runTaskCli(["result", ...base, "--private"], {
      cwd: "/",
      stdout: () => undefined,
      stderr: () => undefined,
      live: { hostStore },
    })
    expect(readPrivate).toHaveBeenLastCalledWith(project, SYNTHETIC_TASK, { hostStore })
  })

  it("refuses every symlink spelling before reading an evaluator-only result", async () => {
    const linkedProject = join(project, "linked-project")
    await symlink(project, linkedProject, "dir")

    for (const projectRoot of [linkedProject, `${linkedProject}/`, `${linkedProject}/.`]) {
      expect(
        await cli(["result", "--project", projectRoot, "--task", SYNTHETIC_TASK, "--private"]),
      ).toEqual({
        code: 3,
        stdout: "",
        stderr: UNREADABLE,
      })
    }
    expect(readPrivate).not.toHaveBeenCalled()
  })
})

describe("MCP task result size by changed path count (S19, AX-1 criterion 7)", () => {
  it("keeps a result with up to 100 changed paths whole and pages a longer one under 40,000 characters", async () => {
    const sizes: Record<number, number> = {}
    for (const count of [2, 100, 1_000, 5_100]) {
      const state = syntheticTaskResult("attempt_recorded", "not_sealed", "not_applicable", {
        delta: {
          status: "unattributed_workspace_delta",
          scope: "within_allowed_paths",
          changed_paths: changedPaths(count),
          scope_violations: [],
        },
      })
      read.mockResolvedValue(state)
      const mcp = await mcpCall({ task_id: SYNTHETIC_TASK })
      // Up to one page the subject is the whole result; beyond it, its first page.
      if (count <= 100) expect(mcp.structuredContent?.subject).toEqual(state)
      else
        expect(mcp.structuredContent?.subject).toMatchObject({
          schema: "goppi.task_world_task_result_page.v1",
          paths_total: count,
          next_paths_offset: 100,
        })
      sizes[count] = JSON.stringify(mcp).length
    }
    console.info(
      `S19 goppi_get_task result characters by changed path count: ${JSON.stringify(sizes)}`,
    )
    for (const size of Object.values(sizes)) expect(size).toBeLessThanOrEqual(40_000)
  })

  it("pages the longest names a result can hold into one MCP frame (M1)", async () => {
    // 724 candidate-chosen names of 512 characters in both lists took more than one frame whole.
    const names = Array.from(
      { length: 724 },
      (_unused, index) => `${String(index).padStart(4, "0")}-${"x".repeat(250)}/${"y".repeat(256)}`,
    )
    expect(names[0]).toHaveLength(512)
    const state = syntheticTaskResult("attempt_recorded", "not_eligible", "not_applicable", {
      reason_code: "scope_violation",
      delta: {
        status: "unattributed_workspace_delta",
        scope: "scope_violation",
        changed_paths: names,
        scope_violations: names,
      },
    })
    // The whole result, as structured content and its JSON text, does not fit one frame.
    expect(
      fitsMcpFrame({
        content: [{ type: "text", text: JSON.stringify(state) }],
        structuredContent: state,
      }),
    ).toBe(false)
    read.mockResolvedValue(state)
    const mcp = await mcpCall({ task_id: SYNTHETIC_TASK })
    expect(mcp.isError).toBeUndefined()
    // A page ends at 16,000 escaped characters of paths: 15 names of each list, 514 characters each.
    expect(mcp.structuredContent?.subject).toMatchObject({
      paths_total: 724,
      scope_violations_total: 724,
      next_paths_offset: 15,
    })
    expect(fitsMcpFrame(mcp)).toBe(true)
    // The CLI, which has no frame, prints the whole result.
    const printed = await cli(["result", "--project", project, "--task", SYNTHETIC_TASK])
    expect(printed).toEqual({ code: 0, stdout: `${JSON.stringify(state)}\n`, stderr: "" })
  })
})
