import { spawn } from "node:child_process"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

/** What the sandbox shows of the host. Everything else, the home directory first, is not there. */
export type Sandbox = Readonly<{
  /** The installed goppi checkout that the study measures. Read-only. */
  goppi: string
  /** The arguments that make Node.js run its command line. Paths are inside the sandbox. */
  cli: readonly string[]
  /** The goppi project of the command. */
  project: string
  /** Where goppi writes an export, because it refuses a place inside the project. */
  output?: string
}>
export type Model = Readonly<{
  /** The socket of the gate. */
  socketPath: string
  /** The port at which goppi expects the model server on 127.0.0.1. */
  port: number
  /** Environment variables for this command, for example the credential that Pi asks for. */
  environment: Readonly<Record<string, string>>
}>

const ENTRY = fileURLToPath(new URL("./sandbox-entry.mjs", import.meta.url))
const NODE_INSTALLATION = dirname(dirname(process.execPath))
/** Where a command finds its goppi project. */
export const PROJECT_IN_SANDBOX = "/project"
const OUTPUT_LIMIT = 32 * 1024 * 1024

/**
 * The bubblewrap arguments for one goppi command. The command has its own network namespace with no
 * interface but loopback, so a request to any other address cannot leave. Every project appears at
 * the same path, so that two runs differ in nothing that goppi records.
 */
export function sandboxArguments(sandbox: Sandbox, model?: Model): string[] {
  const readOnly = (from: string, to = from) => ["--ro-bind", from, to]
  return [
    ...["--unshare-net", "--unshare-pid", "--unshare-ipc", "--die-with-parent", "--new-session"],
    ...["/usr", "/etc"].flatMap((path) => readOnly(path)),
    ...["--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib"],
    ...["--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev"],
    ...["--tmpfs", "/tmp", "--dir", "/tmp/home"],
    ...readOnly(NODE_INSTALLATION, "/node"),
    ...readOnly(sandbox.goppi, "/goppi"),
    ...["--bind", sandbox.project, PROJECT_IN_SANDBOX, "--chdir", PROJECT_IN_SANDBOX],
    ...(sandbox.output === undefined ? [] : ["--bind", sandbox.output, "/output"]),
    ...(model === undefined
      ? []
      : [...readOnly(ENTRY, "/gate/entry.mjs"), ...readOnly(model.socketPath, "/gate/socket")]),
    ...["--clearenv", "--setenv", "PATH", "/node/bin:/usr/bin:/bin"],
    ...["--setenv", "HOME", "/tmp/home", "--setenv", "TMPDIR", "/tmp"],
    ...Object.entries(model?.environment ?? {}).flatMap(([name, value]) => [
      "--setenv",
      name,
      value,
    ]),
    "/node/bin/node",
    ...(model === undefined ? [] : ["/gate/entry.mjs", "/gate/socket", String(model.port)]),
    ...sandbox.cli,
  ]
}

export class GoppiCommandError extends Error {
  constructor(command: string, detail: string) {
    super(`GOPPI_COMMAND_FAILED: goppi ${command}: ${detail}`)
    this.name = "GoppiCommandError"
  }
}

/**
 * Runs one goppi command with `--json` and returns what it reports. An abort ends every process.
 * A command that failed throws, unless its report has the failure code `accepted`.
 */
export async function runGoppi(
  sandbox: Sandbox,
  command: readonly string[],
  signal: AbortSignal,
  model?: Model,
  accepted?: string,
): Promise<unknown> {
  const name = command.slice(0, 2).join(" ")
  const child = spawn("bwrap", [...sandboxArguments(sandbox, model), ...command, "--json"], {
    env: { PATH: process.env["PATH"] },
    stdio: ["ignore", "pipe", "pipe"],
    // Ctrl-C asks the runner for a clean stop. It must not reach the goppi run.
    detached: true,
    signal,
    // The sandbox dies with this process, and everything in it dies with the sandbox.
    killSignal: "SIGKILL",
  })
  const output = { stdout: "", stderr: "" }
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream].setEncoding("utf8")
    child[stream].on("data", (chunk: string) => {
      output[stream] += chunk
      if (output[stream].length > OUTPUT_LIMIT) child.kill("SIGKILL")
    })
  }
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject)
    child.on("close", resolve)
  })
  const said = `${output.stdout}${output.stderr}`.trim().slice(0, 300)
  const report = parseReport(output.stdout)
  const refused = code !== 0 && (accepted === undefined || report?.data?.failure_code !== accepted)
  if (refused) throw new GoppiCommandError(name, `exit code ${code}: ${said}`)
  if (report === undefined) throw new GoppiCommandError(name, `no JSON: ${said || "no output"}`)
  return report.data ?? report
}

function parseReport(text: string): { data?: { failure_code?: unknown } } | undefined {
  try {
    return JSON.parse(text) ?? undefined
  } catch {
    return undefined
  }
}
