/**
 * The `--source-root` option every command that builds a `goppi.task_world_draft_request.v1`
 * shares. The request schema (`TaskWorldSourceRootsSchema`) owns validation; this module only
 * collects the repeated values, so each command binds the same agent draft digest.
 */
export const SOURCE_ROOT_OPTION = "--source-root"

/** The usage fragment for commands that accept the option. */
export const SOURCE_ROOT_USAGE = `[${SOURCE_ROOT_OPTION} <dir>]...`

/** One usage line explaining the option. */
export const SOURCE_ROOT_HELP =
  "--source-root <dir> (repeatable) searches that repository directory instead of src/; repeat it with the same values on every command for one task."

/**
 * Removes every `--source-root <dir>` pair from argv, in order. Returns null when one lacks a
 * value or its value looks like an option.
 */
export function takeSourceRootOptions(
  argv: readonly string[],
): Readonly<{ argv: readonly string[]; sourceRoots: readonly string[] }> | null {
  const rest: string[] = []
  const sourceRoots: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string
    if (token !== SOURCE_ROOT_OPTION) {
      rest.push(token)
      continue
    }
    const value = argv[index + 1]
    if (value === undefined || value.startsWith("--")) return null
    sourceRoots.push(value)
    index += 1
  }
  return { argv: rest, sourceRoots }
}

/** The unvalidated `goppi.task_world_draft_request.v1` the shared options describe. */
export type DraftRequestInput = Readonly<{
  schema: "goppi.task_world_draft_request.v1"
  repository_path: string
  fix_commit: string
  problem: string
  action: string
  expected: string
  source_roots?: string[]
}>

/** The draft request the shared `--repo/--fix/--problem/--action/--expected` options describe. */
export function draftRequestFromOptions(
  values: ReadonlyMap<string, string>,
  sourceRoots: readonly string[],
  cwd: string,
): DraftRequestInput {
  // A missing value becomes "", which the request schema refuses like an absent field.
  return {
    schema: "goppi.task_world_draft_request.v1",
    repository_path: values.get("--repo") ?? cwd,
    fix_commit: values.get("--fix") ?? "",
    problem: values.get("--problem") ?? "",
    action: values.get("--action") ?? "",
    expected: values.get("--expected") ?? "",
    ...(sourceRoots.length === 0 ? {} : { source_roots: [...sourceRoots] }),
  }
}
