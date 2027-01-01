import assert from "node:assert/strict"
import { spawn } from "node:child_process"

import { MCP_READ_TOOLS } from "./installed-surface.mjs"

/** Raw protocol client: deliberately independent of the server SDK. */
export function openMcpClient(bin, project, { allowExecution = false } = {}) {
  const child = spawn(
    bin,
    ["mcp", "--project", project, ...(allowExecution ? ["--allow-execution"] : [])],
    {
      cwd: project,
      stdio: ["pipe", "pipe", "pipe"],
    },
  )
  let buffered = ""
  let stderr = ""
  let nextId = 0
  const pending = new Map()
  const frames = []
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk
  })
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buffered += chunk
    let newline = buffered.indexOf("\n")
    while (newline >= 0) {
      const frame = JSON.parse(buffered.slice(0, newline))
      assert.equal(frame.jsonrpc, "2.0")
      frames.push(frame)
      buffered = buffered.slice(newline + 1)
      const waiting = pending.get(frame.id)
      if (waiting !== undefined) {
        pending.delete(frame.id)
        clearTimeout(waiting.timer)
        waiting.resolve(frame)
      }
      newline = buffered.indexOf("\n")
    }
  })
  const closed = new Promise((resolveClose, rejectClose) => {
    child.once("error", rejectClose)
    child.once("close", (code, signal) => {
      for (const request of pending.values()) {
        clearTimeout(request.timer)
        request.reject(new Error(`MCP exited before response: ${code}/${signal}`))
      }
      pending.clear()
      resolveClose({ code, signal })
    })
  })
  return {
    frames,
    async request(method, params = {}) {
      const id = ++nextId
      const response = new Promise((resolveResponse, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          child.kill("SIGKILL")
          reject(new Error("MCP response timed out"))
        }, 60_000)
        pending.set(id, { resolve: resolveResponse, reject, timer })
      })
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        })}\n`,
      )
      return response
    },
    async close(signal) {
      if (signal === undefined) child.stdin.end()
      else child.kill(signal)
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000)
      try {
        const exit = await closed
        assert.equal(exit.code, 0, stderr)
        assert.equal(stderr, "")
        assert.equal(buffered, "")
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

export async function assertPackedMcpReads(bin, project, packageVersion) {
  const client = openMcpClient(bin, project)
  try {
    const discovery = await client.request("server/discover")
    assert.equal(discovery.result.resultType, "complete")
    assert.deepEqual(discovery.result._meta["io.modelcontextprotocol/serverInfo"], {
      name: "goppi",
      version: packageVersion,
    })
    const listed = await client.request("tools/list")
    assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), MCP_READ_TOOLS)
    const read = await client.request("tools/call", { name: "goppi_list_runs", arguments: {} })
    assert.equal(read.result.resultType, "complete")
    // Every result is the agent result envelope, whose subject is the read model.
    assert.equal(read.result.structuredContent.schema, "goppi.agent_result.v1")
    // R2: the text parses to the structured result and holds no raw control or separator.
    assert.deepEqual(JSON.parse(read.result.content[0].text), read.result.structuredContent)
    assert.doesNotMatch(read.result.content[0].text, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
    assert.equal(read.result.structuredContent.subject.data.schema, "goppi.run_list_result.v1")
    const state = await client.request("tools/call", {
      name: "goppi_get_execution_state",
      arguments: { run_alias: "missing-state-query" },
    })
    // An unknown alias is a tool error that still names its unknown state and its next action.
    assert.equal(state.result.isError, true)
    assert.equal(state.result.structuredContent.error.code, "run_not_found")
    assert.equal(state.result.structuredContent.next_actions[0].action, "list_runs")
    const stateData = state.result.structuredContent.subject.data
    assert.equal(stateData.schema, "goppi.execution_state.v1")
    assert.equal(stateData.fresh_attempts_started, 0)
    assert.equal(stateData.result_record, "unavailable")
    assert.equal(stateData.decision, null)

    assert.deepEqual(read.result.structuredContent.subject.data.items, [])
    const external = await client.request("tools/call", {
      name: "goppi_list_external",
      arguments: {},
    })
    assert.equal(external.result.structuredContent.operation, "external.list")
    assert.deepEqual(external.result.structuredContent.subject.items, [])
    const denied = await client.request("tools/call", {
      name: "goppi_evaluate_plan",
      arguments: { plan: "demo", run_alias: "demo" },
    })
    assert.ok(denied.error)
  } finally {
    await client.close()
  }
}
