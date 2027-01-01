import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { declareExternal } from "../../src/application/offline-assessment/external-run/service.js"
import { MCP_INPUT_BUFFER_BYTES, MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

const packageJson = JSON.parse(
  await readFile(new URL("../../package.json", import.meta.url), "utf8"),
) as { version: string }

const children = new Set<ChildProcessWithoutNullStreams>()

/**
 * Watches one request for a hung server. It sits under the suite's own timeout so a
 * stuck child is named as such instead of surfacing as an anonymous test timeout, and
 * above the slowest boot a loaded runner produces so a busy machine is not called hung.
 */
const MCP_RESPONSE_TIMEOUT_MS = 20_000

afterEach(async () => {
  await Promise.all(
    [...children].map(async (child) => {
      child.stdin.end()
      await exited(child)
    }),
  )
  children.clear()
})

/**
 * Every case starts one or more real MCP servers as `node --import tsx` children over
 * stdio, and a server boot -- not the protocol exchange -- is what dominates a case.
 * Cases that boot multiple servers need room for startup on a busy runner. The 45 s timeout
 * is deliberately not the publication scan's own 30 s stop, so a
 * stalled scan surfaces as its own named error rather than racing this timeout.
 */
describe("MCP 2026-07-28 stdio protocol", { timeout: 45_000 }, () => {
  it("lists and reads external imports without exposing private case material", async () => {
    const project = await temporaryDirectory("goppi-mcp-external-")
    const spec = {
      schema: "goppi.external_run_spec.v1",
      import_alias: "pipe-check",
      plan: { shape: "single_stage", stage: "same_batch", split: "explore" },
      runner: {
        profile: "external_declared_v1",
        runner_name: "synthetic-runner",
        model_route: "none",
        human_in_loop: "none",
        identity_assurance: "declared",
      },
      arms: {
        baseline: { kind: "opaque_label", value: "base" },
        candidate: { kind: "opaque_label", value: "candidate" },
      },
      cases: [
        {
          case_id: "case-a",
          instruction: "Inspect the pipe.",
          private_material: "private synthetic answer",
          verifier_source: "process.stdout.write('synthetic')",
          control_pass: "pass",
          control_fail: "fail",
        },
      ],
      repeats: 1,
      policy: {
        attempt_policy: "declared_selection",
        max_infra_retries: 0,
        invariant_mismatch: "record",
        nonce_pointer: null,
        answer_pointer: "/answer",
        treatment_pointer: "/revision",
        invariant_pointer: null,
        invariant_expected: null,
        forbidden_pointers: [],
      },
    }
    await writeFile(join(project, "spec.json"), JSON.stringify(spec), { mode: 0o600 })
    await declareExternal(project, "spec.json")
    const server = startServer(project)
    const tools = resultRecord(await request(server, rpc(1, "tools/list", {})))["tools"] as Record<
      string,
      unknown
    >[]
    for (const name of ["goppi_list_external", "goppi_get_external"]) {
      const tool = tools.find((item) => item["name"] === name)
      expect(tool).toMatchObject({ annotations: { readOnlyHint: true, destructiveHint: false } })
    }
    const listed = resultRecord(
      await request(server, rpc(2, "tools/call", { name: "goppi_list_external", arguments: {} })),
    )
    expect(listed["structuredContent"]).toMatchObject({
      operation: "external.list",
      status: "complete",
      subject: { items: [{ import_alias: "pipe-check" }] },
    })
    const shown = resultRecord(
      await request(
        server,
        rpc(3, "tools/call", {
          name: "goppi_get_external",
          arguments: { import_alias: "pipe-check" },
        }),
      ),
    )
    expect(shown["structuredContent"]).toMatchObject({
      operation: "external.get",
      status: "complete",
      subject: {
        state: "pending_human_review",
        identity_assurance: "declared",
        execution_observed_by_goppi: false,
      },
    })
    expect(JSON.stringify(shown)).not.toContain("private synthetic answer")
    expect(JSON.stringify(shown)).not.toContain("verifier_source")
    const absent = resultRecord(
      await request(
        server,
        rpc(4, "tools/call", { name: "goppi_get_external", arguments: { import_alias: "absent" } }),
      ),
    )
    expect(absent["structuredContent"]).toMatchObject({
      operation: "external.get",
      status: "not_found",
      error: { code: "external_import_not_found" },
    })
  })
  it("advertises ten strict read tools and gates evaluation at startup", async () => {
    const project = await temporaryDirectory("goppi-mcp-list-")
    const readOnly = startServer(project)
    const readList = await request(readOnly, rpc(1, "tools/list", {}))
    const readTools = resultRecord(readList)["tools"] as Record<string, unknown>[]

    expect(readTools.map((tool) => tool["name"])).toEqual([
      "goppi_inspect_project",
      "goppi_get_world_check",
      "goppi_list_tasks",
      "goppi_get_task",
      "goppi_list_external",
      "goppi_get_external",
      "goppi_validate_plan",
      "goppi_list_runs",
      "goppi_get_run",
      "goppi_get_execution_state",
    ])
    for (const tool of readTools) {
      const schema = tool["inputSchema"] as Record<string, unknown>
      expect(JSON.stringify(schema)).not.toContain("http://")
      expect(Object.keys((schema["properties"] as Record<string, unknown>) ?? {})).not.toContain(
        "project",
      )
    }
    const getRunTool = readTools.find((tool) => tool["name"] === "goppi_get_run")
    if (getRunTool === undefined) throw new TypeError("MCP_GET_RUN_TOOL_MISSING")
    expect(getRunTool["description"]).toContain("locally authenticated stored result")
    expect(getRunTool["description"]).toContain("data.storage_state=complete")
    expect(getRunTool["description"]).toContain("data.view.evidence_scope")
    expect(getRunTool["description"]).not.toContain("verified result")
    const getRunProperties = (getRunTool["inputSchema"] as Record<string, unknown>)[
      "properties"
    ] as Record<string, Record<string, unknown>>
    expect(getRunProperties["include_attempts"]?.["type"]).toBe("boolean")
    const executionStateTool = readTools.find(
      (tool) => tool["name"] === "goppi_get_execution_state",
    )
    if (executionStateTool === undefined) throw new TypeError("MCP_EXECUTION_STATE_TOOL_MISSING")
    expect(executionStateTool["description"]).toContain("stored result record")
    expect(executionStateTool["description"]).toContain("goppi_get_run")
    expect(executionStateTool["description"]).not.toContain("verified result")
    const executionStateProperties = (executionStateTool["inputSchema"] as Record<string, unknown>)[
      "properties"
    ] as Record<string, unknown>
    expect(executionStateProperties).not.toHaveProperty("include_attempts")
    const discovery = await request(readOnly, rpc(3, "server/discover", {}))
    const instructions = String(resultRecord(discovery)["instructions"])
    expect(instructions).toContain("the one project this server was started with")
    // Codex asks that the first 512 characters stand alone: they keep the authority boundary.
    expect(instructions.slice(0, 512)).toContain("never merge, deploy or approval authority")
    expect(instructions.slice(0, 512)).toContain("only after an explicit user decision")
    // A read result may name a CLI command, such as goppi task evaluate, that cannot be undone.
    expect(instructions).toContain("permission to run anything, by tool or CLI")
    // The tool list is fixed at startup, so no list change is ever announced.
    expect(resultRecord(discovery)["capabilities"]).toMatchObject({ tools: { listChanged: false } })
    expect(resultRecord(discovery)["_meta"]).toMatchObject({
      "io.modelcontextprotocol/serverInfo": {
        name: "goppi",
        version: packageJson.version,
      },
    })
    const listed = resultRecord(
      await request(
        readOnly,
        rpc(4, "tools/call", {
          name: "goppi_list_runs",
          arguments: {},
        }),
      ),
    )
    // Every result is the agent result envelope, and its text is that envelope's JSON.
    expect(listed["content"]).toEqual([
      { type: "text", text: JSON.stringify(listed["structuredContent"]) },
    ])
    expect(listed["structuredContent"]).toMatchObject({
      schema: "goppi.agent_result.v1",
      operation: "run.list",
      status: "complete",
      summary: "Stored runs: 0 (complete)",
    })

    // An unknown alias is a tool error (Q-4) whose subject still states the unknown state.
    const executionState = resultRecord(
      await request(
        readOnly,
        rpc(5, "tools/call", {
          name: "goppi_get_execution_state",
          arguments: { run_alias: "absent-run" },
        }),
      ),
    )
    expect(executionState["isError"]).toBe(true)
    expect(executionState["structuredContent"]).toMatchObject({
      status: "not_found",
      error: { code: "run_not_found" },
      subject: {
        data: {
          schema: "goppi.execution_state.v1",
          result_record: "unavailable",
          decision: null,
          fresh_attempts_started: 0,
          activity: "unknown",
          resume_possible: "unknown",
        },
      },
    })

    const defaultRun = resultRecord(
      await request(
        readOnly,
        rpc(6, "tools/call", {
          name: "goppi_get_run",
          arguments: { run_alias: "absent-run" },
        }),
      ),
    )
    expect(defaultRun["structuredContent"]).toMatchObject({
      subject: { data: { schema: "goppi.run_get_result.v1" } },
    })
    expect(defaultRun["structuredContent"]).not.toHaveProperty("subject.data.attempt_diagnostics")
    const optedInRun = resultRecord(
      await request(
        readOnly,
        rpc(7, "tools/call", {
          name: "goppi_get_run",
          arguments: { run_alias: "absent-run", include_attempts: true },
        }),
      ),
    )
    expect(optedInRun["structuredContent"]).toMatchObject({
      subject: {
        data: {
          schema: "goppi.run_get_result.v2",
          attempt_diagnostics: { status: "unavailable" },
        },
      },
    })
    const invalidStateInput = resultRecord(
      await request(
        readOnly,
        rpc(8, "tools/call", {
          name: "goppi_get_execution_state",
          arguments: { run_alias: "absent-run", include_attempts: true },
        }),
      ),
    )
    expect(invalidStateInput["isError"]).toBe(true)
    expect(invalidStateInput["structuredContent"]).toMatchObject({
      error: { code: "MCP_INPUT_INVALID" },
      next_actions: [{ action: "edit_input" }],
    })
    expect(JSON.stringify(invalidStateInput["content"])).toContain(
      "an argument this tool does not take",
    )
    const invalidGetInput = resultRecord(
      await request(
        readOnly,
        rpc(9, "tools/call", {
          name: "goppi_get_run",
          arguments: { run_alias: "absent-run", include_attempts: "true" },
        }),
      ),
    )
    expect(invalidGetInput["isError"]).toBe(true)
    expect(JSON.stringify(invalidGetInput["content"])).toContain("expected boolean")

    const unavailableEvaluation = errorRecord(
      await request(
        readOnly,
        rpc(10, "tools/call", {
          name: "goppi_evaluate_plan",
          arguments: { plan: `sha256:${"a".repeat(64)}`, run_alias: "read-only-run" },
        }),
      ),
    )
    expect(unavailableEvaluation["code"]).toEqual(expect.any(Number))
    expect(String(unavailableEvaluation["message"])).toContain("not found")

    const enabled = startServer(project, true)
    const enabledList = await request(enabled, rpc(2, "tools/list", {}))
    const enabledTools = resultRecord(enabledList)["tools"] as Record<string, unknown>[]
    expect(enabledTools.map((tool) => tool["name"])).toEqual([
      "goppi_inspect_project",
      "goppi_get_world_check",
      "goppi_list_tasks",
      "goppi_get_task",
      "goppi_list_external",
      "goppi_get_external",
      "goppi_validate_plan",
      "goppi_list_runs",
      "goppi_get_run",
      "goppi_get_execution_state",
      "goppi_evaluate_plan",
    ])
    const retired = errorRecord(
      await request(
        enabled,
        rpc(11, "tools/call", {
          name: "goppi_evaluate",
          arguments: { plan: "absent-plan", run_alias: "absent-run" },
        }),
      ),
    )
    expect(String(retired["message"])).toContain("not found")
  })

  it.each(["2025-06-18", "2025-11-25"])(
    "serves %s clients with read-only tool discovery and reads",
    async (protocolVersion) => {
      const project = await temporaryDirectory("goppi-mcp-legacy-")
      const legacy = startServer(project)
      const initialized = resultRecord(
        await request(legacy, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion,
            capabilities: {},
            clientInfo: { name: "legacy-test", version: "1" },
          },
        }),
      )
      expect(initialized["protocolVersion"]).toBe(protocolVersion)
      expect(initialized["capabilities"]).toMatchObject({ tools: { listChanged: false } })
      legacy.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      )

      const tools = resultRecord(await request(legacy, legacyRpc(2, "tools/list", {})))[
        "tools"
      ] as Record<string, unknown>[]
      expect(tools.map((tool) => tool["name"])).toEqual([
        "goppi_inspect_project",
        "goppi_get_world_check",
        "goppi_list_tasks",
        "goppi_get_task",
        "goppi_list_external",
        "goppi_get_external",
        "goppi_validate_plan",
        "goppi_list_runs",
        "goppi_get_run",
        "goppi_get_execution_state",
      ])
      for (const tool of tools) {
        const output = tool["outputSchema"] as Record<string, unknown>
        expect(output).toMatchObject({ type: "object" })
        expect(output).not.toHaveProperty("$schema")
        expect(JSON.stringify(output)).not.toContain('"$ref":"http')
      }
      const modern = startServer(project)
      const modernTools = resultRecord(await request(modern, rpc(5, "tools/list", {})))[
        "tools"
      ] as Record<string, unknown>[]
      expect(tools.map((tool) => tool["outputSchema"])).toEqual(
        modernTools.map((tool) => tool["outputSchema"]),
      )
      const inspection = resultRecord(
        await request(
          legacy,
          legacyRpc(3, "tools/call", { name: "goppi_inspect_project", arguments: {} }),
        ),
      )
      expect(inspection["isError"]).not.toBe(true)
      expect(JSON.stringify(inspection)).toContain('"evaluation_available":false')
      const stillLegacy = resultRecord(await request(legacy, rpc(4, "tools/list", {})))
      expect(stillLegacy["resultType"]).toBeUndefined()
      expect(Array.isArray(stillLegacy["tools"])).toBe(true)
    },
  )

  it.each([
    {
      name: "incomplete modern envelope",
      meta: { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION },
      errorCode: -32602,
    },
    {
      name: "older version claim",
      meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" },
      errorCode: -32022,
    },
  ])(
    "rejects initialize with $name before selecting a connection era",
    async ({ meta, errorCode }) => {
      const project = await temporaryDirectory("goppi-mcp-invalid-init-")
      const server = startServer(project)
      const rejected = await request(server, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "downgrade-test", version: "1" },
          _meta: meta,
        },
      })
      expect(errorRecord(rejected)["code"]).toBe(errorCode)
      expect(resultRecord(await request(server, rpc(2, "tools/list", {})))["resultType"]).toBe(
        "complete",
      )
    },
  )

  it("validates modern envelopes and never downgrades a modern connection", async () => {
    const project = await temporaryDirectory("goppi-mcp-meta-")
    const modernThenLegacy = startServer(project)
    expect(
      resultRecord(await request(modernThenLegacy, rpc(1, "tools/list", {})))["resultType"],
    ).toBe("complete")
    const missingEnvelope = await request(modernThenLegacy, legacyRpc(7, "tools/list", {}))
    expect(errorRecord(missingEnvelope)["code"]).toBe(-32602)
    const missingCapabilities = await request(modernThenLegacy, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION } },
    })
    expect(errorRecord(missingCapabilities)["code"]).toBe(-32602)
    const malformedVersion = await request(modernThenLegacy, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": 2025,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    })
    expect(errorRecord(malformedVersion)["code"]).toBe(-32602)
    const initializeResponse = await request(modernThenLegacy, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "legacy-test", version: "1" },
      },
    })
    expect(errorRecord(initializeResponse)["code"]).toBe(-32022)
    expect(
      resultRecord(await request(modernThenLegacy, rpc(3, "tools/list", {})))["resultType"],
    ).toBe("complete")

    const modernThenOldThenModern = startServer(project)
    expect(
      resultRecord(await request(modernThenOldThenModern, rpc(4, "tools/list", {})))["resultType"],
    ).toBe("complete")
    const oldResponse = await request(
      modernThenOldThenModern,
      rpc(5, "tools/list", {}, { protocolVersion: "2025-11-25" }),
    )
    expect(errorRecord(oldResponse)["code"]).toBe(-32022)
    expect(
      resultRecord(await request(modernThenOldThenModern, rpc(6, "tools/list", {})))["resultType"],
    ).toBe("complete")

    const modern = startServer(project)
    const modernResponse = await request(
      modern,
      rpc(3, "tools/list", {}, { includeClientInfo: false, extension: true }),
    )
    expect(resultRecord(modernResponse)["resultType"]).toBe("complete")
  })

  it("keeps tool input errors on the tool-result path without invoking execution", async () => {
    const project = await temporaryDirectory("goppi-mcp-input-")
    const server = startServer(project)
    const response = await request(
      server,
      rpc(1, "tools/call", {
        name: "goppi_get_run",
        arguments: { run_alias: "bad alias", project: "/private/path" },
      }),
    )
    const result = resultRecord(response)
    expect(result["resultType"]).toBe("complete")
    expect(result["isError"]).toBe(true)
    // The error names the tool's own arguments and its code, never the caller's invented one.
    expect(result["structuredContent"]).toMatchObject({
      status: "refused",
      error: { code: "MCP_INPUT_INVALID", category: "input_invalid", retryable: "after_change" },
      next_actions: [{ action: "edit_input", via: [{ kind: "none" }] }],
    })
    expect(JSON.stringify(result)).not.toContain("/private/path")

    const emptyCursor = resultRecord(
      await request(
        server,
        rpc(2, "tools/call", {
          name: "goppi_list_runs",
          arguments: { cursor: "" },
        }),
      ),
    )
    expect(emptyCursor["isError"]).toBe(true)
    expect(emptyCursor["structuredContent"]).toMatchObject({ error: { code: "MCP_INPUT_INVALID" } })
  })

  it("returns a validated sealed read result and reflects the startup execution gate", async () => {
    const project = await temporaryDirectory("goppi-mcp-inspect-")
    const server = startServer(project)
    const response = await request(
      server,
      rpc(1, "tools/call", { name: "goppi_inspect_project", arguments: {} }),
    )
    const result = resultRecord(response)
    const structured = result["structuredContent"] as Record<string, unknown>
    const subject = structured["subject"] as Record<string, unknown>
    const data = subject["data"] as Record<string, unknown>
    const capabilities = data["capabilities"] as Record<string, unknown>

    expect(result["resultType"]).toBe("complete")
    expect(structured["schema"]).toBe("goppi.agent_result.v1")
    expect(subject["schema"]).toBe("goppi.command_result.v1")
    expect(capabilities["evaluation_available"]).toBe(false)
    expect(JSON.stringify(result)).not.toContain(project)
  })

  it.each([false, true])(
    "rejects every symlink project-root spelling before serving protocol traffic (execution=%s)",
    async (allowExecution) => {
      const project = await temporaryDirectory("goppi-mcp-project-")
      const holder = await temporaryDirectory("goppi-mcp-project-link-")
      const linkedProject = join(holder, "project")
      await symlink(project, linkedProject, "dir")
      const ancestor = join(holder, "ancestor")
      await symlink(dirname(project), ancestor, "dir")
      const ancestorProject = join(ancestor, basename(project))

      const realRoot = startServer(project, allowExecution)
      expect(resultRecord(await request(realRoot, rpc(1, "tools/list", {})))["resultType"]).toBe(
        "complete",
      )
      const relativeRoot = startServer(relative(process.cwd(), project), allowExecution)
      expect(
        resultRecord(await request(relativeRoot, rpc(2, "tools/list", {})))["resultType"],
      ).toBe("complete")

      for (const aliasRoot of ["/tmp", "/var/tmp"]) {
        const physicalRoot = await realpath(aliasRoot)
        if (physicalRoot === aliasRoot) continue
        const aliasProject = await mkdtemp(join(aliasRoot, "goppi-mcp-static-alias-"))
        const physicalProject = await realpath(aliasProject)
        try {
          for (const projectRoot of [aliasProject, physicalProject]) {
            const server = startServer(projectRoot, allowExecution)
            expect(
              resultRecord(await request(server, rpc(3, "tools/list", {})))["resultType"],
            ).toBe("complete")
          }
          const mutableLink = join(aliasProject, "mutable-link")
          await symlink(dirname(project), mutableLink, "dir")
          for (const projectRoot of [
            join(mutableLink, basename(project)),
            join(physicalProject, "mutable-link", basename(project)),
          ]) {
            await expectStartupRefusal(projectRoot, allowExecution)
          }
        } finally {
          await rm(aliasProject, { recursive: true, force: true })
        }
      }

      for (const projectRoot of [
        linkedProject,
        `${linkedProject}/`,
        `${linkedProject}/.`,
        ancestorProject,
        relative(process.cwd(), ancestorProject),
      ]) {
        await expectStartupRefusal(projectRoot, allowExecution)
      }
      expect(await readdir(project)).toEqual([])
      expect((await readdir(holder)).sort()).toEqual(["ancestor", "project"])
    },
  )

  it("configures the bounded input transport", () => {
    expect(MCP_INPUT_BUFFER_BYTES).toBe(262_144)
  })

  it("closes on an oversized inbound frame with sanitized stderr and no partial response", async () => {
    const project = await temporaryDirectory("goppi-mcp-oversized-")
    const server = startServer(project)
    let stdout = ""
    let stderr = ""
    server.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    server.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    server.stdin.write(
      `${JSON.stringify(rpc(1, "tools/list", { padding: "x".repeat(MCP_INPUT_BUFFER_BYTES) }))}\n`,
    )
    await exited(server)

    expect(server.exitCode).toBe(2)
    expect(stdout).toBe("")
    expect(stderr).toBe("goppi mcp: MCP_INTERNAL_ERROR\n")
  })
})

function startServer(project: string, allowExecution = false): ChildProcessWithoutNullStreams {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "tests/mcp/fixtures/server-entry.ts",
      "--project",
      project,
      ...(allowExecution ? ["--allow-execution"] : []),
    ],
    { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] },
  )
  children.add(child)
  return child
}

async function expectStartupRefusal(project: string, allowExecution: boolean): Promise<void> {
  const server = startServer(project, allowExecution)
  let stdout = ""
  let stderr = ""
  server.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
  })
  server.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })
  server.stdin.end()
  await exited(server)
  expect(server.exitCode).toBe(3)
  expect(stdout).toBe("")
  expect(stderr).toBe("goppi mcp: MCP_PROJECT_INVALID\n")
  expect(stderr).not.toContain(project)
}

async function request(
  child: ChildProcessWithoutNullStreams,
  message: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = message["id"]
  child.stdin.write(`${JSON.stringify(message)}\n`)
  return new Promise((resolveResponse, rejectResponse) => {
    let buffered = ""
    const timeout = setTimeout(
      () => rejectResponse(new Error("MCP_RESPONSE_TIMEOUT")),
      MCP_RESPONSE_TIMEOUT_MS,
    )
    const onData = (chunk: Buffer): void => {
      buffered += chunk.toString("utf8")
      const lines = buffered.split("\n")
      buffered = lines.pop() ?? ""
      for (const line of lines) {
        if (line.length === 0) continue
        const parsed = JSON.parse(line) as Record<string, unknown>
        if (parsed["id"] !== id) continue
        clearTimeout(timeout)
        child.stdout.removeListener("data", onData)
        resolveResponse(parsed)
      }
    }
    child.stdout.on("data", onData)
    child.once("error", rejectResponse)
  })
}

function rpc(
  id: number,
  method: string,
  params: Record<string, unknown>,
  options: Readonly<{
    protocolVersion?: string
    includeClientInfo?: boolean
    extension?: boolean
  }> = {},
) {
  return {
    jsonrpc: "2.0",
    id,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": options.protocolVersion ?? MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
        ...(options.includeClientInfo === false
          ? {}
          : { "io.modelcontextprotocol/clientInfo": { name: "goppi-test", version: "1" } }),
        ...(options.extension ? { "example.extension/value": true } : {}),
      },
    },
  }
}

function legacyRpc(id: number, method: string, params: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, method, params }
}

function resultRecord(response: Record<string, unknown>): Record<string, unknown> {
  const result = response["result"]
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new TypeError("MCP_RESULT_MISSING")
  }
  return result as Record<string, unknown>
}

function errorRecord(response: Record<string, unknown>): Record<string, unknown> {
  const error = response["error"]
  if (typeof error !== "object" || error === null || Array.isArray(error)) {
    throw new TypeError(`MCP_ERROR_MISSING:${JSON.stringify(response)}`)
  }
  return error as Record<string, unknown>
}

async function exited(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return
  await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()))
}
