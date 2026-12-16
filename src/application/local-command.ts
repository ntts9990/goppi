import {
  type ApplicationCommandRequest,
  type ApplicationCommandResult,
  sealApplicationCommandResult,
} from "./command-contracts.js"

export type LocalCommandOutcome = Pick<
  ApplicationCommandResult,
  "status" | "code" | "exit_code" | "data"
>

export type LocalCommandPort = (request: ApplicationCommandRequest) => Promise<LocalCommandOutcome>

/** Only explicit local workflow commands enter the additive CLI execution port. */
export function isLocalCommand(request: ApplicationCommandRequest): boolean {
  const args = request.args
  switch (request.command) {
    case "setup":
      return request.host.kind === "cli" && request.args[0] === "codex"
    case "init":
      return args[0] === "example"
    case "evalset":
      return (
        ((args[0] === "draft" || args[0] === "approve") && args.includes("--spec")) ||
        (args[0] === "generate" && request.host.kind === "cli") ||
        args[0] === "export-authoring" ||
        args[0] === "verify-authoring-exchange" ||
        args[0] === "export-assessment" ||
        args[0] === "verify-assessment-exchange" ||
        args[0] === "compare-assessments"
      )
    case "propose":
      return (args[0] === "import" && args.includes("--spec")) || args[0] === "draft"
    case "config":
      return (
        ((args[0] === "docker-plan" || args[0] === "plan") && args[1] === "seal") ||
        (args[0] === "plan" && args[1] === "profile") ||
        (args[0] === "plan" && args[1] === "draft") ||
        (args[0] === "baseline-plan" && args[1] === "draft")
      )
    case "cycle":
      return (args.includes("--docker-plan") || args.includes("--plan")) && args.includes("--run")
    case "baseline":
      return (
        args[0] === "check-verifier" ||
        args[0] === "inspect-activity" ||
        args[0] === "reconcile-activity" ||
        (args[0] === "prepare" && args.includes("--spec") && args.includes("--run")) ||
        (args[0] === "execute" && args.includes("--authorization") && args.includes("--run")) ||
        (args[0] === "inspect" && args.includes("--run"))
      )
    case "assessment":
      return true
    case "report":
    case "measure":
    case "gate":
      return args.includes("--run")
    default:
      return false
  }
}

export function sealLocalCommandOutcome(
  request: ApplicationCommandRequest,
  input: unknown,
): ApplicationCommandResult {
  if (typeof input !== "object" || input === null) throw new TypeError("invalid local outcome")
  const keys = Reflect.ownKeys(input)
  if (
    keys.length !== 4 ||
    !keys.every(
      (key) => key === "status" || key === "code" || key === "exit_code" || key === "data",
    )
  ) {
    throw new TypeError("invalid local outcome")
  }
  return sealApplicationCommandResult({
    ...input,
    schema: "goppi.command_result.v1",
    command: request.command,
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}
