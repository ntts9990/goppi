import { runCli } from "../../../src/cli/run.js"

const [root, operation] = process.argv.slice(2)
if (root === undefined) throw new Error("fixture root required")

let stdout = ""
let stderr = ""
process.send?.({ kind: "ready" })
try {
  const argv =
    operation === "config"
      ? (["config", "migrate", "--check"] as const)
      : operation === "doctor"
        ? (["doctor", "--json"] as const)
        : undefined
  if (argv === undefined) throw new Error("unknown fixture operation")
  const exitCode = await runCli(argv, {
    cwd: root,
    env: { PATH: "" },
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
  })
  process.send?.({ kind: "result", status: "rejected", exitCode, stdout, stderr })
} catch (error) {
  process.send?.({
    kind: "result",
    status: "error",
    code: error instanceof Error && "code" in error ? error.code : "UNKNOWN",
  })
}
process.disconnect?.()
