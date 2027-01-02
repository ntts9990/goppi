import { spawnSync } from "node:child_process"
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs"
import { devNull } from "node:os"
import { isAbsolute } from "node:path"

const TRUSTED_GIT_EXECUTABLE_CANDIDATES = [
  "/opt/homebrew/bin/git",
  "/usr/local/bin/git",
  "/usr/bin/git",
] as const

export function findTrustedGitExecutable(configuredExecutable?: string): string | undefined {
  if (configuredExecutable !== undefined) {
    return canonicalExecutable(configuredExecutable)
  }
  for (const candidate of TRUSTED_GIT_EXECUTABLE_CANDIDATES) {
    if (!existsSync(candidate)) continue
    const executable = canonicalExecutable(candidate)
    if (executable !== undefined && supportsReadOnlyInventory(executable)) return executable
  }
  return undefined
}

/** The first installed Git, also one too old for `--no-lazy-fetch`: only for a read of the index. */
export function findInstalledGitExecutable(): string | undefined {
  for (const candidate of TRUSTED_GIT_EXECUTABLE_CANDIDATES) {
    const executable = canonicalExecutable(candidate)
    if (executable !== undefined) return executable
  }
  return undefined
}

// Every hook event name in githooks(5) at git/git 7fb6055e678f (29 names; v2.56.1's generated
// hook-list.h has the same less receive-report). A configured hook (`hook.<name>.command`,
// Git 2.54) fires only for such an event, and `hook.<event>.enabled=false` is documented to
// disable "all hooks for the <event> hook event" (Documentation/config/hook.adoc at the same
// commit); there is no single switch for every event, so each is listed. Released Git weakens
// this: 2.50.1 and 2.56.1 still run a hooks-directory hook under it, so `core.hooksPath=/dev/null`
// below stays the guard for that directory, and on 2.56.1 a repository that also names a hook
// after the event (`[hook "<event>"] command = ...`) turns the switch into one for that named hook
// only. No read in Goppi writes the index or a ref, so no read reaches a hook. The base-only
// commit's add and commit write them only in a staging Git directory beside the workspace that no
// public path names; there these switches are a second layer, against a process that can write the
// workspace root and finds that directory while Goppi builds in it.
const GIT_KNOWN_HOOK_EVENTS = [
  "applypatch-msg",
  "commit-msg",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "p4-prepare-changelist",
  "post-applypatch",
  "post-checkout",
  "post-commit",
  "post-index-change",
  "post-merge",
  "post-receive",
  "post-rewrite",
  "post-update",
  "pre-applypatch",
  "pre-auto-gc",
  "pre-commit",
  "pre-merge-commit",
  "pre-push",
  "pre-rebase",
  "pre-receive",
  "prepare-commit-msg",
  "proc-receive",
  "push-to-checkout",
  "receive-report",
  "reference-transaction",
  "sendemail-validate",
  "update",
] as const

// The execution settings this environment overrides on the repository's own config. Git honors
// them over "values in configuration files" but "overridden by any explicit options passed via
// `git -c`" (`GIT_CONFIG_COUNT`, Git 2.31). Each entry is the repository-controlled path to a
// command that Git would otherwise run. For a source repository, which Goppi reads with its own
// `.git` as the Git directory, they are the guard; `diff.external` and `log.showSignature` cover
// its reads. A task workspace's Git runs only in a Git directory Goppi wrote, so there they are a
// second layer, against a process that finds the staging or inspection directory while Goppi uses
// it: `core.fsmonitor` for either, and `core.hooksPath`, the hook events and `commit.gpgSign` for
// the base-only commit.
const READ_ONLY_GIT_CONFIG_PAIRS: readonly (readonly [string, string])[] = [
  // `core.fsmonitor`, otherwise the "pathname of the "fsmonitor" hook command", runs when the
  // index is read (`ls-files`, `fsck`). `core.hooksPath=/dev/null` keeps any `$GIT_DIR/hooks` or
  // configured-directory hook, such as post-index-change ("invoked when the index is written"),
  // from being found; the per-event switches below are meant for a `hook.<name>.command`, which
  // core.hooksPath does not cover, within the limits above. `diff.external=` makes a patch diff
  // fail rather than run the repository's external diff.
  ["core.fsmonitor", "false"],
  ["core.hooksPath", devNull],
  ["diff.external", ""],
  // `log.showSignature=false` keeps `git show -s`/`git log` from verifying a commit's signature
  // through `gpg.program`; `commit.gpgSign=false` keeps the base-only commit Goppi writes from
  // signing through it. Both close the `gpg.program` path a signed-looking fix commit would open.
  ["log.showSignature", "false"],
  ["commit.gpgSign", "false"],
  ...GIT_KNOWN_HOOK_EVENTS.map((event) => [`hook.${event}.enabled`, "false"] as const),
]

/**
 * The one environment for every Git process Goppi starts. Git treats a repository's own config,
 * hooks and attributes as places that name commands to run: "By default, Git will refuse to even
 * parse a Git config of a repository owned by someone else, let alone run its hooks"
 * (`safe.directory`). A source repository and a task workspace belong to the same user, so any
 * process that can write their `.git` could otherwise pick a command for Git to run. Goppi runs a
 * task workspace's Git only in Git directories it wrote and reads the workspace's `.git` as data;
 * a source repository's reads still use its own `.git`.
 *
 * Global and system config are not read. The `READ_ONLY_GIT_CONFIG_PAIRS` override the
 * repository's own config, including what it includes (every trusted executable also accepts
 * `--no-lazy-fetch`, Git 2.45). Limits: this is a deny list of known execution keys, so a key or
 * a hook event Git adds later needs its own pair. Attributes cannot be switched off here:
 * `$GIT_DIR/info/attributes` takes the highest precedence and a filter of any name has a `clean`
 * command "used to convert the contents of worktree file upon checkin", so a caller must not ask
 * Git to reread worktree content; a reader that shows a signature also passes `--no-show-signature`.
 */
export function readOnlyGitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    // No transport has this name, so Git starts no transport helper or `core.sshCommand`. It takes
    // precedence over the repository's `protocol.*` and also holds before Git 2.45.
    GIT_ALLOW_PROTOCOL: "none",
    GIT_ASKPASS: devNull,
    GIT_CONFIG_COUNT: String(READ_ONLY_GIT_CONFIG_PAIRS.length),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C",
    LC_ALL: "C",
    PAGER: "cat",
  }
  READ_ONLY_GIT_CONFIG_PAIRS.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key
    environment[`GIT_CONFIG_VALUE_${index}`] = value
  })
  return environment
}

function canonicalExecutable(input: string): string | undefined {
  if (!isAbsolute(input)) return undefined
  try {
    const resolved = realpathSync(input)
    if (!statSync(resolved).isFile()) return undefined
    accessSync(resolved, constants.X_OK)
    return resolved
  } catch (cause) {
    if (isExpectedExecutableFilesystemError(cause)) return undefined
    throw cause
  }
}

function isExpectedExecutableFilesystemError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false
  const code = Reflect.get(cause, "code")
  return (
    code === "EACCES" ||
    code === "ELOOP" ||
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "EPERM"
  )
}

function supportsReadOnlyInventory(executable: string): boolean {
  const probe = spawnSync(executable, ["--no-lazy-fetch", "--version"], {
    env: readOnlyGitEnvironment(),
    killSignal: "SIGKILL",
    stdio: "ignore",
    timeout: 1_000,
  })
  return probe.error === undefined && probe.signal === null && probe.status === 0
}
