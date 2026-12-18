import { randomUUID } from "node:crypto"
import { chmod, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * A stateful stand-in for the Docker CLI that implements only the commands the owners issue.
 * It derives `container inspect` output from the create argv the same way Docker reports it
 * (see the captured fixture), logs every call with the attempt journal visible at that moment,
 * and can inject the failures the flow tests need. It never runs a container. Like the daemon, it
 * refuses a create whose bind source is not on the host, records each container's create, start and
 * destroy events in order, and `docker events` replays
 * them from `--since`, follows them until `--until`, and writes them in Engine 29's JSON shape
 * (`docker-engine-events.fixture.json`).
 */
export type FakeDockerPiConfig = {
  journal: string
  /** Stable daemon identity used by the bound-session pre/post checks. */
  daemonEngineId?: string
  /** `docker info` SecurityOptions; `name=rootless` makes the fake a rootless daemon. */
  daemonSecurityOptions?: readonly string[]
  daemonContext?: string
  /** Retargets the named command after its pre-check so the session's post-check rejects it. */
  retargetEngineOnCommand?: string
  /** Retargets on the Nth Engine-ID read, for a boundary between daemon calls. */
  retargetEngineOnInfo?: number
  /** Retargets on the first Engine-ID read after this journal artifact exists. */
  retargetEngineWhenJournalHas?: string
  candidateStdout?: string
  /** The v5 candidate writes these raw bytes (hex), stderr first, then exits with `candidateExit`. */
  candidateStderrHex?: string
  candidateStdoutHex?: string
  candidateExit?: number
  candidateWrite?: Readonly<{ path: string; content: string }>
  /** More candidate edits: each path is written with its content, or removed when null. */
  candidateFiles?: Readonly<Record<string, string | null>>
  collector?: "ok" | "absent" | "unsupported" | "transient_exit" | "create_fail"
  ledger?: string
  /** Canonical manifest printed by a profile-v2 exchange collector. */
  exchange?: string
  mutateOnImageInspect?: number
  mutatePath?: string
  killParentOnCandidateCreate?: boolean
  renameGatewayOnStart?: boolean
  /** stdout of a v1 `pi --version` probe container (default `1.8.0\n`). */
  piVersionStdout?: string
  /**
   * A v4 test accepts when this workspace file contains `includes`. An isolated-judge test's
   * exercise prints `{"observed":<whether it does>}` and its judge accepts only `observed: true`
   * from an exercise that completed with exit 0; a retired-profile test prints the verdict itself.
   * Like a script that reads a missing file, the exercise or retired test prints only the input
   * marker and exits 1 when the file is absent.
   */
  calibrationAccept?: Readonly<{ path: string; includes: string }>
  /** An isolated-judge exercise prints this text after its input marker instead of observing. */
  exerciseStdout?: string
  /** An isolated-judge exercise also writes this text to stderr. */
  exerciseStderr?: string
  /**
   * The judge accepts an observation whose stdout holds an accept verdict line, as a judge that
   * forwards the exercise's verdict would.
   */
  judgeAcceptsVerdictLine?: boolean
  /** The judge accepts an exercise that completed with exit 0 and printed nothing. */
  judgeAcceptsEmptyObservation?: boolean
  /** Every second inspection of this reference reports a different image ID. */
  unstableImage?: string
  /** RepoDigests reported for a reference instead of the reference itself. */
  repoDigests?: Readonly<Record<string, readonly string[]>>
  /** The first N version probes leave their container running, an inconclusive transport failure. */
  piVersionInconclusive?: number
  /**
   * A version probe keeps running until this file exists, as a slow `pi --version` would; at most
   * 60 seconds, and never once the file's directory is gone, so a failed test leaves no process.
   */
  piVersionHoldUntil?: string
  /** After this many inspections the reference is reported missing. */
  missingImageAfter?: Readonly<{ reference: string; inspections: number }>
  /** A create of this reference finds it gone from the local store, as another client removed it. */
  removeImageBeforeCreate?: string
  /**
   * The registry: like Docker's default `--pull missing`, a create pulls a reference listed here
   * that the local store lacks, and counts the pull; `--pull never` fails instead.
   */
  pullable?: Readonly<Record<string, Readonly<{ id: string; env: readonly string[] }>>>
  /** Changes the host when a version probe starts, after the preclaim input checks ran. */
  probeStartHook?: Readonly<{ mkdir?: string; chmod?: Readonly<{ path: string; mode: number }> }>
  /**
   * The first N `acc-` acceptance containers that are not judges (exercises, and retired-profile
   * tests) fail to start, as Docker reports a start error.
   */
  acceptanceStartFailures?: number
  /** A failed acceptance start can leave Docker's State.Error empty. */
  acceptanceStartErrorOmitted?: boolean
  /** The first N `acc-` judge containers fail to start, as Docker reports a start error. */
  acceptanceJudgeStartFailures?: number
  /** The first N `cal-` calibration containers fail to start, as Docker reports a start error. */
  calibrationStartFailures?: number
  /**
   * An attached interactive start (a workload, candidate or test) waits this long before it reads
   * any state, as Docker can between attaching and starting; killed meanwhile, it never starts.
   */
  startDelayMs?: number
  /** After its start, an interactive container stays running this long before it exits. */
  runAfterStartMs?: number
  /**
   * After its process ends and Docker reports the die event, an attached interactive start takes
   * this long to return, as a CLI tearing down its attach can.
   */
  attachReturnDelayMs?: number
  /**
   * An interactive workload or candidate is killed as the kernel's OOM killer kills it: it exits
   * 137, and Docker reports the kill this long after the die event, or never (null), as when
   * containerd's OOM event reaches Docker late or not at all. Docker 24 and later report it as
   * `OOMKilled` and an `oom` event; with `eventOnly`, as Docker 23 and earlier report a kill they
   * handle after the exit, only as the event.
   */
  oomKill?: Readonly<{ reportAfterDieMs: number | null; eventOnly?: boolean }>
  /** With `runAfterStartMs`, an interactive container writes this to stdout as it starts. */
  printOnStart?: string
  /** With `runAfterStartMs`, an interactive container writes these raw bytes (hex) as it starts. */
  printOnStartHex?: string
  /** Every container inspection after an attached interactive start fails as a busy daemon. */
  failInspectsAfterStart?: boolean
  /**
   * `docker events` fails: as it subscribes (`subscribe`), after the create event once the attached
   * start has been sent (`attach`), or when the container starts, without writing that event
   * (`start`).
   */
  eventsFailAt?: "subscribe" | "attach" | "start"
  /** The stderr `docker events` writes when it fails as it subscribes. */
  eventsFailStderr?: string
  /** An attached interactive start kills the Docker caller before the container starts. */
  killCallerOnStart?: boolean
  /** `create` answers this container ID instead of creating one, as a wrapper naming another would. */
  createAnswersId?: string
  /**
   * The first `count` creates answer only after `ms`, which a test of the CLI limit sets seconds
   * beyond it, so the caller kills each first. With `before` Docker has made the container before
   * that wait; `never` makes none; `on_next_create` makes it when a second create arrives; and
   * `after_inspects` registers the accepted container after the configured missing lookups.
   */
  createHang?: Readonly<{
    count: number
    ms: number
    materialize: "before" | "never" | "on_next_create" | "after_inspects"
    /** The in-flight container becomes inspectable only after this many missing lookups. */
    registerAfterInspects?: number
  }>
  /** The daemon created the container, then the CLI got a nonzero response before receiving its ID. */
  createNonzeroAfterAccept?: Readonly<{ hideFromInspects: number }>
  /** Docker returned a generic nonzero create result without establishing whether it was accepted. */
  createNonzeroWithoutAccept?: boolean | "unsupported_flag"
  /** The daemon accepted create but the CLI returned malformed JSON or a malformed container ID. */
  createMalformedResponseAfterAccept?: Readonly<{ output: string; hideFromInspects: number }>
  /** The accepted container's owner label differs from the reservation. */
  createOwnerLabelMismatchAfterAccept?: Readonly<{ hideFromInspects: number }>
  /** The next create that finds an in-flight name returns an unrelated daemon refusal. */
  createInFlightResult?: "unrecognized_error"
  /** A created container is started at once, before anyone looks at it, as by another client. */
  createStarted?: boolean
  /** The first formatted container inspection answers malformed output, as a broken Docker would. */
  malformedLook?: boolean
  /** `docker events` never writes a create event, as when Docker's replay buffer has lost it. */
  eventsOmitCreate?: boolean
  /** `docker events` writes a start event this long after the start, as a slow delivery would. */
  startEventDelayMs?: number
  /** Starting an `acc-` acceptance container leaves it running and kills the Docker caller. */
  killParentOnAcceptanceStart?: boolean
  /** An `acc-` judge (or retired-profile test) prints these raw stdout bytes (hex) and exits 0. */
  acceptanceRawStdoutHex?: string
  /** A `cal-` judge (or retired test) prints its input marker, then these raw bytes (hex), exit 0. */
  calibrationVerdictHex?: string
  /** An `acc-` judge (or retired test) prints its input marker, then these raw bytes (hex), exit 0. */
  acceptanceVerdictHex?: string
  /**
   * `container kill` fails as a daemon error for these roles (`workload` is a v1-v4 container
   * without a role) and leaves the container running.
   */
  failKill?: readonly ("gateway" | "candidate" | "workload")[]
  /**
   * The first `container kill` (or `container rm`) that names a never-started interactive
   * container starts it first, as a start Docker processed after its attach ended. That kill still
   * reports the container was not running.
   */
  lateStartOn?: "kill" | "remove"
  /** The first N `container rm` calls fail as a daemon error and leave the container. */
  removeFailures?: number
  /** `container rm` fails as a daemon error for these roles and leaves the container as it is. */
  failRemove?: readonly ("gateway" | "candidate" | "workload")[]
  /** Removal wins in another client, so this rm observes the target already missing. */
  removeRaceMissing?: readonly ("gateway" | "candidate" | "workload")[]
  /** Starting the v5 candidate leaves it running and kills the Docker caller, its owner. */
  killParentOnCandidateStart?: boolean
  /** Creating the v5 candidate succeeds and then kills the Docker caller, its owner. */
  killParentAfterCandidateCreate?: boolean
  /** Creating the v5 gateway succeeds and then kills its owner before journal 07. */
  killParentAfterGatewayCreate?: boolean
  /** `docker start` of the v5 gateway fails as a daemon error without starting it. */
  failGatewayStart?: boolean
  /** `container inspect` fails as a busy daemon for these roles (`workload` is v1-v4). */
  failInspect?: readonly ("gateway" | "candidate" | "workload")[]
  /** Only the first inspection of each role after configuration fails. */
  failInspectOnce?: readonly ("gateway" | "candidate" | "workload")[]
  /** Fails exactly the selected role's numbered inspection after configuration. */
  failInspectOrdinal?: Partial<Record<"gateway" | "candidate" | "workload", number>>
  /** Inspections after a kill request for the same container fail, including failed kills. */
  failInspectAfterKill?: readonly ("gateway" | "candidate" | "workload")[]
  /** An ID inspection retargets the Engine before the pinned session's post-check. */
  retargetEngineOnInspectId?: readonly ("gateway" | "candidate" | "workload")[]
  /** Label discovery retargets the Engine before the pinned session's post-check. */
  retargetEngineOnContainerList?: boolean
  /** Injects a daemon/parser/output-boundary failure into label discovery. */
  containerListFailure?: "nonzero" | "malformed" | "oversize"
  /** Delays label discovery long enough for a caller-owned timeout fixture. */
  containerListDelayMs?: number
  /** Changes only the image ID reported by the first inspection after a successful kill. */
  driftImageAfterKill?: readonly ("gateway" | "candidate" | "workload")[]
  /** Changes the reported ID on the first inspection after a successful kill. */
  driftIdAfterKill?: readonly ("gateway" | "candidate" | "workload")[]
  /** Changes one ownership label on the first inspection after a successful kill. */
  driftLabelAfterKill?: Readonly<{
    role: "gateway" | "candidate" | "workload"
    key: string
    value: string
  }>
  /** Removes matching roles after list output is chosen but before the caller can inspect them. */
  disappearAfterContainerList?: readonly ("gateway" | "candidate" | "workload")[]
  /** Changes the reported ID on the first role inspection after a container list. */
  driftIdAfterContainerList?: readonly ("gateway" | "candidate" | "workload")[]
  /** Changes one ownership label after list output is chosen but before inspection. */
  driftLabelAfterContainerList?: Readonly<{
    role: "gateway" | "candidate" | "workload"
    key: string
    value: string
  }>
  /** Restarts a killed role when its discovered ID is inspected for stop confirmation. */
  restartOnIdInspectAfterKill?: readonly ("gateway" | "candidate" | "workload")[]
  /** Another client restarts the stopped container just before its reserved-name inspection. */
  restartOnNameInspectAfterKill?: readonly ("gateway" | "candidate" | "workload")[]
  /** `volume inspect` fails as a busy daemon. */
  failVolumeInspect?: boolean
  /** The first N `container kill` calls fail as a daemon error and leave the container running. */
  killFailures?: number
  /** An attached interactive start makes the attempt journal read-only, failing later writes. */
  lockJournalOnStart?: boolean
}

export type FakeDockerPiCall = Readonly<{
  argv: readonly string[]
  journal: readonly string[]
  pid: number
}>

export async function createFakeDockerPi(
  root: string,
  images: Readonly<Record<string, Readonly<{ id: string; env: readonly string[] }>>>,
  config: FakeDockerPiConfig,
) {
  const executable = join(root, "fake-docker")
  const script = join(root, "fake-docker.mjs")
  const statePath = join(root, "fake-docker-state.json")
  const configPath = join(root, "fake-docker-config.json")
  const shellConfigPath = join(root, "fake-docker-config.sh")
  const logPath = join(root, "fake-docker-calls.ndjson")
  const eventsPath = join(root, "fake-docker-events.ndjson")
  const infoPath = join(root, "fake-docker-info.ndjson")
  // Each file is replaced whole, so a call never reads a half-written one.
  const writeConfig = async (value: FakeDockerPiConfig) => {
    const shellConfig = fakeDockerShellConfig(value)
    await replaceFile(configPath, JSON.stringify(value))
    await replaceFile(shellConfigPath, shellConfig)
  }
  await writeFile(
    statePath,
    JSON.stringify({ images, volumes: {}, containers: {}, imageInspects: 0, inspectsByRef: {} }),
  )
  await writeConfig(config)
  await writeFile(logPath, "")
  await writeFile(eventsPath, "")
  await writeFile(infoPath, "")
  await writeFile(script, fakeDockerScript(statePath, configPath, logPath, eventsPath, infoPath), {
    mode: 0o700,
  })
  await writeFile(executable, fakeDockerShellEntry(script, shellConfigPath, infoPath), {
    mode: 0o700,
  })
  await chmod(executable, 0o700)
  return {
    executable,
    async configure(change: Partial<FakeDockerPiConfig>) {
      const current = JSON.parse(await readFile(configPath, "utf8")) as FakeDockerPiConfig
      await writeConfig({ ...current, ...change })
    },
    async calls(): Promise<FakeDockerPiCall[]> {
      return (await completeLines(logPath)).map((line) => JSON.parse(line) as FakeDockerPiCall)
    },
    async state(): Promise<{
      volumes: Record<string, unknown>
      containers: Record<
        string,
        {
          role: string
          name: string
          running: boolean
          startedAt: string | null
          imageId: string
          labels: Record<string, string>
        }
      >
      /** Images a create pulled from `pullable`. */
      pulls?: number
    }> {
      return JSON.parse(await readFile(statePath, "utf8"))
    },
  }
}

/** A running fake Docker process may still be appending the last line; it is left out. */
async function completeLines(path: string): Promise<string[]> {
  const text = await readFile(path, "utf8")
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter(Boolean)
}

async function replaceFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.partial`
  await writeFile(temporary, text)
  await rename(temporary, path)
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * The settings the shell entry reads, as `fake-docker-config.json` holds them. A setting the
 * shell cannot carry as the Node script would, a fractional ordinal or a NUL, is refused here.
 */
function fakeDockerShellConfig(config: FakeDockerPiConfig): string {
  if (
    config.retargetEngineOnInfo !== undefined &&
    !Number.isSafeInteger(config.retargetEngineOnInfo)
  )
    throw new Error("fake Docker: retargetEngineOnInfo must be an integer")
  // The Engine ID goes in as JSON, which escapes NUL; these three the shell reads raw.
  const texts = [config.journal, config.daemonContext, config.retargetEngineWhenJournalHas]
  if (texts.some((text) => text?.includes("\0")))
    throw new Error("fake Docker: a setting the shell reads cannot hold NUL")
  const journalFile =
    config.retargetEngineWhenJournalHas === undefined || config.retargetEngineWhenJournalHas === ""
      ? ""
      : join(config.journal, config.retargetEngineWhenJournalHas)
  return [
    `DAEMON_CONTEXT=${shellQuote(config.daemonContext ?? "default")}`,
    `ENGINE_ID_JSON=${shellQuote(JSON.stringify(config.daemonEngineId ?? "fake-engine"))}`,
    `SECURITY_OPTIONS_JSON=${shellQuote(JSON.stringify(config.daemonSecurityOptions ?? ["name=seccomp,profile=builtin"]))}`,
    `RETARGET_ORDINAL=${shellQuote(typeof config.retargetEngineOnInfo === "number" ? String(config.retargetEngineOnInfo) : "")}`,
    `RETARGET_JOURNAL_FILE=${shellQuote(journalFile)}`,
    "",
  ].join("\n")
}

/**
 * The executable: a bound daemon session reads the Engine ID before and after every Docker
 * command, so a whole fake pod flow is mostly `info` calls. The shell answers those and
 * `context show` itself, each `info` logged in order and retargeting as configured, and hands
 * every other command to the Node script by `exec`, which keeps its PID, parent and stdio.
 * The owners pass the CLI only a short environment, so the usual tool directories lead PATH.
 */
function fakeDockerShellEntry(script: string, shellConfigPath: string, infoPath: string): string {
  const info = shellQuote(infoPath)
  const retargeted = shellQuote(`${infoPath}.retargeted`)
  return `#!/bin/sh
PATH="/usr/bin:/bin\${PATH:+:$PATH}"
case "$1" in
info)
  . ${shellQuote(shellConfigPath)}
  # The user namespace read is not an Engine ID read: answer it without logging an ordinal.
  if [ "$3" = '{{json .SecurityOptions}}' ]; then printf '%s\\n' "$SECURITY_OPTIONS_JSON"; exit 0; fi
  marker="$$:$(od -An -N8 -tx1 /dev/urandom | tr -d ' \\n')"
  printf '%s\\n' "$marker" >> ${info}
  if [ -n "$RETARGET_ORDINAL" ] && [ "$(awk -v m="$marker" '$0 == m { print NR; exit }' ${info})" -ge "$RETARGET_ORDINAL" ]; then : > ${retargeted}; fi
  if [ -n "$RETARGET_JOURNAL_FILE" ] && [ -e "$RETARGET_JOURNAL_FILE" ]; then : > ${retargeted}; fi
  if [ -e ${retargeted} ]; then printf '%s\\n' '"retargeted-engine"'; else printf '%s\\n' "$ENGINE_ID_JSON"; fi
  exit 0
  ;;
context)
  if [ "$2" = show ]; then . ${shellQuote(shellConfigPath)}; printf '%s\\n' "$DAEMON_CONTEXT"; exit 0; fi
  ;;
esac
exec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"
`
}

function fakeDockerScript(
  statePath: string,
  configPath: string,
  logPath: string,
  eventsPath: string,
  infoPath: string,
): string {
  return `#!${process.execPath}
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import { dirname, join } from "node:path"
const STATE = ${JSON.stringify(statePath)}
const CONFIG = ${JSON.stringify(configPath)}
const LOG = ${JSON.stringify(logPath)}
const EVENTS = ${JSON.stringify(eventsPath)}
const INFO = ${JSON.stringify(infoPath)}
const RETARGETED = INFO + ".retargeted"
const ZERO = "0001-01-01T00:00:00Z"
const argv = process.argv.slice(2)
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const config = JSON.parse(readFileSync(CONFIG, "utf8"))
// \`info\` and \`context show\` are answered by the shell entry (fakeDockerShellEntry).
let journal = []
try { journal = readdirSync(config.journal).sort() } catch {}
appendFileSync(LOG, JSON.stringify({ argv, journal, pid: process.pid }) + "\\n")
if (config.retargetEngineOnCommand === argv[0]) writeFileSync(RETARGETED, "")
const exit = (stdout = "", code = 0, stderr = "") => {
  if (stdout) process.stdout.write(stdout)
  if (stderr) process.stderr.write(stderr)
  process.exit(code)
}
// Only complete lines: another process may be appending the last one.
const lines = (path) => { const text = readFileSync(path, "utf8"); return text.slice(0, text.lastIndexOf("\\n") + 1).split("\\n").filter(Boolean).map((line) => JSON.parse(line)) }
const writeAll = (raw, fd = 1) => { for (let offset = 0; offset < raw.length;) { try { offset += writeSync(fd, raw, offset) } catch (cause) { if (cause.code !== "EAGAIN") throw cause } } }
const interactiveStart = argv[0] === "start" && argv.includes("--interactive")
const startSent = () => lines(LOG).some((call) => call.argv[0] === "start" && call.argv.includes("--interactive"))
// An inspection made after the attached interactive start.
const afterStart = argv[0] === "container" && argv[1] === "inspect" && startSent()
if (interactiveStart && config.killCallerOnStart) { process.kill(process.ppid, "SIGKILL"); process.exit(1) }
if (interactiveStart && config.startDelayMs) sleep(config.startDelayMs)
if (interactiveStart && config.lockJournalOnStart) chmodSync(config.journal, 0o500)
if (afterStart && config.failInspectsAfterStart) exit("", 1, "Error response from daemon: busy\\n")
if (argv[0] === "events") {
  // Engine 29's container event: Type, Action, Actor{ID, Attributes}, scope, time, timeNano.
  const option = (name) => { const at = argv.indexOf(name); return at < 0 ? undefined : argv[at + 1] }
  const filters = argv.filter((_, at) => argv[at - 1] === "--filter")
  const container = filters.find((filter) => filter.startsWith("container="))?.slice("container=".length)
  const actions = filters.filter((filter) => filter.startsWith("event=")).map((filter) => filter.slice("event=".length))
  if (config.eventsFailAt === "subscribe") exit("", 1, config.eventsFailStderr ?? "Error response from daemon: events unavailable\\n")
  // Without --since only events after the subscription are written; --until ends the stream.
  const since = option("--since") === undefined ? Date.now() : Date.parse(option("--since"))
  const until = option("--until") === undefined ? Number.POSITIVE_INFINITY : Date.parse(option("--until"))
  let wroteCreate = false
  const write = (event) => writeAll(Buffer.from(JSON.stringify({ Type: "container", Action: event.action, Actor: { ID: event.id, Attributes: event.attributes }, scope: "local", time: Math.floor(event.time / 1000), timeNano: event.time * 1000000 }) + "\\n"))
  // An event recorded for a later time, such as a late OOM report, is written once that time comes.
  const later = []
  for (let read = 0; ; sleep(10)) {
    if (config.eventsFailAt === "attach" && wroteCreate && startSent()) exit("", 1, "Error response from daemon: events stream ended\\n")
    for (const event of later.splice(0)) if (event.time > Date.now()) later.push(event); else write(event)
    const recorded = lines(EVENTS)
    for (; read < recorded.length; read += 1) {
      const event = recorded[read]
      if (event.time < since || (container !== undefined && !event.id.startsWith(container) && event.attributes.name !== container) || (actions.length > 0 && !actions.includes(event.action))) continue
      if (event.time > Date.now()) { later.push(event); continue }
      if (event.action === "create" && config.eventsOmitCreate) continue
      if (event.action === "start" && config.eventsFailAt === "start") exit("", 1, "Error response from daemon: events stream ended\\n")
      if (event.action === "start" && config.startEventDelayMs) sleep(config.startEventDelayMs)
      write(event)
      wroteCreate ||= event.action === "create"
    }
    if (Date.now() >= until) process.exit(0)
  }
}
const state = JSON.parse(readFileSync(STATE, "utf8"))
// Readers never see a partly written state: it is replaced by one rename.
const persist = () => { const temporary = STATE + "." + process.pid + ".tmp"; writeFileSync(temporary, JSON.stringify(state)); renameSync(temporary, STATE) }
const done = (stdout = "", code = 0, stderr = "") => {
  persist()
  exit(stdout, code, stderr)
}
const now = () => new Date().toISOString()
const find = (ref) => state.containers[ref] ?? Object.values(state.containers).find((c) => c.name === ref)
// The daemon's ordered container events; attributes are the labels plus image and name, sorted.
const record = (action, c, time = Date.now()) => appendFileSync(EVENTS, JSON.stringify({ time, action, id: c.id, attributes: Object.fromEntries(Object.entries({ ...c.labels, image: c.image, name: c.name }).sort(([a], [b]) => (a < b ? -1 : 1))) }) + "\\n")
// Like moby (SetRunning, then the start event), the running state is saved before the event.
const started = (c) => { c.startedAt = now(); c.running = true; persist(); record("start", c) }
// A started container's process ends, by itself or killed: its state, then its die event.
const ended = (c, exitCode) => { c.running = false; c.exitCode = exitCode; c.finishedAt = now(); persist(); record("die", c) }
const labelKeys = ["dev.goppi.managed", "dev.goppi.attempt", "dev.goppi.request-digest", "dev.goppi.owner-instance", "dev.goppi.project-scope", "dev.goppi.role"]
const parseLabel = (value, labels) => { const [key, ...rest] = value.split("="); labels[key] = rest.join("=") }
function parseMount(value) {
  const fields = []
  let current = ""
  let quoted = false
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char === '"') { if (quoted && value[index + 1] === '"') { current += '"'; index += 1 } else quoted = !quoted; continue }
    if (char === "," && !quoted) { fields.push(current); current = ""; continue }
    current += char
  }
  fields.push(current)
  const mount = { readonly: false, nonRecursive: false }
  for (const field of fields) {
    const [key, ...rest] = field.split("=")
    const item = rest.join("=")
    if (key === "type") mount.type = item
    else if (key === "src") mount.src = item
    else if (key === "dst") mount.dst = item
    else if (key === "readonly") mount.readonly = true
    else if (key === "bind-recursive" && item === "disabled") mount.nonRecursive = true
  }
  return mount
}
function parseCreate(args) {
  const parsed = { labels: {}, mounts: [], tmpfs: {}, env: [], capAdd: [], capDrop: [], securityOpt: [], logOptions: {}, readOnly: false, interactive: false }
  const valued = new Set(["--pull", "--name", "--label", "--user", "--memory", "--cpus", "--pids-limit", "--log-driver", "--log-opt", "--mount", "--tmpfs", "--env", "--workdir", "--entrypoint", "--cap-add", "--cap-drop", "--security-opt", "--network"])
  let index = 0
  while (index < args.length && args[index].startsWith("--")) {
    const flag = args[index]
    if (flag === "--read-only") { parsed.readOnly = true; index += 1; continue }
    if (flag === "--interactive") { parsed.interactive = true; index += 1; continue }
    if (!valued.has(flag)) done("", 2, "fake docker: unsupported create flag " + flag)
    const value = args[index + 1]
    index += 2
    if (flag === "--name") parsed.name = value
    else if (flag === "--pull") parsed.pull = value
    else if (flag === "--label") parseLabel(value, parsed.labels)
    else if (flag === "--user") parsed.user = value
    else if (flag === "--memory") parsed.memory = Number(value)
    else if (flag === "--cpus") parsed.cpus = Number(value)
    else if (flag === "--pids-limit") parsed.pids = Number(value)
    else if (flag === "--log-driver") parsed.logDriver = value
    else if (flag === "--log-opt") { const [key, ...rest] = value.split("="); parsed.logOptions[key] = rest.join("=") }
    else if (flag === "--mount") parsed.mounts.push(parseMount(value))
    else if (flag === "--tmpfs") { const [path, ...options] = value.split(":"); parsed.tmpfs[path] = options.join(":") }
    // As Docker's --env NAME: the value is the CLI's own, and an unset name sets nothing.
    else if (flag === "--env") { if (value.includes("=")) parsed.env.push(value); else if (process.env[value] !== undefined) parsed.env.push(value + "=" + process.env[value]) }
    else if (flag === "--workdir") parsed.workdir = value
    else if (flag === "--entrypoint") parsed.entrypoint = value
    else if (flag === "--cap-add") parsed.capAdd.push("CAP_" + value)
    else if (flag === "--cap-drop") parsed.capDrop.push(value)
    else if (flag === "--security-opt") parsed.securityOpt.push(value)
    else if (flag === "--network") parsed.network = value
  }
  parsed.image = args[index]
  parsed.cmd = args.slice(index + 1)
  return parsed
}
const configured = (m) => m.type === "volume"
  ? { Type: "volume", Source: m.src, Target: m.dst, ...(m.readonly ? { ReadOnly: true } : {}) }
  : { Type: "bind", Source: m.src, Target: m.dst, ...(m.readonly ? { ReadOnly: true } : {}), ...(m.nonRecursive ? { BindOptions: { NonRecursive: true } } : {}) }
const runtime = (m) => m.type === "volume"
  ? { Type: "volume", Name: m.src, Source: "/var/lib/docker/volumes/" + m.src + "/_data", Destination: m.dst, Driver: "local", Mode: "z", RW: !m.readonly, Propagation: "" }
  : { Type: "bind", Source: m.src, Destination: m.dst, Mode: "", RW: !m.readonly, Propagation: "rprivate" }
// The container a create makes from its parsed argv, recorded with its create event.
const makeContainer = (parsed, role) => {
  const image = state.images[parsed.image]
  const id = randomBytes(32).toString("hex")
  const createdAt = Date.now()
  state.containers[id] = {
    id, name: parsed.name, image: parsed.image, imageId: image.id, labels: parsed.labels, role, running: false, exitCode: 0, createdAt: new Date(createdAt).toISOString(), startedAt: null, finishedAt: null,
    volumes: parsed.mounts.filter((m) => m.type === "volume").map((m) => m.src),
    workspace: parsed.mounts.find((m) => m.dst === "/work")?.src ?? null,
    inspect: {
      Id: id, Image: image.id,
      Config: { User: parsed.user ?? "", Env: [...parsed.env, ...image.env], Entrypoint: parsed.entrypoint ? [parsed.entrypoint] : null, Cmd: parsed.cmd, WorkingDir: parsed.workdir ?? "", OpenStdin: parsed.interactive, Labels: parsed.labels },
      HostConfig: {
        ReadonlyRootfs: parsed.readOnly, NetworkMode: parsed.network ?? "bridge", Privileged: false, Memory: parsed.memory ?? 0, NanoCpus: (parsed.cpus ?? 0) * 1000000000, PidsLimit: parsed.pids ?? null,
        CapDrop: parsed.capDrop.length ? parsed.capDrop : null, CapAdd: parsed.capAdd.length ? parsed.capAdd : null, SecurityOpt: parsed.securityOpt.length ? parsed.securityOpt : null,
        LogConfig: { Type: parsed.logDriver ?? "json-file", Config: parsed.logOptions },
        ...(Object.keys(parsed.tmpfs).length ? { Tmpfs: parsed.tmpfs } : {}), Mounts: parsed.mounts.map(configured),
      },
      Mounts: parsed.mounts.map(runtime),
    },
  }
  record("create", state.containers[id], createdAt)
  if (config.createStarted) started(state.containers[id])
  return id
}
// Docker reports an OOM kill only from the time it handles containerd's OOM event.
const oomKilled = (c) => c.oomReportedAt !== undefined && Date.now() >= c.oomReportedAt
const stateOf = (c) => ({ Running: c.running, ExitCode: c.exitCode, OOMKilled: oomKilled(c), Error: c.startError ? "failed to start" : "", StartedAt: c.startedAt ?? ZERO, FinishedAt: c.finishedAt ?? ZERO })
if (argv[0] === "version") done("29.9.2\\n")
if (argv[0] === "image" && argv[1] === "inspect") {
  state.imageInspects += 1
  if (config.mutateOnImageInspect === state.imageInspects) appendFileSync(config.mutatePath, "// changed\\n")
  const image = state.images[argv[2]]
  const count = (state.inspectsByRef[argv[2]] = (state.inspectsByRef[argv[2]] ?? 0) + 1)
  const removed = config.missingImageAfter?.reference === argv[2] && count > config.missingImageAfter.inspections
  if (!image || removed) done("[]\\n", 1, "Error response from daemon: No such image: " + argv[2])
  const id = config.unstableImage === argv[2] && count % 2 === 0 ? "sha256:" + "f".repeat(64) : image.id
  done(JSON.stringify([{ Id: id, Os: "linux", Architecture: "arm64", RepoDigests: config.repoDigests?.[argv[2]] ?? [argv[2]] }]))
}
if (argv[0] === "container" && argv[1] === "ls") {
  if (config.retargetEngineOnContainerList) writeFileSync(RETARGETED, "")
  if (config.containerListDelayMs) sleep(config.containerListDelayMs)
  if (config.containerListFailure === "nonzero")
    done("", 1, "Error response from daemon: list unavailable\\n")
  if (config.containerListFailure === "malformed") done("not-a-full-container-id\\n")
  if (config.containerListFailure === "oversize") done("x".repeat(133))
  const fixed = argv.slice(2, 6)
  if (JSON.stringify(fixed) !== JSON.stringify(["--all", "--no-trunc", "--quiet", "--filter"]))
    done("", 2, "fake docker: unsupported container ls options")
  const filters = []
  for (let index = 5; index < argv.length; index += 2) {
    if (argv[index] !== "--filter" || argv[index + 1] === undefined)
      done("", 2, "fake docker: malformed container ls filter")
    const filter = argv[index + 1]
    if (!filter.startsWith("label=")) done("", 2, "fake docker: unsupported container ls filter")
    const [key, ...rest] = filter.slice("label=".length).split("=")
    if (!key || rest.length === 0) done("", 2, "fake docker: malformed label filter")
    filters.push([key, rest.join("=")])
  }
  const matches = Object.values(state.containers)
    .filter((container) => filters.every(([key, value]) => container.labels[key] === value))
    .map((container) => container.id)
    .sort()
  for (const id of matches) {
    const container = state.containers[id]
    if (container && config.driftLabelAfterContainerList?.role === container.role)
      container.labels[config.driftLabelAfterContainerList.key] =
        config.driftLabelAfterContainerList.value
    if (container && (config.disappearAfterContainerList ?? []).includes(container.role))
      delete state.containers[id]
  }
  done(matches.length === 0 ? "" : matches.join("\\n") + "\\n")
}
if (argv[0] === "volume") {
  const name = argv[argv.length - 1]
  if (argv[1] === "create") {
    if (!state.volumes[name]) { const labels = {}; for (let index = 2; index < argv.length - 1; index += 2) parseLabel(argv[index + 1], labels); state.volumes[name] = { labels } }
    done(name + "\\n")
  }
  if (argv[1] === "inspect") {
    if (config.failVolumeInspect) exit("", 1, "Error response from daemon: busy")
    const volume = state.volumes[name]
    if (!volume) done("[]\\n", 1, "Error response from daemon: get " + name + ": no such volume")
    done(JSON.stringify([{ Name: name, Driver: "local", Labels: volume.labels, Mountpoint: "/var/lib/docker/volumes/" + name + "/_data", Options: null, Scope: "local" }]))
  }
  if (argv[1] === "rm") {
    if (!state.volumes[name]) done("", 1, "Error response from daemon: get " + name + ": no such volume")
    if (Object.values(state.containers).some((c) => c.volumes.includes(name))) done("", 1, "Error response from daemon: remove " + name + ": volume is in use")
    delete state.volumes[name]
    done(name + "\\n")
  }
}
if (argv[0] === "create") {
  if (config.createAnswersId) exit(config.createAnswersId + "\\n")
  const parsed = parseCreate(argv.slice(1))
  // As the daemon, before it reserves a name or looks at the image: a bind mount's source must be
  // there when the create arrives. Checked on every fake-Docker test's host, where a real daemon
  // would refuse it, so a create the product issues for a path it did not make fails here too.
  for (const mount of parsed.mounts) {
    if (mount.type !== "bind" || mount.src === undefined) continue
    let missing = false
    try { lstatSync(mount.src) } catch (cause) { if (cause.code !== "ENOENT") throw cause; missing = true }
    if (missing) exit("", 1, 'Error response from daemon: invalid mount config for type "bind": bind source path does not exist: ' + mount.src + "\\n")
  }
  const role = parsed.labels["dev.goppi.role"]
  if (role === "candidate" && config.killParentOnCandidateCreate) { persist(); process.kill(process.ppid, "SIGKILL"); process.exit(1) }
  if (role === "collector" && config.collector === "create_fail") done("", 1, "Error response from daemon: transient failure")
  const conflict = (name) => "Error response from daemon: Conflict. The container name " + JSON.stringify(name) + " is already in use by container " + JSON.stringify("pending") + ". You have to remove (or rename) that container to be able to reuse that name."
  // The container of a create still in flight under this name (createHang on_next_create) exists
  // once this create arrives, so this one fails with the name conflict.
  if ((state.createsInFlight ?? []).some((pending) => pending.name === parsed.name)) {
    const pending = state.createsInFlight.find((entry) => entry.name === parsed.name)
    state.createsInFlight = state.createsInFlight.filter((entry) => entry.name !== parsed.name)
    const inspections = config.createHang?.registerAfterInspects ?? 0
    if (inspections > 0)
      state.delayedCreate = { ...pending, remainingInspects: inspections }
    else makeContainer(pending.parsed, pending.role)
    persist()
    done(
      "",
      1,
      config.createInFlightResult === "unrecognized_error"
        ? "Error response from daemon: temporary create refusal"
        : conflict(parsed.name),
    )
  }
  if (state.delayedCreate?.name === parsed.name) done("", 1, conflict(parsed.name))
  if (find(parsed.name)) done("", 1, conflict(parsed.name))
  if (config.removeImageBeforeCreate === parsed.image) delete state.images[parsed.image]
  // Docker's --pull: the default, missing, pulls an image the local store lacks; never does not.
  const pull = parsed.pull ?? "missing"
  if (pull !== "missing" && pull !== "never") done("", 2, "fake docker: unsupported pull policy " + pull)
  if (!state.images[parsed.image] && pull === "missing" && config.pullable?.[parsed.image]) {
    state.images[parsed.image] = config.pullable[parsed.image]
    state.pulls = (state.pulls ?? 0) + 1
  }
  if (!state.images[parsed.image]) done("", 1, "Error response from daemon: No such image: " + parsed.image)
  if (config.createNonzeroWithoutAccept)
    done(
      "",
      1,
      config.createNonzeroWithoutAccept === "unsupported_flag"
        ? "unknown flag: --pull"
        : "fake docker: create response lost before acceptance could be confirmed",
    )
  if (config.createMalformedResponseAfterAccept) {
    const id = makeContainer(parsed, role)
    state.hiddenAcceptedCreate = {
      id,
      remainingInspects: config.createMalformedResponseAfterAccept.hideFromInspects,
    }
    persist()
    done(config.createMalformedResponseAfterAccept.output)
  }
  if (config.createOwnerLabelMismatchAfterAccept) {
    const id = makeContainer(parsed, role)
    const container = state.containers[id]
    const key = "dev.goppi.owner-instance"
    if (container) {
      container.labels[key] = "another-owner"
      container.inspect.Config.Labels[key] = "another-owner"
    }
    state.hiddenAcceptedCreate = {
      id,
      remainingInspects: config.createOwnerLabelMismatchAfterAccept.hideFromInspects,
    }
    persist()
    done("", 1, "fake docker: response ended after accepting a container with another owner label")
  }
  if (config.createNonzeroAfterAccept) {
    const id = makeContainer(parsed, role)
    state.hiddenAcceptedCreate = {
      id,
      remainingInspects: config.createNonzeroAfterAccept.hideFromInspects,
    }
    persist()
    done("", 1, "fake docker: response ended after the daemon accepted create")
  }
  const hang = config.createHang
  if (hang && (state.createHangs ?? 0) < hang.count) {
    state.createHangs = (state.createHangs ?? 0) + 1
    if (hang.materialize === "before") makeContainer(parsed, role)
    if (hang.materialize === "on_next_create")
      state.createsInFlight = [
        ...(state.createsInFlight ?? []),
        { name: parsed.name, parsed, role },
      ]
    if (hang.materialize === "after_inspects")
      state.delayedCreate = {
        name: parsed.name,
        parsed,
        role,
        remainingInspects: hang.registerAfterInspects ?? 0,
      }
    persist()
    sleep(hang.ms)
    exit("", 1, "fake docker: this create answered only after " + hang.ms + " ms\\n")
  }
  const id = makeContainer(parsed, role)
  if (role === "gateway" && config.killParentAfterGatewayCreate) { persist(); process.kill(process.ppid, "SIGKILL"); process.exit(1) }
  if (role === "candidate" && config.killParentAfterCandidateCreate) { persist(); process.kill(process.ppid, "SIGKILL"); process.exit(1) }
  done(id + "\\n")
}
// Inspection normally never writes state; the explicit restart fixture models another client.
if (argv[0] === "container" && argv[1] === "inspect") {
  const ref = argv[2] === "--format" ? argv[4] : argv[2]
  if (state.delayedCreate?.name === ref) {
    if (state.delayedCreate.remainingInspects > 0) {
      state.delayedCreate.remainingInspects -= 1
      persist()
      done("", 1, "Error response from daemon: No such container: " + ref)
    }
    makeContainer(state.delayedCreate.parsed, state.delayedCreate.role)
    delete state.delayedCreate
    persist()
  }
  const inspected = find(ref)
  if (
    inspected &&
    state.hiddenAcceptedCreate?.id === inspected.id &&
    state.hiddenAcceptedCreate.remainingInspects > 0
  ) {
    state.hiddenAcceptedCreate.remainingInspects -= 1
    persist()
    done("[]\\n", 1, "Error response from daemon: No such container: " + ref)
  }
  const role = inspected?.role ?? "workload"
  const listedBefore =
    (config.driftIdAfterContainerList ?? []).includes(role) ||
    config.driftLabelAfterContainerList?.role === role
      ? lines(LOG).some((call) => call.argv[0] === "container" && call.argv[1] === "ls")
      : false
  const idDriftMarker = INFO + ".id-drift-after-list-" + role
  if (
    inspected &&
    listedBefore &&
    (config.driftIdAfterContainerList ?? []).includes(role) &&
    !existsSync(idDriftMarker)
  ) {
    writeFileSync(idDriftMarker, "")
    inspected.id = "f".repeat(64)
    persist()
  }
  const killedBefore =
    inspected !== undefined &&
    ((config.driftIdAfterKill ?? []).includes(role) ||
      config.driftLabelAfterKill?.role === role ||
      (config.driftImageAfterKill ?? []).includes(role)) &&
    lines(LOG).some(
      (call) =>
        call.argv[0] === "container" &&
        call.argv[1] === "kill" &&
        call.argv[2] === inspected.id,
    )
  const killedIdDriftMarker = INFO + ".id-drift-after-kill-" + role
  if (
    inspected &&
    killedBefore &&
    (config.driftIdAfterKill ?? []).includes(role) &&
    !existsSync(killedIdDriftMarker)
  ) {
    writeFileSync(killedIdDriftMarker, "")
    inspected.id = "f".repeat(64)
    persist()
  }
  const killedLabelDriftMarker = INFO + ".label-drift-after-kill-" + role
  if (
    inspected &&
    killedBefore &&
    config.driftLabelAfterKill?.role === role &&
    !existsSync(killedLabelDriftMarker)
  ) {
    writeFileSync(killedLabelDriftMarker, "")
    inspected.labels[config.driftLabelAfterKill.key] = config.driftLabelAfterKill.value
    persist()
  }
  const imageDriftMarker = INFO + ".image-drift-after-kill-" + role
  if (
    inspected &&
    (config.driftImageAfterKill ?? []).includes(role) &&
    !existsSync(imageDriftMarker) &&
    killedBefore
  ) {
    writeFileSync(imageDriftMarker, "")
    inspected.imageId = "sha256:" + "f".repeat(64)
    persist()
  }
  if (
    inspected &&
    argv[4] === inspected.id &&
    (config.restartOnIdInspectAfterKill ?? []).includes(role) &&
    lines(LOG).some(
      (call) =>
        call.argv[0] === "container" &&
        call.argv[1] === "kill" &&
        call.argv[2] === inspected.id,
    )
  )
    started(inspected)
  const restartMarker = INFO + ".restart-on-name-" + role
  if (inspected && argv[4] === inspected.name && (config.restartOnNameInspectAfterKill ?? []).includes(role) && !existsSync(restartMarker) && lines(LOG).some((call) => call.argv[0] === "container" && call.argv[1] === "kill" && call.argv[2] === inspected.id)) { writeFileSync(restartMarker, ""); started(inspected) }
  if (inspected && (config.retargetEngineOnInspectId ?? []).includes(role) && argv[4] === inspected.id) writeFileSync(RETARGETED, "")
  const once = INFO + ".inspect-once-" + role
  if (inspected && (config.failInspectOnce ?? []).includes(role) && !existsSync(once)) { writeFileSync(once, ""); exit("", 1, "Error response from daemon: busy") }
  const ordinal = config.failInspectOrdinal?.[role]
  if (inspected && ordinal !== undefined) { const counter = INFO + ".inspect-count-" + role; const count = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1; writeFileSync(counter, String(count)); if (count === ordinal) exit("", 1, "Error response from daemon: busy") }
  if (inspected && (config.failInspectAfterKill ?? []).includes(role) && lines(LOG).some((call) => call.argv[0] === "container" && call.argv[1] === "kill" && call.argv[2] === inspected.id)) exit("", 1, "Error response from daemon: busy")
  if (inspected && (config.failInspect ?? []).includes(inspected.role ?? "workload")) exit("", 1, "Error response from daemon: busy")
  if (argv[2] === "--format") {
    const c = find(argv[4])
    if (!c) exit("", 1, "Error: No such object: " + argv[4])
    if (config.malformedLook && lines(LOG).filter((call) => call.argv[0] === "container" && call.argv[1] === "inspect" && call.argv[2] === "--format").length === 1) exit("not-json")
    exit(JSON.stringify({ id: c.id, image_id: c.imageId, name: "/" + c.name, labels: Object.fromEntries(labelKeys.map((key) => [key, c.labels[key] ?? ""])), running: c.running, exit_code: c.exitCode, oom_killed: oomKilled(c), start_error: c.startError === true, started_at: c.startedAt ?? ZERO, finished_at: c.finishedAt ?? ZERO, created_at: c.createdAt }))
  }
  const c = find(argv[2])
  if (!c) exit("[]\\n", 1, "Error: No such object: " + argv[2])
  exit(JSON.stringify([{ ...c.inspect, Name: "/" + c.name, State: stateOf(c) }]))
}
if (argv[0] === "start") {
  const id = argv[argv.length - 1]
  const c = find(id)
  if (!c) done("", 1, "Error response from daemon: No such container: " + id)
  if (argv.length === 2 && c.role === "gateway" && config.failGatewayStart) done("", 1, "Error response from daemon: start timed out")
  const test = interactiveStart ? c.inspect.HostConfig.Mounts.find((m) => m.Target === "/goppi/acceptance/test.mjs" || m.Target === "/goppi/exercise.mjs") : undefined
  // An isolated-judge test's exercise is mounted apart from the hidden test; its judge's /work
  // holds the exercise's observation.
  const exercise = test !== undefined && test.Target === "/goppi/exercise.mjs"
  const judge = test !== undefined && !exercise && existsSync(join(c.workspace, "observation.json"))
  const acceptance = test !== undefined && (c.labels["dev.goppi.attempt"] ?? "").startsWith("acc-")
  const calibration = test !== undefined && (c.labels["dev.goppi.attempt"] ?? "").startsWith("cal-")
  // Docker reports a start error, and no start event, for a container it fails to start.
  if (
    (acceptance && !judge && (state.acceptanceStarts = (state.acceptanceStarts ?? 0) + 1) <= (config.acceptanceStartFailures ?? 0)) ||
    (acceptance && judge && (state.acceptanceJudgeStarts = (state.acceptanceJudgeStarts ?? 0) + 1) <= (config.acceptanceJudgeStartFailures ?? 0)) ||
    (calibration && (state.calibrationStarts = (state.calibrationStarts ?? 0) + 1) <= (config.calibrationStartFailures ?? 0))
  ) {
    readFileSync(0)
    c.startError = !(acceptance && config.acceptanceStartErrorOmitted)
    c.exitCode = 128
    done("", 1, "Error response from daemon: failed to start\\n")
  }
  started(c)
  if (argv.length === 2) {
    if (config.renameGatewayOnStart && c.role === "gateway") c.name = c.name + "-renamed"
    done(id + "\\n")
  }
  if (argv.includes("--interactive") && c.role === "candidate" && config.killParentOnCandidateStart) {
    process.kill(process.ppid, "SIGKILL")
    process.exit(1)
  }
  if (argv.includes("--interactive") && config.runAfterStartMs) {
    if (config.printOnStart) writeSync(1, config.printOnStart)
    if (config.printOnStartHex) writeAll(Buffer.from(config.printOnStartHex, "hex"))
    sleep(config.runAfterStartMs)
  }
  if (argv.includes("--interactive")) readFileSync(0)
  if (acceptance && config.killParentOnAcceptanceStart) {
    process.kill(process.ppid, "SIGKILL")
    process.exit(1)
  }
  const probe = argv.includes("--interactive") && c.role === undefined && (c.inspect.Config.Cmd ?? []).includes("exec pi --version")
  if (probe) {
    state.probeStarts = (state.probeStarts ?? 0) + 1
    if (config.probeStartHook?.mkdir) mkdirSync(config.probeStartHook.mkdir, { recursive: true })
    if (config.probeStartHook?.chmod) chmodSync(config.probeStartHook.chmod.path, config.probeStartHook.chmod.mode)
    // The attach returns while the container still runs.
    if (state.probeStarts <= (config.piVersionInconclusive ?? 0)) done("")
    if (config.piVersionHoldUntil) {
      const until = Date.now() + 60000
      while (!existsSync(config.piVersionHoldUntil) && existsSync(dirname(config.piVersionHoldUntil)) && Date.now() < until) sleep(20)
    }
  }
  // The process ends: Docker reports its die event, and the attach then returns.
  ended(c, c.exitCode)
  if (argv.includes("--interactive") && config.attachReturnDelayMs) sleep(config.attachReturnDelayMs)
  if (argv.includes("--interactive")) {
    if (acceptance && !exercise && config.acceptanceRawStdoutHex !== undefined) {
      c.exitCode = 0
      persist()
      writeAll(Buffer.from(config.acceptanceRawStdoutHex, "hex"))
      process.exit(0)
    }
    if (test) {
      // The fixed calibration loader's input marker, then a verdict from the mounted workspace.
      const files = []
      const walk = (dir, prefix) => { for (const name of readdirSync(dir).sort()) { if (prefix === "" && name === ".git") continue; const path = prefix ? prefix + "/" + name : name; const full = join(dir, name); const st = lstatSync(full); if (st.isDirectory()) walk(full, path); else { const bytes = readFileSync(full); files.push({ mode: (st.mode & 0o111) ? "100755" : "100644", path, sha256: "sha256:" + createHash("sha256").update(bytes).digest("hex"), size_bytes: bytes.length }) } } }
      walk(c.workspace, "")
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      const framed = (parts) => { const hash = createHash("sha256"); for (const part of parts) { hash.update(String(Buffer.byteLength(part))); hash.update(":"); hash.update(part) } return "sha256:" + hash.digest("hex") }
      const marker = { schema: "goppi.task_world_calibration_input_check.v1", workspace_inventory_digest: framed(["goppi:task-world-base-inventory:v1", JSON.stringify(files)]), test_sha256: "sha256:" + createHash("sha256").update(readFileSync(test.Source)).digest("hex"), status: "matches_request" }
      if (exercise) {
        // A loader that injects an exit ends the exercise at its first /work import, exit 0. A slow
        // import only delays it, which this fake does not model.
        if ((c.inspect.Config.Cmd ?? []).some((part) => part.includes("registerHooks") && part.includes(encodeURIComponent("process.exit(0)")))) {
          c.exitCode = 0
          done(JSON.stringify(marker) + "\\n")
        }
        if (config.exerciseStdout !== undefined) {
          c.exitCode = 0
          done(JSON.stringify(marker) + "\\n" + config.exerciseStdout)
        }
        if (config.calibrationAccept !== undefined && !existsSync(join(c.workspace, config.calibrationAccept.path))) {
          c.exitCode = 1
          done(JSON.stringify(marker) + "\\n", 1, "ENOENT: no such file\\n")
        }
        const observed = config.calibrationAccept !== undefined && readFileSync(join(c.workspace, config.calibrationAccept.path), "utf8").includes(config.calibrationAccept.includes)
        c.exitCode = 0
        done(JSON.stringify(marker) + "\\n" + JSON.stringify({ observed }), 0, config.exerciseStderr ?? "")
      }
      const verdictHex = acceptance ? config.acceptanceVerdictHex : calibration ? config.calibrationVerdictHex : undefined
      if (verdictHex !== undefined) {
        c.exitCode = 0
        persist()
        writeAll(Buffer.concat([Buffer.from(JSON.stringify(marker) + "\\n"), Buffer.from(verdictHex, "hex")]))
        process.exit(0)
      }
      if (judge) {
        // The judge reads only the observation: an exercise that completed with exit 0 and
        // printed observed: true.
        const ended = JSON.parse(readFileSync(join(c.workspace, "observation.json"), "utf8"))
        const stdout = readFileSync(join(c.workspace, "stdout"), "utf8")
        let observed = false
        try { observed = JSON.parse(stdout).observed === true } catch {}
        const clean = ended.termination === "completed" && ended.exit_code === 0
        const accept =
          (clean && observed) ||
          (config.judgeAcceptsVerdictLine === true && stdout.includes('"verdict":"accept"')) ||
          (config.judgeAcceptsEmptyObservation === true && clean && stdout === "")
        c.exitCode = 0
        done(JSON.stringify(marker) + "\\n" + JSON.stringify({ schema: "goppi.task_world_acceptance_verdict.v1", verdict: accept ? "accept" : "reject", reason: "fake judge" }))
      }
      if (config.calibrationAccept !== undefined && !existsSync(join(c.workspace, config.calibrationAccept.path))) {
        c.exitCode = 1
        done(JSON.stringify(marker) + "\\n", 1, "ENOENT: no such file\\n")
      }
      const accept = config.calibrationAccept !== undefined && readFileSync(join(c.workspace, config.calibrationAccept.path), "utf8").includes(config.calibrationAccept.includes)
      c.exitCode = 0
      done(JSON.stringify(marker) + "\\n" + JSON.stringify({ schema: "goppi.task_world_acceptance_verdict.v1", verdict: accept ? "accept" : "reject", reason: "fake calibration" }))
    }
    if (probe) {
      c.exitCode = 0
      done(config.piVersionStdout ?? "1.8.0\\n")
    }
    if (config.candidateWrite && c.workspace) writeFileSync(join(c.workspace, config.candidateWrite.path), config.candidateWrite.content)
    for (const [path, content] of Object.entries(c.workspace ? config.candidateFiles ?? {} : {})) {
      const target = join(c.workspace, path)
      if (content === null) rmSync(target)
      else { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, content) }
    }
    c.exitCode = config.candidateExit ?? 0
    if (config.oomKill) {
      c.exitCode = 137
      if (config.oomKill.reportAfterDieMs !== null) {
        const reportedAt = Date.parse(c.finishedAt) + config.oomKill.reportAfterDieMs
        if (!config.oomKill.eventOnly) c.oomReportedAt = reportedAt
        record("oom", c, reportedAt)
      }
    }
    if (config.candidateStdoutHex !== undefined || config.candidateStderrHex !== undefined) {
      persist()
      writeAll(Buffer.from(config.candidateStderrHex ?? "", "hex"), 2)
      writeAll(Buffer.from(config.candidateStdoutHex ?? "", "hex"))
      process.exit(c.exitCode)
    }
    done(config.candidateStdout ?? "", c.exitCode)
  }
  const exits = { absent: 3, unsupported: 4, transient_exit: 125 }
  c.exitCode = exits[config.collector] ?? 0
  if (c.exitCode !== 0) done("", c.exitCode, "collector exited")
  done(
    c.role === "collector" && c.inspect.HostConfig.LogConfig.Type === "none"
      ? config.exchange ?? '{"slots":[]}'
      : Buffer.from(config.ledger ?? "", "utf8").toString("base64")
  )
}
if (argv[0] === "logs") {
  const c = find(argv[1])
  if (!c) done("", 1, "Error: No such container: " + argv[1])
  if (c.inspect.HostConfig.LogConfig.Type === "none") done("", 1, "Error response from daemon: configured logging driver does not support reading")
  done(c.role === "gateway" && c.startedAt ? "goppi-gateway-ready\\n" : "")
}
// A start Docker processes after its attach ended: the container runs without anyone attached.
const lateStart = (c, on) => {
  if (config.lateStartOn !== on || state.lateStarted || c.startedAt || !c.inspect.Config.OpenStdin) return false
  state.lateStarted = true
  started(c)
  return true
}
if (argv[0] === "container" && argv[1] === "kill") {
  const c = find(argv[2])
  if (!c) done("", 1, "Error response from daemon: No such container: " + argv[2])
  if ((config.failKill ?? []).includes(c.role ?? "workload")) exit("", 1, "Error response from daemon: cannot kill container " + argv[2] + ": permission denied")
  state.kills = (state.kills ?? 0) + 1
  if (state.kills <= (config.killFailures ?? 0)) done("", 1, "Error response from daemon: cannot kill container " + argv[2] + ": permission denied")
  if (lateStart(c, "kill")) done("", 1, "Error response from daemon: container " + argv[2] + " is not running")
  if (!c.running) done("", 1, "Error response from daemon: container " + argv[2] + " is not running")
  ended(c, 137)
  done(argv[2] + "\\n")
}
if (argv[0] === "container" && argv[1] === "rm") {
  const id = argv[argv.length - 1]
  const c = find(id)
  if (!c) done("", 1, "Error response from daemon: No such container: " + id)
  if ((config.removeRaceMissing ?? []).includes(c.role ?? "workload")) { delete state.containers[c.id]; record("destroy", c); done("", 1, "Error response from daemon: No such container: " + id) }
  if ((config.failRemove ?? []).includes(c.role ?? "workload")) exit("", 1, "Error response from daemon: could not remove container " + id)
  lateStart(c, "remove")
  state.removes = (state.removes ?? 0) + 1
  if (state.removes <= (config.removeFailures ?? 0)) done("", 1, "Error response from daemon: removal of container " + id + " is already in progress")
  // rm --force kills a running container first.
  if (c.running) ended(c, 137)
  delete state.containers[c.id]
  record("destroy", c)
  done(id + "\\n")
}
done("", 2, "fake docker: unsupported " + argv.join(" "))
`
}
