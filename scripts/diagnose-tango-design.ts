import { diagnoseTangoDesign } from "../src/measurement/tango-design.js"
import { runDiagnosticFromStdin } from "./diagnostic-stdin.js"

await runDiagnosticFromStdin(
  diagnoseTangoDesign,
  "Invalid Tango design request; expected bounded request JSON on stdin.",
)
