// Runs the cases of a sealed plan with your Codex CLI.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { realPath, requireProgram, runCli } from "./cli-process.mjs"
import { runPairedExample } from "./paired-run.mjs"
import { ExampleError } from "./support.mjs"

const TOKEN_COUNTS = [
  "input_tokens",
  "cached_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
]

const isCount = (value) => Number.isSafeInteger(value) && value >= 0

/**
 * The models of each event `model rerouted: <from> -> <to> (<reason>)`. A name is null if the text
 * after the first words has another form.
 */
const findReroutes = (events) => [
  ...new Set(
    events
      .filter(({ type }) => type === "item.completed")
      .map(({ item }) => /^model rerouted: (.*)$/su.exec(item?.message)?.[1])
      .filter((text) => text !== undefined)
      .flatMap((text) => /^(\S+) -> (\S+) \([^()]*\)$/u.exec(text)?.slice(1) ?? [null, null]),
  ),
]

/**
 * A warning if Codex tried commands and none of them was successful. Codex reports a command that it
 * refused before the start as a `tool_call` without a status.
 */
function findFailedCommands(events) {
  const commands = events.flatMap(({ type, item }) =>
    type === "item.completed" &&
    (item?.type === "command_execution" ||
      (item?.type === "tool_call" && item.tool === "exec_command"))
      ? [item]
      : [],
  )
  if (commands.length === 0 || commands.some(({ status }) => status === "completed"))
    return undefined
  return `Codex reports no successful command (${commands.length} failed). It possibly answered without the files of the case. A search that found nothing also counts as failed. This warning does not change the result`
}

/** `scratch` has the workspace and the TMPDIR of Codex. */
const isInTmp = (scratch) =>
  process.platform === "linux" && scratch.startsWith(`${realPath("/tmp")}/`)

/**
 * Commands can use the workspace and the system tools. They cannot read another directory. `program`
 * is one more file that they can read, or undefined.
 *
 * On Linux, a rule that denies /tmp also hides a workspace in it that is only readable, and the sandbox
 * does not start if TMPDIR is in /tmp too. Without that rule, /tmp is closed there like each directory
 * that the profile does not name. `checkSandbox` makes sure of this. On macOS, keep the rule: without
 * it, the commands can read /tmp.
 */
function permissions({ scratch, artifact }, program) {
  const access = artifact === "patch" ? "write" : "read"
  const tmp = isInTmp(scratch) ? "" : '":slash_tmp"="deny",'
  const more = program === undefined ? "" : `,${JSON.stringify(program)}="read"`
  return `permissions.external-run={filesystem={":minimal"="read",${tmp}":tmpdir"="deny",":workspace_roots"={"."="${access}"}${more}}}`
}

/** The time for all the checks of the sandbox together. */
const CHECK_SECONDS = 60

/**
 * Runs one command in the sandbox of the runs, without a model and without the key. If the sandbox
 * does not operate, Codex can read no file, but it still gives an answer that costs money.
 *
 * `codex exec` obeys the rules of an administrator, which can replace the permissions. `codex sandbox`
 * ignores these rules without --include-managed-config.
 *
 * On Linux, the sandbox starts the program of Codex again. If Codex is not in a system directory, the
 * permissions hide that program. Gives the program if the commands must be able to read it.
 */
async function checkSandbox({ scratch, env, hidden, artifact, interrupted }) {
  if (process.platform !== "linux") return undefined
  const directory = join(scratch, "check")
  const text = "The sandbox can read this file.\n"
  mkdirSync(directory)
  writeFileSync(join(directory, "check.txt"), text)
  const end = performance.now() + CHECK_SECONDS * 1_000
  const run = async (command, program) => {
    const settings = ["--config", permissions({ scratch, artifact }, program)]
    const { status, signal, stdout, stderr, cut } = await runCli(
      "codex",
      [
        ...["sandbox", ...settings, "--permission-profile", "external-run"],
        ...["--include-managed-config", "--cd", directory, "--", ...command],
      ],
      {
        cwd: directory,
        env,
        input: "",
        timeoutMs: Math.max(end - performance.now(), 1),
        interrupted,
      },
    )
    if (interrupted.aborted)
      throw new ExampleError("You stopped the check of the Codex sandbox. Nothing was started.")
    const said = stderr.trim()
    const shown = said === "" ? "" : `${said.slice(-2_000)}\n`
    if (cut !== undefined)
      throw new ExampleError(
        `The example stopped the check of the Codex sandbox, because ${cut}. The check has a limit of ${CHECK_SECONDS} seconds. Nothing was started.\n${shown}Codex possibly cannot run a command in its sandbox. This command tests only the basic sandbox: codex sandbox -- true\nCorrect this problem, and then start the same command again.`,
      )
    return {
      output: status === 0 ? stdout : undefined,
      problem: said || `exit ${status ?? signal}`,
      shown,
    }
  }
  const requireClosed = async (program) => {
    // Not in the TMPDIR of Codex, which has a rule of its own.
    const other = join(scratch, "other.txt")
    writeFileSync(other, "A command must not read this file.\n")
    // The second `cat` shows that the sandbox operated, so another problem is not taken for a closed file.
    const command = ["sh", "-c", 'cat "$1" 2>/dev/null; cat check.txt', "sh", other]
    const { output, shown } = await run(command, program)
    if (output === text) return
    const [cause, place] = isInTmp(scratch)
      ? ["The sandbox does not close /tmp on this computer.", "/tmp"]
      : [
          "TMPDIR is in a directory that the commands can always read, for example /usr.",
          "a system directory",
        ]
    throw new ExampleError(
      `The example cannot make sure that files outside the workspace are closed to the commands of Codex. It used a test file in ${dirname(scratch)}. Nothing was started.\n${shown}Possible causes:\n- An administrator set rules for Codex on this computer, and they do not permit the permission profile \`external-run\` of the example. Another TMPDIR does not help then. Ask the administrator to permit this profile.\n- ${cause} Set TMPDIR to a new empty directory that is not in ${place}.\nThen start the same command again.`,
    )
  }
  let { output, problem, shown } = await run(["cat", "check.txt"])
  if (output === text) {
    await requireClosed()
    return undefined
  }
  const missing = /^bwrap: execvp (\/.+): No such file or directory$/mu.exec(problem)?.[1]
  if (missing !== undefined && existsSync(missing)) {
    const program = requireProgram(missing, hidden)
    // The message alone does not show that this file is Codex. The parent of a command in the sandbox
    // is the program that the installed `codex` started there, and Linux gives the path of its file.
    // Without -v, readlink gives no reason for a failure.
    const parent =
      'cat check.txt && { readlink "/proc/$PPID/exe" || { readlink -v "/proc/$PPID/exe" >/dev/null; echo unknown; }; }'
    ;({ output, problem, shown } = await run(["sh", "-c", parent], program))
    if (output === `${text}${program}\n`) {
      await requireClosed(program)
      return program
    }
    if (output === `${text}unknown\n`)
      throw new ExampleError(
        `The example cannot make sure that this file is the program of Codex: ${program}\nIt could not read /proc/<parent>/exe in the Codex sandbox, for example because the sandbox has no /proc. This can occur in a container.\n${shown}The example does not let the commands of Codex read the file. Nothing was started.\nInstall Codex in a system directory, for example /usr/local/bin. A link to a file in your home directory is not sufficient. The commands can read these directories, so this file is then not necessary.`,
      )
    if (output?.startsWith(text))
      throw new ExampleError(
        `The Codex sandbox did not find this file, but the file is not the program of Codex: ${program}\nThe example does not let the commands of Codex read it. Nothing was started.\nInstall Codex again, and then start the same command again.`,
      )
  }
  throw new ExampleError(
    `Codex cannot run a command in its sandbox, so it could not read the files of a case. Nothing was started.\n${problem.slice(-2_000)}\nCorrect this problem, and then start the same command again. If the message is from bwrap, the system possibly does not permit the sandbox, for example because of AppArmor.`,
  )
}

await runPairedExample({
  script: "codex.mjs",
  command: "codex",
  toolName: "codex-cli",
  // The version that this example was compared with.
  minimumVersion: "0.179.0",
  keyVariable: "CODEX_API_KEY",
  stateVariable: "CODEX_HOME",
  environment: {},
  // Other sign-in variables of Codex. Its documentation gives no order between them and the key.
  otherAccounts: ["CODEX_ACCESS_TOKEN", "OPENAI_FEDERATION_RULE_ID"],
  beforeSavedSignIn: [],
  // `codex exec` reports tokens and no cost. Its budget for a run does not count cached input, and the
  // last request can go above it.
  usage: { option: "max-tokens", unit: "tokens", scale: 1, strict: false },
  check: checkSandbox,
  start: ({ workspace, scratch, artifact, model, usageLimit, checked: program }) => {
    const answerFile = join(scratch, "answer.txt")
    const settings = [
      permissions({ scratch, artifact }, program),
      'default_permissions="external-run"',
      'approval_policy="never"',
      'web_search="disabled"',
      `features.rollout_budget={enabled=true,limit_tokens=${usageLimit},reminder_at_remaining_tokens=[1]}`,
      // Commands do not get the API key.
      'shell_environment_policy={inherit="core"}',
    ]
    return {
      argv: [
        ...["exec", "--cd", workspace, "--skip-git-repo-check"],
        ...["--ephemeral", "--ignore-user-config", "--ignore-rules", "--no-subagents"],
        ...settings.flatMap((setting) => ["--config", setting]),
        ...(model === undefined ? [] : ["--model", model]),
        ...["--json", "--output-last-message", answerFile, "-"],
      ],
      result: (stdout) => {
        const events = stdout
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line))
        const turns = events.filter(({ type }) => type === "turn.completed")
        if (turns.length === 0) {
          const problem = events.findLast(({ type }) => type === "turn.failed")?.error?.message
          const status = /^unexpected status (401|403)\b/u.exec(problem)?.[1]
          return {
            failed: ["Codex completed no turn.", problem].filter(Boolean).join(" "),
            stop:
              status &&
              `the API refused the account (status ${status}). Check the API key or the saved sign-in`,
          }
        }
        const reroutes = findReroutes(events)
        const count = (name) => turns.reduce((total, { usage }) => total + usage[name], 0)
        const tokens = Object.fromEntries(TOKEN_COUNTS.map((name) => [name, count(name)]))
        // Only for the cost. Without this number, the other ones still count.
        const cacheWrites = turns.every(({ usage }) => isCount(usage.cache_write_input_tokens))
          ? { cache_write_input_tokens: count("cache_write_input_tokens") }
          : {}
        return {
          // The cached, the cache write and the reasoning tokens are parts of the other two numbers.
          ...(Object.values(tokens).every(Number.isSafeInteger)
            ? {
                usage: tokens.input_tokens + tokens.output_tokens,
                detail: { tokens: { ...tokens, ...cacheWrites } },
              }
            : {}),
          // Usually no event names the model, so the name of --model is the only one. But Codex
          // reports when the API answers with another model, and not which requests that model got.
          model: reroutes.length > 0 ? reroutes : undefined,
          warning: findFailedCommands(events),
          answer: existsSync(answerFile) ? readFileSync(answerFile, "utf8") : undefined,
        }
      },
    }
  },
})
