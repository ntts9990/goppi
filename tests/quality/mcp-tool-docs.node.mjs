import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { register } from "tsx/esm/api"

register({ tsconfig: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)) })
const { MCP_TOOL_TABLE_START, MCP_TOOL_TABLE_END, replaceMcpToolTable } = await import(
  "../../scripts/mcp-tool-table.ts"
)

test("the committed MCP tool table is generated from the registry", () => {
  const document = readFileSync(new URL("../../docs/MCP.md", import.meta.url), "utf8")
  assert.ok(document.includes(MCP_TOOL_TABLE_START))
  assert.ok(document.includes(MCP_TOOL_TABLE_END))
  assert.equal(document, replaceMcpToolTable(document))
})

test("table generation refuses missing or repeated edit markers", () => {
  assert.throws(() => replaceMcpToolTable("no markers"), /MCP_TOOL_TABLE_MARKERS_INVALID/u)
  assert.throws(
    () =>
      replaceMcpToolTable(
        `${MCP_TOOL_TABLE_START}\n${MCP_TOOL_TABLE_START}\n${MCP_TOOL_TABLE_END}`,
      ),
    /MCP_TOOL_TABLE_MARKERS_INVALID/u,
  )
  assert.throws(
    () =>
      replaceMcpToolTable(`${MCP_TOOL_TABLE_START}\n${MCP_TOOL_TABLE_END}\n${MCP_TOOL_TABLE_END}`),
    /MCP_TOOL_TABLE_MARKERS_INVALID/u,
  )
})

test("current user guides do not advertise retired MCP tool names", () => {
  const retired = /\bgoppi_(?:evaluate|get_world_attempt|get_world_observation)\b/u
  for (const path of ["../../README.md", "../../README.ko.md", "../../docs/MCP.md"]) {
    const document = readFileSync(new URL(path, import.meta.url), "utf8")
    assert.doesNotMatch(document, retired, path)
  }
})
