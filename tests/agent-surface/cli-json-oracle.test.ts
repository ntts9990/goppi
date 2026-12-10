import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { initializeProject } from "../../src/application/init.js"
import { readTaskWorldTaskResult } from "../../src/application/task-world/task-result.js"
import { runCli } from "../../src/cli/run.js"
import { runTaskCli } from "../../src/cli/task.js"
import { runWorldProbeCli } from "../../src/cli/world-probe.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { SYNTHETIC_TASK } from "../task-world/task-result-fixture.js"
import {
  L1_TASK_STATES,
  storeUnfinishedRun,
  storeWorldAttempt,
  taskResultWithPaths,
  UNFINISHED_RUN,
  WORLD_ATTEMPT,
} from "./l1-fixtures.js"

// The task hosts read a fixed application result, as in the task result surface test.
vi.mock("../../src/application/task-world/task-result.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/application/task-world/task-result.js")>()),
  readTaskWorldTaskResult: vi.fn(),
}))
const read = vi.mocked(readTaskWorldTaskResult)

let project = ""
let runs = ""
let world = ""

beforeAll(async () => {
  project = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-cli-json-oracle-"))
  runs = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-cli-json-oracle-runs-"))
  await mkdir(join(runs, "harness"))
  await initializeProject(runs, "harness")
  await storeUnfinishedRun(runs)
  world = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-cli-json-oracle-world-"))
  await storeWorldAttempt(world, 0)
})
afterAll(async () => {
  await Promise.all(
    [project, runs, world].map((root) => rm(root, { recursive: true, force: true })),
  )
})

/**
 * One command's exit code, standard output and standard error, with the temporary roots named. An
 * output longer than 2,000 characters is recorded as its SHA-256 and length, which still pins its
 * bytes.
 */
function transcript(
  argv: readonly string[],
  run: Readonly<{ code: number; stdout: string; stderr: string }>,
): string {
  const named = (text: string) =>
    text.replaceAll(project, "<project>").replaceAll(runs, "<runs>").replaceAll(world, "<world>")
  const recorded = (text: string) =>
    text.length <= 2_000
      ? JSON.stringify(named(text))
      : `sha256:${createHash("sha256").update(named(text)).digest("hex")} (${text.length} characters)`
  return `$ goppi ${named(argv.join(" "))}\nexit ${run.code}\nstdout ${recorded(run.stdout)}\nstderr ${recorded(run.stderr)}\n`
}

async function captured(
  command: (context: {
    cwd: string
    env: Readonly<Record<string, string | undefined>>
    platform: NodeJS.Platform
    nodeVersion: string
    stdout: (text: string) => void
    stderr: (text: string) => void
  }) => Promise<number>,
  cwd = "/",
) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await command({
    cwd,
    env: {},
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  })
  return { code, stdout: stdout.join(""), stderr: stderr.join("") }
}

/**
 * The CLI's default `--json` output of every command an MCP tool mirrors, recorded before AX-1
 * gave those commands `--json-envelope` (success criterion 3: `--json` keeps these bytes).
 */
describe("CLI default JSON stays the pre-envelope oracle (AX-1 success criterion 3)", () => {
  it("prints the recorded bytes for the task, run and world reads", async () => {
    const lines: string[] = []
    const task = ["--project", project, "--task", SYNTHETIC_TASK]
    for (const [label, state] of [
      ...L1_TASK_STATES,
      ["5,100 changed paths", taskResultWithPaths(5_100)] as const,
    ]) {
      read.mockResolvedValue(state)
      lines.push(`# task state: ${label}`)
      for (const action of ["result", "show", "check"]) {
        const argv = ["task", action, ...task]
        lines.push(
          transcript(argv, await captured((context) => runTaskCli(argv.slice(1), context))),
        )
      }
    }
    read.mockResolvedValue(null)
    lines.push("# task lookups")
    for (const argv of [
      ["task", "result", ...task],
      ["task", "result", "--project", project, "--task", "task-1"],
      ["task", "list", "--project", project],
    ])
      lines.push(transcript(argv, await captured((context) => runTaskCli(argv.slice(1), context))))
    read.mockRejectedValue(new TypeError("TASK_WORLD_TASK_DIGEST_INVALID"))
    for (const argv of [["task", "show", ...task]])
      lines.push(transcript(argv, await captured((context) => runTaskCli(argv.slice(1), context))))
    lines.push("# runs")
    for (const argv of [
      ["run", "list"],
      ["run", "show", "--run", UNFINISHED_RUN],
      ["run", "show", "--run", UNFINISHED_RUN, "--include-attempts"],
      ["run", "state", "--run", UNFINISHED_RUN],
      ["run", "show", "--run", "absent-run"],
      ["run", "state", "--run", "absent-run"],
    ])
      lines.push(transcript(argv, await captured((context) => runCli(argv, context), runs)))
    lines.push("# world")
    for (const [action, attempt] of [
      ["show-attempt", WORLD_ATTEMPT],
      ["show-attempt", "absent-attempt"],
      ["show-observation", WORLD_ATTEMPT],
      ["show-observation", "absent-attempt"],
    ] as const) {
      const argv = ["world", action, "--project", world, "--attempt", attempt]
      lines.push(
        transcript(
          argv,
          await captured((context) => runWorldProbeCli(action, argv.slice(2), context)),
        ),
      )
    }
    await expect(lines.join("\n")).toMatchFileSnapshot("./__oracle__/cli-json.txt")
  })
})
