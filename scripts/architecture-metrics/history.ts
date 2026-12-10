import { compareText, git } from "./common.js"
import { definitions } from "./definitions.js"
import { folderModule } from "./structure.js"

export type GitHead = Readonly<{
  commit: string
  committed_at: string
  /** No measured path differs from HEAD, untracked files included. */
  worktree_clean: boolean
  /** A shallow clone cannot see its history: history and hotspot values are then null. */
  shallow: boolean
}>

export type HubChanges = Readonly<{
  source_commits: number
  hub_commits: number
  /** Changed source files summed over the hub commits; over `hub_commits` it is the mean. */
  hub_commit_source_files: number
  other_commits: number
  other_commit_source_files: number
  hub_commit_source_files_mean: number | null
  other_commit_source_files_mean: number | null
}>

export type ChangeWindow = Readonly<{
  changes: number
  oldest: Readonly<{ commit: string; committed_at: string }> | null
  newest: Readonly<{ commit: string; committed_at: string }> | null
  modules_per_change_median: number | null
  modules_per_change_p90: number | null
  changes_with_3_or_more_modules: number
}>

export type History = Readonly<{
  root_commits: readonly string[]
  /** Non-merge commits that changed each requested file, renames followed. */
  file_commits: ReadonlyMap<string, number>
  hub_changes: HubChanges
  change_window: ChangeWindow
}>

/** One change's own measure, the commit `Friction:` keys that a command computes. */
export type FrictionCounts = Readonly<{
  source_files_changed: number
  product_modules_changed: number
  hub_files_changed: number
}>

// Rename detection is Git's default; it is pinned so a user's diff.renames cannot change counts.
const diffOptions = ["--no-color", "--find-renames"] as const
const logOptions = ["--no-show-signature", ...diffOptions] as const
const sourcePrefix = `${definitions.source_prefix}/`
const hubSeries = new Map<string, string>([
  ...definitions.hub_files.map((path) => [path, path] as const),
  ...definitions.hub_renames.map(({ from, to }) => [from, to] as const),
])

export function readGitHead(root: string, measuredPaths: readonly string[]): GitHead {
  const [commit = "", committedAt = ""] = git(root, ["log", "-1", "--format=%H%x00%cI", "HEAD"])
    .trim()
    .split("\0")
  const status = git(root, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=all",
    "--",
    ...measuredPaths,
  ])
  return {
    commit,
    committed_at: committedAt,
    worktree_clean: status.length === 0,
    shallow: isShallow(root),
  }
}

/**
 * Hotspot commits per file, the W0 hub split and the change window; null in a shallow clone,
 * whose boundary commits would pass for root commits. Root commits import the tree at once
 * (`d8c8d43` here) and are not changes. `files` are relative to the source root.
 */
export function measureHistory(
  root: string,
  input: Readonly<{ files: readonly string[]; windowSize: number }>,
): History | null {
  if (isShallow(root)) return null
  const roots = new Set(lines(git(root, ["rev-list", "--max-parents=0", "HEAD"])))
  return {
    root_commits: [...roots].sort(compareText),
    file_commits: new Map(
      input.files.map((path) => [path, fileCommitCount(root, `${sourcePrefix}${path}`, roots)]),
    ),
    hub_changes: measureHubChanges(root, roots),
    change_window: measureChangeWindow(root, roots, input.windowSize),
  }
}

/** The computed `Friction:` keys of the change between the two ends of `range`. */
export function measureFriction(root: string, range: string): FrictionCounts {
  const change = countChange(
    parseNameStatus(git(root, ["diff", "-z", "--name-status", ...diffOptions, range, "--"])),
  )
  return {
    source_files_changed: change.files,
    product_modules_changed: change.modules,
    hub_files_changed: change.hubs,
  }
}

function isShallow(root: string): boolean {
  return git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true"
}

function fileCommitCount(root: string, path: string, roots: ReadonlySet<string>): number {
  const commits = lines(
    git(root, ["log", ...logOptions, "--no-merges", "--follow", "--format=%H", "HEAD", "--", path]),
  )
  return commits.filter((commit) => !roots.has(commit)).length
}

/**
 * W0 formula: non-merge commits that changed a source file, split by whether they touched a hub
 * file; the mean counts changed source files per commit. This is association, not causation.
 */
function measureHubChanges(root: string, roots: ReadonlySet<string>): HubChanges {
  const changes = commitChanges(root, ["--no-merges"], roots)
    .map(({ entries }) => countChange(entries))
    .filter(({ files }) => files > 0)
  const hub = changes.filter(({ hubs }) => hubs > 0).map(({ files }) => files)
  const other = changes.filter(({ hubs }) => hubs === 0).map(({ files }) => files)
  return {
    source_commits: changes.length,
    hub_commits: hub.length,
    hub_commit_source_files: sum(hub),
    other_commits: other.length,
    other_commit_source_files: sum(other),
    hub_commit_source_files_mean: mean(hub),
    other_commit_source_files_mean: mean(other),
  }
}

/** Folder modules touched by each of the newest first-parent changes to source files. */
function measureChangeWindow(root: string, roots: ReadonlySet<string>, size: number): ChangeWindow {
  const window = commitChanges(root, ["--first-parent", "--diff-merges=first-parent"], roots)
    .map((change) => ({ ...change, ...countChange(change.entries) }))
    .filter(({ files }) => files > 0)
    .slice(0, size)
  const counts = window.map(({ modules }) => modules).sort((left, right) => left - right)
  const bound = (change: (typeof window)[number] | undefined) =>
    change === undefined ? null : { commit: change.commit, committed_at: change.committedAt }
  return {
    changes: window.length,
    oldest: bound(window.at(-1)),
    newest: bound(window[0]),
    modules_per_change_median: lowerQuantile(counts, 0.5),
    modules_per_change_p90: lowerQuantile(counts, 0.9),
    changes_with_3_or_more_modules: counts.filter((count) => count >= 3).length,
  }
}

type ChangeEntry = Readonly<{ status: string; paths: readonly string[] }>
type CommitChange = Readonly<{
  commit: string
  committedAt: string
  entries: readonly ChangeEntry[]
}>

function commitChanges(
  root: string,
  selection: readonly string[],
  roots: ReadonlySet<string>,
): readonly CommitChange[] {
  const output = git(root, [
    "log",
    ...logOptions,
    ...selection,
    "-z",
    "--name-status",
    "--format=%x01%H %cI",
    "HEAD",
  ])
  const changes: CommitChange[] = []
  for (const record of output.split("\x01").slice(1)) {
    const header = record.indexOf("\0")
    const [commit = "", committedAt = ""] = record.slice(0, header).split(" ")
    if (!roots.has(commit))
      changes.push({ commit, committedAt, entries: parseNameStatus(record.slice(header + 1)) })
  }
  return changes
}

/**
 * `--name-status -z` output: a status, then one path, or the old and new path of a rename or copy.
 * Git separates a commit header from its entries with a newline.
 */
function parseNameStatus(output: string): readonly ChangeEntry[] {
  const fields = output.replace(/^\n/u, "").split("\0")
  const entries: ChangeEntry[] = []
  for (let index = 0; index < fields.length; ) {
    const status = fields[index] ?? ""
    if (status === "") break
    const count = /^[RC]/u.test(status) ? 2 : 1
    const paths = fields.slice(index + 1, index + 1 + count)
    if (!/^[A-Z]\d*$/u.test(status) || paths.length !== count)
      throw new Error(`ARCHITECTURE_METRICS_GIT_OUTPUT: unexpected entry ${JSON.stringify(status)}`)
    entries.push({ status, paths })
    index += 1 + count
  }
  return entries
}

/** Files under src a change touches; see `definitions.change_files`. */
function countChange(entries: readonly ChangeEntry[]): {
  files: number
  modules: number
  hubs: number
} {
  let files = 0
  const modules = new Set<string>()
  const hubs = new Set<string>()
  for (const { status, paths } of entries) {
    // A copy leaves its source unchanged; a rename changes both of its paths.
    const changed = (status.startsWith("R") ? paths : paths.slice(-1))
      .filter((path) => path.startsWith(sourcePrefix))
      .map((path) => path.slice(sourcePrefix.length))
    if (changed.length > 0) files += 1
    for (const path of changed) {
      modules.add(folderModule(path))
      const hub = hubSeries.get(path)
      if (hub !== undefined) hubs.add(hub)
    }
  }
  return { files, modules: modules.size, hubs: hubs.size }
}

/** The observed value at or below the linear-interpolation position (numpy `method="lower"`). */
function lowerQuantile(sorted: readonly number[], quantile: number): number | null {
  return sorted[Math.floor(quantile * (sorted.length - 1))] ?? null
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

/** Rounded to two decimals; the integer sum and count are reported beside it. */
function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null
  return Math.round((100 * sum(values)) / values.length) / 100
}

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line.length > 0)
}
