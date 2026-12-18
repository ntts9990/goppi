import { z } from "zod"
import { guidedCliError } from "../application/command-presentation.js"
import { inspectTaskWorldDelta, TaskWorldDeltaError } from "../application/task-world/delta.js"
import { createTaskWorldDraft, TaskWorldDraftError } from "../application/task-world/draft.js"
import {
  inspectTaskWorldExposure,
  materializeTaskWorld,
  TaskWorldMaterializeError,
} from "../application/task-world/materialize.js"
import {
  findResourceLimitExceeded,
  GitHistoryImportError,
  GitHistoryImportErrorCode,
} from "../evalset/git-read-process.js"
import {
  draftRequestFromOptions,
  SOURCE_ROOT_HELP,
  SOURCE_ROOT_USAGE,
  takeSourceRootOptions,
} from "./world-draft-options.js"

export type WorldCliContext = Readonly<{
  cwd: string
  stdout: (text: string) => void
  stderr: (text: string) => void
}>

const USAGE = [
  `Usage: goppi world draft [--repo <path>] --fix <commit> --problem <text> --action <text> --expected <text> ${SOURCE_ROOT_USAGE} [--view agent|review|probe|acceptance]`,
  `       goppi world materialize [--repo <path>] --fix <commit> --problem <text> --action <text> --expected <text> ${SOURCE_ROOT_USAGE} --output <new-absolute-directory>`,
  `       goppi world exposure [--repo <path>] --fix <commit> --problem <text> --action <text> --expected <text> ${SOURCE_ROOT_USAGE}`,
  `       goppi world delta [--repo <path>] --fix <commit> --problem <text> --action <text> --expected <text> ${SOURCE_ROOT_USAGE} --workspace <base-workspace-directory>`,
  "       goppi world predict --help      Record a draft state prediction against base source bytes",
  "       goppi world select-files --help List the candidate-visible base file draft",
  "       goppi world make-workspace --help Create a selected base Git workspace",
  "       goppi world check-docker --help   Check the Docker task workspace with a fixed edit",
  "       goppi world show-attempt --help   Show a saved Docker attempt",
  "       goppi world show-observation --help Replay a stored model-free observation",
  "       goppi world show-check --help Read a saved Docker check and its observation state",
  "",
  "<commit> is a hexadecimal commit ID of 7 to 64 digits; pass the full ID, as from git rev-parse HEAD.",
  "Revision names such as HEAD or a branch are not resolved, so a repeated request cannot move to another commit.",
  "",
  "Prints a read-only draft as JSON. The default agent view contains base-only material.",
  "The draft searches src/ for relevant files unless --source-root names other directories.",
  SOURCE_ROOT_HELP,
  "Use --view review for the operator draft containing the held reference fix.",
  "Use --view probe or --view acceptance for independently digest-bound test sketches.",
  "Never give the review view to the evaluated agent.",
  "Candidates are unapproved sketches. No test or agent is run.",
  "Materialize creates an exact base-tree Git workspace without a source remote or reference fix object; it does not confine agent filesystem access.",
  "Exposure lists every regular base blob for operator content review. It does not clear answer leakage or assess host filesystem access.",
  "Delta observes changed workspace files without attributing them to an agent or claiming tests ran.",
  "",
].join("\n")

const FIX_COMMIT_MESSAGE =
  '--fix takes a hexadecimal commit ID of 7 to 64 digits. Revision names such as HEAD or a branch are not resolved, so a repeated request cannot move to another commit. Pass the full ID: --fix "$(git rev-parse HEAD)".'

export function runWorldCli(input: readonly string[], context: WorldCliContext): 0 | 3 {
  let argv = input
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "--help")) {
    context.stdout(USAGE)
    return 0
  }
  const action = argv[0]
  if (
    action !== "draft" &&
    action !== "materialize" &&
    action !== "exposure" &&
    action !== "delta"
  ) {
    return usageError(context)
  }
  if (argv.length === 2 && argv[1] === "--help") {
    context.stdout(USAGE)
    return 0
  }
  const taken = takeSourceRootOptions(argv)
  if (taken === null) return usageError(context)
  const { sourceRoots } = taken
  argv = taken.argv
  const options = new Map<string, string>()
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index]
    const value = argv[index + 1]
    if (
      key === undefined ||
      value === undefined ||
      ![
        "--repo",
        "--fix",
        "--problem",
        "--action",
        "--expected",
        "--view",
        "--output",
        "--workspace",
      ].includes(key) ||
      options.has(key)
    ) {
      return usageError(context)
    }
    options.set(key, value)
  }
  if (action === "draft" && (options.has("--output") || options.has("--workspace")))
    return usageError(context)
  if (
    action === "materialize" &&
    (options.has("--view") || options.has("--workspace") || !options.has("--output"))
  ) {
    return usageError(context)
  }
  if (
    action === "exposure" &&
    (options.has("--view") || options.has("--output") || options.has("--workspace"))
  ) {
    return usageError(context)
  }
  if (
    action === "delta" &&
    (options.has("--view") || options.has("--output") || !options.has("--workspace"))
  ) {
    return usageError(context)
  }
  const view = options.get("--view") ?? "agent"
  if (!["agent", "review", "probe", "acceptance"].includes(view)) return usageError(context)
  try {
    const draftRequest = draftRequestFromOptions(options, sourceRoots, context.cwd)
    if (action === "materialize") {
      const receipt = materializeTaskWorld({
        schema: "goppi.task_world_materialize_request.v1",
        draft: draftRequest,
        output_directory: options.get("--output"),
      })
      context.stdout(`${JSON.stringify(receipt)}\n`)
      return 0
    }
    if (action === "exposure") {
      context.stdout(`${JSON.stringify(inspectTaskWorldExposure(draftRequest))}\n`)
      return 0
    }
    if (action === "delta") {
      context.stdout(
        `${JSON.stringify(
          inspectTaskWorldDelta({
            schema: "goppi.task_world_delta_request.v1",
            draft: draftRequest,
            workspace_path: options.get("--workspace"),
          }),
        )}\n`,
      )
      return 0
    }
    const result = createTaskWorldDraft(draftRequest)
    const selected =
      view === "agent"
        ? result.agent
        : view === "probe"
          ? result.review.model_probe
          : view === "acceptance"
            ? result.review.acceptance_candidate
            : result.review
    context.stdout(`${JSON.stringify(selected)}\n`)
    return 0
  } catch (cause) {
    if (
      cause instanceof z.ZodError ||
      cause instanceof TaskWorldDraftError ||
      cause instanceof TaskWorldMaterializeError ||
      cause instanceof TaskWorldDeltaError ||
      cause instanceof GitHistoryImportError
    ) {
      const code =
        cause instanceof z.ZodError
          ? "world_request_invalid"
          : cause instanceof GitHistoryImportError
            ? cause.code === GitHistoryImportErrorCode.resource_limit
              ? "resource_limit"
              : "git_read_failed"
            : cause.code
      const limit = code === "resource_limit" ? findResourceLimitExceeded(cause) : undefined
      context.stderr(
        `${guidedCliError({
          error: {
            code,
            ...(cause instanceof z.ZodError &&
            cause.issues.some((issue) => issue.path.at(-1) === "fix_commit")
              ? { option: "--fix", message: FIX_COMMIT_MESSAGE }
              : {}),
            ...(limit === undefined
              ? {}
              : { limit: { name: limit.name, value: limit.value, limit: limit.limit } }),
            ...(cause instanceof TaskWorldMaterializeError &&
            cause.partialOutputDirectory !== undefined
              ? { partial_output_directory: cause.partialOutputDirectory }
              : {}),
          },
        })}\n`,
      )
      return 3
    }
    throw cause
  }
}

function usageError(context: WorldCliContext): 3 {
  context.stderr(`${guidedCliError({ error: { code: "world_usage_invalid" } })}\n`)
  return 3
}
