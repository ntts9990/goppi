import { PassThrough } from "node:stream"

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { createGoppiMcpServer } from "../../src/mcp/tools.js"

type Schema = Record<string, unknown>

/** Zod's JSON Schema 2020-12 of a value as an outputSchema writes it, without `$schema`. */
function zodOutputSchema(schema: z.ZodType): Schema {
  const { $schema: _dialect, ...written } = z.toJSONSchema(schema, {
    io: "output",
    target: "draft-2020-12",
    reused: "inline",
  })
  return written
}

/** Expand local references to a finite tree; a recursion marker represents an already-expanded loop. */
function expandLocalRefs(schema: Schema): unknown {
  const definitions = schema["$defs"] as Schema | undefined
  const expand = (value: unknown, active: ReadonlySet<string>): unknown => {
    if (Array.isArray(value)) return value.map((item) => expand(item, active))
    if (value === null || typeof value !== "object") return value
    const object = value as Schema
    if (typeof object["$ref"] === "string") {
      const reference = object["$ref"] as string
      const prefix = "#/$defs/"
      expect(reference.startsWith(prefix)).toBe(true)
      expect(Object.keys(object)).toEqual(["$ref"])
      const name = reference.slice(prefix.length).replaceAll("~1", "/").replaceAll("~0", "~")
      const definition = definitions?.[name]
      expect(definition).toBeDefined()
      if (active.has(name)) return { recursive: true }
      return expand(definition, new Set([...active, name]))
    }
    return Object.fromEntries(
      Object.entries(object)
        .filter(([key]) => key !== "$defs")
        .map(([key, child]) => [key, expand(child, active)]),
    )
  }
  return expand(schema, new Set())
}

/** The tools one server lists, read over stdio as a client reads them. */
async function advertisedTools(allowExecution: boolean): Promise<Schema[]> {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let buffered = ""
  const answered = new Promise<Schema>((resolve) => {
    stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buffered += chunk
      for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
        const frame = JSON.parse(buffered.slice(0, end)) as Schema
        buffered = buffered.slice(end + 1)
        if (frame["id"] === 1) resolve(frame)
      }
    })
  })
  const handle = serveStdio(
    () =>
      createGoppiMcpServer({
        projectRoot: process.cwd(),
        allowExecution,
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
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      })}\n`,
    )
    const result = (await answered)["result"] as { tools: Schema[]; nextCursor?: string }
    expect(result.nextCursor).toBeUndefined()
    return result.tools
  } finally {
    await handle.close()
  }
}

describe("the JSON value in an outputSchema", () => {
  it("is one definition per z.json() call, so a shared call writes the same schema once", () => {
    const separate = zodOutputSchema(
      z.object({ a: z.record(z.string(), z.json()), b: z.json().nullable() }),
    )
    const value = z.json()
    const shared = zodOutputSchema(
      z.object({ a: z.record(z.string(), value), b: value.nullable() }),
    )
    expect(Object.keys(separate["$defs"] as Schema)).toEqual(["__schema0", "__schema1"])
    expect(Object.keys(shared["$defs"] as Schema)).toEqual(["__schema0"])
    // Follow every local reference in both schemas. They describe the same expanded tree even
    // though the first uses two names for the recursive JSON value and the second uses one.
    expect(expandLocalRefs(separate)).toEqual(expandLocalRefs(shared))
  })

  it("is defined once in every listed outputSchema, as z.json() writes it, for both fields", async () => {
    const [definition] = Object.values(
      zodOutputSchema(z.object({ value: z.json() }))["$defs"] as Schema,
    )
    const reference = { $ref: "#/$defs/__schema0" }
    const tools = [...(await advertisedTools(false)), ...(await advertisedTools(true))]
    expect(tools.length).toBeGreaterThan(16)
    for (const tool of tools) {
      const schema = tool["outputSchema"] as {
        $defs: Schema
        properties: {
          subject: Schema
          next_actions: { items: { properties: { via: { items: { oneOf: Schema[] } } } } }
        }
      }
      const name = String(tool["name"])
      expect(schema.$defs, name).toEqual({ __schema0: definition })
      expect(schema.properties.subject, name).toEqual({ anyOf: [reference, { type: "null" }] })
      const mcpTool = schema.properties.next_actions.items.properties.via.items.oneOf.find(
        (variant) =>
          (variant["properties"] as { kind?: { const?: unknown } } | undefined)?.kind?.const ===
          "mcp_tool",
      ) as { properties: { arguments: Schema } } | undefined
      expect(mcpTool, name).toBeDefined()
      expect(mcpTool?.properties.arguments["additionalProperties"], name).toEqual(reference)
    }
  })
})
