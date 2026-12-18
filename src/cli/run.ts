import { z } from "zod"

import { agentResultText } from "../application/agent-result.js"
import { callAgentToolForCli, runCommandToolCall } from "../application/agent-surface/tools.js"
import {
  type ApplicationCommandName,
  ApplicationCommandNameSchema,
  type ApplicationCommandResult,
} from "../application/command-contracts.js"
import {
  cliErrorText,
  HumanLocalRunViewSchema,
  renderApplicationCommand,
} from "../application/command-presentation.js"
import { commandUsage } from "../application/command-usage.js"
import { ApplicationError } from "../application/errors.js"
import {
  type ApplicationCommandService,
  executeApplicationCommand,
} from "../application/orchestration/command-service.js"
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

export async function runCli(
  argv: readonly string[],
  context: CliContext,
  execute: ApplicationCommandService = executeApplicationCommand,
): Promise<0 | 2 | 3> {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "--help")) {
    context.stdout(rootUsage())
    return 0
  }
  if (argv.length === 1 && argv[0] === "--version") {
    context.stdout(`${PACKAGE_NAME} ${PACKAGE_VERSION}\n`)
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
    context.stdout(
      format === "json"
        ? `${JSON.stringify(argv.includes("--json-envelope") ? result : jsonOutput(result))}\n`
        : renderApplicationCommand(result),
    )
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

function cliExitCode(result: ApplicationCommandResult): 0 | 2 | 3 {
  if (result.command !== "gate" || result.status !== "success") return result.exit_code
  const parsed = HumanLocalRunViewSchema.safeParse(result.data)
  return parsed.success ? parsed.data.quality_exit_code : result.exit_code
}

function jsonOutput(result: ApplicationCommandResult): unknown {
  return result.command === "init" || result.command === "doctor" || result.command === "config"
    ? result.data
    : result
}
