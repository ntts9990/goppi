import { REAL_DOCKER_LIMITS, START_WAIT_EXPIRY_TESTS } from "../integration/real-docker-limits.js"
import type { RatchetFinding } from "./ratchet-ledger.js"

/**
 * Rules over the text of every file under tests/, by its path relative to tests/. The gate checks
 * its walk against Git's file list (walkProblems), so a walk that misses files fails there instead
 * of passing these rules vacuously. They read text: they count a literal in a comment too, and
 * cannot see a path or a limit built from parts. Their fixture tests build each probe from parts,
 * since the gate reads those tests too.
 */

/**
 * Each path Git lists that the walk did not read while it is a regular file there: the gate's
 * independent check that its walk of src and tests, which every text rule reads, saw the whole tree
 * (tree_walk_incomplete). A listed path that is gone or no longer a regular file is not unread.
 */
export function unreadFiles(
  listed: readonly string[],
  walked: ReadonlySet<string>,
  isFile: (path: string) => boolean,
): readonly string[] {
  return listed
    .filter((path) => !walked.has(path) && isFile(path))
    .map((path) => `${path}: Git lists it and the walk did not read it`)
}

/**
 * The problems of the gate's walk check, with its I/O passed in: `listFiles` gives Git's file list
 * of src and tests and `isFileThere` whether one listed path is a regular file, and either may
 * throw. A listed path that is gone, or whose parent is no longer a directory, was removed. Any
 * other error withholds the verdict, which fails like a kind error; the reason names Git's exit
 * status or the error code, never Git's own message, so the output stays one JSON object per line.
 */
export function walkProblems(
  walked: ReadonlySet<string>,
  listFiles: () => readonly string[],
  isFileThere: (path: string) => boolean,
): readonly string[] {
  try {
    return unreadFiles(listFiles(), walked, (path) => {
      try {
        return isFileThere(path)
      } catch (cause) {
        const code = (cause as { code?: unknown } | null | undefined)?.code
        if (code === "ENOENT" || code === "ENOTDIR") return false
        throw cause
      }
    })
  } catch (cause) {
    const { status, code, path } = (cause ?? {}) as Readonly<{
      status?: unknown
      code?: unknown
      path?: unknown
    }>
    const reason =
      typeof status === "number"
        ? `git ls-files exited with status ${status}`
        : `${String(code ?? cause)}${typeof path === "string" ? ` ${path}` : ""}`
    return [`withheld: the walk cannot be compared with Git's file list (${reason})`]
  }
}

/**
 * The macOS temporary root, which no other host has. A test that touches the host's temporary
 * directory uses `HOST_TEMPORARY_ROOT` (tests/support/host-temporary-root.mjs); the files that still
 * spell the root, as path data that no test creates, reads or binds, are the ratchet ledger
 * test-temporary-root.json. This file spells it only in escaped patterns, so it counts none here.
 */
const macosTemporaryRoot = /\/private\/tmp/gu
/** The macOS root as the prefix of a directory to create: never path data, listed or not. */
const createsUnderMacosRoot =
  /\b(?:mkdtemp(?:Sync)?\(\s*(?:(?:path\.)?(?:join|resolve)\(\s*)?|rootPrefix:\s*)["'`]\/private\/tmp(?:\/|["'`])/u

/** Each file's spellings of the macOS temporary root. */
export function temporaryRootFindings(
  tests: ReadonlyMap<string, string>,
): readonly RatchetFinding[] {
  return [...tests].flatMap(([file, text]) => {
    const count = text.match(macosTemporaryRoot)?.length ?? 0
    return count === 0 ? [] : [{ subject: file, rule: "macos_temporary_root_literal", count }]
  })
}

/** Each line that creates a directory under the macOS temporary root. */
export function checkTemporaryRootCreation(tests: ReadonlyMap<string, string>): readonly string[] {
  return [...tests].flatMap(([file, text]) =>
    text
      .split("\n")
      .flatMap((line, index) => (createsUnderMacosRoot.test(line) ? [`${file}:${index + 1}`] : [])),
  )
}

/**
 * Real Docker tests take the Docker CLI limit (C) from one owner,
 * tests/integration/real-docker-limits.ts, and only its registered start-wait expiry tests shorten
 * it. These checks catch the usual way a C is set, `docker_cli_timeout_ms:` followed by digits on
 * one line, and every file that names the expiry C; a C reached through a named constant or split
 * across lines passes them and is left to review. The registry and the limits default to the
 * owner's; fixture tests pass their own.
 */
export function checkRealDockerLimitOwner(
  tests: ReadonlyMap<string, string>,
  {
    expiryTests = START_WAIT_EXPIRY_TESTS,
    limits = REAL_DOCKER_LIMITS,
  }: Readonly<{
    expiryTests?: readonly Readonly<{ file: string; test: string }>[]
    limits?: Readonly<{ expiryCliTimeoutMs: number; unboundCliTimeoutMs: number }>
  }> = {},
): readonly string[] {
  const integration = new Map(
    [...tests].flatMap(([file, text]) =>
      /^integration\/.+\.(?:c|m)?[jt]s$/u.test(file) && file !== "integration/real-docker-limits.ts"
        ? [[file.slice("integration/".length), text] as const]
        : [],
    ),
  )
  const problems: string[] = []
  for (const [file, text] of integration)
    for (const [index, line] of text.split("\n").entries())
      if (/docker_cli_timeout_ms["']?\s*:\s*[0-9]/u.test(line))
        problems.push(`integration/${file}:${index + 1}: a literal Docker CLI limit`)
  const registered = new Set(expiryTests.map(({ file }) => file))
  for (const [file, text] of integration)
    if (text.includes("expiryCliTimeoutMs") && !registered.has(file))
      problems.push(`integration/${file}: uses expiryCliTimeoutMs without a registered test`)
  for (const { file, test } of expiryTests) {
    const text = integration.get(file) ?? ""
    if (!text.includes("expiryCliTimeoutMs"))
      problems.push(`integration/${file}: is registered but does not use expiryCliTimeoutMs`)
    if (!text.includes(`it("${test}"`))
      problems.push(`integration/${file}: has no registered test "${test}"`)
  }
  if (limits.expiryCliTimeoutMs >= limits.unboundCliTimeoutMs)
    problems.push("expiryCliTimeoutMs is not shorter than unboundCliTimeoutMs")
  return problems
}

/** A test file: Vitest's `*.test.*` and `*.spec.*`, and node:test's `*.node.mjs`. */
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.node\.mjs$/u
const codeFile = /\.[cm]?[jt]sx?$/u
/** A relative path literal that names a source root itself, such as "../../src/". */
const sourceRoot = "[\"'`](?:\\.\\./)+src/?[\"'`]"
const importsGate = /\b(?:from|import|require)\s*\(?\s*["'`][^"'`\n]*check-target-module-boundary/u
const takesSourceDirectory = new RegExp(
  String.raw`\bimport\s*(?:type\s+)?\{[^}]*\bsourceDirectory\b[^}]*\}|\bsourceDirectory\s*=[^\n]*${sourceRoot}`,
  "u",
)
const exportsSourceRoot = new RegExp(
  String.raw`\bexport\s+(?:const|let|var)\s+[\w$]+\s*=[^\n]*${sourceRoot}`,
  "u",
)

/**
 * The real source root belongs to architecture:check (scripts/check-target-module-boundary.ts),
 * which judges the whole tree once; tests judge fixtures. This fails the usual ways a real-tree
 * test comes back: a test that imports the gate; a test that takes the real root as
 * `sourceDirectory`, the name the architecture tests once shared, imported or bound to a relative
 * "../src" literal; and a module under tests/ that exports a root bound to such a literal. A test
 * that builds the root by hand under another name or from path parts, or runs the gate as a child
 * process, passes this check and is left to review.
 */
export function checkRealTreeRootInTests(tests: ReadonlyMap<string, string>): readonly string[] {
  return [...tests].flatMap(([file, text]) => [
    ...(testFile.test(file) && importsGate.test(text) ? [`${file}: imports the gate`] : []),
    ...(testFile.test(file) && takesSourceDirectory.test(text)
      ? [`${file}: takes the real source root as sourceDirectory`]
      : []),
    ...(codeFile.test(file) && exportsSourceRoot.test(text)
      ? [`${file}: exports the real source root`]
      : []),
  ])
}
