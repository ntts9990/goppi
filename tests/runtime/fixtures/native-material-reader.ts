import { inspectNativeExecutable } from "../../../src/runtime/native-material.js"

const path = process.argv[2]
if (path === undefined) throw new Error("executable path required")

process.send?.({ kind: "ready" })
try {
  const executable = await inspectNativeExecutable(path)
  process.send?.({ kind: "result", status: "accepted", executable })
} catch (error) {
  process.send?.({
    kind: "result",
    status: "rejected",
    code: error instanceof Error && "code" in error ? error.code : undefined,
  })
}
