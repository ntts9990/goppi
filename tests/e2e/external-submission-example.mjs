import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { text } from "node:stream/consumers"
import { fileURLToPath } from "node:url"

const examples = fileURLToPath(new URL("../../examples/external-submission/", import.meta.url))
const fakeCli = new URL("../fixtures/external-submission/fake-cli.mjs", import.meta.url).href

/** The synthetic key that the examples get. No output and no file may have it. */
export const SYNTHETIC_KEY = "synthetic-key-0123456789"

/**
 * Makes the synthetic project of the examples in `root` and puts the commands of the examples first
 * on PATH: the fake `codex` and `claude`, `goppi` as the given command, and `git`. No real coding
 * CLI can start.
 */
export async function prepareExternalSubmissionExample(root, goppi) {
  const bin = join(root, "bin")
  const control = join(root, "control")
  const home = join(root, "home")
  for (const directory of [bin, control, home]) mkdirSync(directory)
  const behave = (behaviour) =>
    writeFileSync(join(control, "behaviour.json"), JSON.stringify(behaviour))
  behave({})

  const executable = (name, content) => writeFileSync(join(bin, name), content, { mode: 0o755 })
  symlinkSync(process.execPath, join(bin, "node"))
  // A shell script would change PWD and OLDPWD before the fake can record them.
  for (const cli of ["codex", "claude"])
    executable(
      cli,
      `#!/usr/bin/env node\nimport(${JSON.stringify(fakeCli)}).then(({ runFakeCli }) => runFakeCli("${cli}", ${JSON.stringify(control)}))\n`,
    )
  const git = (process.env.PATH ?? "")
    .split(delimiter)
    .map((directory) => join(directory, "git"))
    .find((path) => existsSync(path))
  const quote = (word) => `'${word.replaceAll("'", "'\\''")}'`
  const toolLog = join(control, "tool-environments.txt")
  for (const [name, command] of Object.entries({ git: [git], goppi }))
    executable(
      name,
      `#!/bin/sh\nenv >> ${quote(toolLog)}\nexec ${command.map(quote).join(" ")} "$@"\n`,
    )

  const trial = join(root, "trial")
  const project = join(trial, "project")
  const system = {
    // A package runner puts the second entry on PATH.
    PATH: [bin, join(project, "node_modules/.bin"), process.env.PATH ?? ""].join(delimiter),
    HOME: home,
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  }
  const env = {
    ...system,
    // What a shell in the project directory has.
    PWD: project,
    OLDPWD: project,
    ANTHROPIC_API_KEY: SYNTHETIC_KEY,
    CODEX_API_KEY: SYNTHETIC_KEY,
    GITHUB_TOKEN: "synthetic-other-secret",
    OPENAI_API_KEY: "synthetic-other-secret",
  }
  const start = async (command, args, { variables = env, cwd = project, ...options } = {}) => {
    const { started, detached = false } = options
    const stdio = ["ignore", "pipe", "pipe"]
    const child = spawn(command, args, { cwd, env: variables, detached, stdio })
    const closed = new Promise((done, failed) => child.once("error", failed).once("close", done))
    const output = Promise.all([text(child.stdout), text(child.stderr), closed])
    await started?.(child)
    const [stdout, stderr, status] = await output
    return { status, stdout, stderr }
  }
  const maker = join(examples, "make-synthetic-project.mjs")
  const made = await start(process.execPath, [maker, trial], { variables: system, cwd: root })
  if (made.status !== 0) throw new Error(made.stderr)
  const readRuns = () =>
    existsSync(join(control, "runs.jsonl"))
      ? readFileSync(join(control, "runs.jsonl"), "utf8").trimEnd().split("\n")
      : []
  return {
    control,
    home,
    project,
    harness: join(trial, "harness"),
    behave,
    goppi: (...args) => start(join(bin, "goppi"), args),
    runExample: (script, args, { extra = {}, nodeOptions = [], ...options } = {}) =>
      start(
        process.execPath,
        [
          ...[...nodeOptions, join(examples, script)],
          ...["--plan", "plan.json", "--repo", "../harness", ...args],
        ],
        { ...options, variables: { ...env, ...extra } },
      ),
    cliRuns: () => readRuns().map((line) => JSON.parse(line)),
    /** What `git` and `goppi` got from the example and from the test. */
    toolEnvironments: () => readFileSync(toolLog, "utf8"),
  }
}
