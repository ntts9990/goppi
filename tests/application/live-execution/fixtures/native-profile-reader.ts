import { readNativeClaudeProfileInfo } from "../../../../src/application/live-execution/native-profile-info.js"
import { EXAMPLE_MODEL } from "../../../support/provider-selection.js"

const executable = process.argv[2]
if (executable === undefined) throw new Error("executable path required")

process.send?.({ kind: "ready" })
try {
  await readNativeClaudeProfileInfo({
    executable,
    providerBaseUrl: "http://127.0.0.1:43123",
    model: EXAMPLE_MODEL,
  })
  process.send?.({ kind: "result", status: "accepted" })
} catch (error) {
  process.send?.({
    kind: "result",
    status: "rejected",
    code: error instanceof Error && "code" in error ? error.code : undefined,
  })
}
