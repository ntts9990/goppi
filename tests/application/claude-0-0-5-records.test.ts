import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"

// Written by the published 0.0.5 package; see tests/fixtures/claude-login-0.0.5/README.md.
const RECORDS = new URL("../fixtures/claude-login-0.0.5/records.json", import.meta.url)
const BASELINE = "claude-baseline"
const COMPARISON = "claude-paired"
const PLAN = "synthetic-local-better-proposal-v1-native-plan"
const parents: string[] = []

afterEach(async () => {
  for (const parent of parents.splice(0)) await rm(parent, { recursive: true, force: true })
})

it("reads and exports a complete baseline that 0.0.5 wrote for a claude.ai login", async () => {
  const project = await restored()
  const inspect = ["baseline", "inspect", "--run", BASELINE]
  expect(await project.goppi(inspect)).toMatchObject({
    exitCode: 0,
    result: {
      state: "complete",
      result: {
        runner_profile: "claude_code_2_1_341_native",
        support_scope: "native_claude",
        status: "complete",
        planned_cases: 1,
        observed_cases: 1,
        missing: 0,
      },
    },
  })
  const output = join(project.parent, "export")
  expect(
    await project.goppi(["run", "export-baseline", "--run", BASELINE, "--output", output]),
  ).toMatchObject({ exitCode: 0 })
  await project.expectUnchanged()

  await project.edit(`.goppi/baseline-discoveries/${BASELINE}/result.json`, '"observed_cases":1')
  expect((await project.goppi(inspect)).exitCode).toBe(3)
})

it("refuses a new baseline with the plan file that 0.0.5 used for a claude.ai login", async () => {
  const project = await restored()
  expect(
    await project.goppi([
      "baseline",
      "prepare",
      "--spec",
      `.goppi/authoring/${BASELINE}-plan.json`,
      "--run",
      "claude-new",
    ]),
  ).toMatchObject({ exitCode: 3, result: { failure_code: "CLAUDE_LOGIN_UNSUPPORTED" } })
  await expect(
    stat(join(project.root, ".goppi/baseline-discoveries/claude-new/preparation.json")),
  ).rejects.toMatchObject({ code: "ENOENT" })
  await project.expectUnchanged()
})

it("refuses a comparison that 0.0.5 wrote with removed measurement_policy.v1 using VERSION_NOT_READ", async () => {
  const project = await restored()
  const show = ["run", "show", "--run", COMPARISON]
  expect(await project.goppi(show)).toMatchObject({
    exitCode: 3,
    result: {
      failure_code: "VERSION_NOT_READ",
      remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
    },
  })
  expect(await project.goppi(["run", "state", "--run", COMPARISON])).toMatchObject({
    exitCode: 3,
    result: {
      failure_code: "VERSION_NOT_READ",
      remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
    },
  })
  expect(await project.goppi(["run", "diagnose", "--run", COMPARISON])).toMatchObject({
    exitCode: 3,
    result: {
      failure_code: "VERSION_NOT_READ",
      remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
    },
  })
  expect(await project.goppi(["run", "list"])).toMatchObject({
    exitCode: 0,
    result: {
      items: [
        {
          run_alias: COMPARISON,
          storage_state: "invalid",
          reason_codes: ["VERSION_NOT_READ"],
          remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
        },
      ],
    },
  })
  const report = ["report", "--run", COMPARISON]
  expect(await project.goppi(report)).toMatchObject({
    exitCode: 3,
    result: {
      failure_code: "VERSION_NOT_READ",
      remediation: "Read the run with goppi 0.0.6. For a new test, write a new plan.",
    },
  })
  const output = join(project.parent, "export")
  expect(
    await project.goppi(["run", "export-paired", "--run", COMPARISON, "--output", output]),
  ).toMatchObject({
    exitCode: 3,
    result: { failure_code: "VERSION_NOT_READ" },
  })
  expect(await project.goppi(["cycle", "--plan", PLAN, "--run", COMPARISON])).toMatchObject({
    exitCode: 3,
    result: { failure_code: "VERSION_NOT_READ" },
  })
  // A new run with the removed-policy plan is refused before it takes the alias.
  expect(await project.goppi(["cycle", "--plan", PLAN, "--run", "claude-new"])).toMatchObject({
    exitCode: 3,
    result: { failure_code: "VERSION_NOT_READ" },
  })
  await expect(
    stat(join(project.root, ".goppi/runs/by-alias/claude-new.json")),
  ).rejects.toMatchObject({ code: "ENOENT" })
  // The records still name the CLI version that 0.0.5 ran and stay untouched.
  expect([...project.files.values()].join()).toContain('"cli_version":"2.1.341"')
  await project.expectUnchanged()
})

/** Writes the stored project to a new directory, private as Goppi requires, and runs goppi there. */
async function restored() {
  const records: Record<string, string> = JSON.parse(await readFile(RECORDS, "utf8"))
  const files = new Map(Object.entries(records))
  const parent = await realpath(await mkdtemp(join(tmpdir(), "goppi-005-records-")))
  parents.push(parent)
  const root = join(parent, "project")
  for (const [path, text] of files) {
    await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 })
    await writeFile(join(root, path), text, { flag: "wx", mode: 0o600 })
  }
  const execute = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: createLocalCommandPort({}),
  })
  return {
    parent,
    root,
    files,
    async goppi(args: readonly string[]) {
      let stdout = ""
      const exitCode = await runCli(
        [...args, "--json"],
        {
          cwd: root,
          env: {},
          nodeVersion: process.version,
          platform: process.platform,
          stdout: (text) => {
            stdout += text
          },
          stderr: () => undefined,
        },
        execute,
      )
      const parsed = JSON.parse(stdout)
      return { exitCode, result: parsed.data ?? parsed }
    },
    async expectUnchanged() {
      for (const [path, text] of files)
        expect(await readFile(join(root, path), "utf8"), path).toBe(text)
    },
    /** Changes the last digit of a value, so that a read which checks the record must refuse it. */
    async edit(path: string, value: string) {
      const text = files.get(path) ?? ""
      expect(text).toContain(value)
      const changed = value.replace(/\d$/u, "9")
      await writeFile(join(root, path), text.replace(value, changed), { mode: 0o600 })
    },
  }
}
