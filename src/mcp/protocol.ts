export const MCP_PROTOCOL_VERSION = "2026-07-28" as const
export const MCP_INPUT_BUFFER_BYTES = 262_144
export const MCP_FRAME_BYTES = 1_048_576
const MCP_FRAME_HEADROOM_BYTES = MCP_INPUT_BUFFER_BYTES + 16_384

export function fitsMcpFrame(value: unknown): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(value), "utf8") <= MCP_FRAME_BYTES - MCP_FRAME_HEADROOM_BYTES
    )
  } catch {
    return false
  }
}

export function safeMcpDiagnostic(error: unknown): string {
  if (error instanceof McpServerError) return error.code
  return "MCP_INTERNAL_ERROR"
}

/** A server diagnostic for standard error; a tool call's failure is an agent result instead. */
export class McpServerError extends Error {
  readonly code: "MCP_ARGUMENTS_INVALID" | "MCP_PROJECT_INVALID" | "MCP_SHUTDOWN_TIMEOUT"

  constructor(code: McpServerError["code"]) {
    super(code)
    this.name = "McpServerError"
    this.code = code
  }
}
