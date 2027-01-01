import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { readProjectFile } from "../../project/artifacts.js"
import { RelativeProjectPathSchema } from "../../project/contracts.js"
import type { LocalAaPairSummary } from "./backend-contracts.js"
import { LOCAL_AA_LIMITS } from "./identity-contracts.js"
import { finalizeLocalAaPairCommit, runLocalAaPair } from "./service.js"

export class LocalAaCommandInputError extends Error {
  readonly name = "LocalAaCommandInputError"
  readonly code = "LOCAL_AA_INPUT_INVALID"
  constructor() {
    super("LOCAL_AA_INPUT_INVALID")
  }
}
type CommandInput = Readonly<{ projectRoot: string; args: readonly string[]; signal?: AbortSignal }>
/** Installed CLI and repository script share this private authoring boundary. */
export async function executeLocalAaCommand(input: CommandInput): Promise<LocalAaPairSummary> {
  const options = parseOptions(input.args)
  const common = {
    projectRoot: input.projectRoot,
    alias: options.alias,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  }
  switch (options.operation) {
    case "finalize":
      return finalizeLocalAaPairCommit(common)
    case "run": {
      let plan: unknown
      try {
        plan = JSON.parse(
          await readProjectFile(input.projectRoot, options.planPath, {
            maxBytes: LOCAL_AA_LIMITS.maxPlanBytes,
          }),
        )
      } catch (cause) {
        if (cause instanceof Error) throw new LocalAaCommandInputError()
        throw cause
      }
      return runLocalAaPair({ ...common, plan, forSelfImprovementGate: options.gate })
    }
    default:
      return assertNever(options)
  }
}
function parseOptions(
  args: readonly string[],
):
  | Readonly<{ operation: "run"; alias: string; planPath: string; gate: boolean }>
  | Readonly<{ operation: "finalize"; alias: string }> {
  const options = new Map<string, string>()
  let gate = false
  let finalize = false
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    if (flag === "--for-self-improvement-gate") {
      if (gate) throw new LocalAaCommandInputError()
      gate = true
      continue
    }
    if (flag === "--finalize-existing-result") {
      if (finalize) throw new LocalAaCommandInputError()
      finalize = true
      continue
    }
    if ((flag !== "--plan" && flag !== "--run") || options.has(flag))
      throw new LocalAaCommandInputError()
    const value = args[++index]
    if (!value || value.startsWith("--")) throw new LocalAaCommandInputError()
    options.set(flag, value)
  }
  const alias = LocalAliasSchema.safeParse(options.get("--run"))
  const plan = options.get("--plan")
  if (!alias.success) throw new LocalAaCommandInputError()
  if (plan !== undefined && !RelativeProjectPathSchema.safeParse(plan).success)
    throw new LocalAaCommandInputError()
  if (finalize) return { operation: "finalize", alias: alias.data }
  if (plan === undefined) throw new LocalAaCommandInputError()
  return { operation: "run", alias: alias.data, planPath: plan, gate }
}
function assertNever(value: never): never {
  throw new TypeError(`Unexpected A/A command: ${JSON.stringify(value)}`)
}
