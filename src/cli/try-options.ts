import { ApplicationError } from "../application/errors.js"
import {
  type LocalExampleApproval,
  type LocalExampleScenario,
  LocalExampleScenarioSchema,
} from "../application/live-execution/example.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"

/**
 * The approval `goppi try` writes. The reviewer id names the command, not a person, and the
 * timestamp is fixed rather than read from the clock so a replay produces the same approval
 * receipt, and with it the same plan and run.
 */
export const TRY_APPROVAL: LocalExampleApproval = {
  reviewer_id: "goppi-try-synthetic-example",
  decided_at: "2026-09-10T02:00:00Z",
}

export const TRY_DEFAULTS = {
  directory: "goppi-try",
  scenario: "better",
  alias: "try-1",
  documentation: "docs/QUICKSTART.en.md",
} as const

export type TryOptions = Readonly<{
  /** As the operator typed it; the run resolves it against the working directory. */
  directory: string
  scenario: LocalExampleScenario
  alias: string
  format: "json" | "human"
  backend: "native" | "docker"
}>

/** Throws `CLI_USAGE_INVALID` for anything but the flags `tryUsage` lists, each at most once. */
export function parseTryArguments(argv: readonly string[]): TryOptions {
  const values = new Map<string, string>()
  let format: TryOptions["format"] | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === "--json" || argument === "--human") {
      // Both formats at once is a conflict, exactly as it is for every other command.
      if (format !== undefined) throw usage()
      format = argument === "--json" ? "json" : "human"
      continue
    }
    index += 1
    const value = argv[index]
    if (
      (argument !== "--dir" &&
        argument !== "--scenario" &&
        argument !== "--run" &&
        argument !== "--backend") ||
      value === undefined ||
      value.startsWith("--") ||
      values.has(argument)
    ) {
      throw usage()
    }
    values.set(argument, value)
  }
  const backend = values.get("--backend") ?? "native"
  if (backend !== "native" && backend !== "docker") throw usage()
  const directory = values.get("--dir") ?? TRY_DEFAULTS.directory
  const scenario = LocalExampleScenarioSchema.safeParse(
    values.get("--scenario") ?? TRY_DEFAULTS.scenario,
  )
  const alias = LocalAliasSchema.safeParse(values.get("--run") ?? TRY_DEFAULTS.alias)
  if (
    directory.trim().length === 0 ||
    directory.includes("\0") ||
    !scenario.success ||
    !alias.success
  ) {
    throw usage()
  }
  return {
    backend,
    directory,
    scenario: scenario.data,
    alias: alias.data,
    format: format ?? "json",
  }
}

function usage(): ApplicationError {
  return new ApplicationError("CLI_USAGE_INVALID", { command: "try" })
}
