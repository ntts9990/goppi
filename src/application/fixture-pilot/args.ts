import { DigestSchema } from "../../contracts/common.js"
import type { ApplicationCommandRequest } from "../command-contracts.js"
import { ApplicationError } from "../errors.js"
import type { FixtureCycleOptions } from "./cycle.js"

export function cycleOptions(
  request: ApplicationCommandRequest,
): Omit<FixtureCycleOptions, "root"> {
  const args = withoutFixture(request.args)
  const draftDigest = DigestSchema.parse(option(args, "--draft"))
  const pauseAfter = optionalOption(args, "--pause-after")
  const resumeRunId = optionalOption(args, "--resume")
  const expected = 2 + (pauseAfter === undefined ? 0 : 2) + (resumeRunId === undefined ? 0 : 2)
  requireExactArgs(args, expected, request.command)
  if (
    pauseAfter !== undefined &&
    pauseAfter !== "same_batch" &&
    pauseAfter !== "held_in" &&
    pauseAfter !== "held_out"
  ) {
    throw usage(request.command)
  }
  const normalizedPause =
    pauseAfter === "same_batch" || pauseAfter === "held_in" || pauseAfter === "held_out"
      ? pauseAfter
      : undefined
  return {
    draftDigest,
    ...(normalizedPause === undefined ? {} : { pauseAfter: normalizedPause }),
    ...(resumeRunId === undefined ? {} : { resumeRunId: DigestSchema.parse(resumeRunId) }),
  }
}

export function withoutFixture(args: readonly string[]): readonly string[] {
  return args.filter((argument) => argument !== "--fixture")
}

export function option(args: readonly string[], name: string): string {
  const value = optionalOption(args, name)
  if (value === undefined) throw usage("cycle")
  return value
}

export function requireExactArgs(args: readonly string[], expected: number, command: string): void {
  if (args.length !== expected) throw usage(command)
}

export function usage(command: string): ApplicationError {
  return new ApplicationError("CLI_USAGE_INVALID", { command })
}

function optionalOption(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  const value = index < 0 ? undefined : args[index + 1]
  if (value?.startsWith("--")) return undefined
  return value
}
