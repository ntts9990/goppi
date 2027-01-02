import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect, it } from "vitest"

import { ExternalPairedSubmissionV2Schema } from "../../src/contracts/external-paired-submission.js"
import {
  prepareExternalSubmissionExample,
  SYNTHETIC_KEY,
} from "../e2e/external-submission-example.mjs"

const roots: string[] = []
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))
async function prepare(goppi: readonly string[] = acceptingGoppi) {
  const root = await mkdtemp(join(tmpdir(), "goppi-cli-example-"))
  roots.push(root)
  return prepareExternalSubmissionExample(root, goppi)
}
type Example = Awaited<ReturnType<typeof prepare>>

const sourceGoppi = [
  process.execPath,
  "--import",
  resolve("node_modules/tsx/dist/loader.mjs"),
  resolve("src/cli.ts"),
]
/** For the parts that Goppi takes no part in: a `goppi` that accepts every call. */
const acceptingGoppi = ["true"]

const codexLimits = ["--max-runs", "8", "--max-tokens", "80000"]
/** Enough runs for the tests that do not look at the complete plan. */
const oneRun = ["--runs-now", "1"]
const twoRuns = ["--runs-now", "2"]
const claudeLimits = ["--max-runs", "8", "--max-cost-usd", "2"]
const both = [
  ["codex.mjs", codexLimits, "CODEX_API_KEY", "CODEX_HOME"],
  ["claude-code.mjs", claudeLimits, "ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR"],
] as const

const filed = (project: string, file: string) => join(project, "submissions/external-example", file)
const readLedger = ({ project }: Example) =>
  JSON.parse(readFileSync(filed(project, "ledger.json"), "utf8"))
/** Everything that the example left in the project, and the names of the files. */
const readProject = ({ project }: Example) =>
  readdirSync(project, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => `${path}\n${readFileSync(path, "utf8")}`)
    .join("\n")
async function waitForFile(path: string) {
  while (!existsSync(path)) await sleep(20)
}
function isAlive(pid: number) {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
const readStubborn = ({ control }: Example): number[] =>
  JSON.parse(readFileSync(join(control, "stubborn.json"), "utf8"))

describe.concurrent("external submission examples with fake CLIs", { timeout: 240_000 }, () => {
  it.each([
    ["codex.mjs", "codex-cli", codexLimits, { declared: 0, no_cost: 8 }, {}],
    [
      ...["claude-code.mjs", "claude-code", claudeLimits, { declared: 8, no_cost: 0 }],
      { model: "claude-fake-1" },
    ],
  ] as const)(
    "%s completes seal, submission, grading and the paired comparison",
    { timeout: 600_000 },
    async (script, toolName, limits, costs, model) => {
      const example = await prepare(sourceGoppi)
      const run = await example.runExample(script, limits)
      expect(run.stderr).toBe("")
      expect(run.status).toBe(0)
      expect(run.stdout).toContain("Submitted 8 of 8 slots.")

      const graded = await example.goppi(
        "assessment",
        "paired-grade",
        "--assessment",
        "external-example",
        "--json",
      )
      expect(graded.status).toBe(0)
      const report = JSON.parse(graded.stdout).data
      expect(report.counts).toEqual({ observed: 8, missing: 0, format_error: 0, grader_failure: 0 })
      expect(report.cost_declarations).toEqual(costs)
      for (const row of report.rows) {
        expect(row.value).toBe(row.arm === "candidate" ? 1 : 0)
        expect(row.tool).toEqual({
          provenance: "operator_declared_unverified",
          name: toolName,
          version: "999.0.0-fake",
          ...model,
        })
        expect(row.execution).toMatchObject({ agent_count: 1 })
      }

      const fixture = JSON.parse(
        await readFile(resolve("fixtures/statistics-contract/common-12-v1.json"), "utf8"),
      )
      const policy = join(example.project, "policy.json")
      await writeFile(
        policy,
        JSON.stringify({
          ...fixture.policy,
          bootstrap_indices: Array.from({ length: 64 }, (_, index) =>
            index % 2 ? [0, 1] : [1, 0],
          ),
          max_work: 1000,
        }),
        { mode: 0o600 },
      )
      const input = ["--input", report.common_input_path, "--policy", policy]
      const compared = await example.goppi("run", "statistics-paired", ...input, "--json")
      expect(compared.status).toBe(0)
      expect(JSON.parse(compared.stdout).data.result).toMatchObject({
        state: "measured",
        effect: 1,
        counts: { complete_cases: 2, additional_repeat_slots_excluded: 4 },
      })

      const late = await example.runExample(script, limits)
      expect(late.status).toBe(2)
      expect(late.stderr).toContain("Goppi started to grade this plan")
      expect(example.cliRuns()).toHaveLength(8)
    },
  )

  describe("what the CLI gets", () => {
    it.each(both)(
      "%s gives a run only the variables that it needs, and no path to the project",
      async (script, limits, keyVariable, stateVariable) => {
        const example = await prepare()
        const run = await example.runExample(script, limits)
        expect(run).toMatchObject({ status: 0, stderr: "" })
        const runs = example.cliRuns()
        expect(runs).toHaveLength(8)
        for (const { args, cwd, env, files, prompt } of runs) {
          expect(files).toEqual(["AGENTS.md", "CLAUDE.md", "orders.txt"])
          expect(prompt).toMatch(/^(?:How many lines|What is the largest number)[^\n]*\?$/u)
          // macOS adds this variable to each process.
          const { __CF_USER_TEXT_ENCODING: _, ...given } = env
          expect(Object.keys(given).sort()).toEqual(
            [
              ...["HOME", "PATH", "PWD", "TMPDIR", keyVariable, stateVariable],
              ...(script === "claude-code.mjs"
                ? ["CLAUDE_CODE_SUBPROCESS_ENV_SCRUB", "DISABLE_AUTOUPDATER"]
                : []),
            ].sort(),
          )
          const { HOME, PWD, TMPDIR } = env
          expect(PWD).toBe(cwd)
          expect(env[keyVariable]).toBe(SYNTHETIC_KEY)
          for (const directory of [HOME, TMPDIR, env[stateVariable]])
            expect(directory).toContain(dirname(cwd))
          const all = [...args, ...Object.values(env)].join("\n")
          for (const path of [dirname(example.project), example.project, example.harness])
            expect(all).not.toContain(path)
          expect(all).not.toMatch(/baseline|candidate|external-example|submissions|orders/u)
          expect(existsSync(dirname(cwd))).toBe(false)
        }
        // No run can find the files of another run.
        expect(new Set(runs.map(({ cwd }) => cwd)).size).toBe(8)
        expect(example.toolEnvironments()).not.toMatch(/synthetic-|API_KEY|TOKEN/u)
      },
    )

    it("starts nothing if an argument would show the project", async () => {
      const example = await prepare()
      const options = [...codexLimits, "--model", `${example.project}/model`]
      const refused = await example.runExample("codex.mjs", options)
      expect(refused).toMatchObject({ status: 2, stdout: "" })
      expect(refused.stderr).toContain("An argument would show the CLI the Goppi project")
      expect(example.cliRuns()).toEqual([])
      expect(readLedger(example).runs).toEqual([])
    })

    it("starts nothing if a necessary variable would show the project", async () => {
      const example = await prepare()
      const temporary = join(example.project, "tmp")
      await mkdir(temporary)
      const refused = await example.runExample("codex.mjs", codexLimits, {
        extra: { TMPDIR: temporary },
      })
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain("would show the CLI the Goppi project")
      expect(example.cliRuns()).toEqual([])
    })

    it.each([
      ["final_answer", '"read"'],
      ["patch", '"write"'],
    ])("codex.mjs gives a %s run the access %s to its workspace", async (artifact, access) => {
      const example = await prepare()
      await example.runExample("codex.mjs", [...codexLimits, ...oneRun, "--artifact", artifact])
      expect(example.cliRuns()).toHaveLength(1)
      expect(example.cliRuns()[0]?.args.join(" ")).toContain(`":workspace_roots"={"."=${access}}`)
    })
  })

  describe("the sandbox of Codex before the first run", () => {
    type Check = Readonly<{ args: string[]; env: Readonly<{ HOME: string }> }>
    const readChecks = ({ control }: Example): Check[] =>
      existsSync(join(control, "sandbox.jsonl"))
        ? readFileSync(join(control, "sandbox.jsonl"), "utf8")
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line))
        : []
    const readProfile = ({ args }: Readonly<{ args: string[] }>) =>
      args.find((argument) => argument.startsWith("permissions.external-run="))
    const isLinux = process.platform === "linux"

    it.each(["final_answer", "patch"])("has the permissions of a %s run", async (artifact) => {
      const example = await prepare()
      const options = [...codexLimits, ...oneRun, "--artifact", artifact]
      const run = await example.runExample("codex.mjs", options)
      expect(run.stdout).toContain("Submitted 1 of 8 slots.")
      const profile = readProfile(example.cliRuns()[0] ?? { args: [] })
      expect(profile).toMatch(/":workspace_roots"=\{"\."="(?:read|write)"\}\}\}$/u)
      const checks = readChecks(example)
      expect([...new Set(checks.map(readProfile))]).toEqual(isLinux ? [profile] : [])
      expect(checks.every(({ args }) => args.includes("--include-managed-config"))).toBe(true)
      expect(JSON.stringify(checks)).not.toContain(SYNTHETIC_KEY)
      for (const { env } of checks) expect(env.HOME).not.toBe(example.home)
    })

    it("is not used for Claude Code", async () => {
      const example = await prepare()
      await example.runExample("claude-code.mjs", [...claudeLimits, ...oneRun])
      expect(readChecks(example)).toEqual([])
    })

    describe.runIf(isLinux)("on Linux", () => {
      /** A small program at `path` that can start commands, as the program of Codex does. */
      async function makeProgram(path: string) {
        await mkdir(dirname(path), { recursive: true })
        await copyFile("/bin/sh", path)
        await chmod(path, 0o755)
        return path
      }
      const placeOf = ({ control }: Example, name: string) =>
        join(realpathSync(dirname(control)), name)

      it.each([
        ["its path", false],
        ["a link to it", true],
      ])("permits only the program of Codex when the sandbox names %s", async (_name, linked) => {
        const example = await prepare()
        const shell = await makeProgram(placeOf(example, "program of codex"))
        const link = placeOf(example, "link")
        await symlink(shell, link)
        example.behave({ sandbox: { program: linked ? link : shell, shell } })
        const run = await example.runExample("codex.mjs", [...codexLimits, ...twoRuns])
        expect(run.stderr).toMatch(/^6 runs were not started/u)
        expect(run.stdout).toContain("Submitted 2 of 8 slots.")
        const profiles = new Set(readChecks(example).map(readProfile))
        const [first = "", second, ...others] = profiles
        expect(first).not.toContain(shell)
        expect(second).toBe(first.replace(/\}\}$/u, `,"${shell}"="read"}}`))
        expect(others).toEqual([])
        expect(example.cliRuns().map(readProfile)).toEqual([second, second])
      })

      it.each([
        ["is absent", () => undefined, false],
        ["is /tmp", () => "/tmp", false],
        ["is a directory in /tmp", (inTmp: string) => inTmp, false],
        [
          "is a link to a directory in /tmp",
          async (inTmp: string, example: Example) => {
            const link = placeOf(example, "tmp-link")
            await symlink(inTmp, link)
            return link
          },
          false,
        ],
        [
          "is not in /tmp",
          async () => {
            const directory = await mkdtemp("/var/tmp/goppi-cli-example-")
            roots.push(directory)
            return directory
          },
          true,
        ],
      ] as const)("starts, and closes the temporary directory, if TMPDIR %s", async (...test) => {
        const [, makeTemporary, listed] = test
        const example = await prepare()
        const inTmp = await mkdtemp("/tmp/goppi-cli-example-")
        roots.push(inTmp)
        const run = await example.runExample("codex.mjs", [...codexLimits, ...oneRun], {
          extra: { TMPDIR: await makeTemporary(inTmp, example) },
        })
        expect(run.stdout).toContain("Submitted 1 of 8 slots.")
        const profile = readProfile(example.cliRuns()[0] ?? { args: [] })
        const denied = `${listed ? '":slash_tmp"="deny",' : ""}":tmpdir"="deny",":workspace_roots"`
        expect(profile).toContain(`":minimal"="read",${denied}`)
        // The second check makes sure that the other files are closed.
        expect(readChecks(example).map(readProfile)).toEqual([profile, profile])
        expect(readdirSync(inTmp)).toEqual([])
      })

      it("does not take a directory whose name starts with /tmp for one in /tmp", async () => {
        const example = await prepare()
        const directory = await mkdtemp("/var/tmp/goppi-cli-example-")
        roots.push(directory)
        // For this run, /tmp is a link to the same path without its last letter.
        const url = pathToFileURL(resolve("tests/fixtures/external-submission/other-tmp.mjs"))
        url.searchParams.set("tmp", directory.slice(0, -1))
        const run = await example.runExample("codex.mjs", [...codexLimits, ...oneRun], {
          extra: { TMPDIR: directory },
          nodeOptions: ["--import", url.href],
        })
        expect(run.stdout).toContain("Submitted 1 of 8 slots.")
        expect(readProfile(example.cliRuns()[0] ?? { args: [] })).toContain('":slash_tmp"="deny"')
      })

      it.each([
        ["a system directory", false, "/tmp"],
        ["another directory", true, "/tmp"],
        ["a system directory", false, "/var/tmp"],
        ["another directory", true, "/var/tmp"],
      ])("starts nothing if Codex in %s (%s) can read another file in %s", async (...test) => {
        const [, named, temporary] = test
        const example = await prepare()
        const shell = await makeProgram(placeOf(example, "codex"))
        example.behave({ sandbox: { shell, open: true, ...(named ? { program: shell } : {}) } })
        const refused = await example.runExample("codex.mjs", codexLimits, {
          extra: { TMPDIR: temporary },
        })
        expect(refused).toMatchObject({ status: 2, stdout: "" })
        expect(refused.stderr).toContain(
          `files outside the workspace are closed to the commands of Codex. It used a test file in ${realpathSync(temporary)}. Nothing was started.`,
        )
        expect(refused.stderr).toContain("Ask the administrator to permit this profile.")
        // The advice does not name a place that TMPDIR is not in.
        const place = temporary === "/tmp" ? "/tmp" : "a system directory"
        expect(refused.stderr).toContain(
          `Set TMPDIR to a new empty directory that is not in ${place}.`,
        )
        expect(example.cliRuns()).toEqual([])
      })

      it("starts nothing if the check of the other files fails", async () => {
        const example = await prepare()
        const shell = await makeProgram(placeOf(example, "codex"))
        example.behave({ sandbox: { shell, failAfter: 2 } })
        const refused = await example.runExample("codex.mjs", codexLimits, {
          extra: { TMPDIR: "/tmp" },
        })
        expect(refused).toMatchObject({ status: 2, stdout: "" })
        expect(refused.stderr).toContain("cannot make sure that files outside the workspace")
        expect(example.cliRuns()).toEqual([])
      })

      const inHidden = "in the Goppi project or in the harness repository"
      const noProgram = "but it is not a program"
      const refusedPaths: [string, (example: Example) => Promise<string>, string, number][] = [
        [
          "a directory",
          async (example) => dirname(await makeProgram(placeOf(example, "codex/bin/codex"))),
          ...([noProgram, 1] as const),
        ],
        [
          "the saved sign-in of Codex",
          async (example) => {
            const file = join(realpathSync(example.home), "auth.json")
            await writeFile(file, '{"token":"synthetic-token"}', { mode: 0o600 })
            return file
          },
          ...([noProgram, 1] as const),
        ],
        [
          "another program",
          (example) => makeProgram(placeOf(example, "codex-other/bin/codex")),
          ...(["but the file is not the program of Codex", 2] as const),
        ],
        [
          "a program in the project",
          ({ project }) => makeProgram(join(realpathSync(project), "node_modules/codex")),
          ...([inHidden, 1] as const),
        ],
        [
          "a link to a program in the project",
          async (example) => {
            const link = placeOf(example, "codex-link")
            await symlink(await makeProgram(join(example.project, "node_modules/codex")), link)
            return link
          },
          ...([inHidden, 1] as const),
        ],
        [
          "a program behind a link to the harness repository",
          async (example) => {
            const link = placeOf(example, "linked-directory")
            await symlink(example.harness, link)
            await makeProgram(join(example.harness, "codex"))
            return join(link, "codex")
          },
          ...([inHidden, 1] as const),
        ],
      ]
      it.each(refusedPaths)(
        "starts nothing if the sandbox names %s",
        async (_name, makePath, reason, checks) => {
          const example = await prepare()
          const program = await makePath(example)
          example.behave({ sandbox: { program } })
          const refused = await example.runExample("codex.mjs", codexLimits)
          expect(refused).toMatchObject({ status: 2, stdout: "" })
          expect(refused.stderr).toContain(reason)
          expect(refused.stderr).toContain(program)
          expect(refused.stderr).toContain("Nothing was started.")
          expect(refused.stderr).not.toContain("synthetic-token")
          expect(readChecks(example)).toHaveLength(checks)
          expect(example.cliRuns()).toEqual([])
          expect(existsSync(filed(example.project, ""))).toBe(false)
        },
      )

      it("starts nothing if the sandbox cannot show which program it started", async () => {
        const example = await prepare()
        const shell = await makeProgram(placeOf(example, "codex"))
        example.behave({ sandbox: { program: shell, shell, noProc: true } })
        const refused = await example.runExample("codex.mjs", codexLimits)
        expect(refused).toMatchObject({ status: 2, stdout: "" })
        expect(refused.stderr).toContain(
          "It could not read /proc/<parent>/exe in the Codex sandbox",
        )
        // The error of readlink itself.
        expect(refused.stderr).toMatch(/^.*\/absent\/\d+\/exe.*$/mu)
        expect(refused.stderr).not.toContain("\n\n")
        expect(refused.stderr).toContain("Nothing was started.")
        expect(example.cliRuns()).toEqual([])
      })

      it.each([
        ["first", 1],
        ["second", 2],
      ])(
        "starts nothing if the %s check fails after the correct text",
        async (_name, failAfter) => {
          const example = await prepare()
          const shell = await makeProgram(placeOf(example, "codex"))
          const program = failAfter === 2 ? { program: shell } : {}
          example.behave({ sandbox: { ...program, shell, failAfter } })
          const refused = await example.runExample("codex.mjs", codexLimits)
          expect(refused).toMatchObject({ status: 2, stdout: "" })
          expect(refused.stderr).toContain("Codex cannot run a command in its sandbox")
          expect(refused.stderr).toContain("\nexit 1\n")
          expect(readChecks(example)).toHaveLength(failAfter)
          expect(example.cliRuns()).toEqual([])
        },
      )

      const shortCheck = (log: string) => {
        const url = pathToFileURL(resolve("tests/fixtures/external-submission/short-check.mjs"))
        url.searchParams.set("log", log)
        return ["--import", url.href]
      }

      it.each([
        ["first", 1],
        ["second", 2],
      ])("ends a sandbox that does not answer the %s check", async (_name, hang) => {
        const example = await prepare()
        const shell = await makeProgram(placeOf(example, "codex"))
        const log = placeOf(example, "waits")
        example.behave({ sandbox: { program: shell, shell, hang, slow: 1_000 } })
        const start = Date.now()
        const refused = await example.runExample("codex.mjs", codexLimits, {
          nodeOptions: shortCheck(log),
        })
        // 2 seconds for the limit, 5 for the request to stop, and the time of a busy computer.
        expect(Date.now() - start).toBeLessThan(40_000)
        expect(refused).toMatchObject({ status: 2, stdout: "" })
        expect(refused.stderr).toContain(
          "The example stopped the check of the Codex sandbox, because it reached the time limit. The check has a limit of 60 seconds. Nothing was started.",
        )
        expect(refused.stderr).not.toContain("ETIMEDOUT")
        expect(readStubborn(example).map(isAlive)).toEqual([false, false])
        expect(example.cliRuns()).toEqual([])
        expect(existsSync(filed(example.project, ""))).toBe(false)
        // The two checks together have the limit.
        const waits = readFileSync(log, "utf8").trimEnd().split("\n").map(Number)
        expect(waits).toHaveLength(hang)
        expect(waits[0]).toBeGreaterThan(59_000)
        if (hang === 2) expect(waits[1]).toBeLessThanOrEqual(59_000)
      })

      it("ends a child that the sandbox left behind with the output open", async () => {
        const example = await prepare()
        example.behave({ sandbox: { leaveChild: true } })
        const run = await example.runExample("codex.mjs", [...codexLimits, ...oneRun])
        expect(run.stdout).toContain("Submitted 1 of 8 slots.")
        expect(readStubborn(example).map(isAlive)).toEqual([false, false])
      })

      it("ends the check on Ctrl+C", async () => {
        const example = await prepare()
        example.behave({ sandbox: { hang: 1 } })
        const stopped = await example.runExample("codex.mjs", codexLimits, {
          started: async (child) => {
            await waitForFile(join(example.control, "stubborn.json"))
            child.kill("SIGINT")
          },
        })
        expect(stopped).toMatchObject({ status: 130, stdout: "" })
        expect(stopped.stderr).toBe(
          "You stopped the check of the Codex sandbox. Nothing was started.\n",
        )
        expect(readStubborn(example).map(isAlive)).toEqual([false, false])
        expect(existsSync(filed(example.project, ""))).toBe(false)
      })

      const failures: [string, Readonly<{ program?: string; error?: string }>, number][] = [
        ["cannot start", { error: "bwrap: setting up uid map: Permission denied" }, 1],
        ["does not find a file that is absent", { program: "/absent/codex" }, 1],
        [
          "does not find another file after that",
          { error: `bwrap: execvp ${realpathSync(process.execPath)}: No such file or directory` },
          2,
        ],
      ]
      it.each(failures)("starts nothing if the sandbox %s", async (_name, sandbox, checks) => {
        const example = await prepare()
        example.behave({ sandbox })
        const refused = await example.runExample("codex.mjs", codexLimits)
        expect(refused).toMatchObject({ status: 2, stdout: "" })
        expect(refused.stderr).toContain("Codex cannot run a command in its sandbox")
        expect(refused.stderr).toContain("Nothing was started.")
        expect(refused.stderr).toContain(sandbox.error ?? `bwrap: execvp ${sandbox.program}`)
        expect(readChecks(example)).toHaveLength(checks)
        expect(example.cliRuns()).toEqual([])
        expect(existsSync(filed(example.project, ""))).toBe(false)
      })
    })
  })

  describe("the account", () => {
    it.each(both)("%s starts nothing without a key", async (script, limits, keyVariable) => {
      const example = await prepare()
      for (const value of ["", " "]) {
        const refused = await example.runExample(script, limits, {
          extra: { [keyVariable]: value },
        })
        expect(refused).toMatchObject({ status: 2, stdout: "" })
        expect(refused.stderr).toContain(`The variable ${keyVariable} has no API key.`)
        expect(refused.stderr).toContain("--saved-sign-in")
      }
      expect(example.cliRuns()).toEqual([])
      expect(existsSync(filed(example.project, ""))).toBe(false)
    })

    it.each(both)(
      "%s gives the key of --credential-env to the CLI under the name that it knows",
      async (script, limits, keyVariable) => {
        const example = await prepare()
        const options = [...limits, ...oneRun, "--credential-env", "EVAL_KEY"]
        const run = await example.runExample(script, options, {
          extra: { EVAL_KEY: "synthetic-selected", [keyVariable]: "synthetic-usual" },
        })
        expect(run.stdout).toContain("Submitted 1 of 8 slots.")
        for (const { env } of example.cliRuns()) {
          expect(env[keyVariable]).toBe("synthetic-selected")
          expect(Object.values(env)).not.toContain("synthetic-usual")
          expect(env).not.toHaveProperty("EVAL_KEY")
        }
        expect(example.toolEnvironments()).not.toContain("synthetic-")
      },
    )

    it.each([
      ["a line end after the key", `${SYNTHETIC_KEY}\r`],
      ["a space before the key", ` ${SYNTHETIC_KEY}`],
      ["one character", "k"],
    ])("starts nothing with %s", async (_name, key) => {
      const example = await prepare()
      const refused = await example.runExample("claude-code.mjs", claudeLimits, {
        extra: { ANTHROPIC_API_KEY: key },
      })
      expect(refused).toMatchObject({ status: 2, stdout: "" })
      expect(refused.stderr).toContain("The value of ANTHROPIC_API_KEY is not a usable API key.")
      expect(refused.stderr).not.toContain(SYNTHETIC_KEY)
      expect(example.cliRuns()).toEqual([])
    })

    it("does not repeat a key that is given in place of a name", async () => {
      const example = await prepare()
      const refused = await example.runExample("claude-code.mjs", [
        ...[...claudeLimits, "--credential-env", SYNTHETIC_KEY],
      ])
      expect(refused).toMatchObject({ status: 2, stdout: "" })
      expect(refused.stderr).toContain("--credential-env needs the name of a variable")
      expect(refused.stderr).not.toContain(SYNTHETIC_KEY)
    })

    it.each(both)(
      "%s uses the saved sign-in only with --saved-sign-in, and then gives no key",
      async (script, limits, keyVariable, stateVariable) => {
        const example = await prepare()
        const state = join(example.home, "state")
        const run = await example.runExample(script, [...limits, ...oneRun, "--saved-sign-in"], {
          extra: { [stateVariable]: state },
        })
        expect(run.stdout).toContain("Submitted 1 of 8 slots.")
        for (const { env } of example.cliRuns()) {
          expect(env).toMatchObject({ HOME: example.home, [stateVariable]: state })
          expect(env).not.toHaveProperty(keyVariable)
          expect(Object.values(env).join("\n")).not.toContain("synthetic-")
        }
      },
    )

    it.each([
      ["claude-code.mjs", claudeLimits, [], "ANTHROPIC_AUTH_TOKEN"],
      ["claude-code.mjs", claudeLimits, [], "ANTHROPIC_BASE_URL"],
      ["claude-code.mjs", claudeLimits, [], "CLAUDE_CODE_USE_BEDROCK"],
      ["claude-code.mjs", claudeLimits, [], "CLAUDE_CODE_USE_VERTEX"],
      ["claude-code.mjs", claudeLimits, [], "CLAUDE_CODE_USE_FOUNDRY"],
      ["claude-code.mjs", claudeLimits, ["--saved-sign-in"], "ANTHROPIC_AUTH_TOKEN"],
      ["claude-code.mjs", claudeLimits, ["--saved-sign-in"], "CLAUDE_CODE_OAUTH_TOKEN"],
      ["codex.mjs", codexLimits, [], "CODEX_ACCESS_TOKEN"],
    ] as const)(
      "%s %j %j starts nothing while %s is set",
      async (script, limits, mode, variable) => {
        const example = await prepare()
        const refused = await example.runExample(script, [...limits, ...mode], {
          extra: { [variable]: "synthetic-value" },
        })
        expect(refused).toMatchObject({ status: 2, stdout: "" })
        expect(refused.stderr).toContain(`${variable} can select another account or server`)
        expect(refused.stderr).toContain(`env -u ${variable} node`)
        expect(refused.stderr).not.toContain("synthetic-value")
        expect(example.cliRuns()).toEqual([])
      },
    )

    it.each([
      ["claude-code.mjs", claudeLimits, "401 Invalid API key"],
      ["claude-code.mjs", claudeLimits, "403 Your API key does not have permission"],
      [
        "claude-code.mjs",
        claudeLimits,
        "400 This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header",
      ],
      ["codex.mjs", codexLimits, "401"],
      ["codex.mjs", codexLimits, "403"],
    ] as const)(
      "%s %j starts no other run after the API answers %s",
      async (script, limits, refused) => {
        const example = await prepare()
        example.behave({ all: { refused } })
        const run = await example.runExample(script, limits)
        expect(run.status).toBe(1)
        expect(run.stderr).toContain(
          `7 runs were not started, and their slots stay empty, because the API refused the account (status ${refused.slice(0, 3)}). Check the API key`,
        )
        expect(run.stdout + run.stderr).not.toContain(SYNTHETIC_KEY)
        expect(example.cliRuns()).toHaveLength(1)
      },
    )

    it("goes on after another API error", async () => {
      const example = await prepare()
      example.behave({ 1: { refused: "400 max_tokens is too large" } })
      const run = await example.runExample("claude-code.mjs", [...claudeLimits, ...twoRuns])
      expect(run.stderr).toContain("API Error: 400 max_tokens is too large")
      expect(run.stdout).toContain("Submitted 1 of 8 slots.")
      expect(example.cliRuns()).toHaveLength(2)
    })

    it.each(both)(
      "%s keeps the key out of its output and out of every file",
      async (script, limits) => {
        const example = await prepare()
        // The answer of the first run has the environment of the CLI. So has a later error.
        example.behave({
          1: { answer: "environment" },
          2: { stderr: "environment", ...(script === "codex.mjs" ? { exit: 1 } : {}) },
          3: { error: "environment" },
        })
        const run = await example.runExample(script, [...limits, "--runs-now", "3"])
        expect(run.status).toBe(1)
        expect(run.stderr).toContain("the result cannot be filed (API_KEY_IN_RESULT)")
        expect(run.stderr).toContain("[API key]")
        expect(run.stdout + run.stderr + readProject(example)).not.toContain(SYNTHETIC_KEY)
        expect(existsSync(filed(example.project, "count-orders-baseline-0.json"))).toBe(false)
        // A failed Codex run has no known usage, so it is the last one.
        expect(example.cliRuns()).toHaveLength(script === "codex.mjs" ? 2 : 3)
      },
    )
  })

  describe("the limits of a plan", () => {
    it.each([
      ["codex.mjs", []],
      ["codex.mjs", ["--max-runs", "8"]],
      ["codex.mjs", ["--max-runs", "0", "--max-tokens", "1"]],
      ["codex.mjs", ["--max-runs", "8", "--max-tokens", "0"]],
      ["codex.mjs", [...codexLimits, "--runs-now", "0"]],
      ["claude-code.mjs", ["--max-runs", "8"]],
      ["claude-code.mjs", ["--max-runs", "8", "--max-cost-usd", "0"]],
      ["claude-code.mjs", [...claudeLimits, "--saved-sign-in", "--credential-env", "EVAL_KEY"]],
    ] as const)("%s refuses the options %j", async (script, options) => {
      const example = await prepare()
      const refused = await example.runExample(script, options)
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain(`Usage: node ${script}`)
      expect(example.cliRuns()).toEqual([])
    })

    it("starts nothing when the plan needs more runs than the limit", async () => {
      const example = await prepare()
      const refused = await example.runExample("codex.mjs", [
        ...["--max-runs", "7", "--max-tokens", "80000"],
      ])
      expect(refused).toMatchObject({ status: 2, stdout: "" })
      expect(refused.stderr).toContain("8 more runs are necessary, and 0 were started before.")
      expect(refused.stderr).toContain("To permit them, use --max-runs 8.")
      expect(example.cliRuns()).toEqual([])
    })

    it.each([
      // A failed run has no known usage. A Codex run then counts with all that remained.
      ["codex.mjs", codexLimits, 1, ["--max-tokens", "160000"]],
      ["claude-code.mjs", claudeLimits, 8, ["--max-cost-usd", "4"]],
    ] as const)(
      "%s counts the runs of all starts together",
      async (script, limits, runs, usage) => {
        const example = await prepare()
        example.behave({ all: { exit: 1 } })
        expect((await example.runExample(script, limits)).status).toBe(1)
        expect(example.cliRuns()).toHaveLength(runs)

        const again = await example.runExample(script, limits)
        expect(again).toMatchObject({ status: 2, stdout: "" })
        expect(again.stderr).toContain(`8 more runs are necessary, and ${runs} were started before`)
        expect(again.stderr).toContain(`use --max-runs ${runs + 8} and --raise-limits.`)
        const more = ["--max-runs", "16", ...usage]
        const unclear = await example.runExample(script, more)
        expect(unclear).toMatchObject({ status: 2, stdout: "" })
        expect(unclear.stderr).toContain("To permit more, add --raise-limits.")
        expect(example.cliRuns()).toHaveLength(runs)

        example.behave({})
        const raised = await example.runExample(script, [...more, "--raise-limits"])
        expect(raised).toMatchObject({ status: 0, stderr: "" })
        expect(example.cliRuns()).toHaveLength(runs + 8)
      },
    )

    it.each([
      // In floating point, 0.7 + 0.1 is less than 0.8.
      ["the exact limit", { 1: { usage: 0.7 }, 2: { usage: 0.1 } }],
      ["a run with no cost", { 1: { usage: "null" }, 2: { usage: 0.7 } }],
      ["a failed run", { 1: { exit: 1 }, 2: { usage: 0.7 } }],
    ])("starts no other run after %s", async (_name, behaviour) => {
      const example = await prepare()
      example.behave(behaviour)
      const limits = ["--max-runs", "8", "--max-cost-usd", "0.8"]
      const first = await example.runExample("claude-code.mjs", limits)
      expect(first.status).toBe(1)
      expect(first.stderr).toContain(
        "6 runs were not started, and their slots stay empty, because the plan reached its usage limit",
      )
      expect(first.stdout).toContain("Counted usage: 0.8 USD of 0.8 USD.")
      expect(example.cliRuns()).toHaveLength(2)
      // Each run can use only its part, and the parts together are the limit.
      for (const { args } of example.cliRuns())
        expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.1")
    })

    it.each(both)("%s can start one run first, and then goes on", async (script, limits) => {
      const example = await prepare()
      const first = await example.runExample(script, [...limits, "--runs-now", "1"])
      expect(first.status).toBe(1)
      expect(first.stdout).toContain("Submitted 1 of 8 slots. Runs started for this plan: 1 of 8.")
      expect(first.stderr).toContain(
        "7 runs were not started, and their slots stay empty, because this start reached --runs-now",
      )
      expect(example.cliRuns()).toHaveLength(1)

      const rest = await example.runExample(script, limits)
      expect(rest).toMatchObject({ status: 0, stderr: "" })
      expect(rest.stdout).toContain("Submitted 8 of 8 slots. Runs started for this plan: 8 of 8.")
      expect(rest.stdout).toContain(
        script === "codex.mjs" ? "Counted usage: 8,000 tokens" : "Counted usage: 0.4 USD",
      )
      expect(example.cliRuns()).toHaveLength(8)
    })

    it("counts the tokens of Codex, and all that remain for a run without a count", async () => {
      const example = await prepare()
      example.behave({ 3: { usage: "{}" } })
      const run = await example.runExample("codex.mjs", codexLimits)
      expect(run.status).toBe(1)
      expect(run.stderr).toContain(
        "5 runs were not started, and their slots stay empty, because the plan reached its usage limit",
      )
      expect(run.stdout).toContain("count-orders baseline repeat 0: submitted (1,000 tokens)")
      expect(run.stdout).toContain("Submitted 3 of 8 slots. Runs started for this plan: 3 of 8.")
      expect(run.stdout).toContain("Counted usage: 80,000 tokens of 80,000 tokens.")
      // Each run has the same budget, because Codex tells it to the model.
      for (const { args } of example.cliRuns())
        expect(args.join(" ")).toContain(
          "features.rollout_budget={enabled=true,limit_tokens=10000,",
        )
      expect(readLedger(example).runs).toMatchObject([
        { used: 1_000, reserved: 80_000, tokens: { input_tokens: 900, output_tokens: 100 } },
        { used: 1_000, reserved: 79_000 },
        { used: null, reserved: 78_000 },
      ])
    })

    it("records a run and its largest cost before the run starts", async () => {
      const example = await prepare()
      example.behave({ 1: { hang: true } })
      let during: unknown
      const run = await example.runExample("claude-code.mjs", claudeLimits, {
        started: async (child) => {
          await waitForFile(join(example.control, "stubborn.json"))
          during = readLedger(example)
          // The example has no time to write anything.
          child.kill("SIGKILL")
        },
      })
      for (const pid of readStubborn(example)) process.kill(pid, "SIGKILL")
      rmSync(dirname(example.cliRuns()[0]?.cwd ?? ""), { recursive: true })
      expect(run.status).toBe(null)
      expect(during).toMatchObject({
        model: null,
        artifact: "final_answer",
        runs: [
          { slot: "count-orders-baseline-0", outcome: "started", reserved: 250_000, used: null },
        ],
      })
      const locked = await example.runExample("claude-code.mjs", claudeLimits)
      expect(locked.status).toBe(2)
      expect(locked.stderr).toContain("Another example uses this plan")
      rmSync(filed(example.project, "ledger.lock"))
      const other = await example.runExample("claude-code.mjs", [...claudeLimits, "--model", "b"])
      expect(other.stderr).toContain("must have the same model")
      const again = await example.runExample("claude-code.mjs", claudeLimits)
      expect(again.stderr).toContain("8 more runs are necessary, and 1 were started before")
      expect(example.cliRuns()).toHaveLength(1)
    })

    it("lets only one of two examples use a plan at a time", async () => {
      const example = await prepare()
      example.behave({ 1: { leaveChild: true } })
      const first = await example.runExample("codex.mjs", [...codexLimits, ...oneRun], {
        started: async () => {
          await waitForFile(join(example.control, "runs.jsonl"))
          const second = await example.runExample("codex.mjs", codexLimits)
          expect(second).toMatchObject({ status: 2, stdout: "" })
          expect(second.stderr).toContain("Another example uses this plan")
        },
      })
      expect(first.stdout).toContain("Submitted 1 of 8 slots.")
      expect(example.cliRuns()).toHaveLength(1)
    })

    it.each([
      ["missing", (path: string) => rmSync(path)],
      ["cut", (path: string) => writeFileSync(path, readFileSync(path, "utf8").slice(0, -20))],
      [
        "without its runs",
        (path: string) =>
          writeFileSync(
            path,
            JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), runs: [] }),
          ),
      ],
      [
        "with a model that is not a text",
        (path: string) => {
          const ledger = JSON.parse(readFileSync(path, "utf8"))
          ledger.runs[0].model = { name: "model" }
          writeFileSync(path, JSON.stringify(ledger))
        },
      ],
    ])("starts nothing when the ledger is %s", async (_name, damage) => {
      const example = await prepare()
      await example.runExample("claude-code.mjs", [...claudeLimits, ...oneRun])
      expect(example.cliRuns()).toHaveLength(1)
      damage(filed(example.project, "ledger.json"))
      const refused = await example.runExample("claude-code.mjs", [
        ...[...claudeLimits, "--raise-limits"],
      ])
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain("so the earlier runs are unknown")
      expect(example.cliRuns()).toHaveLength(1)
    })

    it("starts nothing when only the seal shows that the plan had runs", {
      timeout: 120_000,
    }, async () => {
      const example = await prepare(sourceGoppi)
      example.behave({ all: { exit: 1 } })
      expect((await example.runExample("codex.mjs", codexLimits)).status).toBe(1)
      await rm(filed(example.project, ""), { recursive: true })
      const refused = await example.runExample("codex.mjs", codexLimits)
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain("so the earlier runs are unknown")
      expect(example.cliRuns()).toHaveLength(1)
    })
  })

  describe("the declared model", () => {
    const slots = ["baseline-0", "candidate-0", "baseline-1", "candidate-1"]
    const readTool = ({ project }: Example, slot: string) =>
      ExternalPairedSubmissionV2Schema.parse(
        JSON.parse(readFileSync(filed(project, `count-orders-${slot}.json`), "utf8")),
      ).tool

    it("is the name that Claude Code reports, or the one of --model if it reports none", async () => {
      const example = await prepare()
      example.behave({ 1: { models: ["vendor/full-name:1@2[1m]"] }, 2: { models: [] } })
      const run = await example.runExample("claude-code.mjs", [
        ...[...claudeLimits, ...twoRuns, "--model", "alias"],
      ])
      expect(run.stdout).toContain("Submitted 2 of 8 slots.")
      expect(run.stderr).not.toContain("declares no model")
      const names = ["vendor/full-name:1@2[1m]", "alias"]
      expect(slots.slice(0, 2).map((slot) => readTool(example, slot).model)).toEqual(names)
      expect(readLedger(example)).toMatchObject({
        model: "alias",
        runs: names.map((model) => ({ outcome: "finished", model })),
      })
    })

    it("is absent if Claude Code reports none and --model is absent", async () => {
      const example = await prepare()
      example.behave({ all: { models: [] } })
      const run = await example.runExample("claude-code.mjs", [...claudeLimits, ...oneRun])
      expect(run.stdout).toContain("Submitted 1 of 8 slots.")
      expect(run.stderr).not.toContain("declares no model")
      expect(readTool(example, "baseline-0")).not.toHaveProperty("model")
      expect(readLedger(example)).toMatchObject({ model: null, runs: [{ model: null }] })
    })

    it("is the one of the Stop hook if Claude Code reports more than one", async () => {
      const example = await prepare()
      const models = ["small-model", "main-model"]
      const main = { model: "main-model" }
      example.behave({
        all: { models },
        1: { stops: [main] },
        2: { stops: [main, main] },
        3: { stops: [main, { model: "small-model" }] },
        4: { stops: [main, {}] },
        5: { stops: [{ model: "other-model" }] },
        6: { stops: ['{"model":"main-model"}\n{"model":"main'] },
        7: { stops: [] },
        // One reported name does not need the hook.
        8: { models: ["small-model"], stops: [main] },
      })
      const run = await example.runExample("claude-code.mjs", claudeLimits)
      expect(run.stdout).toContain("Submitted 8 of 8 slots.")
      const names = ["main-model", "main-model", null, null, null, null, null, "small-model"]
      expect(readLedger(example).runs.map((entry: { model: unknown }) => entry.model)).toEqual(
        names,
      )
      expect(readTool(example, "baseline-0").model).toBe("main-model")
      expect(readTool(example, "baseline-1")).not.toHaveProperty("model")
      const reason = 'the CLI reported more than one model ("small-model", "main-model")'
      expect(run.stderr.split(reason)).toHaveLength(6)
    })

    it.each([
      ["a text", "abc"],
      ["a list", ["a", "b"]],
      ["a number", 12],
    ])("is the one of --model if modelUsage is %s", async (_name, modelUsage) => {
      const example = await prepare()
      example.behave({ all: { modelUsage } })
      const options = [...claudeLimits, ...oneRun, "--model", "alias"]
      const run = await example.runExample("claude-code.mjs", options)
      expect(run.stdout).toContain("Submitted 1 of 8 slots.")
      expect(run.stderr).not.toContain("declares no model")
      expect(readTool(example, "baseline-0").model).toBe("alias")
    })

    it("is absent, and the result is still filed, if the reported name cannot be used", async () => {
      const example = await prepare()
      example.behave({
        1: {
          stops: [],
          models: ["main-model", `x-${SYNTHETIC_KEY}`, "small[1m]", "bad\u001b[31m"],
        },
        2: { models: ["m".repeat(129)] },
        3: { models: ["bad\u001b[31m\u0085name"] },
        4: { models: [`model-${SYNTHETIC_KEY}`] },
      })
      const options = [...claudeLimits, "--runs-now", "4", "--model", "alias"]
      const run = await example.runExample("claude-code.mjs", options)
      expect(run.stdout).toContain("Submitted 4 of 8 slots.")
      const format = "the name of the model is not printable ASCII text of 1 to 128 characters"
      const reasons = [
        'the CLI reported more than one model ("main-model", "small[1m]", 2 that cannot be shown) and did not show which one is the main model',
        ...[format, format, "the name of the model contains the API key"],
      ]
      for (const [index, slot] of slots.entries()) {
        const [arm, repeat] = slot.split("-")
        expect(run.stderr).toContain(
          `count-orders ${arm} repeat ${repeat}: the submission declares no model, because ${reasons[index]}.`,
        )
        expect(readTool(example, slot)).not.toHaveProperty("model")
      }
      expect(readLedger(example).runs).toMatchObject(slots.map(() => ({ model: null })))
      const left = run.stdout + run.stderr + readProject(example)
      expect(left).not.toContain(SYNTHETIC_KEY)
      for (const text of ["\u001b", "\\u001b", "\u0085"]) expect(left).not.toContain(text)
    })

    it.each([
      [["--model", "vendor/model-a"], "vendor/model-a", false],
      [[], undefined, false],
      [["--model", "모델"], undefined, true],
    ] as const)("with Codex and %j is %s", async (options, model, warned) => {
      const example = await prepare()
      const run = await example.runExample("codex.mjs", [...codexLimits, ...oneRun, ...options])
      expect(run.stdout).toContain("Submitted 1 of 8 slots.")
      expect(readTool(example, "baseline-0").model).toBe(model)
      expect(run.stderr.includes("declares no model, because the name")).toBe(warned)
      expect(readLedger(example)).toMatchObject({
        model: options[1] ?? null,
        runs: [{ model: model ?? null }],
      })
    })

    it("is absent if Codex reports that another model answered", async () => {
      const example = await prepare()
      example.behave({
        1: { rerouted: "model-a -> model-b (Reason)" },
        3: { rerouted: `model-a -> x-${SYNTHETIC_KEY} (Reason)` },
        4: { rerouted: "another form" },
        2: { answer: "model rerouted: " },
      })
      const options = [...codexLimits, "--runs-now", "4", "--model", "model-a"]
      const run = await example.runExample("codex.mjs", options)
      expect(run.stdout).toContain("Submitted 4 of 8 slots.")
      for (const [slot, names] of [
        ["baseline repeat 0", '"model-a", "model-b"'],
        ["baseline repeat 1", '"model-a", 1 that cannot be shown'],
        ["candidate repeat 1", "1 that cannot be shown"],
      ])
        expect(run.stderr).toContain(
          `count-orders ${slot}: the submission declares no model, because the CLI reported more than one model (${names})`,
        )
      expect(readLedger(example).runs.map((entry: { model: unknown }) => entry.model)).toEqual([
        ...[null, "model-a", null, null],
      ])
      expect(run.stdout + run.stderr + readProject(example)).not.toContain(SYNTHETIC_KEY)
      expect(readTool(example, "baseline-0")).not.toHaveProperty("model")
    })

    it.each(both)("%s refuses a --model that is empty or has the key", async (script, limits) => {
      const example = await prepare()
      for (const model of ["", `model-${SYNTHETIC_KEY}`]) {
        const refused = await example.runExample(script, [...limits, "--model", model])
        expect(refused).toMatchObject({ status: 2, stdout: "" })
        expect(refused.stderr).not.toContain(SYNTHETIC_KEY)
      }
      expect(example.cliRuns()).toEqual([])
      expect(existsSync(filed(example.project, ""))).toBe(false)
    })
  })

  describe("the model and the artifact of a plan", () => {
    const withA = ["--model", "model-a"]
    const patch = ["--artifact", "patch"]
    it.each(
      both.flatMap(([script, limits]) =>
        (
          [
            ["no --model", withA, [], '--model "model-a"', "no --model"],
            ["a new --model", [], withA, "no --model", '--model "model-a"'],
            ["another --model", withA, ["--model", "Model-A"], '"model-a"', '"Model-A"'],
            ["another --artifact", withA, [...withA, ...patch], '"final_answer"', '"patch"'],
            ["the default --artifact", patch, [], '"patch"', '"final_answer"'],
          ] as const
        ).map((entry) => [script, ...entry, limits] as const),
      ),
    )("%s starts nothing with %s", async (script, _name, first, later, earlier, now, limits) => {
      const example = await prepare()
      await example.runExample(script, [...limits, ...oneRun, ...first])
      expect(example.cliRuns()).toHaveLength(1)
      const before = readLedger(example)
      const refused = await example.runExample(script, [...limits, "--raise-limits", ...later])
      expect(refused).toMatchObject({ status: 2, stdout: "" })
      const lines = refused.stderr.split("\n")
      expect(lines.find((line) => line.startsWith("Earlier runs: "))).toContain(earlier)
      expect(lines.find((line) => line.startsWith("This start: "))).toContain(now)
      expect(refused.stderr).toContain("Nothing was started.")
      expect(example.cliRuns()).toHaveLength(1)
      expect(readLedger(example)).toEqual(before)

      const same = await example.runExample(script, [...limits, ...oneRun, ...first])
      expect(same.stdout).toContain("Submitted 2 of 8 slots.")
      expect(example.cliRuns()).toHaveLength(2)
    })

    it.each(both)("%s starts nothing if an older ledger has no values", async (script, limits) => {
      const example = await prepare()
      await example.runExample(script, [...limits, ...oneRun])
      const { model: _model, artifact: _artifact, ...older } = readLedger(example)
      writeFileSync(filed(example.project, "ledger.json"), JSON.stringify(older))
      const refused = await example.runExample(script, limits)
      expect(refused).toMatchObject({ status: 2, stdout: "" })
      expect(refused.stderr).toContain("does not show which --model and --artifact")
      expect(refused.stderr).toContain(
        "Or grade the submissions that you have. The grading closes the empty slots, and no later run can fill them. Make a plan with a new `id`",
      )
      expect(example.cliRuns()).toHaveLength(1)
      expect(readLedger(example)).toEqual(older)
    })

    it("can change before the first run", async () => {
      // Goppi refuses the seal, so no run starts.
      const example = await prepare(["false"])
      for (const model of ["model-a", "model-b"]) {
        const refused = await example.runExample("codex.mjs", [...codexLimits, "--model", model])
        expect(refused.stderr).toContain("goppi assessment paired-seal failed")
        expect(readLedger(example)).toMatchObject({ model, artifact: "final_answer", runs: [] })
      }
      expect(example.cliRuns()).toEqual([])
    })
  })

  describe("a plan that Goppi started to grade", () => {
    // The first file exists from the start of the grading, and the second one from its end.
    const marks = ["submissions-closed.json", "report.json"]
    const store = ".goppi/external-paired/external-example"

    it.each([
      ...marks.map((mark) => [mark, "a file"] as const),
      ["report.json", "a broken link"] as const,
    ])("starts no CLI for an empty slot when %s exists as %s", async (mark, kind) => {
      const example = await prepare()
      expect((await example.runExample("codex.mjs", [...codexLimits, ...oneRun])).status).toBe(1)
      const before = readLedger(example)
      await mkdir(join(example.project, store), { recursive: true })
      if (kind === "a file") await writeFile(join(example.project, store, mark), "{}")
      else await symlink("absent", join(example.project, store, mark))
      const refused = await example.runExample("codex.mjs", codexLimits)
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain("Goppi started to grade this plan")
      expect(example.cliRuns()).toHaveLength(1)
      expect(readLedger(example)).toEqual(before)
    })

    it.each(marks)("starts no other run when %s appears between two runs", async (mark) => {
      const grading = `if (process.argv[2] === "paired-submit") {
        fs.mkdirSync("${store}", { recursive: true })
        fs.writeFileSync("${store}/${mark}", "{}")
      }`
      const example = await prepare([process.execPath, "-e", grading])
      const run = await example.runExample("claude-code.mjs", claudeLimits)
      expect(run.status).toBe(2)
      expect(run.stdout).toContain("count-orders baseline repeat 0: submitted")
      expect(run.stderr).toContain("Goppi started to grade this plan")
      expect(example.cliRuns()).toHaveLength(1)
      expect(readLedger(example).runs).toHaveLength(1)
    })
  })

  describe("a result that cannot be filed", () => {
    it("leaves only its own slot empty, and the other slots go on to the grade", {
      timeout: 180_000,
    }, async () => {
      const example = await prepare(sourceGoppi)
      example.behave({
        1: { answer: "RESULT: 7 \ud83d" },
        2: { answer: 1_048_576 },
        3: { usage: "null" },
        4: { usage: "-1" },
        5: { usage: '"0.5"' },
        6: { usage: "true" },
        7: { usage: "1e400" },
        // Goppi would refuse a submission with this name and close the slot.
        8: { models: ["모델"] },
      })
      for (const attempt of [1, 2]) {
        const run = await example.runExample("claude-code.mjs", claudeLimits)
        expect(run.status, `attempt ${attempt}\n${run.stderr}`).toBe(1)
        expect(run.stdout).toContain("Submitted 6 of 8 slots.")
        expect(run.stderr).toContain(
          "count-orders baseline repeat 0: the result cannot be filed (EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID)",
        )
        expect(run.stderr).toContain(
          "count-orders candidate repeat 0: the result cannot be filed (ARTIFACT_TOO_LARGE)",
        )
        expect(example.cliRuns()).toHaveLength(8)
      }
      for (const slot of ["count-orders-baseline-0", "count-orders-candidate-0"]) {
        expect(existsSync(filed(example.project, `${slot}.json`))).toBe(false)
        expect(existsSync(filed(example.project, `${slot}.refused.json`))).toBe(true)
      }
      const graded = await example.goppi(
        ...["assessment", "paired-grade", "--assessment", "external-example", "--json"],
      )
      expect(graded.status).toBe(0)
      const report = JSON.parse(graded.stdout).data
      expect(report.counts).toEqual({
        ...{ observed: 6, missing: 1, format_error: 1, grader_failure: 0 },
      })
      expect(report.cost_declarations).toEqual({ declared: 1, no_cost: 6 })
    })

    it.each([
      ["codex.mjs", codexLimits, "1.2.3-β", "gave no usable version"],
      ["codex.mjs", codexLimits, `1.2.3-${"x".repeat(140)}`, "gave no usable version"],
      ["codex.mjs", codexLimits, "unknown", "gave no usable version"],
      ["codex.mjs", codexLimits, "0.178.9", "codex 0.178.9 is too old"],
      ["claude-code.mjs", claudeLimits, "2.1.353", "claude 2.1.353 is too old"],
    ] as const)(
      "%s %j checks the version %s before the first run",
      async (script, limits, version, reason) => {
        const example = await prepare()
        example.behave({ version })
        const refused = await example.runExample(script, limits)
        expect(refused).toMatchObject({ status: 2, stdout: "" })
        expect(refused.stderr).toContain(reason)
        expect(refused.stderr).toContain("Nothing was started.")
        expect(example.cliRuns()).toEqual([])
      },
    )

    it.each(both)("%s runs only the slot of a failed run again", async (script, limits) => {
      const example = await prepare()
      // Codex reports its tokens also when it then fails.
      example.behave({ 8: script === "codex.mjs" ? { exit: 1 } : { error: "API Error: 401" } })
      const first = await example.runExample(script, limits)
      expect(first.status).toBe(1)
      expect(first.stdout).toContain("Submitted 7 of 8 slots.")
      expect(first.stderr).toContain(
        script === "codex.mjs"
          ? "largest-order candidate repeat 1: the CLI failed (exit 1)"
          : "largest-order candidate repeat 1: Claude Code reported an error. API Error: 401",
      )
      expect(existsSync(filed(example.project, "largest-order-candidate-1.json"))).toBe(false)

      const more = script === "codex.mjs" ? ["--max-tokens", "160000"] : []
      const later = await example.runExample(script, [
        ...[...limits, ...more, "--max-runs", "9", "--raise-limits"],
      ])
      expect(later).toMatchObject({ status: 0, stderr: "" })
      expect(later.stdout).toContain("Submitted 8 of 8 slots.")
      expect(example.cliRuns()).toHaveLength(9)
    })
  })

  describe("the next step", () => {
    const grade = "Next: goppi assessment paired-grade --assessment external-example --json"
    const warning =
      "Do not start paired-grade before that. It closes the empty slots, and no later run can fill them."
    const again = "start the same command again"
    const failed = { exit: 1 }

    // Each case follows the step that the example gives, and then all slots have a result.
    it.each([
      [
        ...["--runs-now", "claude-code.mjs", {}, [...claudeLimits, ...oneRun]],
        `${again} to complete the plan. You can omit --runs-now.`,
        claudeLimits,
      ],
      [
        ...["a failed run", "claude-code.mjs", { 3: failed }, claudeLimits],
        `${again} with --max-runs 9 and --raise-limits to complete the plan.`,
        [...claudeLimits, "--max-runs", "9", "--raise-limits"],
      ],
      [
        ...["a failed run and --runs-now", "claude-code.mjs", { 1: failed }],
        [...claudeLimits, ...oneRun],
        `${again} with --max-runs 9 and --raise-limits to complete the plan. You can omit --runs-now.`,
        [...claudeLimits, "--max-runs", "9", "--raise-limits"],
      ],
      [
        ...["spare runs and a failed run", "claude-code.mjs", { 3: failed }],
        ["--max-runs", "9", "--max-cost-usd", "2"],
        `${again} to complete the plan.`,
        ["--max-runs", "9", "--max-cost-usd", "2"],
      ],
      [
        ...["the cost limit", "claude-code.mjs", { 1: { usage: 2 } }, claudeLimits],
        `${again} with a higher --max-cost-usd and --raise-limits to complete the plan.`,
        ["--max-runs", "8", "--max-cost-usd", "20", "--raise-limits"],
      ],
      [
        ...["the token limit after a failed run", "codex.mjs", { 2: failed }, codexLimits],
        `${again} with --max-runs 9, a higher --max-tokens and --raise-limits to complete the plan.`,
        ["--max-runs", "9", "--max-tokens", "800000", "--raise-limits"],
      ],
      [
        ...["a refused account", "claude-code.mjs", { 1: { refused: "401 Refused" } }],
        claudeLimits,
        `correct the problem that stopped the runs. Then ${again} with --max-runs 9 and --raise-limits to complete the plan.`,
        [...claudeLimits, "--max-runs", "9", "--raise-limits"],
      ],
    ] as const)(
      "after %s completes the plan",
      async (_name, script, behaviour, first, step, next) => {
        const example = await prepare()
        example.behave(behaviour)
        const run = await example.runExample(script, first)
        expect(run.status).toBe(1)
        expect(run.stdout).toContain(`\nNext: ${step}\n${warning}\n`)
        expect(run.stdout).not.toContain(grade)

        example.behave({})
        const later = await example.runExample(script, next)
        expect(later).toMatchObject({ status: 0, stderr: "" })
        expect(later.stdout).toContain("Submitted 8 of 8 slots.")
        expect(later.stdout.trimEnd().split("\n").at(-1)).toBe(grade)
        expect(later.stdout).not.toContain(warning)
      },
    )

    it("after Ctrl+C is the same command with one more run", async () => {
      const example = await prepare()
      example.behave({ 2: { hang: true } })
      const run = await example.runExample("claude-code.mjs", claudeLimits, {
        started: async (child) => {
          await waitForFile(join(example.control, "stubborn.json"))
          child.kill("SIGINT")
        },
      })
      expect(run.status).toBe(130)
      expect(run.stdout).toContain(
        `Next: ${again} with --max-runs 9 and --raise-limits to complete the plan.\n${warning}`,
      )
      expect(run.stdout).not.toContain(grade)
    })

    it("is the grading if the only empty slots can get no result", async () => {
      const refusal = JSON.stringify({ data: { failure_code: "ARTIFACT_TOO_LARGE" } })
      const example = await prepare([
        ...["sh", "-c", `[ "$2" != paired-submit ] || { echo '${refusal}'; exit 1; }`],
        "goppi",
      ])
      const run = await example.runExample("claude-code.mjs", claudeLimits)
      expect(run.status).toBe(1)
      expect(run.stdout).toContain(`Submitted 0 of 8 slots.`)
      expect(run.stdout).toContain(grade)
      expect(run.stdout).not.toContain(warning)
    })
  })

  it("warns about a Codex run whose commands all failed, and submits its result", async () => {
    const example = await prepare()
    example.behave({
      1: { commands: ["failed", "refused"] },
      2: { commands: ["failed", "completed"] },
      3: { commands: ["refused"] },
      4: { commands: ["failed"], answer: "environment" },
      5: { commands: ["started"] },
    })
    const run = await example.runExample("codex.mjs", [...codexLimits, "--runs-now", "5"])
    expect(run.stdout).toContain("Submitted 4 of 8 slots.")
    expect(run.stderr).toContain("cannot be filed (API_KEY_IN_RESULT)")
    const warnings = run.stderr.split("\n").filter((line) => line.includes("successful command"))
    const text = (slot: string, count: number) =>
      `count-orders ${slot}: Codex reports no successful command (${count} failed). It possibly answered without the files of the case. A search that found nothing also counts as failed. This warning does not change the result.`
    expect(warnings).toEqual([
      ...[text("baseline repeat 0", 2), text("baseline repeat 1", 1)],
      text("candidate repeat 1", 1),
    ])
  })

  it("has one space after a Codex run that gives no turn and no reason", async () => {
    const example = await prepare()
    example.behave({ 1: { noTurn: true } })
    const run = await example.runExample("codex.mjs", [...codexLimits, ...oneRun])
    expect(run.stderr).toContain(
      "baseline repeat 0: Codex completed no turn. (usage unknown). The slot stays empty.",
    )
  })

  it("records the cache writes of Codex if it reports them, and counts the same usage", async () => {
    const example = await prepare()
    const usage = (more: string) =>
      `{"input_tokens":900,"cached_input_tokens":400,"output_tokens":100,"reasoning_output_tokens":30${more}}`
    example.behave({
      1: { usage: usage(',"cache_write_input_tokens":300') },
      2: { usage: usage(',"cache_write_input_tokens":0') },
      3: { usage: usage("") },
      4: { usage: usage(',"cache_write_input_tokens":"300"') },
      5: { usage: usage(',"cache_write_input_tokens":null') },
      6: { usage: usage(',"cache_write_input_tokens":-1') },
      7: { usage: usage(',"cache_write_input_tokens":0.5') },
    })
    const options = [...codexLimits, "--runs-now", "7"]
    const run = await example.runExample("codex.mjs", options)
    expect(run.stdout).toContain("Counted usage: 7,000 tokens of 80,000 tokens.")
    const runs: { used: number; tokens: { cache_write_input_tokens?: unknown } }[] =
      readLedger(example).runs
    expect(runs.map(({ used }) => used)).toEqual(Array(7).fill(1_000))
    const written = runs.map(({ tokens }) => tokens.cache_write_input_tokens)
    expect(written).toEqual([300, 0, ...Array(5).fill(undefined)])
  })

  describe("the text on the screen", () => {
    const unsafe = "\u001b[31m\u009b\u202e\u2028\r\u{e0041}x"
    const shown = "\\u001b[31m\\u009b\\u202e\\u2028\\u000d\\u{e0041}x"

    it("shows the control characters of a CLI as escapes", async () => {
      const example = await prepare()
      const problem = `first line\r\n\t모델 👩\u200d👧 ${unsafe}`
      example.behave({ sandbox: { error: problem }, 1: { stderr: problem, exit: 1 } })
      const runs = [await example.runExample("claude-code.mjs", [...claudeLimits, ...oneRun])]
      if (process.platform === "linux")
        runs.push(await example.runExample("codex.mjs", codexLimits))
      for (const { stderr } of runs)
        expect(stderr).toContain(`first line\n\t모델 👩\u200d👧 ${shown}`)
    })

    it("shows the control characters of an earlier --model as escapes", async () => {
      const example = await prepare()
      const options = [...claudeLimits, ...oneRun, "--model"]
      await example.runExample("claude-code.mjs", [...options, "a\u009b\u202eb"])
      const refused = await example.runExample("claude-code.mjs", [...options, "c"])
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain('Earlier runs: --model "a\\u009b\\u202eb"')
    })
  })

  describe("a patch", () => {
    it.each(both)("%s files the workspace changes as a patch", async (script, limits) => {
      const example = await prepare()
      const run = await example.runExample(script, [...limits, ...twoRuns, "--artifact", "patch"])
      expect(run.stdout).toContain("Submitted 2 of 8 slots.")
      const text = readPatch(example, "count-orders-candidate-0.json")
      // The patch applies to the commit under test and holds only the agent's change.
      expect(applyPatch(example, text).trim()).toBe("create mode 100644 answer.txt")
      expect(readFileSync(join(example.harness, "answer.txt"), "utf8")).toBe("7\n")
    })

    it("obeys no Git setting that the CLI or the user wrote", async () => {
      const example = await prepare()
      const marker = join(example.control, "trapped")
      const trap = `touch ${marker}`
      await writeFile(
        join(example.home, ".gitconfig"),
        `[core]\n\tfsmonitor = ${trap}\n\tattributesFile = ${example.home}/attributes\n[diff]\n\texternal = ${trap}\n[diff "trap"]\n\ttextconv = ${trap}\n[filter "trap"]\n\tclean = ${trap}\n`,
      )
      await writeFile(join(example.home, "attributes"), "* diff=trap filter=trap\n")
      example.behave({ all: { trap } })
      const options = [...codexLimits, ...twoRuns, "--artifact", "patch"]
      const run = await example.runExample("codex.mjs", options, {
        extra: { GIT_EXTERNAL_DIFF: trap },
      })
      expect(run.stdout).toContain("Submitted 2 of 8 slots.")
      expect(existsSync(marker)).toBe(false)
      await rm(join(example.home, ".gitconfig"))
      const text = readPatch(example, "count-orders-candidate-0.json")
      expect(text).toContain("+a\r\n+b\r\n")
      expect(applyPatch(example, text)).toContain("create mode 100644 answer.txt")
      expect(readFileSync(join(example.harness, "answer.txt"), "utf8")).toBe("7\n")
    })
  })

  describe("the end of a run", () => {
    it.each(both)(
      "%s ends a CLI that ignores the request to stop, and its children",
      async (script, limits) => {
        const example = await prepare()
        example.behave({ 1: { hang: true } })
        const run = await example.runExample(script, [
          ...[...limits, ...twoRuns, "--timeout-minutes", "0.15"],
        ])
        expect(run.status).toBe(1)
        expect(run.stderr).toContain(
          "count-orders baseline repeat 0: stopped, because it reached the time limit",
        )
        expect(readStubborn(example).map(isAlive)).toEqual([false, false])
        for (const { cwd } of example.cliRuns()) expect(existsSync(dirname(cwd))).toBe(false)
        // Claude Code can go on, because one run cannot use more than its part of the limit.
        expect(example.cliRuns()).toHaveLength(script === "codex.mjs" ? 1 : 2)
      },
    )

    it("ends a child that the CLI left behind", async () => {
      const example = await prepare()
      example.behave({ 1: { leaveChild: true } })
      const run = await example.runExample("codex.mjs", [...codexLimits, ...oneRun])
      expect(run.stdout).toContain("Submitted 1 of 8 slots.")
      const [, child] = readStubborn(example)
      expect(isAlive(child ?? 0)).toBe(false)
    })

    it.each([
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const)("ends all processes and removes the files on %s", async (signal, status) => {
      const example = await prepare()
      example.behave({ 1: { hang: true } })
      const run = await example.runExample("claude-code.mjs", claudeLimits, {
        started: async (child) => {
          await waitForFile(join(example.control, "stubborn.json"))
          child.kill(signal)
        },
      })
      expect(run.status).toBe(status)
      expect(run.stderr).toContain("stopped, because you stopped the example")
      expect(readStubborn(example).map(isAlive)).toEqual([false, false])
      expect(example.cliRuns()).toHaveLength(1)
      expect(existsSync(dirname(example.cliRuns()[0]?.cwd ?? ""))).toBe(false)
      expect(existsSync(filed(example.project, "ledger.lock"))).toBe(false)
      expect(readLedger(example).runs).toMatchObject([{ outcome: "failed", used: null }])
    })

    it("ends all processes when you press Ctrl+C again and again", async () => {
      const example = await prepare()
      example.behave({ 1: { hang: true } })
      const run = await example.runExample("claude-code.mjs", claudeLimits, {
        detached: true,
        started: async ({ pid = 0 }) => {
          await waitForFile(join(example.control, "stubborn.json"))
          // A terminal sends the signal to the example and to each command in its process group.
          for (let press = 0; press < 40 && isAlive(pid); press++) {
            process.kill(-pid, "SIGINT")
            await sleep(50)
          }
        },
      })
      expect(readStubborn(example).map(isAlive)).toEqual([false, false])
      expect(run.status).toBe(130)
      expect(run.stderr).toContain("stopped, because you stopped the example")
      expect(existsSync(dirname(example.cliRuns()[0]?.cwd ?? ""))).toBe(false)
      expect(existsSync(filed(example.project, "ledger.lock"))).toBe(false)
    })

    // The command sends the signal itself, so it always arrives while the example waits for it.
    it.each(
      both.flatMap(([script, limits]) =>
        (["paired-submit", "read-tree"] as const).map((place) => [script, place, limits] as const),
      ),
    )("%s starts no CLI after Ctrl+C during %s", async (script, place, limits) => {
      const press = (condition: string) =>
        `if ${condition} && [ ! -e "$0.sent" ]; then touch "$0.sent"; kill -INT $PPID; fi`
      const example = await prepare()
      const bin = join(dirname(example.control), "bin")
      const temporary = join(dirname(example.control), "tmp")
      await mkdir(temporary)
      const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
      const runs = join(example.control, "runs.jsonl")
      const [name, content] =
        place === "read-tree"
          ? ["git", `${press(`[ "$1" = read-tree ] && [ -e '${runs}' ]`)}\nexec '${git}' "$@"`]
          : ["goppi", press('[ "$2" = paired-submit ]')]
      await writeFile(join(bin, name), `#!/bin/sh\n${content}\n`, { mode: 0o755 })
      const extra = { TMPDIR: temporary }
      const run = await example.runExample(script, limits, { extra })
      expect(existsSync(join(bin, `${name}.sent`))).toBe(true)
      expect(run.status).toBe(130)
      expect(run.stdout).toContain("Submitted 1 of 8 slots. Runs started for this plan: 1 of 8.")
      // No run was lost, so the same command is sufficient, without a higher limit.
      expect(run.stdout).toContain("Next: start the same command again to complete the plan.\n")
      expect(readLedger(example).runs).toMatchObject([{ outcome: "finished" }])
      expect(readdirSync(temporary)).toEqual([])
      expect(existsSync(filed(example.project, "ledger.lock"))).toBe(false)

      const rest = await example.runExample(script, limits, { extra })
      expect(rest).toMatchObject({ status: 0, stderr: "" })
      expect(rest.stdout).toContain("Submitted 8 of 8 slots. Runs started for this plan: 8 of 8.")
    })

    // Ctrl+C can reach a command before it has its own process group. The command then never starts.
    it("lists the processes again when Ctrl+C ended ps before its start", async () => {
      const example = await prepare()
      example.behave({ 1: { hang: true } })
      const stubborn = join(example.control, "stubborn.json")
      const ended = join(example.control, "ended")
      const commands = join(example.project, "node_modules/.bin")
      await mkdir(commands, { recursive: true })
      const ps = `#!/bin/sh\nif [ -e '${stubborn}' ] && [ ! -e '${ended}' ]; then touch '${ended}'; kill -INT $$; fi\nexec /bin/ps "$@"\n`
      await writeFile(join(commands, "ps"), ps, { mode: 0o755 })
      const run = await example.runExample("claude-code.mjs", claudeLimits, {
        started: async (child) => {
          await waitForFile(stubborn)
          await waitForFile(ended)
          rmSync(ended)
          child.kill("SIGINT")
        },
      })
      expect(readStubborn(example).map(isAlive)).toEqual([false, false])
      expect(existsSync(ended)).toBe(true)
      expect(run.status).toBe(130)
    })

    it("submits a result again when Ctrl+C ended goppi before its start", async () => {
      const goppi = `if [ "$2" = paired-submit ] && [ ! -e ended ]; then touch ended; kill -INT $$; fi`
      const example = await prepare(["sh", "-c", goppi, "goppi"])
      const run = await example.runExample("codex.mjs", [...codexLimits, ...oneRun])
      expect(existsSync(join(example.project, "ended"))).toBe(true)
      expect(run.stdout).toContain("Submitted 1 of 8 slots.")
    })

    it("ends the CLI by force when it can no longer list processes", async () => {
      const example = await prepare()
      example.behave({ 1: { hang: true } })
      const stubborn = join(example.control, "stubborn.json")
      const commands = join(example.project, "node_modules/.bin")
      await mkdir(commands, { recursive: true })
      const ps = `#!/bin/sh\nif [ -e '${stubborn}' ]; then exit 1; fi\nexec /bin/ps "$@"\n`
      await writeFile(join(commands, "ps"), ps, { mode: 0o755 })
      const run = await example.runExample("claude-code.mjs", claudeLimits, {
        started: async (child) => {
          await waitForFile(stubborn)
          child.kill("SIGINT")
        },
      })
      const [cli = 0, child = 0] = readStubborn(example)
      // This child left the process group, so only a list of processes could find it.
      process.kill(child, "SIGKILL")
      expect(isAlive(cli)).toBe(false)
      expect(run.status).toBe(130)
      expect(run.stderr).toContain("A process that left the group of the CLI can still run.")
      expect(example.cliRuns()).toHaveLength(1)
    })
  })

  describe("a Claude Code that skips the rules under test", () => {
    it.each([
      [
        "nothing",
        "Claude Code did not run the hooks of this example. It possibly ran in bare mode",
      ],
      ["hooks", "Claude Code did not load CLAUDE.md of the commit"],
    ] as const)("stops after one run that loads %s", async (loads, reason) => {
      const example = await prepare()
      example.behave({ all: { loads } })
      const run = await example.runExample("claude-code.mjs", claudeLimits)
      expect(run.status).toBe(1)
      expect(run.stdout).toContain("Submitted 0 of 8 slots.")
      expect(run.stderr).toContain(
        `7 runs were not started, and their slots stay empty, because ${reason}`,
      )
      expect(example.cliRuns()).toHaveLength(1)
    })
  })
})

function readPatch({ project }: Example, file: string) {
  const { artifact } = ExternalPairedSubmissionV2Schema.parse(
    JSON.parse(readFileSync(filed(project, file), "utf8")),
  )
  if (artifact.kind !== "patch") throw new Error(artifact.kind)
  return artifact.text
}
const applyPatch = ({ harness }: Example, patch: string) =>
  execFileSync("git", ["apply", "--index", "--summary", "--apply", "-"], {
    cwd: harness,
    input: patch,
    encoding: "utf8",
  })
