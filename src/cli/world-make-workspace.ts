import { z } from "zod"
import { guidedCliError } from "../application/command-presentation.js"
import { TaskWorldCandidateScopeError } from "../application/task-world/candidate-scope.js"
import {
  materializeTaskWorldCandidateWorkspace,
  TaskWorldCandidateWorkspaceError,
} from "../application/task-world/candidate-workspace.js"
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
  `Usage: goppi world make-workspace [--repo <source-repo>] --fix <commit> --problem <text> --action <text> --expected <text> ${SOURCE_ROOT_USAGE}`,
  "       --include <base-file-or-directory/> [--include <more>]... --scope-digest <sha256:digest> --output <new-absolute-directory> [--human]",
  "",
  "Creates a separate Git workspace with only the selected base blobs. First run world select-files and copy its content_digest to --scope-digest.",
  "The derived Git tree is not the original base tree. The source remote and reference fix object are absent.",
  "This does not review file contents, clear answer leakage, authorize candidate access, run an agent, or establish host isolation.",
  "Default output is one JSON receipt; --human prints a short summary and remaining checks.",
  SOURCE_ROOT_HELP,
  "",
].join("\n")

const OPTIONS = new Set([
  "--repo",
  "--fix",
  "--problem",
  "--action",
  "--expected",
  "--include",
  "--scope-digest",
  "--output",
])

export function runWorldMakeWorkspaceCli(argv: readonly string[], context: WorldCliContext): 0 | 3 {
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
    ["--fix", "--problem", "--action", "--expected", "--scope-digest", "--output"].some(
      (key) => values.get(key) === undefined,
    ) ||
    includes.length === 0
  )
    return usageError(context, human)
  try {
    const receipt = materializeTaskWorldCandidateWorkspace({
      schema: "goppi.task_world_candidate_workspace_request.v1",
      selection: {
        schema: "goppi.task_world_candidate_scope_request.v1",
        draft: draftRequestFromOptions(values, sourceRoots, context.cwd),
        include: includes,
      },
      expected_scope_digest: values.get("--scope-digest"),
      output_directory: values.get("--output"),
    })
    context.stdout(
      human
        ? `Selected base workspace: ${printableJsonString(receipt.workspace_path)} (${receipt.file_count} files; derived tree ${receipt.derived_tree_oid}).\nReview included contents and host access before any agent run. Candidate access is not authorized; no agent or test ran.\n`
        : `${JSON.stringify(receipt)}\n`,
    )
    return 0
  } catch (cause) {
    if (
      cause instanceof z.ZodError ||
      cause instanceof TaskWorldCandidateWorkspaceError ||
      cause instanceof TaskWorldCandidateScopeError ||
      cause instanceof TaskWorldDraftError ||
      cause instanceof TaskWorldMaterializeError
    ) {
      const code = cause instanceof z.ZodError ? "world_workspace_input_invalid" : cause.code
      const partial =
        cause instanceof TaskWorldCandidateWorkspaceError ? cause.partialOutputDirectory : undefined
      const nextAction =
        partial !== undefined
          ? "inspect_partial_workspace"
          : code === "scope_mismatch"
            ? "review_file_selection"
            : "check_inputs"
      context.stderr(
        human
          ? `Could not make the selected workspace: ${code}.${partial === undefined ? "" : ` Partial output: ${printableJsonString(partial)}.`} Run goppi world make-workspace --help.\n`
          : `${guidedCliError({ error: { code, ...(partial === undefined ? {} : { partial_workspace_path: partial }), next_action: nextAction } })}\n`,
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
      ? "Invalid workspace inputs. Run goppi world make-workspace --help.\n"
      : `${guidedCliError({ error: { code: "world_workspace_usage_invalid" } })}\n`,
  )
  return 3
}
