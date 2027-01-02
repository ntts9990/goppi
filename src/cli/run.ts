import { z } from "zod"

import { agentResultText } from "../application/agent-result.js"
import { callAgentToolForCli, runCommandToolCall } from "../application/agent-surface/tools.js"
import {
  type ApplicationCommandName,
  ApplicationCommandNameSchema,
  type ApplicationCommandResult,
} from "../application/command-contracts.js"
import {
  CurrentLocalRunViewSchema,
  cliErrorText,
  piInstallationRefusal,
  refuseUnreadableLocalRunView,
  renderApplicationCommand,
  unreadableLocalRunView,
} from "../application/command-presentation.js"
import { commandUsage } from "../application/command-usage.js"
import { ApplicationError } from "../application/errors.js"
import type { LocalRunQualityExitCode } from "../application/local-run-classification.js"
import {
  type ApplicationCommandService,
  executeApplicationCommand,
} from "../application/orchestration/command-service.js"
import { processPackageMeasurement } from "../application/package-measurement.js"
import { rootUsage } from "../commands/help.js"
import { PACKAGE_NAME, PACKAGE_VERSION } from "../package-info.js"

export type CliContext = Readonly<{
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform
  readonly nodeVersion: string
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
}>

/** A refusal that says why in one line. Its JSON result stays on stdout; stderr gets the error. */
const ExplainedRefusalSchema = z.object({
  failure_code: z.string().min(1),
  message: z.string().min(1),
  remediation: z.string().min(1),
})

export async function runCli(
  argv: readonly string[],
  context: CliContext,
  execute: ApplicationCommandService = executeApplicationCommand,
): Promise<LocalRunQualityExitCode> {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "--help")) {
    context.stdout(rootUsage())
    return 0
  }
  if (argv.length === 1 && argv[0] === "--version") {
    context.stdout(await versionLine())
    return 0
  }
  try {
    const command = parseCommand(argv[0])
    const format = parseFormat(argv)
    const args = argv
      .slice(1)
      .filter(
        (argument) =>
          argument !== "--json" && argument !== "--human" && argument !== "--json-envelope",
      )
    // `run list|show|state --json-envelope` print the result their MCP tool returns for the same
    // arguments, refusals included, as the default read-only server does.
    const twin =
      argv.includes("--json-envelope") && command === "run" ? runCommandToolCall(args) : undefined
    if (twin !== undefined) {
      const { result, readExitCode } = await callAgentToolForCli(
        twin.tool,
        twin.arguments,
        context.cwd,
        () => context.stderr("goppi: AGENT_TOOL_CALL_FAILED\n"),
      )
      context.stdout(`${agentResultText(result)}\n`)
      return readExitCode ?? 3
    }
    const result = await execute({
      schema: "goppi.command_request.v1",
      command,
      args,
      format,
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: context.cwd,
        env: context.env,
        node_version: context.nodeVersion,
        platform: context.platform,
      },
    })
    const piRefusal = piInstallationRefusal(result)
    if (format === "json") {
      // A program that reads only stdout must see that no classification was read.
      const printed = refuseUnreadableLocalRunView(result) ?? result
      context.stdout(
        `${JSON.stringify(argv.includes("--json-envelope") ? printed : jsonOutput(printed))}\n`,
      )
      const unreadable = unreadableLocalRunView(result)
      const explained =
        result.status === "refused" ? ExplainedRefusalSchema.safeParse(result.data).data : undefined
      if (piRefusal !== undefined)
        context.stderr(
          `${cliErrorText({ error: { code: piRefusal.code } }, piRefusal.remediation)}\n`,
        )
      // The same text as the human output, which has the cause in it.
      else if (unreadable !== undefined) context.stderr(`${unreadable}\n`)
      else if (explained !== undefined) {
        const { failure_code: code, message, remediation } = explained
        context.stderr(`${cliErrorText({ error: { code, message } }, remediation)}\n`)
      }
    } else {
      const print = piRefusal === undefined ? context.stdout : context.stderr
      print(renderApplicationCommand(result))
    }
    return cliExitCode(result)
  } catch (cause) {
    if (
      cause instanceof ApplicationError ||
      cause instanceof z.ZodError ||
      cause instanceof SyntaxError
    ) {
      const code = cause instanceof ApplicationError ? cause.code : "CLI_USAGE_INVALID"
      const command = argv[0]
      const known = ApplicationCommandNameSchema.safeParse(command)
      const remediation = known.success
        ? `Check the required options: ${commandUsage(known.data).split("\n")[0]}`
        : "Run goppi --help and select a supported command."
      context.stderr(`${cliErrorText({ error: { code } }, remediation)}\n`)
      return 3
    }
    throw cause
  }
}

/**
 * The version, and the first 12 digits of the `build_digest` that this goppi writes into its records.
 * The code is `unknown` when a record would have no digest, as for a source checkout.
 */
async function versionLine(): Promise<string> {
  const { build_digest: digest } = await processPackageMeasurement.start()
  return `${PACKAGE_NAME} ${PACKAGE_VERSION} (code ${digest?.dirHash.slice(0, 12) ?? "unknown"})\n`
}

function parseCommand(input: string | undefined): ApplicationCommandName {
  const parsed = ApplicationCommandNameSchema.safeParse(input)
  if (!parsed.success) {
    throw new ApplicationError("CLI_USAGE_INVALID", { command: input ?? "" })
  }
  return parsed.data
}

function parseFormat(argv: readonly string[]): "json" | "human" {
  const json = argv.includes("--json")
  const envelope = argv.includes("--json-envelope")
  const human = argv.includes("--human")
  if (Number(json) + Number(envelope) + Number(human) > 1)
    throw new ApplicationError("CLI_USAGE_INVALID", { format: "conflict" })
  if (envelope) return "json"
  return human || argv.includes("--help") ? "human" : "json"
}

/**
 * `gate` exits with the quality exit code of its local run view. A command whose run view cannot be
 * read has no result to show, so it exits with 3 and never with 0. Another successful result, such
 * as the help text or the gate of the fixture pilot, is not a run view and keeps its command exit
 * code.
 */
function cliExitCode(result: ApplicationCommandResult): LocalRunQualityExitCode {
  if (unreadableLocalRunView(result) !== undefined) return 3
  if (result.command !== "gate" || result.status !== "success") return result.exit_code
  const parsed = CurrentLocalRunViewSchema.safeParse(result.data)
  return parsed.success ? parsed.data.quality_exit_code : result.exit_code
}

function jsonOutput(result: ApplicationCommandResult): unknown {
  return result.command === "init" || result.command === "doctor" || result.command === "config"
    ? result.data
    : result
}
