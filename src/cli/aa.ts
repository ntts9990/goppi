import { executeLocalAaForHost } from "../application/assembly/local-aa.js"
import { aaUsage } from "../commands/help.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { holdTerminalSignals } from "./signal-cancellation.js"

type AaContext = Readonly<{ cwd: string; stdout: (text: string) => void }>

/** What a person does next after a refusal whose code alone does not say it. */
const REFUSAL_GUIDANCE: Readonly<Record<string, string>> = {
  LOCAL_AA_RUNNER_PROGRAM_CHANGED:
    "Nothing was run: the pair's runner attempts were recorded with another runner program or project location. Finish the pair with the goppi and project location that began it, or start a new A/A alias.",
}

/** CLI composite; its summary reports A/A conformance, never a promotion gate. */
export async function runAa(
  args: readonly string[],
  context: AaContext,
): Promise<0 | 3 | 130 | 143> {
  if (args.length === 1 && args[0] === "--help") {
    context.stdout(aaUsage())
    return 0
  }
  const signals = holdTerminalSignals(() => {})
  const formats = args.filter((value) => ["--json", "--human", "--json-envelope"].includes(value))
  const commandArgs = args.filter((value) => !formats.includes(value))
  let exit: 0 | 3
  try {
    const result = await executeLocalAaForHost({
      projectRoot: context.cwd,
      args: commandArgs,
      signal: signals.signal,
      hostInput: formats.length > 1 ? "invalid" : "valid",
    })
    if (result.status === "refused") {
      context.stdout(
        formats[0] === "--human"
          ? result.message !== undefined && result.remediation !== undefined
            ? `ERROR: ${result.message}\nA/A conformance refused: ${result.code}.\nRemediation: ${result.remediation}\n`
            : `A/A conformance refused: ${result.code}.\n${guidance(result.code)}`
          : `${canonicalJson({
              schema: "goppi.local_aa_command_result.v1",
              status: "refused",
              code: result.code,
              ...(result.message === undefined ? {} : { message: result.message }),
              ...(result.remediation === undefined ? {} : { remediation: result.remediation }),
            })}\n`,
      )
      exit = 3
    } else if (formats[0] === "--human") {
      context.stdout(
        `A/A conformance: ${result.summary.status} (${result.summary.complete_pairs}/${result.summary.planned_pairs} pairs).\nSame harness on both arms; this does not measure model improvement.\n${result.privateDataAccess}\n`,
      )
      exit = 0
    } else if (formats[0] === "--json-envelope") {
      context.stdout(
        `${canonicalJson({ schema: "goppi.local_aa_command_result.v1", status: "success", data: result.summary })}\n`,
      )
      exit = 0
    } else {
      context.stdout(result.serialized)
      exit = 0
    }
  } finally {
    signals.stop()
  }
  if (signals.signal.reason === "SIGINT") return 130
  if (signals.signal.reason === "SIGTERM") return 143
  return exit
}

function guidance(code: string): string {
  const sentence = REFUSAL_GUIDANCE[code]
  return sentence === undefined ? "" : `${sentence}\n`
}
