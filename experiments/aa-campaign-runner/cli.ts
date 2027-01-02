import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { parseArgs, promisify } from "node:util"

import { calculateDirHash } from "../../src/content-addressing/dir-hash.js"
import {
  ASKED,
  endCampaigns,
  isNotReady,
  requestStop,
  runCampaign,
  startRefusal,
} from "./campaign.js"
import { digestOf } from "./digest.js"
import { openFakeModel } from "./fake-model.js"
import { openTemplate } from "./goppi-project.js"
import { createGoppiProvider, prepareRun } from "./goppi-provider.js"
import { type Held, readClockSync, stayAwake, takeLock } from "./host.js"
import { type CampaignState, createJournal, type Stop } from "./journal.js"
import { studyLedger } from "./ledger.js"
import { busyWithCi, createLocalModelMachine, type LocalModelInput } from "./local-model.js"
import {
  campaignsOf,
  createCycleProvider,
  cycleProblems,
  modelChecks,
  pairedCycle,
  partsOf,
  pathCheck,
  pathFindings,
  readOverStudy,
  type Start,
  startOf,
} from "./model-checks.js"
import { checkRequests } from "./request-check.js"
import { REPOSITORY, readPinned, readStudy, type Study, studyCommand } from "./study.js"
import { studyResult } from "./study-result.js"
import { summarize } from "./summary.js"

const USAGE = `Usage: node --import tsx experiments/aa-campaign-runner/cli.ts <command> \\
         --study <directory> --records <directory>

run           Runs the study until it is complete, a cap has no room, or someone asks for a stop.
path-check    Runs some tasks of a pilot before the pilot. Without it, no other part starts.
paired-cycle  Runs one paired cycle of goppi with tasks of a pilot.
              These three have the same options, and one command can have more than one of them, for
              example "path-check run paired-cycle". The first that is not complete ends the command.
                --goppi <directory>        the installed and built goppi checkout of pins.json
                --lock <file>              the lock file of the heavy jobs on this machine. The
                                           command keeps it until its end
                --minimum-free-gb <count>  the least available memory before the model loads
                --ci <owner/repository>    waits while a manual CI run of the repository is active
stop          Asks the active runner to stop after its current goppi run. No later part starts then.
end           Ends a stopped study for good, with the checks of a pilot. --reason <text> says why.
              After it nothing of the study starts, also no part that never started.
summary       Prints the times, the stop reason and what the sessions looked like at the gate, but no
              outcome. A pilot has the same of its two checks.
result        Writes the result file of the study to --output <file> and checks it. It writes no file
              while the study can still start, and none when the clock changed or the computer slept
              while the runner was active.
model-checks  Writes the records of path-check and paired-cycle to --output <file>, with the same rules
              for the two.
harness       Prints the harness digest that the frozen values need. It needs --goppi.
requests      Compares the requests of two arms with a fake model. It needs --goppi, and it writes
              the record to --output <file>.

run, path-check and paired-cycle end with the exit code 0 only when they are complete and have no
problem. The exit code 4 says that the machine was not ready, for example because the model did not
load: no session was lost, and the same command continues. After another end they have the exit code 3.
`
const NOT_COMPLETE = 3
const MACHINE_NOT_READY = 4
/** What runs sessions: a study, or one of the two checks that go with a pilot. */
type Part = Readonly<{
  of: (study: Study) => Study
  createProvider: typeof createGoppiProvider
  /** What the command prints next to the reason of the end. A problem gives the exit code 3. */
  report?: (part: Study, state: CampaignState) => Readonly<{ problems: string[] }>
}>
const PARTS = new Map<string, Part>([
  ["run", { of: (study) => study, createProvider: createGoppiProvider }],
  [
    "path-check",
    {
      of: pathCheck,
      createProvider: createGoppiProvider,
      report: (part, state) => ({
        ...pathFindings(part, state),
        summary: summarize(part.plan, state),
      }),
    },
  ],
  [
    "paired-cycle",
    {
      of: pairedCycle,
      createProvider: createCycleProvider,
      report: (_part, state) => ({ problems: cycleProblems(state) }),
    },
  ],
])
const CI_WORKFLOWS = ["ci.yml", "release-gate.yml"]
/** How often the wait for the lock looks at the time that is left. */
const LOOK_MS = 5_000
/** Where the goppi checkout is inside the sandbox. */
const GOPPI_CLI = ["/goppi/dist/cli.mjs"]

class UsageError extends Error {}

async function main(): Promise<void> {
  const text = { type: "string" } as const
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      ...{ study: text, records: text, goppi: text, lock: text, output: text },
      ...{ ci: text, "minimum-free-gb": text, reason: text },
    },
  })
  const need = (name: keyof typeof values): string => {
    const value = values[name]
    if (value === undefined) throw new UsageError(`--${name} is missing`)
    return value
  }
  const [command, ...rest] = positionals
  const starts = positionals.every((name) => PARTS.has(name))
  if (command === undefined || (rest.length > 0 && !starts))
    throw new UsageError("give one command")
  const directory = resolve(need("study"))
  const study = await readStudy(directory)
  const records = resolve(need("records"))
  const { signal } = new AbortController()

  /** For the commands that only read. A wrong path must not make a new directory. */
  const existing = (): string => {
    if (!existsSync(records)) throw new Error(`there are no records in ${records}`)
    return records
  }
  const summaryOf = async ({ plan }: Study) =>
    summarize(plan, await createJournal(existing(), plan).readState(new Date()))
  if (starts) {
    const freeGb = Number(need("minimum-free-gb"))
    if (!(freeGb >= 0)) throw new UsageError("--minimum-free-gb is no number")
    const { ci } = values
    const machine = {
      minimumFreeBytes: freeGb * 1024 ** 3,
      busy: ci === undefined ? async () => undefined : busyWithCi(ci, CI_WORKFLOWS),
    }
    const [goppi, lockFile] = [resolve(need("goppi")), resolve(need("lock"))]
    return start(study, positionals, { records, goppi, lockFile, machine })
  }

  switch (command) {
    case "model-checks":
      return writeRecord(resolve(need("output")), await modelChecks(study, existing()))
    case "stop": {
      const ask = (part: Study) => requestStop(existing(), part.plan, studyLedger(part, records))
      const asked = await Promise.all(partsOf(study).map(ask))
      // For example, it waits for the lock.
      if (!asked.includes(true))
        throw new Error("no runner is active. Ctrl-C stops one that did not start a part yet")
      return
    }
    case "end": {
      const why = need("reason").trim()
      if (why === "") throw new UsageError("--reason is empty")
      return print(await endCampaigns(existing(), campaignsOf(study, records), why))
    }
    case "summary": {
      const summary = await summaryOf(study)
      if (study.pins.model_checks === undefined) return print(summary)
      const path_check = await summaryOf(pathCheck(study))
      return print({ ...summary, path_check, paired_cycle: await summaryOf(pairedCycle(study)) })
    }
    case "result": {
      const output = resolve(need("output"))
      const runner = { name: "aa-campaign-runner", version: await runnerVersion() }
      const state = await readOverStudy(study, existing())
      await writeRecord(output, studyResult(study, state, runner))
      const table = join(directory, "assignment.json")
      process.stdout.write(
        await studyCommand("validate.mjs", "result", output, "--assignment", table),
      )
      return
    }
    case "harness": {
      const goppi = await openGoppi(study, records, resolve(need("goppi")), signal)
      return print({ harness_digest: await harnessDigest(study, records, goppi, signal) })
    }
    case "requests": {
      const output = resolve(need("output"))
      const goppi = await openGoppi(study, records, resolve(need("goppi")), signal)
      const [unit] = study.plan.units
      if (unit === undefined) throw new Error("the study has no session")
      const units = await mkdtemp(join(records, "requests-"))
      const input = {
        template: goppi.template,
        sandbox: goppi.sandbox,
        project: study.project,
        units,
        harnessDigest: await harnessDigest(study, records, goppi, signal),
      }
      const check = await checkRequests(input, unit, signal).finally(() =>
        rm(units, { recursive: true, force: true }),
      )
      const record = {
        schema: "goppi.aa_campaign_request_check.v1",
        checked_at: new Date().toISOString(),
        evidence: "fake_provider",
        runner: await runnerVersion(),
        goppi_revision: study.pins.goppi.revision,
        harness_digest: input.harnessDigest,
        ...check,
      }
      await writeRecord(output, record)
      process.exitCode = check.same_condition ? 0 : 1
      return print({ same_condition: check.same_condition })
    }
    default:
      throw new UsageError(`unknown command: ${command}`)
  }
}

type Place = Readonly<{
  records: string
  goppi: string
  lockFile: string
  machine: Pick<LocalModelInput, "minimumFreeBytes" | "busy">
}>

/**
 * Runs parts of a study one after another, until one of them is not complete. It keeps the lock of
 * the heavy jobs over all of them. The wait for the lock comes before the start record, so a study
 * that never started uses none of its time there.
 */
async function start(study: Study, names: readonly string[], place: Place): Promise<void> {
  const request = new AbortController()
  const { signal } = request
  // A second signal has its usual effect, and the sandbox ends with this process.
  for (const name of ["SIGINT", "SIGTERM"] as const)
    process.once(name, () => {
      log(`${name}: the runner stops after the current goppi run`)
      request.abort()
    })
  const { evidence } = study.values.execution
  if (evidence === "local_model" && (await runnerVersion()).endsWith("-dirty"))
    throw new Error("RUNNER_NOT_COMMITTED: the checkout of the runner has changes without a commit")
  const parts = names.flatMap((name) => {
    const part = PARTS.get(name)
    return part === undefined ? [] : [{ name, ...part, study: part.of(study) }]
  })
  const look = (part: Study) => startOf(study, part, place.records)
  // A wrong start ends here, before the command waits for the lock or makes a directory.
  let next: Start | undefined
  for (const part of parts) {
    next = await look(part.study)
    if (next.refused?.reason !== "completed") break
  }
  const held: Held[] = []
  try {
    let lock: Held | undefined
    if (next !== undefined && next.refused === undefined) {
      await readClockSync()
      held.push(await stayAwake())
      lock = await waitForLock(place.lockFile, next, signal)
      if (lock !== undefined) held.push(lock)
    }
    for (const { name, createProvider, report, study: part } of parts) {
      const { refused, deadline } = await look(part)
      const asked = lock === undefined || signal.aborted
      const stop =
        refused ?? (asked ? ASKED : await run(part, createProvider, place, deadline, signal))
      const { state } = await look(part)
      const found = report?.(part, state)
      print({ part: name, stop, ...found })
      if (stop.reason !== "completed" || found?.problems.length) {
        process.exitCode = isNotReady(stop) ? MACHINE_NOT_READY : NOT_COMPLETE
        return
      }
      // The command `stop` in the last goppi run of a part also holds back the parts after it.
      const journal = createJournal(place.records, part.plan)
      if (refused === undefined && (await journal.stopRequested(state.shifts.length)))
        request.abort()
    }
  } finally {
    for (const one of held.toReversed()) await one.release()
  }
}

/**
 * Waits for the lock. Gives undefined when someone asked for a stop, or when the time of the next
 * part ends in the wait. A study that started before uses its time here too.
 */
async function waitForLock(
  file: string,
  { plan, state, deadline }: Start,
  asked: AbortSignal,
): Promise<Held | undefined> {
  const late = new AbortController()
  const look = setInterval(() => {
    if (startRefusal(plan, state, new Date(), deadline) !== undefined) late.abort()
  }, LOOK_MS)
  const signal = AbortSignal.any([asked, late.signal])
  try {
    const waiting = (reason: string) => log(`waiting: ${reason}`)
    return await untilStop(signal, takeLock(file, waiting, signal))
  } finally {
    clearInterval(look)
  }
}

/** Gives undefined when the request for a stop ended the step. */
async function untilStop<T>(signal: AbortSignal, step: Promise<T>): Promise<T | undefined> {
  try {
    return await step
  } catch (cause) {
    if (signal.aborted) return undefined
    throw cause
  }
}

async function run(
  study: Study,
  createProvider: typeof createGoppiProvider,
  { records, goppi, machine }: Place,
  deadline: Date | undefined,
  signal: AbortSignal,
): Promise<Stop> {
  const { pins, plan, project, values } = study
  const { evidence, approval } = values.execution
  const runner = await runnerVersion()
  const ledger = studyLedger(study, records)
  const clockSync = await readClockSync()
  const opened = await untilStop(signal, openGoppi(study, records, goppi, signal))
  if (opened === undefined) return ASKED
  const { template, sandbox, version } = opened
  // Only a local_model study reaches the model server. A fake_provider study gets a fake one.
  const fake = evidence === "local_model" ? undefined : await openFakeModel(fakeAnswers(study))
  const port = fake?.port ?? pins.model.port
  try {
    return await runCampaign({
      root: records,
      plan,
      provider: createProvider({
        template,
        project,
        sandbox,
        units: join(records, "units", plan.id),
        upstreamPort: port,
        harnessDigest: values.configuration.harness.digest,
        authorizedBy: approval.reference ?? `no approval, ${evidence}`,
      }),
      machine: createLocalModelMachine({
        ...machine,
        port,
        model: pins.model.name,
        digest: pins.model.digest,
        server: pins.model.server,
        contextLength: pins.server_settings.server_context_length,
      }),
      programs: { runner, goppi: version },
      ...{ clockSync, ledger },
      ...(deadline === undefined ? {} : { deadline }),
      stop: signal,
      onEvent: log,
    })
  } finally {
    await fake?.close()
  }
}

type Goppi = Awaited<ReturnType<typeof openGoppi>>

/** Lets goppi prepare a run of the study, and reads the digest that it gives the harness. */
async function harnessDigest(study: Study, records: string, goppi: Goppi, signal: AbortSignal) {
  const project = join(records, "harness", study.id)
  const tasks = study.project.tasks.length
  return (await prepareRun(goppi, project, "harness", tasks, signal)).harness.harness_version
}

/** Checks the installed programs against the pins, and opens the project that every run copies. */
async function openGoppi(study: Study, records: string, goppi: string, signal: AbortSignal) {
  const { pins, project } = study
  const git = async (...args: string[]) =>
    (await promisify(execFile)("git", ["-C", goppi, ...args])).stdout.trim()
  const program = JSON.parse(await readFile(join(goppi, "package.json"), "utf8"))
  const version = { version: String(program.version), revision: await git("rev-parse", "HEAD") }
  const found = {
    "goppi version": [version.version, study.values.configuration.goppi.version],
    "goppi revision": [version.revision, pins.goppi.revision],
    "goppi working tree": [await git("status", "--porcelain"), ""],
    "goppi dist": [await directoryHash(join(goppi, "dist")), pins.goppi.dist_dir_hash],
    "node version": [process.versions.node, pins.node.version],
    "node program": [digestOf(await readFile(process.execPath)), pins.node.sha256],
  }
  for (const [name, [actual, pinned]] of Object.entries(found))
    if (actual !== pinned) throw new Error(`PIN_CHANGED: ${name} is ${actual}, not ${pinned}`)
  await readPinned(goppi, pins.agent_cli)
  await mkdir(records, { recursive: true, mode: 0o700 })
  const sandbox = { goppi, cli: GOPPI_CLI }
  // Changed values must not find the project of the values before them.
  const programs = [pins.goppi, pins.agent_cli, pins.node]
  const built = digestOf(JSON.stringify([programs, project])).replace("sha256:", "")
  const directory = join(records, "templates", built)
  return { template: await openTemplate(directory, project, sandbox, signal), sandbox, version }
}

async function directoryHash(directory: string): Promise<string> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => !entry.isDirectory())
  return calculateDirHash(
    await Promise.all(
      files.map(async (entry) => {
        const path = join(entry.parentPath, entry.name)
        const sha256 = digestOf(await readFile(path)).slice("sha256:".length)
        return { name: relative(directory, path), sha256 }
      }),
    ),
  )
}

/** A fake model that gives a wrong answer to every third question. */
function fakeAnswers({ pins, project }: Study): Parameters<typeof openFakeModel>[0] {
  const known = new Map(project.tasks.map((task) => [task.instruction, task.expected]))
  let questions = 0
  return {
    model: pins.model.name,
    digest: pins.model.digest,
    version: pins.model.server.replace("ollama ", ""),
    contextLength: pins.server_settings.server_context_length,
    respond: (question): ReturnType<Parameters<typeof openFakeModel>[0]["respond"]> => {
      questions += 1
      return { text: questions % 3 === 0 ? "no idea" : (known.get(question) ?? "unknown question") }
    },
  }
}

async function runnerVersion(): Promise<string> {
  const args = ["-C", REPOSITORY, "describe", "--always", "--abbrev=40", "--dirty", "--exclude=*"]
  return (await promisify(execFile)("git", args)).stdout.trim()
}

/** Writes a new file, and never over another one. */
async function writeRecord(file: string, record: unknown): Promise<void> {
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" })
}

function log(event: string): void {
  process.stderr.write(`${new Date().toISOString()} ${event}\n`)
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

main().catch((cause: unknown) => {
  // After a program that failed, the code is its exit code, which is a number.
  const { code } = cause as { code?: unknown }
  const usage = cause instanceof UsageError || String(code).startsWith("ERR_PARSE_ARGS")
  process.stderr.write(`${cause instanceof Error ? cause.message : cause}\n${usage ? USAGE : ""}`)
  process.exitCode = usage ? 2 : 1
})
