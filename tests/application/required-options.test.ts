import { mkdtemp, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ApplicationError } from "../../src/application/errors.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import {
  exactRunAliasOption,
  parseRequiredOptions,
} from "../../src/application/required-options.js"

const roots: string[] = []
const digest = `sha256:${"a".repeat(64)}`

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function temporaryRoot(label: string) {
  const root = await mkdtemp(join(tmpdir(), `goppi-required-options-${label}-`))
  roots.push(root)
  return root
}

function run(cwd: string, args: readonly string[]) {
  return executeApplicationCommand({
    schema: "goppi.command_request.v1",
    command: "run",
    args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd, env: {}, node_version: process.version, platform: process.platform },
  })
}

function expectUsage(result: Awaited<ReturnType<typeof run>>) {
  expect(result).toMatchObject({
    status: "refused",
    data: { application_code: "CLI_USAGE_INVALID" },
  })
}

describe.each(["run", "config", "evalset inventory"])(
  "required option mechanics for %s",
  (command) => {
    it("accepts reordered required options without normalizing their values", () => {
      expect([
        ...parseRequiredOptions(
          ["--second", "값/ß", "--first", ""],
          ["--first", "--second"],
          command,
        ),
      ]).toEqual([
        ["--second", "값/ß"],
        ["--first", ""],
      ])
      expect([...parseRequiredOptions(["--first", "-"], ["--first"], command)]).toEqual([
        ["--first", "-"],
      ])
    })

    it.each([
      ["missing", ["--first", "one"], ["--first", "--second"]],
      ["odd", ["--first", "one", "--second"], ["--first", "--second"]],
      ["duplicate", ["--first", "one", "--first", "two"], ["--first", "--second"]],
      ["unknown", ["--first", "one", "--other", "two"], ["--first", "--second"]],
      ["flag-looking value", ["--first", "--second"], ["--first"]],
    ])("rejects %s input with the caller usage error", (_label, args, flags) => {
      let thrown: unknown
      try {
        parseRequiredOptions(args, flags, command)
      } catch (cause) {
        thrown = cause
      }
      expect(thrown).toBeInstanceOf(ApplicationError)
      expect(thrown).toMatchObject({
        code: "CLI_USAGE_INVALID",
        context: { command },
      })
    })
  },
)

describe("exact run alias option", () => {
  it.each([
    [["--run", "nightly-1"], "nightly-1"],
    [["--plan", "plan-a", "--run", "a.b_c"], "a.b_c"],
  ])("returns the single valid --run value of %j", (args, alias) => {
    expect(exactRunAliasOption(args)).toBe(alias)
  })

  it.each([
    ["no --run", ["--plan", "plan-a"]],
    ["a missing value", ["--run"]],
    ["a repeated --run", ["--run", "same", "--run", "same"]],
    ["a flag-looking value", ["--run", "--plan"]],
    ["an untrimmed value", ["--run", " nightly"]],
  ])("returns undefined for %s so the caller keeps its own refusal", (_label, args) => {
    expect(exactRunAliasOption(args)).toBeUndefined()
  })
})

describe("required run options at routed command boundaries", () => {
  it.each([
    ["observation", ["restore", "--archive-root", "/tmp/archive"]],
    ["terminal", ["restore-terminal", "--archive-root", "/tmp/archive"]],
    ["store", ["restore-store", "--archive-root", "/tmp/archive"]],
  ])("rejects missing options for %s without creating project state", async (_owner, args) => {
    const cwd = await temporaryRoot("missing")
    expectUsage(await run(cwd, args))
    expect(await readdir(cwd)).toEqual([])
  })

  it.each([
    ["observation", ["restore", "--archive-root", "/tmp/archive", "--archive-root", digest]],
    ["terminal", ["restore-terminal", "--archive-root", "/tmp/archive", "--archive-root", digest]],
    ["store", ["restore-store", "--archive-root", "/tmp/archive", "--archive-root", digest]],
  ])("rejects duplicate options for %s without creating project state", async (_owner, args) => {
    const cwd = await temporaryRoot("duplicate")
    expectUsage(await run(cwd, args))
    expect(await readdir(cwd)).toEqual([])
  })

  it.each([
    ["observation", ["restore", "--archive-root", "/tmp/archive", "--unknown", digest]],
    ["terminal", ["restore-terminal", "--archive-root", "/tmp/archive", "--unknown", digest]],
    ["store", ["restore-store", "--archive-root", "/tmp/archive", "--unknown", digest]],
  ])("rejects unknown options for %s without creating project state", async (_owner, args) => {
    const cwd = await temporaryRoot("unknown")
    expectUsage(await run(cwd, args))
    expect(await readdir(cwd)).toEqual([])
  })

  it.each([
    ["observation", ["restore", "--archive-root", "--archive", "--archive", digest]],
    ["terminal", ["restore-terminal", "--archive-root", "--closure", "--closure", digest]],
    ["store", ["restore-store", "--archive-root", "--archive", "--archive", digest]],
  ])("rejects flag-looking values for %s without creating project state", async (_owner, args) => {
    const cwd = await temporaryRoot("flag-value")
    expectUsage(await run(cwd, args))
    expect(await readdir(cwd)).toEqual([])
  })

  it.each([
    ["observation", (output: string) => ["archive", "--run", "one", "--run", output]],
    [
      "terminal",
      (output: string) => [
        "archive-terminal",
        "--run",
        "one",
        "--run",
        output,
        "--writers-quiesced",
      ],
    ],
    ["store", (output: string) => ["archive-store", "--unknown", output, "--writers-quiesced"]],
  ])("rejects malformed %s archive options before output creation", async (_owner, args) => {
    const cwd = await temporaryRoot("archive-source")
    const parent = await temporaryRoot("archive-parent")
    const output = join(parent, "new-output")
    expectUsage(await run(cwd, args(output)))
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readdir(cwd)).toEqual([])
  })

  it.each([
    ["observation", ["restore", "--archive", digest, "--archive-root", "/missing/한글"]],
    ["terminal", ["restore-terminal", "--closure", digest, "--archive-root", "/missing/한글"]],
    ["store", ["restore-store", "--archive", digest, "--archive-root", "/missing/한글"]],
  ])("accepts reordered Unicode values at the parser boundary for %s", async (_owner, args) => {
    const cwd = await temporaryRoot("reordered")
    const result = await run(cwd, args)
    expect(result).toMatchObject({ status: "refused" })
    expect(result.data).not.toMatchObject({ application_code: "CLI_USAGE_INVALID" })
    expect(await readdir(cwd)).toEqual([])
  })
})
