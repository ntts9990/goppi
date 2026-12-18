import { z } from "zod"
import { guidedCliError } from "../application/command-presentation.js"
import { TaskWorldDraftError } from "../application/task-world/draft.js"
import { TaskWorldMaterializeError } from "../application/task-world/materialize.js"
import {
  createTaskWorldStatePrediction,
  TaskWorldStateError,
} from "../application/task-world/state-prediction.js"
import { printableJsonString } from "../project/display-text.js"
import type { WorldCliContext } from "./world.js"
import {
  draftRequestFromOptions,
  SOURCE_ROOT_HELP,
  SOURCE_ROOT_USAGE,
  takeSourceRootOptions,
} from "./world-draft-options.js"

const USAGE = [
  `Usage: goppi world predict [--repo <source-repo>] --fix <commit> --problem <text> --action <text> --expected <text> ${SOURCE_ROOT_USAGE}`,
  "       --state <name> [--before <value>] --after <value> --source <base-source-path> --line <number> --observe <how-to-check> [--human]",
  "",
  "Records your draft prediction about one state value after the action. It does not run the action or an acceptance test.",
  "The source line is checked against the base Git blob. That proves the bytes exist, not that your state interpretation is correct.",
  "Omit --before when the starting value is unknown. No prediction or test is approved by this command.",
  "Default output is one JSON line. --human prints a short explanation.",
  "--source must be a source file under the searched roots (src/ unless --source-root names others).",
  SOURCE_ROOT_HELP,
  "",
].join("\n")

const OPTIONS = new Set([
  "--repo",
  "--fix",
  "--problem",
  "--action",
  "--expected",
  "--state",
  "--before",
  "--after",
  "--source",
  "--line",
  "--observe",
])

export function runWorldPredictCli(argv: readonly string[], context: WorldCliContext): 0 | 3 {
  if (argv.length === 1 && argv[0] === "--help") {
    context.stdout(USAGE)
    return 0
  }
  const taken = takeSourceRootOptions(argv)
  const parsed = taken === null ? null : parseOptions(taken.argv)
  if (taken === null || parsed === null) return usageError(context, argv.includes("--human"))
  const { sourceRoots } = taken
  const { values, human } = parsed
  const required = [
    "--fix",
    "--problem",
    "--action",
    "--expected",
    "--state",
    "--after",
    "--source",
    "--line",
    "--observe",
  ]
  if (required.some((key) => values.get(key) === undefined)) return usageError(context, human)
  const rawLine = values.get("--line") ?? ""
  if (!/^[1-9][0-9]*$/u.test(rawLine)) return usageError(context, human)
  try {
    const prediction = createTaskWorldStatePrediction({
      schema: "goppi.task_world_state_request.v1",
      draft: draftRequestFromOptions(values, sourceRoots, context.cwd),
      state: {
        name: values.get("--state"),
        before: values.get("--before") ?? null,
        after: values.get("--after"),
        source_path: values.get("--source"),
        source_line: Number(rawLine),
        observe: values.get("--observe"),
      },
    })
    context.stdout(
      human
        ? `Draft prediction: after ${printableJsonString(prediction.action)}, ${printableJsonString(prediction.state.name)} should equal ${printableJsonString(prediction.state.expected_after)}.\n` +
            `Starting value: ${prediction.state.before.value === null ? "unknown" : `${printableJsonString(prediction.state.before.value)} (you declared it)`}.\n` +
            `Base source: ${printableJsonString(prediction.state.source.path)}:${prediction.state.source.line} (bytes checked; state meaning unverified).\n` +
            `How to check: ${printableJsonString(prediction.observation.instructions)} (not run).\n` +
            "No test ran or independent acceptance was approved.\n"
        : `${JSON.stringify(prediction)}\n`,
    )
    return 0
  } catch (cause) {
    if (
      cause instanceof z.ZodError ||
      cause instanceof TaskWorldStateError ||
      cause instanceof TaskWorldDraftError ||
      cause instanceof TaskWorldMaterializeError
    ) {
      const code = cause instanceof z.ZodError ? "world_prediction_request_invalid" : cause.code
      context.stderr(
        human
          ? `Could not record the prediction: ${code}. Run goppi world predict --help to check the inputs.\n`
          : `${guidedCliError({ error: { code } })}\n`,
      )
      return 3
    }
    throw cause
  }
}

function parseOptions(
  argv: readonly string[],
): Readonly<{ values: Map<string, string>; human: boolean }> | null {
  const values = new Map<string, string>()
  let human = false
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (key === "--human" && !human) {
      human = true
      continue
    }
    const value = argv[index + 1]
    if (
      key === undefined ||
      value === undefined ||
      !OPTIONS.has(key) ||
      values.has(key) ||
      (value.startsWith("--") && (OPTIONS.has(value) || value === "--help" || value === "--human"))
    )
      return null
    values.set(key, value)
    index += 1
  }
  return { values, human }
}

function usageError(context: WorldCliContext, human: boolean): 3 {
  context.stderr(
    human
      ? "Invalid prediction inputs. Run `goppi world predict --help`.\n"
      : `${guidedCliError({ error: { code: "world_prediction_usage_invalid" } })}\n`,
  )
  return 3
}
