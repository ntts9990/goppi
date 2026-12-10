import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { once } from "node:events"
import { describe, expect, it } from "vitest"

const SCRIPT = "scripts/diagnose-directional-design.ts"
const REQUEST_SCHEMA = "goppi.directional_design_request.v1"
const MAX_INPUT_BYTES = 65_536

describe("directional design diagnostic process", () => {
  it("emits one deterministic JSON document for a valid request", async () => {
    const request = JSON.stringify({
      schema: REQUEST_SCHEMA,
      designs: [
        {
          planned_cases: 20,
          alpha: 0.05,
          discordance_probability: 0.3,
          effect: 0.1,
        },
      ],
    })

    const first = await runScript(request)
    const second = await runScript(request)

    expect(first).toMatchObject({ code: 0, signal: null, stderr: "" })
    expect(second).toMatchObject({ code: 0, signal: null, stderr: "" })
    expect(first.stdout).toBe(second.stdout)
    expect(first.stdout.trimStart().startsWith("{")).toBe(true)
    expect(first.stdout.trimEnd().endsWith("}")).toBe(true)
    expect(JSON.parse(first.stdout)).toMatchObject({
      schema: "goppi.directional_design_diagnostics.v1",
      scope: "policy_v1_directional_mid_p_component_only",
      authority: {
        confirmation_authorized: false,
        merge_authorized: false,
        revert_authorized: false,
      },
      diagnostics: [{ design: { planned_cases: 20 }, minimum_discordance: 4 }],
    })
  })

  it.each([
    ["malformed JSON", '{"canary":"MALFORMED_SECRET"'],
    [
      "invalid request",
      JSON.stringify({ schema: REQUEST_SCHEMA, designs: [], canary: "INVALID_SECRET" }),
    ],
  ])("fails safely for %s", async (_label, input) => {
    const result = await runScript(input)

    expect(result.code).toBe(1)
    expect(result.signal).toBeNull()
    expect(result.stdout).toBe("")
    expect(result.stderr.length).toBeGreaterThan(0)
    expect(result.stderr).not.toContain("MALFORMED_SECRET")
    expect(result.stderr).not.toContain("INVALID_SECRET")
    expect(result.stderr).not.toContain(input)
  })

  it("accepts valid JSON at exactly the 64 KiB input limit", async () => {
    const request = JSON.stringify({
      schema: REQUEST_SCHEMA,
      designs: [
        {
          planned_cases: 4,
          alpha: 0.05,
          discordance_probability: 0.4,
          effect: 0.1,
        },
      ],
    })
    const input = request + " ".repeat(MAX_INPUT_BYTES - Buffer.byteLength(request))

    expect(Buffer.byteLength(input)).toBe(MAX_INPUT_BYTES)
    const result = await runScript(input)

    expect(result).toMatchObject({ code: 0, signal: null, stderr: "" })
    expect(JSON.parse(result.stdout)).toMatchObject({
      schema: "goppi.directional_design_diagnostics.v1",
      diagnostics: [{ design: { planned_cases: 4 } }],
    })
  })

  it("rejects more than 64 KiB promptly without waiting for EOF", async () => {
    const child = startScript()
    child.stdin.on("error", () => undefined)
    child.stdin.write(Buffer.alloc(MAX_INPUT_BYTES + 1, "x"))

    const result = await collect(child, 30_000)

    expect(result.code).toBe(1)
    expect(result.signal).toBeNull()
    expect(result.stdout).toBe("")
    expect(result.stderr.length).toBeGreaterThan(0)
    expect(result.stderr).not.toContain("xxxxxxxx")
  }, 35_000)
})

function runScript(input: string): Promise<ProcessResult> {
  const child = startScript()
  child.stdin.end(input)
  return collect(child, 30_000)
}

function startScript(): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, ["--import", "tsx", SCRIPT], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
  })
}

type ProcessResult = Readonly<{
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}>

async function collect(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<ProcessResult> {
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
  })
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })

  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const [code, signal] = await Promise.race([
      once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error("directional diagnostic process timed out")),
          timeoutMs,
        )
      }),
    ])
    return { code, signal, stdout, stderr }
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close")
      child.kill("SIGKILL")
      await closed
    }
  }
}
