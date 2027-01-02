import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { PassThrough } from "node:stream"

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import type { AgentResult } from "../../src/application/agent-result.js"
import type { ApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { initializeProject } from "../../src/application/init.js"
import { readTaskWorldTaskResult } from "../../src/application/task-world/task-result.js"
import { runCli } from "../../src/cli/run.js"
import { runTaskCli } from "../../src/cli/task.js"
import { runWorldProbeCli } from "../../src/cli/world-probe.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { sealTaskWorldTaskView } from "../../src/contracts/task-world-task.js"
import type { TaskWorldTaskResult } from "../../src/contracts/task-world-task-result.js"
import { sealTaskWorldTaskResult } from "../../src/contracts/task-world-task-result.js"
import { serveGoppiMcp } from "../../src/mcp/server.js"
import { canonicalProjectRoot } from "../../src/project/private-filesystem.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { SYNTHETIC_TASK } from "../task-world/task-result-fixture.js"
import {
  L1_TASK_STATES,
  storeUnfinishedRun,
  storeValidPlan,
  storeWorldAttempt,
  taskResultWithPaths,
  UNFINISHED_RUN,
  WORLD_ATTEMPT,
} from "./l1-fixtures.js"
import {
  allToolNames,
  cli,
  expectInvariants,
  MCP_META,
  printed,
  type ToolResult,
  withServer,
} from "./l1-harness.js"

// The task tools read a fixed application result; every other state is stored for real.
vi.mock("../../src/application/task-world/task-result.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/application/task-world/task-result.js")>()),
  readTaskWorldTaskResult: vi.fn(),
}))
const read = vi.mocked(readTaskWorldTaskResult)

let empty = ""
let project = ""
let stored = ""
let plan = ""

beforeAll(async () => {
  empty = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-l1-empty-"))
  project = await canonicalProjectRoot(await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-l1-task-")))
  stored = await canonicalProjectRoot(await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-l1-stored-")))
  plan = await storeValidPlan(stored)
  await storeUnfinishedRun(stored)
  await storeWorldAttempt(stored, 0)
  await storeWorldAttempt(stored, 23, "probe-failed")
})
afterAll(async () => {
  await Promise.all(
    [empty, project, stored].map((root) => rm(root, { recursive: true, force: true })),
  )
})
beforeEach(() => {
  read.mockReset()
})

describe("L1: every result is one agent result envelope (R1–R9, AX-1 criteria 1–3, 5–7)", () => {
  it("holds R1–R9 for the ten task states and serves the CLI the same bytes (S6, R8)", async () => {
    const allTools = await allToolNames(empty)
    const checked: string[] = []
    await withServer(project, false, async (call, tools) => {
      for (const [label, state] of L1_TASK_STATES) {
        read.mockResolvedValue(state)
        const result = await call("goppi_get_task", { task_id: SYNTHETIC_TASK })
        const envelope = expectInvariants("goppi_get_task", result, tools, allTools)
        expect(envelope).toMatchObject({
          operation: "task.result",
          status: "complete",
          verdict: {
            kind: "task_acceptance",
            value: state.view.acceptance_run,
            authority: "local_controls_unverified",
          },
          sealed_refs: [{ role: "subject", schema: state.schema, digest: state.content_digest }],
        })
        // A6, A8: the subject is the read model `goppi task result` prints, byte for byte.
        expect(envelope.subject).toEqual(state)
        expect(envelope.next_actions[0]?.action).toBe(state.view.next_action)
        expect(envelope.limits.codes).toEqual(
          expect.arrayContaining([
            "acceptance_local_unverified",
            "candidate_code_shares_test_process",
            "delta_unattributed",
            "producer_origin_not_established",
            "world_prediction_not_bound",
          ]),
        )
        // R8: the summary is the first line `goppi task result --human` prints.
        const human = await cli((context) =>
          runTaskCli(
            ["result", "--project", project, "--task", SYNTHETIC_TASK, "--human"],
            context,
          ),
        )
        expect(human.stdout.split("\n", 1)[0]).toBe(envelope.summary)
        expect(envelope.summary).toMatch(
          /^evaluation=(?:concluded|pending|blocked) verdict=[a-z_]+ merge_authorized=false$/u,
        )
        // Criterion 3: the CLI prints the read-only server's result text and a newline.
        for (const action of ["result", "show"]) {
          const output = await cli((context) =>
            runTaskCli(
              [action, "--project", project, "--task", SYNTHETIC_TASK, "--json-envelope"],
              context,
            ),
          )
          expect(output).toEqual({ code: 0, stdout: printed(result), stderr: "" })
        }
        const checkedWorkspace = await call("goppi_get_task", {
          task_id: SYNTHETIC_TASK,
          check_workspace: true,
        })
        expect(
          await cli((context) =>
            runTaskCli(
              ["check", "--project", project, "--task", SYNTHETIC_TASK, "--json-envelope"],
              context,
            ),
          ),
        ).toEqual({ code: 3, stdout: printed(checkedWorkspace), stderr: "" })
        checked.push(label)
      }
    })
    expect(checked).toHaveLength(10)
  })

  it("holds R1–R9 for the stored run, plan and project states and the CLI's run reads", async () => {
    const allTools = await allToolNames(empty)
    await withServer(stored, false, async (call, tools) => {
      const states = [
        ["goppi_inspect_project", {}, "project.inspect"],
        ["goppi_list_runs", {}, "run.list"],
        ["goppi_get_run", { run_alias: UNFINISHED_RUN }, "run.get"],
        ["goppi_get_execution_state", { run_alias: UNFINISHED_RUN }, "run.state"],
        ["goppi_validate_plan", { plan }, "plan.validate"],
        ["goppi_validate_plan", { plan: "absent-plan" }, "plan.validate"],
      ] as const
      for (const [name, args, operation] of states) {
        const envelope = expectInvariants(name, await call(name, args), tools, allTools)
        expect(envelope.operation).toBe(operation)
        expect(envelope.status).toBe("complete")
        // R8: the headline is the first line the application's one renderer prints for the subject.
        expect(envelope.summary).toBe(
          renderApplicationCommand(envelope.subject as ApplicationCommandResult).split("\n", 1)[0],
        )
      }
      // Criterion 3 and R8 for the three run reads the CLI mirrors.
      for (const [name, args, argv] of [
        ["goppi_list_runs", {}, ["run", "list"]],
        ["goppi_get_run", { run_alias: UNFINISHED_RUN }, ["run", "show", "--run", UNFINISHED_RUN]],
        [
          "goppi_get_execution_state",
          { run_alias: UNFINISHED_RUN },
          ["run", "state", "--run", UNFINISHED_RUN],
        ],
      ] as const) {
        const result = await call(name, args)
        expect(
          await cli((context) => runCli([...argv, "--json-envelope"], context), stored),
        ).toEqual({ code: 0, stdout: printed(result), stderr: "" })
        const human = await cli((context) => runCli([...argv, "--human"], context), stored)
        expect(human.stdout.split("\n", 1)[0]).toBe(result.structuredContent?.summary)
        // `--json` keeps the command result, which is the envelope's subject.
        const json = await cli((context) => runCli([...argv], context), stored)
        expect(JSON.parse(json.stdout)).toEqual(result.structuredContent?.subject)
      }
    })
  })

  it("names the evaluation as unavailable in the read-only profile with its CLI command (criterion 5)", async () => {
    const allTools = await allToolNames(empty)
    const evaluateOf = async (allowExecution: boolean) =>
      withServer(stored, allowExecution, async (call, tools) => {
        const validated = expectInvariants(
          "goppi_validate_plan",
          await call("goppi_validate_plan", { plan }),
          tools,
          allTools,
        )
        expect(validated.verdict).toMatchObject({ kind: "plan_validity", value: "valid" })
        const resumed = expectInvariants(
          "goppi_get_run",
          await call("goppi_get_run", { run_alias: UNFINISHED_RUN }),
          tools,
          allTools,
        )
        return [validated, resumed].map((envelope) =>
          envelope.next_actions.find((next) => next.action === "evaluate"),
        )
      })
    const runAlias = `run-${plan.slice("sha256:".length)}`
    const [readOnlyPlan, readOnlyRun] = await evaluateOf(false)
    // The command line runs in the project it reads: an application command names no project.
    expect(readOnlyPlan).toEqual({
      action: "evaluate",
      by: "operator",
      via: [
        {
          kind: "mcp_tool",
          tool: "goppi_evaluate_plan",
          arguments: { plan, run_alias: runAlias, for_self_improvement_gate: true },
          available: false,
        },
        {
          kind: "cli",
          argv: [
            "goppi",
            "cycle",
            "--docker-plan",
            plan,
            "--run",
            runAlias,
            "--for-self-improvement-gate",
          ],
          cwd: stored,
        },
      ],
      requires_user_decision: true,
      effects: "spends_model_budget",
      irreversible: true,
    })
    expect(readOnlyRun?.via[0]).toMatchObject({ tool: "goppi_evaluate_plan", available: false })
    expect(readOnlyRun?.via[1]?.kind).toBe("cli")
    const [executionPlan] = await evaluateOf(true)
    expect(executionPlan?.via[0]).toMatchObject({ tool: "goppi_evaluate_plan", available: true })
  })

  it("answers every error with a registry code and a next action (criterion 6)", async () => {
    const allTools = await allToolNames(empty)
    await withServer(project, false, async (call, tools) => {
      read.mockResolvedValue(null)
      const missing = expectInvariants(
        "goppi_get_task",
        await call("goppi_get_task", { task_id: SYNTHETIC_TASK }),
        tools,
        allTools,
      )
      read.mockRejectedValue(new TypeError("TASK_WORLD_TASK_DIGEST_INVALID"))
      const unreadable = expectInvariants(
        "goppi_get_task",
        await call("goppi_get_task", { task_id: SYNTHETIC_TASK }),
        tools,
        allTools,
      )
      const malformed = expectInvariants(
        "goppi_get_task",
        await call("goppi_get_task", { task_id: "task-1", extra: "/private/path" }),
        tools,
        allTools,
      )
      const runMissing = expectInvariants(
        "goppi_get_run",
        await call("goppi_get_run", { run_alias: "absent-run" }),
        tools,
        allTools,
      )
      expect(
        [missing, unreadable, malformed, runMissing].map((envelope) => [
          envelope.status,
          envelope.error?.code,
          envelope.next_actions.map((next) => next.action),
        ]),
      ).toEqual([
        ["not_found", "task_not_found", ["list_tasks"]],
        ["unavailable", "task_read_failed", ["preserve_evidence"]],
        ["refused", "MCP_INPUT_INVALID", ["edit_input"]],
        ["not_found", "run_not_found", ["list_runs"]],
      ])
      // A caller-chosen argument name or value never reaches the text.
      expect(malformed.summary).toBe(
        "Invalid arguments for goppi_get_task: task_id (Invalid string: must match pattern /^task-[a-f0-9]{32}$/u); an argument this tool does not take. Correct them against the input schema and call again.",
      )
      // The lookup text of `--human` is the error's summary, and the CLI prints the same error.
      read.mockResolvedValue(null)
      const human = await cli((context) =>
        runTaskCli(["result", "--project", project, "--task", SYNTHETIC_TASK, "--human"], context),
      )
      expect(human.stderr).toBe(`${missing.summary}\n`)
      const missingCall = await call("goppi_get_task", { task_id: SYNTHETIC_TASK })
      expect(
        await cli((context) =>
          runTaskCli(
            ["result", "--project", project, "--task", SYNTHETIC_TASK, "--json-envelope"],
            context,
          ),
        ),
      ).toEqual({ code: 3, stdout: printed(missingCall), stderr: "" })
    })
  })

  it("answers a call past the server's limit with MCP_SERVER_BUSY and the same call to retry", async () => {
    const busy = await callPastLimit(false, "goppi_list_runs", { limit: 5 })
    expect(busy.result.isError).toBe(true)
    expect(JSON.parse(busy.result.content[0]?.text ?? "")).toEqual(busy.result.structuredContent)
    // The retry is the call's own registry action, with that action's effects.
    expect(busy.result.structuredContent).toMatchObject({
      operation: "run.list",
      status: "unavailable",
      error: {
        code: "MCP_SERVER_BUSY",
        category: "busy",
        retryable: "after_wait",
        retry_after_ms: 1_000,
      },
      next_actions: [
        {
          action: "list_runs",
          by: "agent",
          via: [
            {
              kind: "mcp_tool",
              tool: "goppi_list_runs",
              arguments: { limit: 5 },
              available: true,
            },
            { kind: "cli", argv: ["goppi", "run", "list", "--limit", "5"], cwd: empty },
          ],
          requires_user_decision: false,
          effects: "read_only",
          irreversible: false,
        },
      ],
    })
    expect(busy.started).toBe(32)
  })

  it("names a busy evaluation's retry as the operator's budget-spending evaluate (M3)", async () => {
    const busy = await callPastLimit(true, "goppi_evaluate_plan", {
      plan: "plan-a",
      run_alias: "run-a",
    })
    expect(busy.evaluated).toBe(0)
    expect(busy.result.structuredContent).toMatchObject({
      operation: "plan.evaluate",
      status: "unavailable",
      error: { code: "MCP_SERVER_BUSY", retryable: "after_wait" },
      next_actions: [
        {
          action: "evaluate",
          by: "operator",
          via: [
            {
              kind: "mcp_tool",
              tool: "goppi_evaluate_plan",
              arguments: { plan: "plan-a", run_alias: "run-a" },
              available: true,
            },
          ],
          requires_user_decision: true,
          effects: "spends_model_budget",
          irreversible: true,
        },
      ],
    })
  })

  it("pages a 5,100-path result 100 paths at a time with their total and digest (criterion 7, R9)", async () => {
    const allTools = await allToolNames(empty)
    const state = taskResultWithPaths(5_100)
    read.mockResolvedValue(state)
    const { changed_paths: all, scope_violations: violations } = state.attempt.delta
    const pages: string[][] = []
    await withServer(project, false, async (call, tools) => {
      let offset: number | null = 0
      while (offset !== null) {
        const result = await call("goppi_get_task", {
          task_id: SYNTHETIC_TASK,
          ...(offset === 0 ? {} : { paths_offset: offset }),
        })
        const envelope = expectInvariants("goppi_get_task", result, tools, allTools)
        const page = envelope.subject as {
          schema: string
          result_digest: string
          paths_offset: number
          paths_total: number
          paths_digest: string
          next_paths_offset: number | null
          result: Omit<TaskWorldTaskResult, "content_digest">
        }
        expect(page).toMatchObject({
          schema: "goppi.task_world_task_result_page.v1",
          result_digest: state.content_digest,
          paths_offset: offset,
          paths_total: 5_100,
          paths_digest: calculateLengthPrefixedSha256([
            "goppi:task-result-paths:v1",
            canonicalJson({ changed_paths: all, scope_violations: violations }),
          ]),
        })
        expect(page.result.attempt.delta.changed_paths.length).toBeLessThanOrEqual(100)
        expect(envelope.limits.codes).toContain("subject_paged")
        expect(envelope.verdict?.value).toBe(state.view.acceptance_run)
        pages.push([...page.result.attempt.delta.changed_paths])
        const next = envelope.next_actions.find((action) => action.action === "get_task")
        expect(next === undefined).toBe(page.next_paths_offset === null)
        if (pages.length === 1) {
          // The CLI prints the same first page, and names the next one in its command.
          expect(
            await cli((context) =>
              runTaskCli(
                ["result", "--project", project, "--task", SYNTHETIC_TASK, "--json-envelope"],
                context,
              ),
            ),
          ).toEqual({ code: 0, stdout: printed(result), stderr: "" })
          expect(next?.via).toEqual([
            {
              kind: "mcp_tool",
              tool: "goppi_get_task",
              arguments: { task_id: SYNTHETIC_TASK, paths_offset: 100 },
              available: true,
            },
            {
              kind: "cli",
              argv: [
                "goppi",
                "task",
                "result",
                "--project",
                project,
                "--task",
                SYNTHETIC_TASK,
                "--paths-offset",
                "100",
                "--json-envelope",
              ],
            },
          ])
        }
        offset = page.next_paths_offset
      }
    })
    expect(pages).toHaveLength(51)
    expect(pages.flat()).toEqual(all)
    // Its second page through the CLI equals the server's.
    const second = await cli((context) =>
      runTaskCli(
        [
          "result",
          "--project",
          project,
          "--task",
          SYNTHETIC_TASK,
          "--json-envelope",
          "--paths-offset",
          "100",
        ],
        context,
      ),
    )
    expect(second.code).toBe(0)
    expect((JSON.parse(second.stdout) as AgentResult).subject).toMatchObject({ paths_offset: 100 })
  })

  it("preserves workspace inspection when following the advertised next page", async () => {
    const unchecked = taskResultWithPaths(150)
    const { content_digest: _viewDigest, ...viewPayload } = unchecked.view
    const view = sealTaskWorldTaskView({ ...viewPayload, workspace_integrity: "matches_record" })
    const { content_digest: _resultDigest, ...resultPayload } = unchecked
    const checked = sealTaskWorldTaskResult({ ...resultPayload, view })
    read.mockImplementation(async (_project, _task, checkWorkspace) =>
      checkWorkspace ? checked : unchecked,
    )
    await withServer(project, false, async (call) => {
      const first = await call("goppi_get_task", {
        task_id: SYNTHETIC_TASK,
        check_workspace: true,
      })
      const firstEnvelope = first.structuredContent as AgentResult
      const firstPage = firstEnvelope.subject as {
        result_digest: string
        result: TaskWorldTaskResult
        next_paths_offset: number
      }
      expect(firstPage.result.view.workspace_integrity).toBe("matches_record")
      const next = firstEnvelope.next_actions.find((action) =>
        action.via.some((via) => via.kind === "mcp_tool" && via.arguments["paths_offset"] === 100),
      )
      expect(next).toBeDefined()
      expect(next?.action).toBe("check_task")
      const via = next?.via.find((option) => option.kind === "mcp_tool")
      if (via?.kind !== "mcp_tool") throw new TypeError("TASK_PAGE_TOOL_ACTION_MISSING")
      expect(via.arguments).toEqual({
        task_id: SYNTHETIC_TASK,
        check_workspace: true,
        paths_offset: 100,
      })
      const second = await call(via.tool, via.arguments)
      const secondEnvelope = second.structuredContent as AgentResult
      const secondPage = secondEnvelope.subject as {
        result_digest: string
        result: TaskWorldTaskResult
      }
      expect(secondPage.result.view.workspace_integrity).toBe("matches_record")
      expect(secondPage.result_digest).toBe(firstPage.result_digest)
      const command = next?.via.find((option) => option.kind === "cli")
      if (command?.kind !== "cli") throw new TypeError("TASK_PAGE_CLI_ACTION_MISSING")
      expect(command.argv).toEqual([
        "goppi",
        "task",
        "check",
        "--project",
        project,
        "--task",
        SYNTHETIC_TASK,
        "--paths-offset",
        "100",
        "--json-envelope",
      ])
      const output = await cli((context) => runTaskCli(command.argv.slice(2), context))
      expect(output.stdout).toBe(printed(second))
    })
    expect(read.mock.calls.map((call) => call[2])).toEqual([true, true, true])
  })

  it("keeps a result of up to 100 changed paths whole and every bounded result within 40,000 characters (S19, R9)", async () => {
    const sizes: Record<number, number> = {}
    await withServer(project, false, async (call) => {
      for (const count of [2, 100, 101, 1_000, 5_100]) {
        const state = taskResultWithPaths(count)
        read.mockResolvedValue(state)
        const result = await call("goppi_get_task", { task_id: SYNTHETIC_TASK })
        sizes[count] = JSON.stringify(result).length
        if (count <= 100) expect(result.structuredContent?.subject).toEqual(state)
        else
          expect(result.structuredContent?.subject).toMatchObject({
            schema: "goppi.task_world_task_result_page.v1",
          })
        expect(sizes[count]).toBeLessThanOrEqual(40_000)
      }
    })
    console.info(
      `AX-1 goppi_get_task result characters by changed path count: ${JSON.stringify(sizes)}`,
    )
  })

  it("serves the world check to its CLI twin, including a partial error", async () => {
    const allTools = await allToolNames(empty)
    await withServer(stored, false, async (call, tools) => {
      for (const attempt of [WORLD_ATTEMPT, "absent-attempt"] as const) {
        const result = await call("goppi_get_world_check", { attempt_id: attempt })
        const envelope = expectInvariants("goppi_get_world_check", result, tools, allTools)
        const output = await cli((context) =>
          runWorldProbeCli(
            "show-check",
            ["--project", stored, "--attempt", attempt, "--json-envelope"],
            context,
          ),
        )
        expect(output).toEqual({
          code: envelope.status === "complete" ? 0 : 3,
          stdout: printed(result),
          stderr: "",
        })
        const human = await cli((context) =>
          runWorldProbeCli(
            "show-check",
            ["--project", stored, "--attempt", attempt, "--human"],
            context,
          ),
        )
        expect(`${human.stdout}${human.stderr}`.split("\n", 1)[0]).toBe(envelope.summary)
      }
      const failed = await call("goppi_get_world_check", { attempt_id: "probe-failed" })
      const failedEnvelope = expectInvariants("goppi_get_world_check", failed, tools, allTools)
      expect(failedEnvelope.status).toBe("complete")
      const defaultJson = await cli((context) =>
        runWorldProbeCli("show-check", ["--project", stored, "--attempt", "probe-failed"], context),
      )
      expect(defaultJson).toEqual({
        code: 0,
        stdout: `${JSON.stringify(failedEnvelope.subject)}\n`,
        stderr: "",
      })
    })
  })

  it("refuses --json-envelope where no tool mirrors the command and beside --human", async () => {
    const usage = `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_usage_invalid", remediation: "Run goppi task --help and provide the required task or project options." } })}\n`
    const task = ["--project", project, "--task", SYNTHETIC_TASK]
    for (const argv of [
      ["files", ...task, "--json-envelope"],
      ["result", ...task, "--paths-offset", "100"],
      ["result", ...task, "--json-envelope", "--paths-offset", "-1"],
      ["result", ...task, "--json-envelope", "--paths-offset", "5101"],
      ["list", "--project", project, "--json-envelope", "--paths-offset", "0"],
    ])
      expect(await cli((context) => runTaskCli(argv, context))).toEqual({
        code: 3,
        stdout: "",
        stderr: usage,
      })
    expect(
      await cli((context) =>
        runTaskCli(["result", ...task, "--json-envelope", "--human"], context),
      ),
    ).toEqual({ code: 3, stdout: "", stderr: "Invalid task arguments. Run goppi task --help.\n" })
    expect(
      await cli((context) =>
        runWorldProbeCli(
          "show-attempt",
          ["--project", stored, "--attempt", WORLD_ATTEMPT, "--json-envelope", "--human"],
          context,
        ),
      ),
    ).toMatchObject({ code: 3, stdout: "" })
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-l1-doctor-"))
    try {
      await mkdir(join(root, "harness"))
      await initializeProject(root, "harness")
      // Other application commands keep their sealed command result.
      const doctor = await cli((context) => runCli(["doctor", "--json-envelope"], context), root)
      expect(JSON.parse(doctor.stdout)).toMatchObject({ schema: "goppi.command_result.v1" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

/**
 * One call made while 32 held reads fill the server: the busy result, how many reads started and
 * how many evaluations ran.
 */
async function callPastLimit(
  allowExecution: boolean,
  name: string,
  args: Readonly<Record<string, unknown>>,
): Promise<Readonly<{ result: ToolResult; started: number; evaluated: number }>> {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const frames = new Map<number, Record<string, unknown>>()
  let buffered = ""
  stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffered += chunk
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const frame = JSON.parse(buffered.slice(0, end)) as Record<string, unknown>
      buffered = buffered.slice(end + 1)
      frames.set(frame["id"] as number, frame)
    }
  })
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let started = 0
  let evaluated = 0
  const handle = serveGoppiMcp(
    {
      projectRoot: empty,
      allowExecution,
      shutdownSignal: new AbortController().signal,
      track: (operation) => operation,
      executeRead: async () => {
        started += 1
        await held
        throw new Error("released")
      },
      evaluate: async () => {
        evaluated += 1
        throw new Error("not evaluated")
      },
      onError: () => undefined,
    },
    stdin,
    stdout,
  )
  const send = (id: number, tool: string, toolArgs: Readonly<Record<string, unknown>>) =>
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: toolArgs, _meta: MCP_META } })}\n`,
    )
  try {
    for (let id = 1; id <= 32; id += 1) send(id, "goppi_list_runs", { limit: 5 })
    await vi.waitFor(() => expect(started).toBe(32), { timeout: 10_000 })
    send(33, name, args)
    await vi.waitFor(() => expect(frames.has(33)).toBe(true), { timeout: 10_000 })
    const result = frames.get(33)?.["result"] as ToolResult
    release()
    await vi.waitFor(() => expect(frames.size).toBe(33), { timeout: 10_000 })
    return { result, started, evaluated }
  } finally {
    release()
    await handle.close()
  }
}
