import type { ApplicationCommandRequest } from "./command-contracts.js"

export type LiveCommandOutcome = Readonly<{
  readonly status: "setup_incomplete"
  readonly code: "ISOLATED_EXECUTION_UNAVAILABLE"
  readonly exit_code: 2
}>

export type LiveCommandPort = (request: ApplicationCommandRequest) => Promise<LiveCommandOutcome>

export function parseLiveCommandOutcome(input: unknown): LiveCommandOutcome {
  if (
    typeof input !== "object" ||
    input === null ||
    !hasOnlyOutcomeFields(input) ||
    input.status !== "setup_incomplete" ||
    input.code !== "ISOLATED_EXECUTION_UNAVAILABLE" ||
    input.exit_code !== 2
  ) {
    throw new Error("invalid live command outcome")
  }
  return {
    status: input.status,
    code: input.code,
    exit_code: input.exit_code,
  }
}

function hasOnlyOutcomeFields(
  input: object,
): input is Record<"status" | "code" | "exit_code", unknown> {
  const fields = Reflect.ownKeys(input)
  return (
    fields.length === 3 &&
    fields.every((field) => field === "status" || field === "code" || field === "exit_code")
  )
}

export const refuseLiveCommand: LiveCommandPort = async () => ({
  status: "setup_incomplete",
  code: "ISOLATED_EXECUTION_UNAVAILABLE",
  exit_code: 2,
})
