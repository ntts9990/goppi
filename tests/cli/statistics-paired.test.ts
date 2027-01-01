import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv"
import { afterEach, describe, expect, it } from "vitest"
import { runCli } from "../../src/cli/run.js"
import { ExternalPairedInputSchema } from "../../src/measurement/common-paired.js"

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

  it.each([
    ["common-one-rule-v1.json", "v1", "fixed_sample_unasserted"],
    ["common-blank-one-rule-v3.json", "v3", "primary_unavailable, fixed_sample_unasserted"],
    [
      "common-one-case-blank-all-rules-v3.json",
      "v3",
      "insufficient_cases, primary_unavailable, independent_units_unasserted, sign_flip_invariance_unasserted, fixed_sample_unasserted, pre_outcome_uniform_sampling_unasserted",
    ],
  ])("names every blocking reason of %s in JSON and text", async (name, version, reasons) => {
    const { fixture, root, input, policy } = await fixtureFiles(name)
    const command = ["run", "statistics-paired", "--input", input, "--policy", policy]
    const json = await cli([...command, "--json"], root)
    expect(json.exit).toBe(0)
    const report = JSON.parse(json.output).data
    expect(report.schema).toBe(`goppi_eosa.paired_binary_common_report.${version}`)
    expect(report.result).toEqual(fixture.expected)
    const human = await cli([...command, "--human"], root)
    expect(human.exit).toBe(0)
    expect(human.output).toContain(`Optional paired statistics: not_measured (${reasons})\n`)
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

async function externalPair(independent = true) {
  const { fixture, root, input, policy } = await fixtureFiles("common-12-v1.json")
  const record = {
    schema: "goppi_eosa.paired_binary_common_input.v2",
    stage: "held_out",
    split: "confirm",
    source: "external",
    one_means: "pass",
    mixed_order_kept: null,
    primary_repeat_index: 0,
    additional_repeat_slots_excluded: 4,
    cases: ["one", "two"].map((case_id) => ({
      case_id,
      baseline: { status: "observed", value: 0, run: null },
      candidate: { status: "observed", value: 1, run: null },
    })),
  }
  await writeFile(
    policy,
    JSON.stringify({
      ...fixture.policy,
      independent_units: independent,
      bootstrap_replicates: 64,
      bootstrap_indices: Array.from({ length: 64 }, (_, i) => [i % 2, Math.floor(i / 2) % 2]),
    }),
  )
  const command = ["run", "statistics-paired", "--input", input, "--policy", policy]
  return {
    record,
    human: () => cli([...command, "--human"], root),
    run: async (text: string) => {
      await writeFile(input, text)
      const result = await cli([...command, "--json"], root)
      return { exit: result.exit, ...JSON.parse(result.output) }
    },
  }
}
describe("external common input before statistics", () => {
  it("accepts two distinct UTF-8 cases and refuses ambiguous or unpaired text", async () => {
    const { record, run } = await externalPair()
    const valid = JSON.stringify(record)
    expect(await run(valid)).toMatchObject({
      exit: 0,
      data: { result: { state: "measured", direction: "positive" } },
    })
    expect(await run(valid.replace('"two"', '"한글\\ud83d\\ude00"'))).toMatchObject({ exit: 0 })
    for (const invalid of [
      valid.replace('"two"', '"\\ud800"'),
      valid.replace('"run":null', '"run":"\\udc00"'),
      valid.replace('"value":1', '"value":0,"value":1'),
      valid.replace('"value":1', '"value":0,"v\\u0061lue":1'),
    ]) {
      expect(await run(invalid)).toMatchObject({
        exit: 3,
        status: "refused",
        data: { storage_code: "COMMON_PAIRED_INPUT_INVALID" },
      })
    }
    expect(
      ExternalPairedInputSchema.safeParse({
        ...record,
        cases: record.cases.map((item) => ({ ...item, case_id: "one" })),
      }).success,
    ).toBe(false)
  })
  it.each([true, false])(
    "only publishes reasons representable by the declared report and result (independent %s)",
    async (independent) => {
      const { record, run, human } = await externalPair(independent)
      const version = independent ? "v1" : "v3"
      const validator = new AjvJsonSchemaValidator()
      for (const [status, reason] of [
        ["endpoint_failure", "agent_answer"],
        ["missing", "abstained"],
        ["endpoint_failure", "agent_build"],
        ["missing", "unplanned_image"],
      ]) {
        const input = {
          ...record,
          cases: record.cases.map((item, i) =>
            i === 0 ? item : { ...item, baseline: { status, reason, run: null } },
          ),
        }
        expect(ExternalPairedInputSchema.safeParse(input).success).toBe(true)
        const response = await run(JSON.stringify(input))
        if (reason === "agent_build" || reason === "unplanned_image") {
          expect(response).toMatchObject({
            exit: 3,
            status: "refused",
            data: {
              storage_code: "COMMON_PAIRED_RESULT_UNSUPPORTED",
              remediation: expect.stringContaining("eosa statistics-paired"),
            },
          })
          expect(response.data).not.toHaveProperty("result")
          const refusal = await human()
          expect(refusal.exit).toBe(3)
          expect(refusal.output).toBe(
            `goppi run: refused (${response.data.storage_code}, exit 3)\nNext: ${response.data.remediation}\n`,
          )
          continue
        }
        expect(response.exit).toBe(0)
        for (const kind of ["report", "result"]) {
          const value = kind === "report" ? response.data : response.data.result
          expect(value.schema).toBe(`goppi_eosa.paired_binary_common_${kind}.${version}`)
          const schema = JSON.parse(
            await readFile(
              new URL(
                `../../fixtures/exchange-contract/schemas/${value.schema}.schema.json`,
                import.meta.url,
              ),
              "utf8",
            ),
          )
          expect(validator.getValidator(schema)(value)).toMatchObject({ valid: true })
        }
      }
    },
  )
})
