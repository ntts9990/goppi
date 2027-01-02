import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { checkComparison, checkGrades, observations, plan, policy } from "./scenario.mjs"

const cli = resolve(import.meta.dirname, "../../dist/cli.mjs")
const cwd = mkdtempSync(join(tmpdir(), "library-replay-"))
function save(name, data) {
  writeFileSync(join(cwd, name), JSON.stringify(data), { mode: 0o600 })
}
function run(command, ...args) {
  return JSON.parse(execFileSync(command, [...args, "--json"], { cwd, encoding: "utf8" }))
}
const goppi = (...args) => run(process.execPath, cli, "assessment", ...args).data
const assessment = ["--assessment", plan.id]

try {
  // Discover a missing local installation before starting the 108 submissions.
  execFileSync("eosa", ["pair-binary", "--help"], { cwd })
  save("policy.json", policy)
  save("plan.json", plan)
  goppi("paired-seal", "--spec", "plan.json")
  const observed = observations()
  for (const { arm, repeat, case_id, answer } of observed) {
    save("submission.json", {
      schema: "goppi.external_paired_submission.v1",
      artifact_kind: "final_answer",
      answer,
    })
    goppi(
      "paired-submit",
      ...assessment,
      "--arm",
      arm,
      "--repeat",
      String(repeat),
      "--case",
      case_id,
      "--input",
      "submission.json",
    )
  }
  goppi("paired-grade", ...assessment)
  const report = goppi("paired-show", ...assessment)
  const path = resolve(cwd, report.pair_binary_input_path)
  const input = JSON.parse(readFileSync(path, "utf8"))
  const totals = checkGrades(observed, report, input)
  const result = run("eosa", "pair-binary", "--input", path, "--policy", "policy.json")
  checkComparison(result, input)

  console.log(
    `Goppi | ${report.counts.observed} observed, ${report.evidence_grade}, ${report.grader_isolation}`,
  )
  for (const [i, { baseline, candidate }] of totals.entries())
    console.log(`Repeat ${i} | baseline ${baseline}/27 → candidate ${candidate}/27`)
  console.log("A | both block all 5 revoked reads (403), including mixed summaries and caches")
  console.log(
    "B | source stays available, summary and cache change from stale (409) to 200 and 200 hit",
  )
  const a = result.accounting
  const t = a.primary_transitions
  console.log(
    `Eosa | repeat 0: ${t.complete_pair_count} pairs, ${t.zero_to_one} improved, ${t.one_to_one} both passed, ${t.one_to_zero} regressed, ${t.zero_to_zero} both failed`,
  )
  console.log(
    `Repeat 1 | ${a.additional_repeats.reported} observations excluded from primary comparison`,
  )
  console.log(`${result.status} / ${result.reason} | no effect, interval or p-value`)
  console.log(`Product acceptance on hold | human review ${report.human_review}`)
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
