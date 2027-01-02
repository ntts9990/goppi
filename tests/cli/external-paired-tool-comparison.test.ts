import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import {
  nativeAaDigest,
  nativeAaTag,
} from "../../src/application/local-aa/native-authentication.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"

const verifier = `const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value:r.task.assistant_output===r.material.private_material}}))`
const provenance = "operator_declared_unverified"
const directory = ".goppi/external-paired/pair-a"
type Declared = { name?: string; version?: string; model?: string }
/** One entry for each submission of an arm; "v1" is a submission that cannot declare a tool. */
type Submission = Declared | "v1" | "format_error"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function cli(root: string, ...args: string[]) {
  let stdout = ""
  const exit = await runCli(
    ["assessment", ...args],
    {
      cwd: root,
      env: {},
      platform: process.platform,
      nodeVersion: process.version,
      stdout: (text) => {
        stdout += text
      },
      stderr: () => {},
    },
    createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: createLocalCommandPort({}),
    }),
  )
  return { exit, stdout }
}
const grade = (root: string, format = "--json") =>
  cli(root, "paired-grade", "--assessment", "pair-a", format)
const stored = (root: string, file: string) => readFile(join(root, directory, file), "utf8")

/** Submits each arm's list to the slots one/0, one/1, two/0, two/1 in this order. */
async function submitted(arms: { baseline: Submission[]; candidate: Submission[] }) {
  const root = await mkdtemp(join(tmpdir(), "goppi-external-tools-"))
  roots.push(root)
  const write = (path: string, value: unknown) =>
    writeFile(join(root, path), JSON.stringify(value), { mode: 0o600 })
  await write("plan.json", {
    schema: "goppi.external_paired_plan.v1",
    id: "pair-a",
    baseline_commit: "a".repeat(40),
    candidate_commit: "b".repeat(40),
    repeats: 2,
    cases: ["one", "two"].map((case_id) => ({
      case_id,
      instruction: "Write the exact answer.",
      private_material: case_id,
      verifier_source: verifier,
      control_pass: case_id,
      control_fail: "wrong",
    })),
  })
  expect((await cli(root, "paired-seal", "--spec", "plan.json", "--json")).exit).toBe(0)
  for (const arm of ["baseline", "candidate"] as const)
    for (const [index, submission] of arms[arm].entries()) {
      const case_id = index < 2 ? "one" : "two"
      const text = arm === "candidate" ? case_id : "wrong"
      const v2 = {
        schema: "goppi.external_paired_submission.v2",
        case_id,
        arm,
        repeat_index: index % 2,
        artifact: { kind: "final_answer", text },
      }
      const value =
        submission === "v1"
          ? {
              schema: "goppi.external_paired_submission.v1",
              artifact_kind: "final_answer",
              answer: text,
            }
          : submission === "format_error"
            ? { ...v2, tool: { provenance, name: "some-cli", version: "1", model: "" } }
            : { ...v2, tool: { provenance, name: "some-cli", version: "1", ...submission } }
      await write("submission.json", value)
      const slot = ["--case", case_id, "--arm", arm, "--repeat", String(index % 2)]
      const input = ["--input", "submission.json", "--json"]
      const { exit } = await cli(root, "paired-submit", "--assessment", "pair-a", ...slot, ...input)
      expect(exit).toBe(submission === "format_error" ? 3 : 0)
    }
  return root
}

const a = { model: "vendor/a" }

describe("declared tool comparison through the CLI", () => {
  it("shows a difference and changes no result, exit code or eosa input", async () => {
    const root = await submitted({
      baseline: [a, "format_error"],
      candidate: [{ model: "Vendor/A" }],
    })
    const human = await grade(root, "--human")
    expect(human.exit).toBe(0)
    expect(human.stdout).toContain(
      '\n  Declared model: DIFFERENT. Baseline: "vendor/a" (1). Candidate: "Vendor/A" (1).\n',
    )
    const report = JSON.parse(await stored(root, "report.json"))
    expect(report.tool_comparison).toMatchObject({
      provenance,
      name: { status: "same" },
      version: { status: "same" },
      model: { status: "different" },
    })
    const json = await grade(root)
    expect(JSON.parse(json.stdout).data).toEqual(report)

    // The same answers without any declaration give the same results and eosa input files.
    const plain = await submitted({ baseline: ["v1", "format_error"], candidate: ["v1"] })
    expect((await grade(plain)).exit).toBe(human.exit)
    const plainReport = JSON.parse(await stored(plain, "report.json"))
    expect(plainReport).not.toHaveProperty("tool_comparison")
    expect(plainReport.counts).toEqual(report.counts)
    for (const file of ["common-input.json", "pair-binary-input.json"])
      expect(await stored(root, file)).toBe(await stored(plain, file))
  })

  it("reads a report from before the comparison without a change", async () => {
    const root = await submitted({ baseline: [{}], candidate: [{}] })
    await grade(root)
    const { tool_comparison, ...earlier } = JSON.parse(await stored(root, "report.json"))
    expect(tool_comparison).toBeDefined()
    const bytes = await reseal(root, earlier)
    for (const command of ["paired-show", "paired-grade"]) {
      const { exit, stdout } = await cli(root, command, "--assessment", "pair-a", "--json")
      expect(exit).toBe(0)
      expect(`${canonicalJson(JSON.parse(stdout).data)}\n`).toBe(bytes)
      const human = await cli(root, command, "--assessment", "pair-a", "--human")
      expect(human.stdout).not.toContain("Declared")
      expect(human.stdout).toContain("\n  Baseline: 4 planned; passed 0; failed 1; missing 3; ")
    }
    expect(await stored(root, "report.json")).toBe(bytes)
  })
})

/** Signs a changed report, as the release that wrote it did. */
async function reseal(root: string, report: Record<string, unknown>): Promise<string> {
  const key = await loadLocalIntegrityKey(root, { create: false })
  const { content_digest: _digest, authentication_tag: _tag, ...payload } = report
  const value = { ...payload, content_digest: nativeAaDigest("external-paired-report", payload) }
  const authentication_tag = nativeAaTag("external-paired-report-auth", value, key)
  const bytes = `${canonicalJson({ ...value, authentication_tag })}\n`
  await writeFile(join(root, directory, "report.json"), bytes, { mode: 0o600 })
  return bytes
}
