import { type ChildProcess, execFile, fork } from "node:child_process"
import { once } from "node:events"
import { type Dirent, rmSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { afterEach, describe, expect, it } from "vitest"
import {
  LocalAaPairEnrollmentV1Schema,
  type LocalAaProcessObservationV1,
  LocalAaProcessObservationV1Schema,
} from "../../src/application/local-aa/contracts.js"
import { runLocalAaPair } from "../../src/application/local-aa/service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { writeImmutableProjectText } from "../../src/project/immutable-artifacts.js"
import { AA_NODE_IMAGE, createAaServiceFixture } from "../application/local-aa/service-fixtures.js"

const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
const describeDocker = enabled ? describe : describe.skip
const dockerExecutable = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker"
const aaScript = fileURLToPath(new URL("../../scripts/run-local-aa-pair.ts", import.meta.url))
const tsxLoader = import.meta.resolve("tsx")
const execFileAsync = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (!basename(root).startsWith("goppi-aa-service-"))
      throw new Error(`refusing unsafe fixture cleanup: ${root}`)
    await rm(root, { recursive: true, force: true })
  }
})

describeDocker("real local A/A pair", () => {
  it("runs two binary pairs in separate containers over one frozen snapshot and replays offline", async () => {
    const fixture = await createFixture()
    const alias = "docker-positive"
    const first = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: fixture.root,
      plan: fixture.plan,
      alias,
      dockerExecutable,
    })

    expect(first).toMatchObject({
      status: "complete",
      terminal_reason: "completed",
      planned_pairs: 2,
      complete_pairs: 2,
      missing_pairs: 0,
      paired_counts: { fail_fail: 0, fail_pass: 0, pass_fail: 0, pass_pass: 2 },
      execution_assurance: {
        same_harness_bytes: true,
        process_separation: "observed",
      },
    })
    const pairRoot = join(fixture.root, ".goppi/aa-pairs", alias)
    const observations = await readObservationDirectory(join(pairRoot, "observations"))
    expect(observations).toHaveLength(8)
    expect(observations.every((value) => value.receipt.image_repo_digest === AA_NODE_IMAGE)).toBe(
      true,
    )
    const containerIds = observations.map((value) => value.receipt.container_id)
    expect(containerIds.every((value) => typeof value === "string" && value.length > 0)).toBe(true)
    expect(new Set(containerIds).size).toBe(8)
    const enrollment = LocalAaPairEnrollmentV1Schema.parse(
      JSON.parse(await readFile(join(pairRoot, "enrollment.json"), "utf8")),
    )
    expect(enrollment.harness.snapshot_bind.source_leaf_relative).toMatch(
      /^\.goppi\/workspaces\/[a-f0-9]{64}\/baseline$/,
    )

    const before = await snapshotTree(pairRoot)
    await rm(join(fixture.root, ".goppi/config.json"))
    await rm(join(fixture.root, ".goppi/evalset/approved"), { recursive: true })
    await rm(join(fixture.root, ".goppi/evalset/private"), { recursive: true })
    await writeFile(
      join(fixture.root, "harness/tools/task-runner.mjs"),
      "throw new Error('current harness must not be read during replay')\n",
    )
    const replay = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: fixture.root,
      plan: fixture.plan,
      alias,
      dockerExecutable: "/definitely/missing/docker",
    })
    expect(canonicalJson(replay)).toBe(canonicalJson(first))
    expect(await snapshotTree(pairRoot)).toEqual(before)

    const observationName = (await readdir(join(pairRoot, "observations")))[0]
    if (!observationName) throw new Error("expected a committed process observation")
    const observationPath = join(pairRoot, "observations", observationName)
    const observationBytes = await readFile(observationPath)
    await rm(observationPath)
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        alias,
        dockerExecutable: "/definitely/missing/docker",
      }),
    ).rejects.toThrow(/LOCAL_AA_(?:HISTORY_INVALID|COMMITTED_RESULT_INVALID)/)
    await writeFile(observationPath, observationBytes, { mode: 0o600 })
    const outcomeName = (await readdir(join(pairRoot, "outcomes")))[0]
    if (!outcomeName) throw new Error("expected a committed parsed outcome")
    const outcomePath = join(pairRoot, "outcomes", outcomeName)
    const outcome = JSON.parse(await readFile(outcomePath, "utf8"))
    outcome.authentication_tag = `sha256:${"0".repeat(64)}`
    await writeFile(outcomePath, `${canonicalJson(outcome)}\n`, { mode: 0o600 })
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        alias,
        dockerExecutable: "/definitely/missing/docker",
      }),
    ).rejects.toThrow("LOCAL_AA_ARTIFACT_INVALID")
  }, 120_000)

  it("recovers a killed controller from durable runner history without starting a duplicate attempt", async () => {
    const fixture = await createFixture()
    const alias = "docker-killed-prefix"
    const caseIds = fixture.approved.partition.assignments
      .filter((assignment) => assignment.split === "explore")
      .map((assignment) => assignment.case_id)
    const slowCase = caseIds[1]
    if (!slowCase) throw new Error("fixture requires two explore cases")
    await writeFile(
      join(fixture.root, "harness/tools/task-runner.mjs"),
      [
        "export async function runTask(instruction){",
        "const task=JSON.parse(instruction);",
        "if(task.answer===" +
          JSON.stringify(`answer:${slowCase}`) +
          ")await new Promise(r=>setTimeout(r,5000));",
        "return task.answer}",
      ].join(""),
    )
    const workerPlan = ".goppi/inputs/aa-worker-plan.json"
    await writeImmutableProjectText(fixture.root, workerPlan, `${canonicalJson(fixture.plan)}\n`)
    const planPath = join(fixture.root, workerPlan)
    const worker = spawnWorker(fixture.root, planPath, alias)
    await waitForWorker(worker, "ready")
    worker.send({ type: "start" })
    const observationsPath = join(fixture.root, ".goppi/aa-pairs", alias, "observations")
    await killAfterCommittedObservation(worker, fixture.root, observationsPath, 1)
    await waitForExit(worker)
    await new Promise((resolve) => setTimeout(resolve, 5_500))

    const result = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: fixture.root,
      plan: fixture.plan,
      alias,
      dockerExecutable,
    })
    expect(result).toMatchObject({
      status: "partial",
      planned_pairs: 2,
      complete_pairs: 1,
      missing_pairs: 1,
      execution_assurance: { same_harness_bytes: true },
    })
    const attemptDirectories = await readdir(join(fixture.root, ".goppi/docker-attempts"))
    expect(attemptDirectories).toHaveLength(7)
    const observations = await readObservationDirectory(observationsPath)
    const observedAttempts = observations.map((value) => value.receipt.attempt_id)
    expect(new Set(observedAttempts).size).toBe(observations.length)
    const containers = observations.map((value) => value.receipt.container_id)
    expect(containers).not.toContain(null)
    expect(new Set(containers).size).toBe(observations.length)
    expect(observations).toHaveLength(7)
    expect(attemptDirectories.sort()).toEqual(observedAttempts.sort())
  }, 120_000)

  it("retries stopped-worker temporary publication before failing a quiescent missed reservation", async () => {
    const retryRoot = await createTempRoot()
    const retryObservationsPath = join(retryRoot, ".goppi/aa-pairs/retry/observations")
    const retryAttemptsPath = join(retryRoot, ".goppi/docker-attempts")
    const retryTemporaryPath = join(retryRoot, ".goppi/.publication.tmp")
    const retryReservedPath = join(retryAttemptsPath, "reserved-before-temporary-retry")
    await mkdir(retryObservationsPath, { recursive: true })
    await mkdir(retryReservedPath, { recursive: true })
    await writeFile(join(retryObservationsPath, "observed.json"), "{}")
    await writeFile(retryTemporaryPath, "pending")

    const retryWorker = new ScriptedWorker(() => {
      rmSync(retryTemporaryPath, { force: true })
      rmSync(retryReservedPath, { recursive: true, force: true })
    })
    await killAfterCommittedObservation(retryWorker, retryRoot, retryObservationsPath, 1)
    expect(retryWorker.signals).toEqual(["SIGSTOP", "SIGCONT", "SIGSTOP", "SIGKILL"])

    const missedRoot = await createTempRoot()
    const missedObservationsPath = join(missedRoot, ".goppi/aa-pairs/missed/observations")
    await mkdir(missedObservationsPath, { recursive: true })
    await mkdir(join(missedRoot, ".goppi/docker-attempts/unobserved"), { recursive: true })
    await writeFile(join(missedObservationsPath, "observed.json"), "{}")

    const missedWorker = new ScriptedWorker(() => undefined)
    await expect(
      killAfterCommittedObservation(missedWorker, missedRoot, missedObservationsPath, 1),
    ).rejects.toThrow("kill point missed")
    expect(missedWorker.signals).toEqual(["SIGSTOP", "SIGKILL"])
  })

  it("runs the repository script and replays byte-identical canonical stdout offline", async () => {
    const fixture = await createFixture()
    const relativePlan = ".goppi/inputs/local-aa-plan.json"
    await writeImmutableProjectText(fixture.root, relativePlan, `${canonicalJson(fixture.plan)}\n`)
    expect((await stat(join(fixture.root, relativePlan))).mode & 0o777).toBe(0o600)
    const args = ["--for-self-improvement-gate", "--plan", relativePlan, "--run", "docker-script"]
    const first = await invokeScript(fixture.root, args)
    expect(first).toMatchObject({ code: 0, stderr: "" })
    expect(`${canonicalJson(JSON.parse(first.stdout))}\n`).toBe(first.stdout)

    await rm(join(fixture.root, ".goppi/config.json"))
    await rm(join(fixture.root, ".goppi/evalset/approved"), { recursive: true })
    await rm(join(fixture.root, ".goppi/evalset/private"), { recursive: true })
    await writeFile(join(fixture.root, "harness/tools/task-runner.mjs"), "changed\n")
    const replay = await invokeScript(fixture.root, args)
    expect(replay).toEqual(first)

    const summary = JSON.parse(first.stdout)
    await rm(join(fixture.root, summary.artifacts.completion))
    const finalized = await invokeScript(fixture.root, [
      "--run",
      "docker-script",
      "--finalize-existing-result",
    ])
    expect(finalized).toEqual(first)
  }, 120_000)
})

async function createFixture() {
  const fixture = await createAaServiceFixture()
  roots.push(fixture.root)
  return fixture
}

async function createTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-aa-service-"))
  roots.push(root)
  return root
}

class ScriptedWorker {
  readonly exitCode = null
  readonly signalCode = null
  readonly signals: NodeJS.Signals[] = []

  private readonly exitListeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[] =
    []

  constructor(private readonly onContinue: () => void) {}

  kill(signal?: NodeJS.Signals | number): boolean {
    if (signal !== "SIGSTOP" && signal !== "SIGCONT" && signal !== "SIGKILL")
      throw new Error(`unexpected test signal: ${String(signal)}`)
    this.signals.push(signal)
    if (signal === "SIGCONT") this.onContinue()
    if (signal === "SIGKILL") queueMicrotask(() => this.emitExit(signal))
    return true
  }

  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this {
    if (event === "exit") this.exitListeners.push(listener)
    return this
  }

  private emitExit(signal: NodeJS.Signals): void {
    for (const listener of this.exitListeners.splice(0)) listener(null, signal)
  }
}

function spawnWorker(root: string, planPath: string, alias: string): ChildProcess {
  return fork(
    new URL("./local-aa-pair-worker.ts", import.meta.url),
    [root, dockerExecutable, planPath, alias],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  )
}

async function waitForWorker(worker: ChildProcess, type: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`worker did not report ${type}`)), 10_000)
    worker.on("message", (message: unknown) => {
      if (isMessage(message, type)) {
        clearTimeout(timeout)
        resolve()
      }
    })
    worker.once("exit", (code, signal) => {
      clearTimeout(timeout)
      reject(new Error(`worker exited before ${type}: code=${String(code)} signal=${signal}`))
    })
  })
}

// The kill must land after an observation commits and before the controller reserves its next
// Docker attempt (`.goppi/docker-attempts/<attempt id>/`, observed as
// `observations/<attempt id>.json`). Killing mid-publication leaves an orphan
// `.<name>.<pid>.<uuid>.tmp` that recovery fails closed on; killing after the next reservation
// leaves an attempt that recovery never reruns, so complete_pairs drops to 0. Freezing the
// worker before re-reading the state removes the gap between the check and the kill, and any
// error SIGKILLs it so it is never left stopped and removes containers it left for unobserved
// attempts.
async function killAfterCommittedObservation(
  worker: StoppableWorker,
  projectRoot: string,
  observationsPath: string,
  minimum: number,
): Promise<void> {
  const deadline = Date.now() + 30_000
  const attemptsPath = join(projectRoot, ".goppi/docker-attempts")
  const listing = async () =>
    JSON.stringify({
      observations: await listTree(observationsPath),
      attempts: await listTree(attemptsPath),
    })
  try {
    while (Date.now() < deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null)
        throw new Error(`worker exited before the kill point: ${await listing()}`)
      if (quiescent(await listNames(observationsPath), minimum)) {
        if (!worker.kill("SIGSTOP")) throw new Error("could not freeze the worker")
        const observations = await listNames(observationsPath)
        const temporaries = (await listTree(join(projectRoot, ".goppi"))).filter(isTemporary)
        if (!quiescent(observations, minimum) || temporaries.length > 0) {
          worker.kill("SIGCONT")
          continue
        }
        const committed = new Set(observations)
        const reserved = (await listNames(attemptsPath)).filter(
          (attempt) => !committed.has(`${attempt}.json`),
        )
        if (reserved.length > 0)
          throw new Error(
            `kill point missed: controller already reserved the next attempt: ${await listing()}`,
          )
        worker.kill("SIGKILL")
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`timed out waiting for a committed process observation: ${await listing()}`)
  } catch (cause) {
    worker.kill("SIGKILL")
    await waitForExit(worker)
    await removeUnobservedAttemptContainers(attemptsPath, observationsPath).catch(() => undefined)
    throw cause
  }
}

// An orphaned `docker create` or `start` child can still land after the worker dies, so sweep
// again a second later.
async function removeUnobservedAttemptContainers(
  attemptsPath: string,
  observationsPath: string,
): Promise<void> {
  for (const delay of [0, 1_000]) {
    await new Promise((resolve) => setTimeout(resolve, delay))
    const committed = new Set(await listNames(observationsPath))
    for (const attempt of await listNames(attemptsPath)) {
      if (committed.has(`${attempt}.json`)) continue
      const ids = await docker([
        "ps",
        "-aq",
        "--filter",
        "label=dev.goppi.managed=true",
        "--filter",
        `label=dev.goppi.attempt=${attempt}`,
      ]).catch(() => "")
      for (const id of ids.split("\n").filter(Boolean))
        await docker(["rm", "-f", id]).catch(() => undefined)
    }
  }
}

function quiescent(observations: readonly string[], minimum: number): boolean {
  return (
    observations.filter((name) => !name.startsWith(".")).length >= minimum &&
    !observations.some(isTemporary)
  )
}

function isTemporary(path: string): boolean {
  const name = basename(path)
  return name.startsWith(".") && name.endsWith(".tmp")
}

async function listNames(path: string): Promise<string[]> {
  return (await listEntries(path)).map((entry) => entry.name)
}

async function listEntries(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return []
    throw cause
  }
}

// Directories are listed with a trailing `/`, so an empty attempt directory still shows.
async function listTree(root: string): Promise<string[]> {
  const paths: string[] = []
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await listEntries(directory)) {
      const path = join(directory, entry.name)
      if (!entry.isDirectory()) paths.push(path.slice(root.length + 1))
      else {
        paths.push(`${path.slice(root.length + 1)}/`)
        await visit(path)
      }
    }
  }
  await visit(root)
  return paths.sort()
}

type StoppableWorker = {
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  kill(signal: NodeJS.Signals): boolean
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
}

async function waitForExit(worker: StoppableWorker): Promise<void> {
  if (worker.exitCode !== null || worker.signalCode !== null) return
  await new Promise<void>((resolve) => worker.once("exit", () => resolve()))
}

async function docker(argv: readonly string[]): Promise<string> {
  const result = await execFileAsync(dockerExecutable, [...argv], {
    encoding: "utf8",
    timeout: 15_000,
  })
  return result.stdout.trim()
}

function isMessage(value: unknown, type: string): boolean {
  return typeof value === "object" && value !== null && "type" in value && value.type === type
}

async function readObservationDirectory(path: string): Promise<LocalAaProcessObservationV1[]> {
  const names = await readdir(path)
  return Promise.all(
    names
      .sort()
      .map(async (name) =>
        LocalAaProcessObservationV1Schema.parse(
          JSON.parse(await readFile(join(path, name), "utf8")),
        ),
      ),
  )
}

async function snapshotTree(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await visit(path)
      else result.set(path.slice(root.length + 1), await readFile(path, "utf8"))
    }
  }
  await visit(root)
  return result
}

async function invokeScript(root: string, args: readonly string[]) {
  const child = fork(aaScript, [...args], {
    cwd: root,
    execArgv: ["--import", tsxLoader],
    env: { ...process.env, GOPPI_DOCKER_EXECUTABLE: "/must-not-run-native-marker" },
    silent: true,
  })
  let stdout = ""
  let stderr = ""
  child.stdout?.on("data", (value: Buffer) => {
    stdout += value.toString()
  })
  child.stderr?.on("data", (value: Buffer) => {
    stderr += value.toString()
  })
  const timer = setTimeout(() => child.kill("SIGKILL"), 110_000)
  try {
    const [code] = (await once(child, "close")) as [number | null, NodeJS.Signals | null]
    return { code, stdout, stderr }
  } finally {
    clearTimeout(timer)
  }
}
