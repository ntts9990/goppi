import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { z } from "zod"

import { agentTools } from "../src/application/agent-surface/tools.js"

export const MCP_TOOL_TABLE_START = "<!-- goppi:mcp-tools:start -->"
export const MCP_TOOL_TABLE_END = "<!-- goppi:mcp-tools:end -->"

const cell = (value: string): string => value.replaceAll("|", "\\|").replaceAll("\n", " ")

/** Derive the published names, arguments and result descriptions from the registered tools. */
export function renderMcpToolTable(): string {
  const rows = agentTools(true).map((tool) => {
    const schema = z.toJSONSchema(tool.input, { io: "input", target: "draft-2020-12" })
    const required = new Set(schema.required ?? [])
    const argumentsCell =
      Object.keys(schema.properties ?? {})
        .map((name) => `${required.has(name) ? "" : "optional "}\`${name}\``)
        .join(", ") || "none"
    const returnsAt = tool.description.lastIndexOf("Returns ")
    if (returnsAt < 0) throw new TypeError(`MCP_TOOL_RESULT_DESCRIPTION_MISSING:${tool.name}`)
    const resultText = tool.description.slice(returnsAt + "Returns ".length)
    const result = resultText.charAt(0).toUpperCase() + resultText.slice(1)
    return `| \`${tool.name}\` | ${argumentsCell} | ${cell(result)}${tool.profile === "execution" ? " (execution profile only)" : ""} |`
  })
  return ["| Tool | Arguments | Result |", "| --- | --- | --- |", ...rows].join("\n")
}

export function replaceMcpToolTable(document: string): string {
  const start = document.indexOf(MCP_TOOL_TABLE_START)
  const end = document.indexOf(MCP_TOOL_TABLE_END)
  if (
    start < 0 ||
    end < start ||
    document.indexOf(MCP_TOOL_TABLE_START, start + 1) >= 0 ||
    document.indexOf(MCP_TOOL_TABLE_END, end + 1) >= 0
  )
    throw new TypeError("MCP_TOOL_TABLE_MARKERS_INVALID")
  return `${document.slice(0, start + MCP_TOOL_TABLE_START.length)}\n${renderMcpToolTable()}\n${document.slice(end)}`
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv[2] !== "--write") throw new TypeError("Use --write to update docs/MCP.md")
  const path = fileURLToPath(new URL("../docs/MCP.md", import.meta.url))
  await writeFile(path, replaceMcpToolTable(await readFile(path, "utf8")))
}
