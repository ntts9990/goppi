/**
 * The time limits of the example `goppi try` runs: a computer that stops for a while must not cost
 * the first result, a judge that never ends must still leave it incomplete, and a directory goppi
 * 0.0.3 to 0.0.5 made, with the shorter limits of those versions, is still the example.
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { nativeRequestLimits } from "../../src/application/live-execution/arm-requests.js"
import { initLocalExample } from "../../src/application/live-execution/example.js"
import { executeReadQuery } from "../../src/application/run-query.js"
import {
  createSyntheticExampleCommandService,
  driveSyntheticExample,
  invokeCli,
  SyntheticExampleError,
  syntheticExampleEnvironment,
} from "../../src/cli/synthetic-example.js"
import { runTry } from "../../src/cli/try.js"
import { TRY_MARKER } from "../../src/cli/try-directory.js"
import { TRY_APPROVAL, TRY_DEFAULTS } from "../../src/cli/try-options.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { runDockerCli } from "../../src/runtime/docker-cli.js"
import { runNativeProcess } from "../../src/runtime/native-kernel.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import {
  capture,
  context,
  directory,
  fakeDockerWithPreparedPreflight,
  recordingService,
} from "./try-fixtures.js"

const PAUSE_MS = 12_000
const EXAMPLE = ".goppi/examples/local/better"

afterEach(() => {
  vi.useRealTimers()
})

// biome-ignore lint/suspicious/noExplicitAny: generated JSON, read and edited field by field.
async function json(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf8"))
}

async function edit(path: string, change: (value: Awaited<ReturnType<typeof json>>) => void) {
  const value = await json(path)
  change(value)
  await writeFile(path, `${canonicalJson(value)}\n`)
}

/** The generated example's own judge, plans and case limit. */
async function generatedExample() {
  const root = await temporaryDirectory("goppi-try-limits-")
  const { paths } = await initLocalExample(root, { scenario: "better" })
  const caseMs: number = (await json(join(root, paths.evalset_authoring))).cases[0].budget
    .timeout_ms
  return {
    root,
    caseMs,
    native: await json(join(root, paths.native_plan_authoring)),
    docker: await json(join(root, paths.docker_plan_authoring)),
  }
}

/**
 * goppi stops for 12 seconds while a process it started is still running, and on waking its due
 * timers run before anything else. Only this process's timers are faked, so the pause costs no time.
 */
function pauseOnOutput(): () => void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  let paused = false
  return () => {
    if (paused) return
    paused = true
    vi.advanceTimersByTime(PAUSE_MS)
  }
}

describe("the time limits of the goppi try example", () => {
  it("keeps the answer of a judge that was running while the computer stopped for 12 seconds", async () => {
    const { root, caseMs, native } = await generatedExample()
    const expected = { case_id: "synthetic-arithmetic-001" }
    const pause = pauseOnOutput()

    const observed = await runNativeProcess({
      executable: native.verifier.executable.path,
      argv: native.verifier.argv,
      cwd: root,
      environment: {},
      stdin: JSON.stringify({
        expected,
        task: { assistant_output: "null" },
        material: { verifierBody: JSON.stringify({ expected_answer: 9 }) },
      }),
      limits: nativeRequestLimits(native.resources, caseMs),
      onStdoutChunk: pause,
    })

    expect(observed.process).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(
      JSON.parse(observed.process.kind === "completed" ? observed.process.stdout : ""),
    ).toEqual(expect.objectContaining({ ...expected, outcome: { kind: "binary", value: false } }))
  })

  it("keeps a Docker CLI call and a container that were running during the same pause", async () => {
    const { caseMs, docker } = await generatedExample()
    // The container's limit is a timer of goppi's too, armed when Docker reports the start.
    expect(Math.min(docker.resources.workload_timeout_ms, caseMs)).toBeGreaterThan(PAUSE_MS)
    const pause = pauseOnOutput()

    const result = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "process.stdout.write('ok')"],
      timeoutMs: docker.resources.docker_cli_timeout_ms,
      outputLimitBytes: 1024,
      onStdoutChunk: pause,
    })

    expect(result).toMatchObject({ kind: "completed", exitCode: 0 })
  })

  it("still reports the run incomplete when a judge never ends, and does not judge again", async () => {
    const root = await temporaryDirectory("goppi-try-hanging-judge-")
    const service = createSyntheticExampleCommandService({ backend: "native" })
    const environment = syntheticExampleEnvironment(process.env)
    const { alias } = TRY_DEFAULTS

    // One explore and one confirm case, a judge that never answers, and the earlier
    // limit, which the two real runners have to keep as well.
    const stopped = await driveSyntheticExample({
      scenario: "better",
      backend: "native",
      projectRoot: root,
      alias,
      approval: TRY_APPROVAL,
      service,
      environment,
      beforeDraft: async (paths) => {
        const kept = ["synthetic-arithmetic-001", "synthetic-arithmetic-002"]
        await edit(join(root, paths.evalset_authoring), (evalset) => {
          evalset.cases = evalset.cases.filter((item: { case_id: string }) =>
            kept.includes(item.case_id),
          )
        })
        await edit(join(root, paths.evalset_approval), (approval) => {
          approval.case_ids = kept
        })
        await edit(join(root, paths.native_plan_authoring), (plan) => {
          plan.verifier.argv = ["-e", "setInterval(() => {}, 1000)"]
          plan.resources.workload_timeout_ms = 10_000
          plan.measurement_policy.fixed_horizon.minimum_pairs = 1
          plan.measurement_policy.fixed_horizon.alpha = 0.49
        })
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    if (!(stopped instanceof SyntheticExampleError) || stopped.invocation === undefined)
      throw new Error("the cycle must end without a result", { cause: stopped })
    expect(stopped.invocation).toMatchObject({ exitCode: 3 })
    expect(stopped.invocation.argv[0]).toBe("cycle")
    const report = await invokeCli(root, ["report", "--run", alias, "--json"], service, environment)
    expect(report.payload).toMatchObject({
      data: {
        classification: "incomplete",
        observed_change: "incomplete",
        accounting: { paired: 0, missing: 2 },
      },
    })
    // The first stage has the explore case in two arms: each was judged once, to the limit.
    const shown = await executeReadQuery(root, {
      action: "get_run",
      run_alias: alias,
      include_attempts: true,
    })
    expect(shown.data).toMatchObject({
      attempt_diagnostics: {
        operations: {
          verifier: { recorded_receipt_count: 2, terminal_counts: { timeout: 2 } },
        },
      },
    })

    // The generated example cannot be changed, so goppi try gets the stored cycle result here.
    const data = stopped.invocation.payload["data"] as never
    const cycle = { status: "refused", code: "COMMAND_FAILED", exit_code: 3, data } as const
    const cwd = await directory()
    const [human, machine] = [capture(), capture()]
    const again = recordingService({ cycle })
    expect(await runTry(["--human", "--dir", "a b"], context(human, cwd), again)).toBe(3)
    expect(await runTry(["--json", "--dir", "a b"], context(machine, cwd), again)).toBe(3)
    const advice = (fresh: string) =>
      [
        "No finished stage of the example has a case with an outcome on both sides, so goppi try counts the example as not finished.",
        "The verifier gave no usable verdict for 2 answers: it stopped with an error, ran out of time, or gave a response without a verdict that Goppi can use.",
        `To run it again, use a new alias: ${fresh}. If the computer was busy, let the other work finish first. The same goppi try only shows the run stored as try-1 again.`,
        "To see the cause: cd 'a b' && goppi run show --run try-1 --include-attempts --human",
      ].join(" ")
    expect(human.stdout).toContain("goppi try: refused (RUN_MEASURED_NOTHING) at `goppi cycle ")
    expect(human.stdout).toContain(
      `\nRemediation: ${advice("goppi try --dir 'a b' --run try-2 --human")}\n`,
    )
    expect(JSON.parse(machine.stdout)).toMatchObject({
      status: "refused",
      exit_code: 3,
      failure_code: "RUN_MEASURED_NOTHING",
      remediation: advice("goppi try --dir 'a b' --run try-2"),
      failed_command: { exit_code: 3 },
    })
  }, 120_000)
})

/** What goppi 0.0.3, 0.0.4 and 0.0.5 generate: published bytes, so not this version's claim. */
const PUBLISHED_SHA256 = {
  "evalset-authoring.json": "d2dd98b5fd598e76a73de9d77a37bf229ccb938d3ba848a4436b8cfa7f239f0f",
  "docker-plan-authoring.json": "627a12dfcef11c1781a41334f0c8e11d651079014de391990156457390b61c28",
} as const

/** A directory `goppi try` of 0.0.5 claimed and generated the example in, before its first run. */
async function directoryOfEarlierVersion(cwd: string): Promise<string> {
  const project = join(cwd, "goppi-try")
  await mkdir(project, { mode: 0o700 })
  await writeFile(
    join(project, TRY_MARKER),
    canonicalJson({ schema: "goppi.try_directory.v1", scenario: "better" }),
    { mode: 0o600 },
  )
  const { paths } = await initLocalExample(project, { scenario: "better" })
  await edit(join(project, paths.evalset_authoring), (evalset) => {
    for (const item of evalset.cases) item.budget.timeout_ms = 10_000
  })
  await edit(join(project, paths.docker_plan_authoring), (plan) => {
    plan.resources.workload_timeout_ms = 10_000
    plan.resources.docker_cli_timeout_ms = 5_000
  })
  for (const path of [paths.native_plan_authoring, paths.aa_plan_authoring])
    await edit(join(project, path), (plan) => {
      plan.resources.workload_timeout_ms = 10_000
    })
  for (const [name, digest] of Object.entries(PUBLISHED_SHA256))
    expect(
      createHash("sha256")
        .update(await readFile(join(project, EXAMPLE, name)))
        .digest("hex"),
    ).toBe(digest)
  return project
}

describe("goppi try: a directory an earlier version made", { timeout: 30_000 }, () => {
  it("runs the example of goppi 0.0.3 to 0.0.5 as it is on disk", async () => {
    const cwd = await directory()
    const project = await directoryOfEarlierVersion(cwd)
    const run = recordingService()
    const output = capture()

    const exitCode = await runTry(
      ["--json"],
      context(output, cwd),
      fakeDockerWithPreparedPreflight(cwd, run),
    )

    expect(exitCode, output.stdout).toBe(0)
    // The digest 0.0.5 itself prints for its example.
    expect(JSON.parse(output.stdout).approved_evalset.draft_digest).toBe(
      "sha256:3b158e5b05d7f6bac39358ec0d19a88b3428b31cad3b82245b5d526c40888efc",
    )
    expect((await json(join(project, EXAMPLE, "native-plan-authoring.json"))).resources).toEqual({
      workload_timeout_ms: 10_000,
      termination_grace_ms: 1_000,
      stdout_bytes: 65_536,
      stderr_bytes: 65_536,
    })
  })

  it.each([
    ["evalset-authoring.json", "a limit no version wrote", ["cases", "0", "budget", "timeout_ms"]],
    [
      "native-plan-authoring.json",
      "a limit no version wrote",
      ["resources", "workload_timeout_ms"],
    ],
    [
      "docker-plan-authoring.json",
      "a limit no version wrote",
      ["resources", "docker_cli_timeout_ms"],
    ],
    ["native-plan-authoring.json", "another edit", ["repeats"]],
  ])("refuses its %s after a person edited it: %s", async (name, _what, path) => {
    const cwd = await directory()
    const project = await directoryOfEarlierVersion(cwd)
    await edit(join(project, EXAMPLE, name), (value) => {
      const parent = path.slice(0, -1).reduce((item, key) => item[key], value)
      parent[path.at(-1) as string] += 1
    })
    const run = recordingService()
    const output = capture()

    expect(
      await runTry(["--json"], context(output, cwd), fakeDockerWithPreparedPreflight(cwd, run)),
    ).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "EXAMPLE_TEMPLATE_CHANGED" })
    expect(run.requests.map((request) => request.command)).not.toContain("cycle")
  })
})
