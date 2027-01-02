// Runs the cases of a sealed plan with your Claude Code CLI.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { runPairedExample } from "./paired-run.mjs"

await runPairedExample({
  script: "claude-code.mjs",
  command: "claude",
  toolName: "claude-code",
  // The version that this example was compared with.
  minimumVersion: "2.1.354",
  keyVariable: "ANTHROPIC_API_KEY",
  stateVariable: "CLAUDE_CONFIG_DIR",
  environment: {
    // The version must not change between two runs.
    DISABLE_AUTOUPDATER: "1",
    // The hooks of the harness do not get the API key.
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
  },
  // Claude Code uses these before ANTHROPIC_API_KEY, or sends the key to another server.
  otherAccounts: [
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_VERTEX",
  ],
  beforeSavedSignIn: [
    "ANTHROPIC_FEDERATION_RULE_ID",
    "ANTHROPIC_PROFILE",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ],
  usage: { option: "max-cost-usd", unit: "USD", scale: 1_000_000, strict: true },
  start: ({ workspace, scratch, artifact, model, usageLimit }) => {
    const rules = ["CLAUDE.md", ".claude/CLAUDE.md"]
      .map((file) => join(workspace, file))
      .filter((file) => existsSync(file))
    const eventFile = join(scratch, "events.jsonl")
    // A separate file, so a damaged record of the model cannot change the check of the rules.
    const stopFile = join(scratch, "stop.jsonl")
    // These hooks only write down what Claude Code loaded and which model it used.
    const recordIn = (file) => {
      const command = `cat >> '${file.replaceAll("'", "'\\''")}'`
      return [{ hooks: [{ type: "command", command }] }]
    }
    const record = recordIn(eventFile)
    const settings = {
      permissions: {
        blockReadsOutsideWorkingDirectories: true,
        blockWritesOutsideWorkingDirectories: true,
      },
      hooks: { SessionStart: record, InstructionsLoaded: record, Stop: recordIn(stopFile) },
    }
    return {
      argv: [
        ...["-p", "--output-format", "json", "--no-session-persistence"],
        // CLAUDE.md of the commit is a project source. Your own settings and MCP servers stay out.
        ...["--setting-sources", "project", "--strict-mcp-config"],
        ...["--settings", JSON.stringify(settings)],
        ...["--max-budget-usd", String(usageLimit)],
        ...(model === undefined ? [] : ["--model", model]),
        ...(artifact === "patch"
          ? // `--permission-mode acceptEdits` has no effect together with the variable above.
            ["--tools", "Read,Glob,Grep,Edit,Write", "--allowedTools", "Edit,Write"]
          : ["--tools", "Read,Glob,Grep"]),
      ],
      result: (stdout) => {
        const { subtype, is_error, api_error_status, result, ...rest } = JSON.parse(stdout)
        const costUsd = rest.total_cost_usd
        const known = Number.isFinite(costUsd) && costUsd >= 0
        return {
          answer: result,
          model: findModel(rest.modelUsage, stopFile),
          ...(known ? { costUsd, usage: Math.ceil(costUsd * 1_000_000) } : {}),
          // A failed sign-in or a rate limit sets `is_error` and keeps the subtype "success".
          failed:
            is_error || subtype !== "success"
              ? `Claude Code reported an error. ${result ?? subtype}`
              : undefined,
          stop: findRefusedAccount(api_error_status, result) ?? findMissingRules(eventFile, rules),
        }
      },
    }
  },
})

/**
 * `modelUsage` has one entry for each model that the run used, with the full name also when
 * `--model` was an alias. If it has many, the `Stop` hook shows the main one. Gives all the names if
 * the main one is not clear.
 */
function findModel(modelUsage, stopFile) {
  // A value of another kind names no model.
  const isRecord = modelUsage?.constructor === Object
  const names = isRecord ? Object.keys(modelUsage) : []
  if (names.length < 2) return names[0]
  const main = readMainModel(stopFile)
  return names.includes(main) ? main : names
}

/**
 * The `model` that all `Stop` events have, or undefined. Subagents have their own event. The field
 * exists from Claude Code 2.1.345: https://code.claude.com/docs/en/hooks#common-input-fields
 */
function readMainModel(stopFile) {
  try {
    const lines = readFileSync(stopFile, "utf8").trimEnd().split("\n")
    const models = new Set(lines.map((line) => JSON.parse(line).model))
    return models.size === 1 ? [...models][0] : undefined
  } catch {
    // The model is not worth the loss of a paid result.
    return undefined
  }
}

function findRefusedAccount(status, result) {
  const noWorkspace = status === 400 && String(result).includes("anthropic-workspace-id")
  return status === 401 || status === 403 || noWorkspace
    ? `the API refused the account (status ${status}). Check the API key or the saved sign-in. An API key must belong to one workspace: https://platform.claude.com/docs/en/manage-claude/api-keys`
    : undefined
}

/**
 * Bare mode skips the hooks and CLAUDE.md, and Anthropic will make it the default of `claude -p`.
 * Both arms would then run without the rules under test, and no error would show it.
 */
function findMissingRules(eventFile, rules) {
  const events = existsSync(eventFile)
    ? readFileSync(eventFile, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line))
    : []
  if (!events.some((event) => event.hook_event_name === "SessionStart"))
    return "Claude Code did not run the hooks of this example. It possibly ran in bare mode, which also skips CLAUDE.md"
  const loaded = (file) =>
    events.some(
      (event) => event.hook_event_name === "InstructionsLoaded" && event.file_path === file,
    )
  if (rules.length > 0 && !rules.some(loaded))
    return "Claude Code did not load CLAUDE.md of the commit, so the two arms had the same conditions"
  return undefined
}
