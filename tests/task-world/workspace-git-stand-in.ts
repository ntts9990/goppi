import { chmod, writeFile } from "node:fs/promises"

type GitExecutableModule = typeof import("../../src/evalset/git-executable.js")

/**
 * The Git Goppi's own owners get when they resolve one without an argument: the Git under test, or a
 * stand-in that runs it, so every cell runs the same Git as its plain-Git control. A test file mocks
 * `src/evalset/git-executable.js` with `withGitSeam` and sets `gitSeam.git`.
 */
export const gitSeam: { git: string | undefined } = { git: undefined }

export function withGitSeam(actual: GitExecutableModule): GitExecutableModule {
  return {
    ...actual,
    findTrustedGitExecutable: (configured?: string) =>
      configured === undefined && gitSeam.git !== undefined
        ? gitSeam.git
        : actual.findTrustedGitExecutable(configured),
    findInstalledGitExecutable: () => gitSeam.git ?? actual.findInstalledGitExecutable(),
  }
}

/** What a stand-in Git does around the real Git it runs with the same arguments and directory. */
export type StandInGit = Readonly<{
  /** The real Git. */
  git: string
  /**
   * Runs it without the read-only environment's execution pairs (`GIT_CONFIG_COUNT`) and lazy-fetch
   * guards (`GIT_NO_LAZY_FETCH` and `--no-lazy-fetch`), so only the structure can keep a planted
   * command from running.
   */
  withoutGuards?: boolean
  /** Appends each call's arguments, joined by spaces, as one line to this file. */
  recordArguments?: string
  /**
   * After each successful `init`, plants into `<workspace>/.git` what a racer that knows the public
   * workspace path would: appends `<payload>/config` to its config and copies `<payload>/git` into
   * it, creating the directory unless `onlyIntoExisting`.
   */
  plantAfterInit?: Readonly<{ workspace: string; payload: string; onlyIntoExisting: boolean }>
  /**
   * On the first `rev-parse HEAD^{tree}`, runs `status --porcelain=v1` and `diff HEAD` with the
   * same leading options and working directory, and appends each exit status to this file.
   */
  probeWorktreeReads?: string
}>

/** Writes the stand-in as an executable shell script at `path` and returns that path. */
export async function writeStandInGit(path: string, standIn: StandInGit): Promise<string> {
  const lines = ["#!/bin/sh", `real=${quote(standIn.git)}`]
  if (standIn.withoutGuards === true)
    lines.push(
      "unset GIT_CONFIG_COUNT GIT_NO_LAZY_FETCH",
      "for argument do",
      "  shift",
      '  [ "$argument" = --no-lazy-fetch ] || set -- "$@" "$argument"',
      "done",
    )
  if (standIn.recordArguments !== undefined)
    lines.push(`printf '%s\\n' "$*" >> ${quote(standIn.recordArguments)}`)
  const probe = standIn.probeWorktreeReads
  if (probe !== undefined)
    lines.push(
      // Keeps the leading options, which carry no separate values, and drops the subcommand.
      "probe() {",
      "  for argument do",
      "    shift",
      '    case "$argument" in',
      '      --*) set -- "$@" "$argument" ;;',
      "      *) shift; break ;;",
      "    esac",
      "  done",
      '  "$real" "$@" status --porcelain=v1 >/dev/null 2>&1',
      `  echo "status $?" >> ${quote(probe)}`,
      '  "$real" "$@" diff HEAD >/dev/null 2>&1',
      `  echo "diff $?" >> ${quote(probe)}`,
      "}",
      'case " $* " in',
      `  *" rev-parse HEAD^{tree} ") [ -e ${quote(probe)} ] || probe "$@" ;;`,
      "esac",
    )
  lines.push('"$real" "$@"', "status=$?")
  const plant = standIn.plantAfterInit
  if (plant !== undefined) {
    const target = quote(`${plant.workspace}/.git`)
    const directory = plant.onlyIntoExisting
      ? `[ -d ${target} ]`
      : `{ [ -d ${target} ] || mkdir ${target}; }`
    lines.push(
      'if [ "$status" -eq 0 ]; then',
      '  case " $* " in',
      `    *" init "*) ${directory} &&`,
      `      cat ${quote(`${plant.payload}/config`)} >> ${quote(`${plant.workspace}/.git/config`)} &&`,
      `      cp -R ${quote(`${plant.payload}/git/.`)} ${target}/ ;;`,
      "  esac",
      "fi",
    )
  }
  lines.push('exit "$status"', "")
  await writeFile(path, lines.join("\n"), { mode: 0o700 })
  await chmod(path, 0o700)
  return path
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
