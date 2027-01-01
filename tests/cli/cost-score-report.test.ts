import { createHash } from "node:crypto"
import { chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { runCli } from "../../src/cli/run.js"
import { aaRun, costScoreRecords, submittedRun } from "../measurement/cost-score-fixture.js"

let files = ""
let cwd = ""
beforeEach(async () => {
  files = await mkdtemp(join(tmpdir(), "goppi-cost-score-"))
  cwd = await mkdtemp(join(tmpdir(), "goppi-cost-score-cwd-"))
})
afterEach(async () => {
  for (const directory of [files, cwd]) await rm(directory, { recursive: true, force: true })
})

async function report(...args: readonly string[]) {
  const output: string[] = []
  const errors: string[] = []
  const exit = await runCli(["report", ...args], {
    cwd,
    env: {},
    platform: process.platform,
    nodeVersion: process.version,
    stdout: (text) => output.push(text),
    stderr: (text) => errors.push(text),
  })
  return { exit, output: output.join(""), errors: errors.join("") }
}

async function save(content: string) {
  const path = join(files, "records.json")
  await writeFile(path, content)
  return path
}

const readDocument = () =>
  readFile(new URL("../../docs/COST_SCORE_REPORT.md", import.meta.url), "utf8")

/** The fenced blocks of one language in the document that describes the format. */
async function documented(language: string): Promise<string[]> {
  return [...(await readDocument()).matchAll(/^```(\w+)\n(.*?)^```$/gmsu)].flatMap(
    ([, name, body]) => (name === language && body !== undefined ? [body] : []),
  )
}

describe("goppi report --cost-records", () => {
  it("gives the documented report for the documented records, without a project", async () => {
    const [records = ""] = await documented("json")
    const path = await save(records)
    const human = await report("--cost-records", path, "--human")
    expect(human).toMatchObject({ exit: 0, errors: "" })
    const table = (await readDocument()).match(/^\| Case \| Repeat \|.*\n(?:\|.*\n)+/mu)?.[0] ?? ""
    expect(table.split("\n")).toHaveLength(7)
    const excerpts = await documented("text")
    expect(excerpts).toHaveLength(2)
    for (const excerpt of [table, ...excerpts]) expect(human.output).toContain(excerpt)

    const json = await report("--cost-records", path, "--json")
    expect(json).toMatchObject({ exit: 0, errors: "" })
    const { data, ...envelope } = JSON.parse(json.output)
    expect(envelope).toMatchObject({
      status: "success",
      human_review: "required",
      merge_authorized: false,
    })
    expect(data).toMatchObject({
      schema: "goppi.cost_score_report.v1",
      records: { file_sha256: `sha256:${createHash("sha256").update(records).digest("hex")}` },
      pairs: {
        higher_score: {
          candidate: {
            cost: { more_and_not_higher_at_limit: 1 },
            cost_and_time: { not_higher_at_limits: 1 },
          },
        },
      },
    })
    expect(human.output).toBe(data.markdown)
    expect(data.limitations).toEqual([
      "records_operator_supplied_not_authenticated",
      "scores_read_from_records_not_graded",
      "no_interval_or_test_computed",
      "cases_not_combined",
      "no_approval_authority",
    ])
    expect(await readdir(cwd)).toEqual([])
    const { cost, time, cost_and_time } = data.pairs.higher_score.candidate
    const tables = (await readDocument()).split("| Code | Meaning |").slice(1)
    const documentedCodes = tables.map((table) =>
      [...table.matchAll(/^\| `(\w+)` \|/gmu)].map(([, code]) => code),
    )
    expect(documentedCodes).toEqual([Object.keys(cost), Object.keys(cost_and_time)])
    expect(Object.keys(time)).toEqual(Object.keys(cost))
  })

  it("explains the two labels in the report and in the document with the same words", async () => {
    const [records = ""] = await documented("json")
    const { output } = await report("--cost-records", await save(records), "--human")
    const labels = [...output.matchAll(/^- (`\w+`): (\w)(.*)$/gmu)]
    expect(labels.map(([, label]) => label)).toEqual([
      "`operator_declared_unverified`",
      "`runner_reported_estimate`",
    ])
    const document = await readDocument()
    for (const [, label, first = "", rest] of labels)
      expect(document).toContain(`| ${label} | ${first.toUpperCase()}${rest} |`)
  })

  it.each<[string, object, string[], string]>([
    [
      "an unknown field and a stronger label",
      [aaRun({ note: "SECRET" }), submittedRun({}, { provenance: "verified" })],
      ["runs[0].note", "runs[1].execution.provenance"],
      "A field is absent, unknown, or has a value that the record format does not allow.",
    ],
    [
      "two runs in one slot",
      [aaRun(), aaRun()],
      ["runs[1]"],
      "Only one run can have the same case, arm and repeat.",
    ],
  ])("refuses %s, names the fields and shows no value", async (_name, runs, fields, rule) => {
    const path = await save(JSON.stringify(costScoreRecords(runs as object[])))
    const refused = await report("--cost-records", path, "--json")
    expect(refused.exit).toBe(3)
    expect(refused.output).not.toContain("SECRET")
    const { status, code, data } = JSON.parse(refused.output)
    expect([status, code]).toEqual(["refused", "COMMAND_INPUT_INVALID"])
    expect(data).toEqual({
      failure_code: "COST_SCORE_RECORDS_INVALID",
      invalid_fields: fields,
      remediation: `${rule} Correct the named fields. Record format: https://github.com/ntts9990/goppi/blob/main/docs/COST_SCORE_REPORT.md`,
    })
    const human = await report("--cost-records", path, "--human")
    expect(human).toMatchObject({ exit: 3 })
    expect(human.output).toContain(`Invalid fields: ${fields.join(", ")}\n`)
  })

  it("reads a file of 8,388,608 bytes and refuses one more byte", async () => {
    const records = JSON.stringify(costScoreRecords([aaRun()]))
    const largest = await report("--cost-records", await save(records.padEnd(8_388_608)), "--json")
    expect(largest.exit).toBe(0)
    const refused = await report("--cost-records", await save(records.padEnd(8_388_609)), "--json")
    expect(refused.exit).toBe(3)
    expect(refused.output).toContain("COST_SCORE_FILE_UNREADABLE")
    expect(refused.output).toContain("more than 8,388,608 bytes")
  })

  it("refuses a file that it cannot read as one stable JSON file", async () => {
    const target = await save(JSON.stringify(costScoreRecords([aaRun()])))
    const link = join(files, "link.json")
    await symlink(target, link)
    const broken = join(files, "broken.json")
    await writeFile(broken, "SECRET")
    const latin = join(files, "latin.json")
    await writeFile(latin, Buffer.from('{"SECRET":"\u00e9"}', "latin1"))
    const cases: [string, string][] = [
      [link, "The path is a symbolic link. Give the path of the file itself."],
      [broken, "The file is not complete JSON in UTF-8. Make the file again. Record format: "],
      [latin, "The file is not complete JSON in UTF-8. Make the file again. Record format: "],
      [files, "The path is not a regular file, or the file has more than 8,388,608 bytes. Give"],
      [join(files, "absent.json"), "There is no file at this path. Check the path."],
      [join(target, "absent.json"), "There is no file at this path. Check the path."],
    ]
    // The superuser can read a file without read permission.
    if (process.getuid?.() !== 0) {
      const locked = join(files, "locked.json")
      await writeFile(locked, "SECRET")
      await chmod(locked, 0)
      cases.push([locked, "Goppi has no permission to read this file. Give your user read"])
    }
    for (const [path, reason] of cases) {
      const refused = await report("--cost-records", path, "--human")
      expect(refused.exit).toBe(3)
      expect(refused.output).toContain("refused (COST_SCORE_FILE_UNREADABLE)")
      expect(refused.output).toContain(`Remediation: ${reason}`)
      expect(refused.output).not.toContain("SECRET")
    }
  })

  it.each([
    ["a later version of the format", { schema: "goppi.cost_score_records.v2", more: 1 }],
    ["a file of another kind", { schema: "goppi.local_run_view.v6", classification: "improved" }],
    ["a file without a format name", { schema: undefined }],
  ])("refuses %s, and does not advise to change only the name", async (_name, change) => {
    const path = await save(JSON.stringify({ ...costScoreRecords([aaRun()]), ...change }))
    const refused = await report("--cost-records", path, "--human")
    expect(refused).toMatchObject({ exit: 3 })
    expect(refused.output).toBe(
      "goppi report: refused (COST_SCORE_RECORDS_INVALID)\nInvalid fields: schema\nRemediation: This version of Goppi reads only the format goppi.cost_score_records.v1. Make the file again in this format. Do not change only the format name. Record format: https://github.com/ntts9990/goppi/blob/main/docs/COST_SCORE_REPORT.md\n",
    )
  })

  it("refuses other arguments and names the form to use", async () => {
    const path = await save(JSON.stringify(costScoreRecords([aaRun()])))
    for (const args of [
      ["--cost-records"],
      ["--cost-records", "records.json"],
      ["--cost-records", path, "--cost-records", path],
      ["--run", "a", "--cost-records", path],
    ]) {
      const refused = await report(...args, "--human")
      expect(refused.exit).toBe(3)
      expect(refused.output).toBe(
        "goppi report: refused (COST_SCORE_USAGE_INVALID)\nRemediation: Give one absolute path: goppi report --cost-records <absolute-records.json> --human\n",
      )
    }
  })
})
