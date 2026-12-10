/**
 * Optional `--run` mode: drive the companion-test Docker lane and let the export consume
 * the report it just produced, so the table cannot describe a run nobody made.
 *
 * The command is built separately from the spawn. That keeps the gating variables, the
 * reporter and the output path checkable without Docker, and lets a test drive the spawn
 * with a stub command.
 */

import { spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"

import { LANE_TEST_PATH, NegativeTableError } from "./catalog.js"

export type LaneCommand = Readonly<{
  executable: string
  argv: readonly string[]
  /** Applied after removing any inherited GOPPI_CASES_FIXTURE. */
  env: Readonly<Record<string, string>>
}>

/** An absent fixture selects the lane's own synthetic fixture; an explicit path stays explicit. */
export function createLaneCommand(options: {
  readonly repositoryRoot: string
  readonly reportPath: string
  readonly fixturePath: string | undefined
  readonly nodeExecutable: string
}): LaneCommand {
  if (options.fixturePath !== undefined && options.fixturePath.trim().length === 0) {
    throw new NegativeTableError("GOPPI_CASES_FIXTURE must be omitted or name a fixture path")
  }
  return {
    executable: options.nodeExecutable,
    argv: [
      join(options.repositoryRoot, "node_modules/vitest/vitest.mjs"),
      "run",
      LANE_TEST_PATH,
      "--maxWorkers=1",
      "--reporter=json",
      `--outputFile=${options.reportPath}`,
    ],
    env: {
      GOPPI_DOCKER_TESTS: "1",
      ...(options.fixturePath === undefined ? {} : { GOPPI_CASES_FIXTURE: options.fixturePath }),
    },
  }
}

/**
 * The command as a single line, gating variables first, for the provenance block. This is
 * what the table shows when it claims the run was made by this tool.
 */
export function describeLaneCommand(command: LaneCommand): string {
  const environment = Object.entries(command.env)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
        throw new NegativeTableError(`invalid lane environment name ${name}`)
      }
      return `${name}=${shellWord(value)}`
    })
  const clearAmbient =
    "GOPPI_CASES_FIXTURE" in command.env ? [] : ["env", "-u", "GOPPI_CASES_FIXTURE"]
  return [
    ...clearAmbient,
    ...environment,
    ...[command.executable, ...command.argv].map(shellWord),
  ].join(" ")
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}

/** Runs the command with its output attached, and throws unless it exits zero. */
export async function runLaneCommand(
  command: LaneCommand,
  options: { readonly cwd: string },
): Promise<void> {
  const child = spawn(command.executable, [...command.argv], {
    cwd: options.cwd,
    env: { ...environmentWithoutAmbientFixture(), ...command.env },
    stdio: ["ignore", "inherit", "inherit"],
  })
  const [code] = (await once(child, "close")) as [number | null, NodeJS.Signals | null]
  if (code !== 0) {
    throw new NegativeTableError(
      `the lane exited with code ${code ?? "null"}; no table is written for a run that did not pass`,
    )
  }
}

function environmentWithoutAmbientFixture(): NodeJS.ProcessEnv {
  const environment = { ...process.env }
  Reflect.deleteProperty(environment, "GOPPI_CASES_FIXTURE")
  return environment
}
