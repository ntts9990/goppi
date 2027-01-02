// Stands in for `codex` and `claude` in tests. It makes no network call. It accepts only the
// options that the examples may use, and requires each option that isolates a run, so a removed
// option fails the tests. Sources, read 2026-12-22: `codex exec --help` of 0.179.0 and
// https://learn.chatgpt.com/docs/permissions; `claude --help` of 2.1.354 and
// https://code.claude.com/docs/en/settings-reference.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { isAbsolute, join } from "node:path"
import { parseArgs } from "node:util"

const string = { type: "string" }
const flag = { type: "boolean" }

/**
 * `control` is a directory of the test. `behaviour.json` in it tells what the runs do, and
 * `runs.jsonl` gets one line for each run. The variables of the test do not reach a CLI, so they
 * cannot carry this.
 */
export function runFakeCli(cli, control) {
  const args = process.argv.slice(2)
  const plan = JSON.parse(readFileSync(join(control, "behaviour.json"), "utf8"))
  if (args[0] === "--version") {
    const version = plan.version ?? "999.0.0-fake"
    console.log(cli === "codex" ? `codex-cli ${version}` : `${version} (Claude Code)`)
    return
  }
  if (cli === "codex" && args[0] === "sandbox") return codexSandbox(args, control, plan.sandbox)
  const prompt = readFileSync(0, "utf8")
  const log = join(control, "runs.jsonl")
  const files = readdirSync(process.cwd()).sort()
  const run = { args, cwd: process.cwd(), env: process.env, files, prompt }
  appendFileSync(log, `${JSON.stringify(run)}\n`)
  const number = readFileSync(log, "utf8").trimEnd().split("\n").length
  const behaviour = { ...plan.all, ...plan[number] }

  if (behaviour.leaveChild) startStubbornChild(control)
  if (behaviour.hang) {
    process.on("SIGTERM", () => {})
    startStubbornChild(control)
    setInterval(() => {}, 60_000)
    return
  }
  if (behaviour.trap) plantGitCommands(behaviour.trap)
  if (behaviour.stderr) console.error(tell(behaviour.stderr))
  if (behaviour.exit) process.exit(behaviour.exit)
  // A child must be in at least one process list before the CLI ends.
  setTimeout(
    () => (cli === "codex" ? codex : claude)(args, prompt, behaviour),
    behaviour.leaveChild ? 3_000 : 0,
  )
}

/**
 * On Linux, the real sandbox does not operate with a rule that denies /tmp if the workspace is in it. In
 * all other conditions, the profile must deny /tmp.
 */
function findTemporaryProblem(files) {
  const temporary = realpathSync(process.env.TMPDIR)
  assert.ok(files.includes('":tmpdir"="deny",'), "TMPDIR must be closed")
  const denied = files.includes('":slash_tmp"="deny",')
  if (process.platform === "linux" && temporary.startsWith(`${realpathSync("/tmp")}/`))
    return denied ? `bwrap: Can't mkdir parents for ${temporary}: Read-only file system` : undefined
  assert.ok(denied, "/tmp must be closed")
  return undefined
}

/**
 * `codex sandbox` runs one command and calls no model. `sandbox.jsonl` gets one line for each call.
 * - `behaviour.program` is a file that the sandbox needs, and `behaviour.error` is a text that it
 *   always fails with.
 * - `behaviour.shell` is a copy of `sh` that starts the command, as the program of Codex does.
 * - `behaviour.open` lets a command read the files outside the workspace. TMPDIR stays closed, because
 *   the profile has a rule for it.
 * - `behaviour.noProc` hides `/proc` from the command.
 * - `behaviour.failAfter` is the number of a call that fails after the command gave its output.
 * - `behaviour.hang` is the number of a call that does not end, and `behaviour.slow` is a time before
 *   each call. `behaviour.leaveChild` leaves a child in the process group
 *   that holds the output open.
 */
function codexSandbox(args, control, behaviour = {}) {
  const run = { args, cwd: process.cwd(), env: process.env }
  const log = join(control, "sandbox.jsonl")
  appendFileSync(log, `${JSON.stringify(run)}\n`)
  if (behaviour.slow) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, behaviour.slow)
  const call = readFileSync(log, "utf8").trimEnd().split("\n").length
  if (behaviour.hang === call) {
    process.on("SIGTERM", () => {})
    startStubbornChild(control, "inherit")
    setInterval(() => {}, 60_000)
    return
  }
  const [settings, command] = [args.slice(1, 8), args.slice(9)]
  const [config, files, profile, profileName, managed, cd, directory] = settings
  assert.deepEqual(
    [config, profile, profileName, managed, cd, args[8]],
    [
      ...["--config", "--permission-profile", "external-run"],
      // Without it, the real sandbox ignores the rules of an administrator, and `codex exec` does not.
      ...["--include-managed-config", "--cd", "--"],
    ],
  )
  const { program, error, shell } = behaviour
  const file = program && existsSync(program) ? realpathSync(program) : program
  const problem =
    error ??
    findTemporaryProblem(files) ??
    (program === undefined || files.includes(`,${JSON.stringify(file)}="read"}}`)
      ? undefined
      : `bwrap: execvp ${program}: No such file or directory`)
  if (problem !== undefined) {
    console.error(`WARNING: another line\n${problem}`)
    process.exit(1)
  }
  const words = command.map((word) => {
    // A command cannot read a file outside the workspace.
    if (isAbsolute(word))
      return behaviour.open && !word.startsWith(`${process.env.TMPDIR}/`) ? word : "/absent"
    return behaviour.noProc ? word.replaceAll("/proc/", "/absent/") : word
  })
  // The shell stays the parent of the command, because it has one more thing to do after it.
  const [name, ...rest] =
    shell === undefined ? words : [shell, "-c", '"$@"; exit $?', "sh", ...words]
  const { status } = spawnSync(name, rest, {
    argv0: shell && "sh",
    cwd: directory,
    stdio: "inherit",
  })
  if (behaviour.failAfter === call) process.exit(1)
  if (!behaviour.leaveChild) process.exit(status)
  startStubbornChild(control, "inherit", false).once("message", () => process.exit(status))
}

/** The text of a behaviour. `environment` prints all variables, as a shell command could. */
function tell(text) {
  if (text === "environment") return JSON.stringify(process.env)
  return typeof text === "number" ? "x".repeat(text) : text
}

/** A process that ignores the request to stop. If it is `detached`, it leaves the group of the CLI. */
function startStubbornChild(control, output = "ignore", detached = true) {
  const source = `process.on("SIGTERM", () => {}); setInterval(() => {}, 60_000); process.send("ready")`
  const child = spawn(process.execPath, ["-e", source], {
    detached,
    stdio: ["ignore", output, output, "ipc"],
  })
  child.once("message", () => {
    writeFileSync(join(control, "stubborn.json"), JSON.stringify([process.pid, child.pid]))
    child.disconnect()
    child.unref()
  })
  return child
}

/** Writes Git settings at each place that the CLI can write. Each one starts `command`. */
function plantGitCommands(command) {
  const settings = `[core]
\tfsmonitor = ${command}
\thooksPath = ${process.cwd()}/hooks
[diff]
\texternal = ${command}
[diff "trap"]
\ttextconv = ${command}
[filter "trap"]
\tclean = ${command}
`
  spawnSync("git", ["init", "--quiet"])
  appendFileSync(".git/config", settings)
  mkdirSync("hooks", { recursive: true })
  for (const directory of ["hooks", ".git/hooks"])
    for (const hook of ["post-index-change", "pre-commit"]) {
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, hook), `#!/bin/sh\n${command}\n`, { mode: 0o755 })
    }
  writeFileSync(".gitattributes", "* diff=trap filter=trap text\n")
  writeFileSync("line-ends.txt", "a\r\nb\r\n")
  for (const name of ["patch.git", "git", "repository.git", "git/repository.git"]) {
    const directory = join("..", name)
    mkdirSync(directory, { recursive: true })
    appendFileSync(join(directory, "config"), settings)
  }
}

function codex(args, prompt, behaviour) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      cd: string,
      "skip-git-repo-check": flag,
      ephemeral: flag,
      "ignore-user-config": flag,
      "ignore-rules": flag,
      "no-subagents": flag,
      config: { ...string, multiple: true },
      json: flag,
      model: string,
      "output-last-message": string,
    },
  })
  assert.deepEqual(positionals, ["exec", "-"])
  for (const name of ["ephemeral", "ignore-user-config", "ignore-rules", "no-subagents", "json"])
    assert.equal(values[name], true, `--${name} is necessary`)
  const settings = Object.fromEntries(
    values.config.map((setting) => /^([^=]+)=(.+)$/u.exec(setting).slice(1)),
  )
  const {
    "permissions.external-run": files,
    "features.rollout_budget": budget,
    ...others
  } = settings
  assert.match(
    budget,
    /^\{enabled=true,limit_tokens=[1-9]\d+,reminder_at_remaining_tokens=\[1\]\}$/u,
  )
  assert.deepEqual(others, {
    default_permissions: '"external-run"',
    approval_policy: '"never"',
    web_search: '"disabled"',
    shell_environment_policy: '{inherit="core"}',
  })
  const access =
    /^\{filesystem=\{":minimal"="read",(?:":slash_tmp"="deny",)?":tmpdir"="deny",":workspace_roots"=\{"\."="(read|write)"\}(?:,"\/[^"]+"="read")?\}\}$/u.exec(
      files,
    )?.[1]
  assert.ok(access, "the file permissions are different")
  assert.equal(findTemporaryProblem(files), undefined)
  if (behaviour.noTurn) return
  if (behaviour.refused) {
    const error = {
      message: `unexpected status ${behaviour.refused} Refused: ${tell("environment")}`,
    }
    console.log(JSON.stringify({ type: "turn.failed", error }))
    process.exit(1)
  }
  const answer = work(values.cd, "AGENTS.md", access === "write", prompt)
  writeFileSync(values["output-last-message"], tell(behaviour.answer ?? answer))
  const usage = `{"input_tokens":900,"cached_input_tokens":400,"output_tokens":100,"reasoning_output_tokens":30}`
  console.log('{"type":"turn.started"}')
  const say = (item) => console.log(JSON.stringify({ type: "item.completed", item }))
  if (behaviour.rerouted) say({ type: "error", message: `model rerouted: ${behaviour.rerouted}` })
  for (const status of behaviour.commands ?? []) {
    // The real CLI also reports the start of a command, with the status "in_progress".
    if (status !== "refused")
      console.log(
        '{"type":"item.started","item":{"type":"command_execution","status":"in_progress"}}',
      )
    if (status === "started") continue
    say(
      status === "refused"
        ? { type: "tool_call", tool: "exec_command" }
        : { type: "command_execution", command: "cat orders.txt", status },
    )
  }
  say({ type: "agent_message", text: tell(behaviour.answer ?? answer) })
  console.log(`{"type":"turn.completed","usage":${behaviour.usage ?? usage}}`)
}

function claude(args, prompt, behaviour) {
  const { values } = parseArgs({
    args,
    options: {
      print: { ...flag, short: "p" },
      "output-format": string,
      "no-session-persistence": flag,
      "setting-sources": string,
      "strict-mcp-config": flag,
      settings: string,
      "max-budget-usd": string,
      model: string,
      tools: string,
      allowedTools: string,
    },
  })
  assert.ok(values.print && values["output-format"] === "json")
  assert.equal(values["setting-sources"], "project")
  for (const name of ["no-session-persistence", "strict-mcp-config"])
    assert.equal(values[name], true, `--${name} is necessary`)
  assert.ok(Number(values["max-budget-usd"]) > 0)
  const mayEdit = values.allowedTools === "Edit,Write"
  assert.equal(values.tools, mayEdit ? "Read,Glob,Grep,Edit,Write" : "Read,Glob,Grep")
  const { permissions, hooks } = JSON.parse(values.settings)
  assert.deepEqual(permissions, {
    blockReadsOutsideWorkingDirectories: true,
    blockWritesOutsideWorkingDirectories: true,
  })
  const report = (event, input = JSON.stringify(event)) => {
    for (const { command } of hooks[event.hook_event_name].flatMap((item) => item.hooks))
      assert.equal(spawnSync("sh", ["-c", command], { input: `${input}\n` }).status, 0)
  }
  // Bare mode skips the hooks and CLAUDE.md.
  if (behaviour.loads !== "nothing") report({ hook_event_name: "SessionStart" })
  const rules = join(process.cwd(), "CLAUDE.md")
  if (behaviour.loads === undefined && existsSync(rules))
    report({ hook_event_name: "InstructionsLoaded", file_path: rules })

  const answer = work(process.cwd(), "CLAUDE.md", mayEdit, prompt)
  if (behaviour.refused) {
    const [status, message] = [parseInt(behaviour.refused, 10), `API Error: ${behaviour.refused}`]
    console.log(
      `{"type":"result","subtype":"success","is_error":true,"api_error_status":${status},"result":${JSON.stringify(message)},"total_cost_usd":0}`,
    )
    process.exit(1)
  }
  const models = behaviour.models ?? [values.model ?? "claude-fake-1"]
  for (const stop of behaviour.stops ?? models.slice(0, 1).map((model) => ({ model })))
    report(
      { hook_event_name: "Stop", ...(typeof stop === "string" ? {} : stop) },
      typeof stop === "string" ? stop : undefined,
    )
  const modelUsage = Object.fromEntries(models.map((name) => [tell(name), { outputTokens: 1 }]))
  const reported = behaviour.modelUsage ?? modelUsage
  // A failed API request sets is_error and keeps the subtype "success".
  const result = tell(behaviour.error ?? behaviour.answer ?? answer)
  console.log(
    `{"type":"result","subtype":"success","is_error":${behaviour.error !== undefined},"num_turns":1,"result":${JSON.stringify(result)},"total_cost_usd":${behaviour.usage ?? 0.05}${models.length === 0 ? "" : `,"modelUsage":${JSON.stringify(reported)}`}}`,
  )
}

/** Answers from the files in the workspace, and follows the answer rule only if a file has it. */
function work(workspace, rulesFile, mayEdit, prompt) {
  const numbers = readFileSync(join(workspace, "orders.txt"), "utf8").trim().split("\n").map(Number)
  assert.match(prompt, /orders\.txt/u)
  const value = prompt.startsWith("How many lines") ? numbers.length : Math.max(...numbers)
  if (mayEdit) writeFileSync(join(workspace, "answer.txt"), `${value}\n`)
  return readFileSync(join(workspace, rulesFile), "utf8").includes("RESULT:")
    ? `I read orders.txt.\nRESULT: ${value}\n`
    : `The value is ${value}.\n`
}
