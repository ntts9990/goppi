// Runs the cases of a sealed plan with your Codex CLI.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { namesOne } from "./cli-process.mjs"
import { runPairedExample } from "./paired-run.mjs"
import { ExampleError, execute } from "./support.mjs"

const TOKEN_COUNTS = [
  "input_tokens",
  "cached_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
]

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
 * Commands can use the workspace and the system tools. They cannot read another directory. `program`
 * is one more file that they can read, or undefined.
 */
function permissions(artifact, program) {
  const access = artifact === "patch" ? "write" : "read"
  const more = program === undefined ? "" : `,${JSON.stringify(program)}="read"`
  return `permissions.external-run={filesystem={":minimal"="read",":slash_tmp"="deny",":tmpdir"="deny",":workspace_roots"={"."="${access}"}${more}}}`
}

/**
 * Runs one command in the sandbox of the runs, without a model and without the key. If the sandbox
 * does not operate, Codex can read no file, but it still gives an answer that costs money.
 *
 * On Linux, the sandbox starts the program of Codex again. If Codex is not in a system directory, the
 * permissions hide that program. Gives the program if the commands must be able to read it.
 */
function checkSandbox({ scratch, env, hidden, artifact }) {
  if (process.platform !== "linux") return undefined
  const directory = join(scratch, "check")
  const text = "The sandbox can read this file.\n"
  mkdirSync(directory)
  writeFileSync(join(directory, "check.txt"), text)
  const findProblem = (program) => {
    const { status, stdout, stderr, error } = execute(
      "codex",
      [
        ...["sandbox", "--config", permissions(artifact, program)],
        ...["--permission-profile", "external-run", "--cd", directory, "--", "cat", "check.txt"],
      ],
      { cwd: directory, env, mayFail: true, timeout: 60_000 },
    )
    if (status === 0 && stdout === text) return undefined
    return stderr.trim() || error?.message || `exit ${status}`
  }
  let problem = findProblem()
  if (problem === undefined) return undefined
  const program = /^bwrap: execvp (\/.+): No such file or directory$/mu.exec(problem)?.[1]
  if (program !== undefined && existsSync(program)) {
    if (namesOne(hidden, program))
      throw new ExampleError(
        `Codex is in the Goppi project or in the harness repository: ${program}\nIts commands must read that file, but they must not see these directories. Install Codex in another directory. Nothing was started.`,
      )
    problem = findProblem(program)
    if (problem === undefined) return program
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
      permissions(artifact, program),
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
            failed: `Codex completed no turn. ${problem ?? ""}`,
            stop:
              status &&
              `the API refused the account (status ${status}). Check the API key or the saved sign-in`,
          }
        }
        const reroutes = findReroutes(events)
        const tokens = Object.fromEntries(
          TOKEN_COUNTS.map((name) => [
            name,
            turns.reduce((total, { usage }) => total + usage[name], 0),
          ]),
        )
        return {
          // The cached and the reasoning tokens are parts of the other two numbers.
          ...(Object.values(tokens).every(Number.isSafeInteger)
            ? { usage: tokens.input_tokens + tokens.output_tokens, detail: { tokens } }
            : {}),
          // Usually no event names the model, so the name of --model is the only one. But Codex
          // reports when the API answers with another model, and not which requests that model got.
          model: reroutes.length > 0 ? reroutes : undefined,
          answer: existsSync(answerFile) ? readFileSync(answerFile, "utf8") : undefined,
        }
      },
    }
  },
})
