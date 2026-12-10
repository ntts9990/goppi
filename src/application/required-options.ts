import { LocalAliasSchema } from "../contracts/local-alias.js"
import { ApplicationError } from "./errors.js"

/** Parses exact required key/value pairs; callers own domain checks and diagnostic labels. */
export function parseRequiredOptions(
  args: readonly string[],
  requiredFlags: readonly string[],
  command: string,
): ReadonlyMap<string, string> {
  if (args.length !== requiredFlags.length * 2) throw usage(command)
  const options = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]
    const value = args[index + 1]
    if (
      flag === undefined ||
      value === undefined ||
      value.startsWith("--") ||
      !requiredFlags.includes(flag) ||
      options.has(flag)
    )
      throw usage(command)
    options.set(flag, value)
  }
  return options
}

/** The single `--run` value when it is a valid local alias; callers own any refusal and code. */
export function exactRunAliasOption(args: readonly string[]): string | undefined {
  if (args.filter((arg) => arg === "--run").length !== 1) return undefined
  const parsed = LocalAliasSchema.safeParse(args[args.indexOf("--run") + 1])
  return parsed.success ? parsed.data : undefined
}

function usage(command: string): ApplicationError {
  return new ApplicationError("CLI_USAGE_INVALID", { command })
}
