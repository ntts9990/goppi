import { z } from "zod"
import { guidedCliError } from "../application/command-presentation.js"
import {
  createTaskWorldCandidateScope,
  TaskWorldCandidateScopeError,
} from "../application/task-world/candidate-scope.js"
import { TaskWorldDraftError } from "../application/task-world/draft.js"
import { TaskWorldMaterializeError } from "../application/task-world/materialize.js"
import { printableJsonString } from "../project/display-text.js"
import type { WorldCliContext } from "./world.js"
import {
  draftRequestFromOptions,
  SOURCE_ROOT_HELP,
  SOURCE_ROOT_USAGE,
  takeSourceRootOptions,
} from "./world-draft-options.js"

const USAGE = [
  `Usage: goppi world select-files [--repo <source-repo>] --fix <commit> --problem <text> --action <text> --expected <text> ${SOURCE_ROOT_USAGE}`,
  "       --include <base-file-or-directory/> [--include <more>]... [--human]",
  "",
  "Lists the exact base files a candidate could receive. Directories end with /; recognized test, verifier, fixture, hidden, private, and non-ASCII paths are withheld.",
  "This operator-only review draft names withheld paths. Do not pass it to the candidate; it is not a workspace or approval.",
  "Inspect included file contents and agent access before any run.",
  "Default output is one JSON line with the included manifest, blocked paths, and full base exposure digest.",
  SOURCE_ROOT_HELP,
  "",
].join("\n")

const OPTIONS = new Set(["--repo", "--fix", "--problem", "--action", "--expected", "--include"])

export function runWorldSelectFilesCli(argv: readonly string[], context: WorldCliContext): 0 | 3 {
  if (argv.length === 1 && argv[0] === "--help") {
    context.stdout(USAGE)
    return 0
  }
  const taken = takeSourceRootOptions(argv)
  const parsed = taken === null ? null : parseOptions(taken.argv)
  if (taken === null || parsed === null) return usageError(context, argv.includes("--human"))
  const { sourceRoots } = taken
  const { values, includes, human } = parsed
  if (
    ["--fix", "--problem", "--action", "--expected"].some((key) => values.get(key) === undefined) ||
    includes.length === 0
  )
    return usageError(context, human)
  try {
    const scope = createTaskWorldCandidateScope({
      schema: "goppi.task_world_candidate_scope_request.v1",
      draft: draftRequestFromOptions(values, sourceRoots, context.cwd),
      include: includes,
    })
    if (human) {
      const shown = scope.files.slice(0, 10).map((file) => `  ${printableJsonString(file.path)}`)
      context.stdout(
        `Candidate file draft: ${scope.candidate_file_count} included, ${scope.blocked_paths.length} withheld by the first coding policy, ${scope.excluded_file_count} excluded from the full base.\n` +
          `${shown.join("\n")}${scope.files.length > shown.length ? `\n  … and ${scope.files.length - shown.length} more (use JSON for the full manifest)` : ""}\n` +
          "Keep this operator review away from the candidate. Review included contents before use. No workspace was made, no agent or test ran, and host isolation is not established.\n",
      )
    } else context.stdout(`${JSON.stringify(scope)}\n`)
    return 0
  } catch (cause) {
    if (
      cause instanceof z.ZodError ||
      cause instanceof TaskWorldCandidateScopeError ||
      cause instanceof TaskWorldDraftError ||
      cause instanceof TaskWorldMaterializeError
    ) {
      const code = cause instanceof z.ZodError ? "world_file_selection_invalid" : cause.code
      context.stderr(
        human
          ? `Could not select candidate files: ${code}. Run goppi world select-files --help.\n`
          : `${guidedCliError({ error: { code } })}\n`,
      )
      return 3
    }
    throw cause
  }
}

function parseOptions(
  argv: readonly string[],
): Readonly<{ values: Map<string, string>; includes: readonly string[]; human: boolean }> | null {
  const values = new Map<string, string>()
  const includes: string[] = []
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
      (key !== "--include" && values.has(key)) ||
      (value.startsWith("--") && (OPTIONS.has(value) || value === "--human" || value === "--help"))
    )
      return null
    if (key === "--include") includes.push(value)
    else values.set(key, value)
    index += 1
  }
  return { values, includes, human }
}

function usageError(context: WorldCliContext, human: boolean): 3 {
  context.stderr(
    human
      ? "Invalid candidate file inputs. Run goppi world select-files --help.\n"
      : `${guidedCliError({ error: { code: "world_file_selection_usage_invalid" } })}\n`,
  )
  return 3
}
