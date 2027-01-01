// The part that both examples share. It runs the cases of a sealed plan with a CLI that you already
// installed, and files each result as a goppi.external_paired_submission.v2.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { constants, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { setImmediate as nextTurn } from "node:timers/promises"
import { parseArgs } from "node:util"

import {
  cliEnvironment,
  realPath,
  requireHidden,
  requireProcessList,
  runCli,
} from "./cli-process.mjs"
import { checkOut, findObjects, makePatch } from "./isolated-git.mjs"
import { lockPlan, openLedger } from "./run-ledger.mjs"
import { ExampleError, execute, pickEnvironment, showText } from "./support.mjs"

const provenance = "operator_declared_unverified"
const PROBLEM_MAX_LENGTH = 4_000
/** Goppi cannot file the result of one slot. The other slots can still go on. */
const REFUSED_RESULT = new Set([
  "ARTIFACT_TOO_LARGE",
  "EXTERNAL_PAIRED_CAPTURE_TOO_LARGE",
  "EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID",
  "IMMUTABLE_CONFLICT",
])

/** The text that Goppi accepts in `tool.model`. It closes the slot of a file with other text. */
const MODEL_NAME = /^[!-~](?:[ -~]{0,126}[!-~])?$/u

let secret
/** Every message goes through here, so no output of the CLI or of Goppi can show the key. */
const hideKey = (text) => (secret === undefined ? text : text.replaceAll(secret, "[API key]"))
const print = (text) => console.log(showText(hideKey(text)))
const warn = (text) => console.error(showText(hideKey(text)))

/**
 * `cli` describes one coding CLI:
 * - `command`, `toolName`, `minimumVersion`: the executable, the declared name, the oldest version
 *   that has all the options below.
 * - `keyVariable`: the variable that gives the CLI an API key.
 * - `stateVariable`: the variable that selects the directory with the settings and the sign-in.
 * - `environment`: other variables for the CLI.
 * - `otherAccounts` and `beforeSavedSignIn`: variables that can select another account than the key,
 *   and more variables that do this for the saved sign-in.
 * - `usage`: the unit of the usage limit. `option` is the command line option, `scale` changes the
 *   unit to whole numbers, and `strict` tells whether the CLI limits all the usage of a run.
 * - `check(run)`: optional and asynchronous. It looks for a problem before the first run, without a
 *   model and without the key. An error stops the example. Each `start` gets its result as `checked`.
 * - `start(run)`: the arguments of one run, and `result(stdout)`. The prompt goes to standard input.
 *   A result has `answer`, `usage` if it is known, `detail` for the ledger, and `costUsd` if the CLI
 *   reports a cost. `failed` is the reason of a failed run. `stop` is a reason to start no other run.
 *   `model` is the model that the CLI reports, or undefined if it reports none. It is a list of names
 *   if the CLI reports more than one and does not show which one is the main model. `warning` is a
 *   problem that you must know about, but that does not change the result.
 */
export async function runPairedExample(cli) {
  const interrupted = new AbortController()
  let received
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => {
      received ??= signal
      interrupted.abort()
    })
  try {
    process.exitCode = await runPlan(cli, readOptions(cli), interrupted.signal)
  } catch (error) {
    warn(error instanceof ExampleError ? error.message : String(error?.stack ?? error))
    process.exitCode = 2
  }
  if (received !== undefined) process.exitCode = 128 + constants.signals[received]
}

function readOptions(cli) {
  const { option } = cli.usage
  const usage = `Usage: node ${cli.script} --plan <plan.json> --repo <git-repository> --max-runs <count> --${option} <amount> [--credential-env <NAME> | --saved-sign-in] [--artifact final_answer|patch] [--model <name>] [--timeout-minutes <minutes>] [--raise-limits] [--runs-now <count>]`
  const string = { type: "string" }
  const flag = { type: "boolean", default: false }
  let values
  try {
    values = parseArgs({
      options: {
        plan: string,
        repo: string,
        "max-runs": string,
        [option]: string,
        "raise-limits": flag,
        "runs-now": string,
        "credential-env": string,
        "saved-sign-in": flag,
        artifact: { ...string, default: "final_answer" },
        model: string,
        "timeout-minutes": { ...string, default: "30" },
      },
    }).values
  } catch (error) {
    throw new ExampleError(`${error.message}\n${usage}`)
  }
  const limits = {
    runs: Number(values["max-runs"]),
    usage: Math.round(Number(values[option]) * cli.usage.scale),
  }
  const runsNow = Number(values["runs-now"] ?? limits.runs)
  const timeoutMs = Number(values["timeout-minutes"]) * 60_000
  if (
    !values.plan ||
    !values.repo ||
    !Number.isSafeInteger(limits.runs) ||
    limits.runs < 1 ||
    !Number.isSafeInteger(limits.usage) ||
    limits.usage < 1 ||
    !Number.isSafeInteger(runsNow) ||
    runsNow < 1 ||
    !(timeoutMs > 0 && timeoutMs < 2 ** 31) ||
    !["final_answer", "patch"].includes(values.artifact) ||
    values.model === "" ||
    (values["saved-sign-in"] && values["credential-env"] !== undefined)
  )
    throw new ExampleError(usage)
  const key = readKey(cli, values)
  // The ledger keeps this value.
  if (key !== undefined && values.model?.includes(key))
    throw new ExampleError("--model contains the API key. Nothing was started.")
  return { ...values, limits, runsNow, timeoutMs, key }
}

/** The API key, or undefined if you selected the saved sign-in. */
function readKey(cli, { "saved-sign-in": savedSignIn, "credential-env": name = cli.keyVariable }) {
  // The CLI does not get these variables. But you possibly expect that they select the account.
  const other = [...cli.otherAccounts, ...(savedSignIn ? cli.beforeSavedSignIn : [])].filter(
    (variable) => process.env[variable],
  )
  if (other.length > 0)
    throw new ExampleError(
      `${other.join(", ")} can select another account or server than the one for this example. Nothing was started.\nRemove the variable for this command: env -u ${other.join(" -u ")} node ${cli.script} ...`,
    )
  if (savedSignIn) return undefined
  // The message does not repeat the value, because it can be the key itself.
  if (!/^[A-Z_][A-Z0-9_]*$/u.test(name))
    throw new ExampleError(
      "--credential-env needs the name of a variable, for example EVAL_API_KEY. It does not accept a key.",
    )
  const key = process.env[name]
  if (!key?.trim())
    throw new ExampleError(
      `The variable ${name} has no API key. Nothing was started.\nSet the variable, or name another one with --credential-env. To use the saved sign-in of the CLI, add --saved-sign-in.`,
    )
  // A space or a line end is not a part of a key. With it, the search in a result finds no key. A
  // very short text would be in many results.
  if (!/^[!-~]{16,}$/u.test(key))
    throw new ExampleError(
      `The value of ${name} is not a usable API key. It must have 16 or more visible ASCII characters, without a space or a line end. Nothing was started.`,
    )
  secret = key
  return key
}

async function runPlan(cli, options, interrupted) {
  const plan = readPlan(options.plan)
  const directory = join("submissions", plan.id)
  const slots = plan.cases.flatMap(({ case_id, instruction }) =>
    Array.from({ length: plan.repeats }, (_, repeat) =>
      ["baseline", "candidate"].map((arm) => {
        const name = `${case_id}-${arm}-${repeat}`
        const file = join(directory, `${name}.json`)
        return { name, file, case_id, instruction, arm, repeat, commit: plan[`${arm}_commit`] }
      }),
    ).flat(),
  )
  // The CLI must not learn where the plan, the other arm or an earlier result is.
  const hidden = [process.cwd(), process.env.PWD, options.repo].flatMap((path) =>
    path ? [resolve(path), realPath(resolve(path))] : [],
  )
  const savedSignIn = options["saved-sign-in"]
  requireProcessList()
  const { version, checked, objects } = await withScratch(async (scratch) => {
    const env = cliEnvironment({ cli, savedSignIn, workspace: scratch, scratch, hidden })
    requireHidden(hidden, env, [])
    const git = join(scratch, "git")
    mkdirSync(git)
    const commits = [plan.baseline_commit, plan.candidate_commit]
    // Also with a saved sign-in, the check gets an empty home.
    const checkEnv = cliEnvironment({ cli, workspace: scratch, scratch, hidden })
    return {
      version: readVersion(cli, { cwd: scratch, env }),
      checked: await cli.check?.({
        ...{ scratch, env: checkEnv, hidden, interrupted },
        artifact: options.artifact,
      }),
      objects: findObjects({ directory: git, repo: options.repo, commits }),
    }
  })
  const context = { cli, checked, options, hidden, objects, interrupted }
  const tool = { provenance, name: cli.toolName, version }

  const unlock = lockPlan(directory)
  try {
    // Also true for a broken link, because Goppi can use that name no more.
    const inGoppi = (file) =>
      lstatSync(join(".goppi/external-paired", plan.id, file), { throwIfNoEntry: false }) !==
      undefined
    // Goppi writes the first file when the grading starts, and the second one when it ends. From the
    // start on it refuses every result, so a run would only cost money.
    const requireOpen = () => {
      if (inGoppi("submissions-closed.json") || inGoppi("report.json"))
        throw new ExampleError(
          "Goppi started to grade this plan, so it accepts no more results. No other run was started.\nMake a plan with a new `id` to start again.",
        )
    }
    requireOpen()
    const ledger = openLedger({
      directory,
      plan: plan.id,
      tool: cli.toolName,
      conditions: { model: options.model ?? null, artifact: options.artifact },
      limits: options.limits,
      raise: options["raise-limits"],
      strict: cli.usage.strict,
      hasHistory: inGoppi("seal.json"),
      slots: slots.map(({ name, file }) => ({ name, saved: existsSync(file) })),
      show: (usage) => showUsage(cli, usage),
    })
    // Goppi refuses this call if the plan changed after its first seal.
    goppi("paired-seal", ["--spec", options.plan])

    let submitted = 0
    let started = 0
    let notStarted = 0
    let refused = 0
    // Why no other run may start.
    let stop
    // The problem that a run found, if each other run would have it too.
    let problem
    for (const slot of slots) {
      // Node.js handles a signal only between two turns.
      await nextTurn()
      if (interrupted.aborted) break
      const label = `${slot.case_id} ${slot.arm} repeat ${slot.repeat}`
      let refusal = ledger.refusal(slot.name)
      let note = ""
      if (refusal === undefined && !existsSync(slot.file)) {
        stop ??= started === options.runsNow ? "this start reached --runs-now" : ledger.blocked()
        if (stop !== undefined) {
          notStarted += 1
          continue
        }
        requireOpen()
        started += 1
        const run = await runSlot({ ...context, slot, ledger, tool })
        if (run.interrupted) break
        stop = run.stop
        problem = run.stop
        note = run.note
        if (run.modelProblem !== undefined)
          warn(`${label}: the submission declares no model, because ${run.modelProblem}.`)
        if (run.warning !== undefined) warn(`${label}: ${run.warning}.`)
        if (run.failure !== undefined) {
          warn(`${label}: ${run.failure}${note}. The slot stays empty.`)
          continue
        }
        refusal = run.refusal
      }
      refusal ??= submit(plan.id, slot)
      if (refusal === undefined) {
        submitted += 1
        print(`${label}: submitted${note}`)
        continue
      }
      refused += 1
      ledger.refuse(slot.name, refusal)
      if (existsSync(slot.file)) renameSync(slot.file, join(directory, `${slot.name}.refused.json`))
      warn(
        `${label}: the result cannot be filed (${refusal})${note}. The example does not run this slot again.`,
      )
    }
    if (notStarted > 0)
      warn(`${notStarted} runs were not started, and their slots stay empty, because ${stop}`)
    print(`Submitted ${submitted} of ${slots.length} slots. ${ledger.summary()}`)
    if (submitted + refused === slots.length)
      print(`Next: goppi assessment paired-grade --assessment ${plan.id} --json`)
    else {
      const empty = slots.filter(
        ({ name, file }) => !existsSync(file) && ledger.refusal(name) === undefined,
      )
      print(tellHowToGoOn(cli, options, ledger.shortfall(empty.length), problem !== undefined))
    }
    return submitted === slots.length ? 0 : 1
  } finally {
    unlock()
  }
}

function readPlan(path) {
  const plan = JSON.parse(readFileSync(path, "utf8"))
  // Goppi checks the complete plan when it seals it. These names become file names before that.
  for (const name of [plan.id, ...plan.cases.map((item) => item.case_id)])
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name))
      throw new ExampleError("An ID in the plan is not a permitted name. Nothing was started.")
  return plan
}

/** The grading makes each empty slot final, so this text must not lead to it. */
function tellHowToGoOn(cli, options, { runs, usage }, hasProblem) {
  const raised = [
    ...(runs === undefined ? [] : [`--max-runs ${runs}`]),
    ...(usage ? [`a higher --${cli.usage.option}`] : []),
  ]
  const changes = raised.length === 0 ? "" : ` with ${raised.join(", ")} and --raise-limits`
  return [
    `Next: ${hasProblem ? "correct the problem that stopped the runs. Then " : ""}start the same command again${changes} to complete the plan.`,
    ...(options["runs-now"] === undefined ? [] : [" You can omit --runs-now."]),
    "\nDo not start paired-grade before that. It closes the empty slots, and no later run can fill them.",
  ].join("")
}

async function runSlot({ cli, checked, options, hidden, objects, interrupted, ...context }) {
  const { slot, ledger, tool } = context
  // The paths and the prompt do not name the arm, the case or the plan.
  const scratch = makeScratch()
  try {
    const workspace = join(scratch, "workspace")
    const before = join(scratch, "git")
    mkdirSync(before)
    checkOut({ directory: before, objects, workspace, commit: slot.commit })
    rmSync(before, { recursive: true })
    const { artifact, model, key, "saved-sign-in": savedSignIn } = options
    const env = cliEnvironment({ cli, savedSignIn, key, workspace, scratch, hidden })
    const usageLimit = ledger.part / cli.usage.scale
    const run = { workspace, scratch, artifact, model, usageLimit, checked }
    const { argv, result } = cli.start(run)
    requireHidden(hidden, env, argv)

    // Two turns: the first can end before Node.js reads a signal that came during a command.
    await nextTurn()
    await nextTurn()
    if (interrupted.aborted) return { interrupted: true }
    const finish = ledger.start(slot.name)
    const started = new Date()
    const child = await runCli(cli.command, argv, {
      cwd: workspace,
      env,
      input: slot.instruction,
      timeoutMs: options.timeoutMs,
      interrupted,
    })
    // A clock correction during the run must not give an end before the start.
    const finished = new Date(Math.max(Date.now(), started.getTime()))
    const read = readResult(result, child.stdout)
    const { answer, usage, detail, costUsd, failed, stop } = read
    const note = usage === undefined ? " (usage unknown)" : ` (${showUsage(cli, usage)})`
    const fail = (failure) => {
      finish("failed", usage, detail)
      return { failure, note, stop }
    }
    const { name: declared, problem: modelProblem } = declareModel(read.model, model)
    const record = { ...detail, model: declared ?? null }
    const refuse = (refusal) => {
      finish("finished", usage, record)
      return { refusal, note, warning: read.warning }
    }
    if (child.cut !== undefined) return fail(`stopped, because ${child.cut}`)
    if (child.status !== 0 || failed !== undefined) {
      const exit =
        child.status === 0 ? [] : [`the CLI failed (exit ${child.status ?? child.signal})`]
      const problem = [...exit, failed, child.stderr.trim()].filter(Boolean).join("\n")
      // The key goes out before the cut, which could leave a part of it.
      return fail(hideKey(problem).slice(0, PROBLEM_MAX_LENGTH))
    }
    if (stop !== undefined) return fail("the result is not usable")
    let text = answer
    if (artifact === "patch")
      try {
        const after = makeScratch()
        try {
          text = makePatch({ directory: after, objects, workspace, commit: slot.commit })
        } finally {
          rmSync(after, { recursive: true, force: true })
        }
      } catch (error) {
        warn(error.message)
        return refuse("PATCH_NOT_POSSIBLE")
      }
    // The answer of an agent can have all that the agent can read. A file with a key must not exist.
    if (secret !== undefined && text.includes(secret)) return refuse("API_KEY_IN_RESULT")
    const declaredTool = declared === undefined ? tool : { ...tool, model: declared }
    saveSubmission(slot, artifact, declaredTool, { text, costUsd, started, finished })
    finish("finished", usage, record)
    return { note, modelProblem, warning: read.warning }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * The name for `tool.model`: the one that the CLI reports, or the one of `--model` if the CLI reports
 * none. A name that cannot be declared is left out, so the paid result is still filed. The name of
 * `--model` does not replace it, because the CLI reported something else.
 */
function declareModel(reported, requested) {
  const hasKey = (name) => secret !== undefined && String(name).includes(secret)
  const isPermitted = (name) => typeof name === "string" && MODEL_NAME.test(name)
  if (Array.isArray(reported)) {
    // A paid run cannot be repeated only to see these names. JSON quotes keep them apart.
    const shown = reported.filter((name) => isPermitted(name) && !hasKey(name))
    const hidden = reported.length - shown.length
    const names = [
      ...shown.map((name) => JSON.stringify(name)),
      ...(hidden > 0 ? [`${hidden} that cannot be shown`] : []),
    ]
    return {
      problem: `the CLI reported more than one model (${names.join(", ")}) and did not show which one is the main model`,
    }
  }
  const name = reported ?? requested
  if (name === undefined) return {}
  // The problem does not repeat the name, because it is output of the CLI.
  if (hasKey(name)) return { problem: "the name of the model contains the API key" }
  if (!isPermitted(name))
    return { problem: "the name of the model is not printable ASCII text of 1 to 128 characters" }
  return { name }
}

function readResult(result, stdout) {
  let read
  try {
    read = result(stdout)
  } catch {
    // The CLI can stop before it writes a complete result.
    return { failed: "the CLI gave no complete result" }
  }
  return {
    ...read,
    usage: Number.isSafeInteger(read.usage) && read.usage >= 0 ? read.usage : undefined,
    failed: read.failed ?? (typeof read.answer === "string" ? undefined : "the CLI gave no answer"),
  }
}

const makeScratch = () => realPath(mkdtempSync(join(tmpdir(), "external-run-")))
async function withScratch(use) {
  const scratch = makeScratch()
  try {
    return await use(scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function saveSubmission(slot, kind, tool, { text, costUsd, started, finished }) {
  const submission = {
    schema: "goppi.external_paired_submission.v2",
    case_id: slot.case_id,
    arm: slot.arm,
    repeat_index: slot.repeat,
    artifact: { kind, text },
    tool,
    execution: {
      provenance,
      agent_count: 1,
      agent_hours: (finished - started) / 3_600_000,
      ...(costUsd === undefined ? {} : { cost: { currency: "USD", amount: costUsd } }),
      started_at: started.toISOString(),
      finished_at: finished.toISOString(),
    },
  }
  mkdirSync(dirname(slot.file), { recursive: true, mode: 0o700 })
  // The rename makes the file complete or absent, because a later start trusts a file it finds.
  writeFileSync(`${slot.file}.partial`, `${JSON.stringify(submission)}\n`, { mode: 0o600 })
  renameSync(`${slot.file}.partial`, slot.file)
}

function readVersion({ command, minimumVersion }, options) {
  const { stdout } = execute(command, ["--version"], options)
  const version = /\d+\.\d+\.\d+\S*/u.exec(stdout)?.[0]
  // Goppi refuses a submission with another kind of version text.
  if (version === undefined || !/^[\w.+-]{1,100}$/u.test(version))
    throw new ExampleError(`${command} --version gave no usable version. Nothing was started.`)
  const parts = (text) => text.split(/[.+-]/u, 3).map(Number)
  const [found, minimum] = [parts(version), parts(minimumVersion)]
  const different = found.findIndex((part, index) => part !== minimum[index])
  if (different !== -1 && !(found[different] > minimum[different]))
    throw new ExampleError(
      `${command} ${version} is too old for the read limits of this example. Install ${minimumVersion} or later. Nothing was started.`,
    )
  return version
}

const showUsage = ({ usage }, amount) =>
  `${(amount / usage.scale).toLocaleString("en-US", { maximumFractionDigits: 4 })} ${usage.unit}`

/** Goppi needs no key, so it gets none. */
const goppi = (command, args, options) =>
  execute("goppi", ["assessment", command, ...args, "--json"], {
    env: pickEnvironment([
      "PATH",
      "HOME",
      "USER",
      "LOGNAME",
      "TMPDIR",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
    ]),
    ...options,
  })

/** Gives the code if Goppi cannot file the result, or undefined if the slot has it now. */
function submit(plan, slot) {
  const { status, stdout, stderr } = goppi(
    "paired-submit",
    [
      ...["--assessment", plan, "--case", slot.case_id, "--arm", slot.arm],
      ...["--repeat", String(slot.repeat), "--input", slot.file],
    ],
    { mayFail: true },
  )
  if (status === 0) return undefined
  let code
  try {
    code = JSON.parse(stdout).data.failure_code
  } catch {
    // Goppi did not get as far as a result.
  }
  if (REFUSED_RESULT.has(code)) return code
  throw new ExampleError(`goppi assessment paired-submit failed.\n${stderr}${stdout}`)
}
