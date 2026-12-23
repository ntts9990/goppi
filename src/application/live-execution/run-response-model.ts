import { type RunResponseModel, runResponseModel } from "../../contracts/response-model.js"
import { lastAnsweredAttempts } from "./answered-attempts.js"
import type { LocalRunResult } from "./run-store.js"

/** The model names of a paired run, from the last answered attempt of each case, arm and repeat. */
export function projectRunResponseModel(
  result: Pick<LocalRunResult, "observations">,
  runner: Readonly<{ profile: string; model?: string }>,
): RunResponseModel | undefined {
  if (runner.model === undefined) return undefined
  const answered = lastAnsweredAttempts(result.observations)
  const records = (arm: "baseline" | "candidate") =>
    answered.filter(({ variant }) => variant === arm).map(({ response_model }) => response_model)
  return runResponseModel(runner.model, {
    baseline: records("baseline"),
    candidate: records("candidate"),
  })
}
