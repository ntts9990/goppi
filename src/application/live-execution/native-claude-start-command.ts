import { basename } from "node:path"
import { shellSingleQuote } from "../../project/display-text.js"
import {
  CLAUDE_CODE_OUTPUT_SCHEMA,
  createClaudeNativeExecutionPlan,
} from "../../runner/claude-agent-runner.js"
import { isClaudeCodeNativeVersion } from "../../runner/claude-code-native-versions.js"
import { CLAUDE_NATIVE_ENVIRONMENT, ClaudeAccountRunnerSchema } from "./native-claude-account.js"

const PROMPT_FILE = "/goppi-start-check/prompt"

/**
 * A shell command that starts the executable of a plan as Goppi starts it, so that the operator can
 * read the error output which Goppi does not show. It has the options and the variables of a real
 * case, because one of them can be the cause: `--version` or a plain start then shows no error. As
 * Goppi does, it starts a copy, because a launcher can need the files beside it. It names no key and
 * no key variable. Without a key, the CLI ends before its first model request. An administrator
 * setting can still give it a key, so the command also has the smallest limits.
 * There is none for a version that Goppi no longer starts, or for a path that a terminal would not
 * show as it is.
 */
export function claudeStartCommand(planRunner: unknown): string | undefined {
  const runner = ClaudeAccountRunnerSchema.safeParse(planRunner).data
  if (runner === undefined || !isClaudeCodeNativeVersion(runner.cli_version)) return undefined
  const { path } = runner.executable
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)) return undefined
  const { argv } = createClaudeNativeExecutionPlan({
    executable: path,
    expectedVersion: runner.cli_version,
    instruction: "",
    systemPromptFile: PROMPT_FILE,
    model: runner.model,
    sessionId: "00000000-0000-4000-8000-000000000000",
    outputSchema: CLAUDE_CODE_OUTPUT_SCHEMA,
    maxSteps: 1,
    maxBudgetUsd: 0.01,
  })
  const variables = Object.entries(CLAUDE_NATIVE_ENVIRONMENT).map(
    ([name, value]) => `${name}=${shellWord(value)}`,
  )
  // `env` reads a path with `=` as a variable, so the copy leaves out the folder, and such a name.
  const name = basename(path)
  const copy = `"$D/bin/"${name.includes("=") ? "claude" : shellWord(name)}`
  const words = argv.map((word) => (word === PROMPT_FILE ? `"$D/prompt"` : shellWord(word)))
  return [
    // The folder holds a copy of more than 300 MB, so Ctrl-C deletes it too.
    `(D="$(mktemp -d)" && trap 'cd /; rm -rf "$D"' EXIT && trap 'exit 130' INT TERM HUP &&`,
    `mkdir "$D/bin" "$D/home" && cd "$D/home" && {`,
    `echo test > "$D/prompt"; cp ${shellWord(path)} ${copy} &&`,
    `env -i PATH="$PATH" HOME="$D/home" TMPDIR="$D/home" TMP="$D/home" TEMP="$D/home"`,
    ...variables,
    copy,
    ...words,
    // Not the last command: a shell could replace itself with it and then not delete the folder.
    `< "$D/prompt"; exit $?; })`,
  ].join(" ")
}

function shellWord(value: string): string {
  return /^[\w@%+:,./-]+$/u.test(value) ? value : shellSingleQuote(value)
}
