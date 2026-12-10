import { diagnoseDirectionalDesign } from "../src/measurement/directional-design.js"
import { runDiagnosticFromStdin } from "./diagnostic-stdin.js"

await runDiagnosticFromStdin(
  diagnoseDirectionalDesign,
  "Invalid directional design request; expected bounded request JSON on stdin.",
)
