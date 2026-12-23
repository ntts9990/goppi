import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { runCli } from "../../src/cli/run.js"

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true })
})

async function fixtureFiles(name: string) {
  const fixture = JSON.parse(
    await readFile(new URL(`../../fixtures/statistics-contract/${name}`, import.meta.url), "utf8"),
  )
  const root = await mkdtemp(join(tmpdir(), "goppi-common-stats-"))
  directories.push(root)
  const input = join(root, "input.json")
  const policy = join(root, "policy.json")
  await writeFile(input, `${JSON.stringify(fixture.input)}\n`)
  await writeFile(policy, `${JSON.stringify(fixture.policy)}\n`)
  return { fixture, root, input, policy }
}

async function cli(args: string[], cwd: string) {
  const output: string[] = []
  const errors: string[] = []
  const exit = await runCli(args, {
    cwd,
    env: {},
    platform: process.platform,
    nodeVersion: process.version,
    stdout: (text) => output.push(text),
    stderr: (text) => errors.push(text),
  })
  return { exit, output: output.join(""), errors: errors.join("") }
}

describe("installed-compatible optional paired CLI", () => {
  it("reads a separate common input and reports its raw file identities", async () => {
    const { fixture, root, input, policy } = await fixtureFiles("common-12-v1.json")
    const result = await cli(
      ["run", "statistics-paired", "--input", input, "--policy", policy, "--json"],
      root,
    )
    expect(result.exit).toBe(0)
    expect(result.errors).toBe("")
    const envelope = JSON.parse(result.output)
    const report = envelope.data
    expect(report.result).toEqual(fixture.expected)
    expect(report.result.direction).toBe("positive")
    expect(report.schema).toBe("goppi_eosa.paired_binary_common_report.v1")
    expect(report.source).toEqual({
      kind: "operator_supplied",
      identity: `sha256:${createHash("sha256")
        .update(await readFile(input))
        .digest("hex")}`,
      identity_scope: "input_file_bytes",
      portable_content_verified: false,
      authentication: "not_independently_verified",
    })
    expect(report.policy.file_sha256).toBe(
      `sha256:${createHash("sha256")
        .update(await readFile(policy))
        .digest("hex")}`,
    )
    expect(envelope.human_review).toBe("required")
    expect(envelope.merge_authorized).toBe(false)
    const human = await cli(
      ["run", "statistics-paired", "--input", input, "--policy", policy, "--human"],
      root,
    )
    expect(human.exit).toBe(0)
    expect(human.output).toContain("Candidate minus baseline effect")
    expect(human.output).toMatch(
      /^Percentile interval \(0\.95\): \[.+, .+\]\. With few cases, it does not guarantee the stated level\.$/mu,
    )
    expect(human.output).toContain("Human review is required")
  })

  it("refuses a wrong matrix without changing the old paired path", async () => {
    const { root, input, policy } = await fixtureFiles("common-12-v1.json")
    const value = JSON.parse(await readFile(policy, "utf8"))
    value.bootstrap_indices[0][0] = -1
    await writeFile(policy, JSON.stringify(value))
    const result = await cli(
      ["run", "statistics-paired", "--input", input, "--policy", policy, "--json"],
      root,
    )
    expect(result.exit).toBe(3)
    expect(JSON.parse(result.output)).toMatchObject({
      status: "refused",
      data: { storage_code: "COMMON_PAIRED_INPUT_INVALID" },
    })
  })

  it("refuses a policy document beyond the fixed depth", async () => {
    const { root, input, policy } = await fixtureFiles("common-12-v1.json")
    await writeFile(policy, `${"[".repeat(17)}0${"]".repeat(17)}`)
    const result = await cli(
      ["run", "statistics-paired", "--input", input, "--policy", policy, "--json"],
      root,
    )
    expect(result.exit).toBe(3)
  })

  it("refuses alpha when its confidence tails cannot be represented", async () => {
    const { root, input, policy } = await fixtureFiles("common-12-v1.json")
    const value = JSON.parse(await readFile(policy, "utf8"))
    value.alpha = 5e-324
    await writeFile(policy, JSON.stringify(value))
    const result = await cli(
      ["run", "statistics-paired", "--input", input, "--policy", policy, "--json"],
      root,
    )
    expect(result.exit).toBe(3)
    expect(JSON.parse(result.output).data.storage_code).toBe("COMMON_PAIRED_INPUT_INVALID")
  })

  it("refuses an input file beyond the common byte limit", async () => {
    const { root, input, policy } = await fixtureFiles("common-12-v1.json")
    await writeFile(input, " ".repeat(8_388_609))
    const result = await cli(
      ["run", "statistics-paired", "--input", input, "--policy", policy, "--json"],
      root,
    )
    expect(result.exit).toBe(3)
    expect(JSON.parse(result.output).data.storage_code).toBe("COMMON_PAIRED_INPUT_INVALID")
  })
})
