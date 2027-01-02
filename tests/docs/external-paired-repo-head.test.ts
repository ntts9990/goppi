import { readFile } from "node:fs/promises"
import { expect, it } from "vitest"

import {
  REPO_HEAD_BUNDLE_REFUSALS,
  REPO_HEAD_ROW_REASONS,
  REPO_HEAD_RUN_REASONS,
  REPO_HEAD_TREE_REFUSALS,
  RepoHeadCaseSchema,
  type RepoHeadObservation,
} from "../../src/application/offline-assessment/repo-head-contract.js"
import { REPO_HEAD_DOCKER_CLI_TIMEOUT_MS } from "../../src/application/offline-assessment/repo-head-grader.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"

/** The rows of the Markdown table that starts with this header line, as lists of cells. */
function tableRows(document: string, header: string): string[][] {
  const lines = document.split("\n")
  const start = lines.indexOf(header)
  expect(start, header).toBeGreaterThanOrEqual(0)
  const rows: string[][] = []
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break
    rows.push(line.split("|").slice(1, -1))
  }
  return rows
}

const codes = (text: string) => [...text.matchAll(/`([a-z_]+)`/g)].map((match) => match[1] ?? "")

// Another program calculates a result again from these codes, so a document that names fewer
// codes, or a code that Goppi does not write, gives that program an incorrect list.
it("names each reason of a repo_head row, and no other code, in the two documents", async () => {
  const assessment = await readFile("docs/EXTERNAL_PAIRED_ASSESSMENT.md", "utf8")
  const format = await readFile("docs/EXTERNAL_SUBMISSION_FORMAT.md", "utf8")

  const byStatus = new Map(
    tableRows(assessment, "| Status | `reason` |").map((cells) => [
      codes(cells[0] ?? "")[0],
      codes(cells[1] ?? ""),
    ]),
  )
  expect([...byStatus.keys()]).toEqual([
    "observed",
    "build_failure",
    "infrastructure_failure",
    "grader_failure",
    "format_error",
  ])
  // A tree refusal is a reason of a format error. The other document lists those.
  const run = new Set<string>(REPO_HEAD_RUN_REASONS)
  const tree = new Set<string>(REPO_HEAD_TREE_REFUSALS)
  const stated = [...byStatus.values()].flat()
  expect(new Set(stated).size).toBe(stated.length)
  expect([...stated].sort()).toEqual(
    [...new Set(REPO_HEAD_ROW_REASONS)].filter((code) => run.has(code) || !tree.has(code)).sort(),
  )
  // The two codes that separate a time limit from each other end.
  expect(byStatus.get("build_failure")).toContain("build_time_limit")
  expect(byStatus.get("observed")).toContain("exercise_time_limit")
  // After a good build no reason that a program can cause takes the value away.
  expect(byStatus.get("observed")).toContain("program_not_started")

  const refused = tableRows(format, "| Reason | Cause |").flatMap((cells) => codes(cells[0] ?? ""))
  expect([...refused].sort()).toEqual([...REPO_HEAD_TREE_REFUSALS].sort())
  const invalid = tableRows(format, "| Failure code | Cause |").find((cells) =>
    (cells[0] ?? "").includes("EXTERNAL_PAIRED_BUNDLE_INVALID"),
  )
  expect(codes(invalid?.[1] ?? "").filter((code) => code !== "commit")).toEqual([
    ...REPO_HEAD_BUNDLE_REFUSALS,
  ])
})

const exercise = (id: string, stdin = "") => ({ id, argv: ["./out/answer"], stdin })
const repoCase = {
  case_id: "calc",
  grader: "repo_head",
  instruction: "Build out/answer.",
  private_material: "",
  verifier_source: "// not run here",
  image: `node@sha256:${"ab".repeat(32)}`,
  exercises: [exercise("one")],
  control_submission: {
    build_script: "build.sh",
    files: [{ path: "build.sh", text: "#!/bin/sh\n", executable: true }],
  },
  control_fail_observation: "{}",
}
const sealable = (change: object) =>
  RepoHeadCaseSchema.safeParse({ ...repoCase, ...change }).success

it("states the default and the two ends of each limit as the plan takes them", async () => {
  const assessment = await readFile("docs/EXTERNAL_PAIRED_ASSESSMENT.md", "utf8")
  const rows = tableRows(assessment, "| Field | Default | Permitted values |")
  const defaults: Record<string, number> = RepoHeadCaseSchema.parse(repoCase).limits
  expect(rows.map((cells) => codes(cells[0] ?? "")[0]).sort()).toEqual(Object.keys(defaults).sort())
  const number = (text: string) => Number(text.replaceAll(",", "").trim())
  for (const cells of rows) {
    const field = codes(cells[0] ?? "")[0] ?? ""
    const [least, most] = (cells[2] ?? "").split(" to ").map(number)
    expect(defaults[field], field).toBe(number(cells[1] ?? ""))
    const takes = (value: number | undefined) => sealable({ limits: { [field]: value } })
    // The plan takes each end, and it refuses the next value.
    expect([field, takes(least), takes(most)]).toEqual([field, true, true])
    expect([field, takes((least ?? 0) - 1), takes((most ?? 0) + 1)]).toEqual([field, false, false])
  }
})

it("shows the observation in the form that the verifier gets", async () => {
  const assessment = await readFile("docs/EXTERNAL_PAIRED_ASSESSMENT.md", "utf8")
  // The type is the grader's own, so a field that it adds or renames reaches this document.
  const observation: RepoHeadObservation = {
    schema: "goppi.repo_head_observation.v1",
    exercises: [
      { id: "small", exit_code: 0, signal: null, stdout_base64: "NQo=", stderr_base64: "" },
    ],
  }
  expect(assessment).toContain(`\n${canonicalJson(observation)}\n`)
  expect(assessment.replace(/\s+/g, " ")).toContain(
    `That start has its own limit of ${REPO_HEAD_DOCKER_CLI_TIMEOUT_MS / 1_000} seconds.`,
  )
})

it("states the limits of the exercises as the plan takes them", async () => {
  const assessment = await readFile("docs/EXTERNAL_PAIRED_ASSESSMENT.md", "utf8")
  // A sentence can go across two lines of the file.
  const prose = assessment.replace(/\s+/g, " ")
  expect(assessment).toContain("| `exercises` | 1 to 16 exercises.")
  const exercises = (count: number) =>
    Array.from({ length: count }, (_, index) => exercise(`e${index}`))
  expect([0, 1, 16, 17].map((count) => sealable({ exercises: exercises(count) }))).toEqual([
    false,
    true,
    true,
    false,
  ])

  expect(prose).toContain("`stdin` can have a maximum of 16,384 bytes.")
  // The limit counts bytes: 8,192 characters of two bytes are at the limit.
  expect(
    ["a".repeat(16_384), "a".repeat(16_385), "é".repeat(8_192), `${"é".repeat(8_192)}a`].map(
      (stdin) => sealable({ exercises: [exercise("one", stdin)] }),
    ),
  ).toEqual([true, false, true, false])

  expect(prose).toContain(
    "The output limits of all exercises of a case can be a maximum of 524,288 bytes together.",
  )
  const together = (count: number, exercise_output_bytes: number) =>
    sealable({ exercises: exercises(count), limits: { exercise_output_bytes } })
  expect([together(16, 32_768), together(16, 32_769), together(2, 262_144)]).toEqual([
    true,
    false,
    true,
  ])
  expect(together(2, 262_145)).toBe(false)
})
