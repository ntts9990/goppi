import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { z } from "zod"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { nativeAaTag } from "../../src/application/local-aa/native-authentication.js"
import { SUBMISSION_FIELDS } from "../../src/application/offline-assessment/external-paired-refusals.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import {
  ExternalPairedSubmissionSchema,
  ExternalPairedSubmissionV2Schema,
} from "../../src/contracts/external-paired-submission.js"

const verifier = `const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value:r.task.assistant_output===r.material.private_material}}))`
const provenance = "operator_declared_unverified"
const tool = { provenance, name: "some-cli", version: "1.2.3" }
const NEW_ID = "seal the plan again with a new ID and submit all answers there"
const CLOSES = "Do this before you run paired-grade, because it closes every empty slot."

let root = ""
const write = (path: string, value: unknown) =>
  writeFile(join(root, path), typeof value === "string" ? value : JSON.stringify(value), {
    mode: 0o600,
  })
async function seal(id: string) {
  await write("plan.json", {
    schema: "goppi.external_paired_plan.v1",
    id,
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
  expect((await cli("paired-seal", "--spec", "plan.json", "--json")).exit).toBe(0)
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "goppi-refusal-advice-"))
  await seal("pair-a")
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function cli(...args: string[]) {
  let text = ""
  const add = (part: string) => {
    text += part
  }
  const exit = await runCli(
    ["assessment", ...args],
    {
      cwd: root,
      env: {},
      platform: process.platform,
      nodeVersion: process.version,
      stdout: add,
      stderr: add,
    },
    createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: createLocalCommandPort({}),
    }),
  )
  return { exit, text }
}

const file = (change: object = {}) => ({
  schema: "goppi.external_paired_submission.v2",
  case_id: "one",
  arm: "candidate",
  repeat_index: 0,
  artifact: { kind: "final_answer", text: "one" },
  tool,
  ...change,
})
type SlotOptions = { id?: string; caseId?: string; repeat?: number }
async function submit(
  body: unknown,
  { id = "pair-a", caseId = "one", repeat = 0 }: SlotOptions = {},
) {
  await write("submission.json", body)
  const slot = ["--case", caseId, "--arm", "candidate", "--repeat", String(repeat)]
  const args = ["paired-submit", "--assessment", id, ...slot, "--input", "submission.json"]
  const { exit, text } = await cli(...args, "--json")
  const data = JSON.parse(text).data
  return { exit, text, data, code: data.failure_code, advice: data.remediation, args }
}
const FORMAT = "EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID"

describe("the advice of a refused submission", () => {
  it("does not offer a used slot again after a format error", async () => {
    const refused = await submit(file({ tool: { ...tool, model: "" } }))
    expect([refused.exit, refused.code]).toEqual([3, FORMAT])
    expect(refused.data.invalid_fields).toEqual(["tool.model"])
    expect(refused.advice).toContain("You cannot submit this slot again.")
    expect(refused.advice).toContain(CLOSES)
    expect(refused.advice).toContain(NEW_ID)

    const corrected = await submit(file())
    expect([corrected.exit, corrected.code]).toEqual([3, "IMMUTABLE_CONFLICT"])
    expect(corrected.advice).toContain("already has a format error from an earlier file")
    expect(corrected.data).not.toHaveProperty("invalid_fields")
    // Both ways that the advice names work.
    expect((await submit(file({ repeat_index: 1 }), { repeat: 1 })).exit).toBe(0)
    await seal("pair-b")
    expect((await submit(file(), { id: "pair-b" })).exit).toBe(0)
  })

  it("keeps the first submission and tells that a different file is not stored", async () => {
    expect((await submit(file())).exit).toBe(0)
    expect((await submit(file())).exit).toBe(0)
    const other = await submit(file({ artifact: { kind: "patch", text: "x" } }))
    expect([other.exit, other.code]).toEqual([3, "IMMUTABLE_CONFLICT"])
    expect(other.advice).toContain("Goppi keeps the first submission. This command stored nothing.")
    expect(other.advice).toContain(CLOSES)
    const broken = await submit(file({ tool: 5 }))
    expect([broken.exit, broken.code]).toEqual([3, "IMMUTABLE_CONFLICT"])
    expect(broken.data.invalid_fields).toEqual(["tool"])
    expect(broken.advice).toContain("This file also has a format error.")
  })

  it.each<[string, unknown, SlotOptions, string, string[] | undefined, string]>([
    [
      "a file for another slot",
      file({ case_id: "two", arm: "baseline", repeat_index: 1 }),
      {},
      "EXTERNAL_PAIRED_SUBMISSION_SLOT_MISMATCH",
      ["case_id", "arm", "repeat_index"],
      "Correct the options or the file, then submit again.",
    ],
    [
      "a case that is not in the plan",
      file(),
      { caseId: "three" },
      "EXTERNAL_PAIRED_SLOT_INVALID",
      ["--case"],
      "Correct the listed options",
    ],
    [
      "a repeat that is not in the plan",
      file(),
      { repeat: 2 },
      "EXTERNAL_PAIRED_SLOT_INVALID",
      ["--repeat"],
      "Correct the listed options",
    ],
    [
      "a repo_head artifact for a case that takes a text",
      file({
        artifact: {
          kind: "repo_head",
          commit: "a".repeat(40),
          bundle_digest: `sha256:${"a".repeat(64)}`,
          build_script: "build.sh",
        },
      }),
      {},
      "EXTERNAL_PAIRED_ARTIFACT_KIND_MISMATCH",
      undefined,
      "Case one takes a final_answer or patch artifact.",
    ],
  ])(
    "tells what to correct for %s, and then takes the file",
    async (_n, body, slot, code, fields, advice) => {
      const refused = await submit(body, slot)
      expect([refused.exit, refused.code]).toEqual([3, code])
      expect(refused.data.invalid_fields).toEqual(fields)
      expect(refused.advice).toContain("This command stored nothing.")
      expect(refused.advice).toContain(advice)
      expect((await submit(file())).exit).toBe(0)
    },
  )

  it("sends a late submission to a new ID", async () => {
    expect((await cli("paired-grade", "--assessment", "pair-a", "--json")).exit).toBe(0)
    const graded = await submit(file())
    expect([graded.exit, graded.code]).toEqual([3, "EXTERNAL_PAIRED_ALREADY_GRADED"])
    expect(graded.advice).toContain(NEW_ID)
    await rm(join(root, ".goppi/external-paired/pair-a/report.json"))
    const started = await submit(file())
    expect([started.exit, started.code]).toEqual([3, "EXTERNAL_PAIRED_GRADING_STARTED"])
    expect(started.advice).toContain(NEW_ID)
  })

  it.each<[string, unknown, string[] | undefined, string]>([
    ["text that is not JSON", "{", undefined, "The file is not valid JSON."],
    ["a list", [], undefined, "The file does not hold one JSON object."],
    ["no schema", {}, ["schema"], "does not name a submission format"],
    [
      "a v1 file",
      { schema: "goppi.external_paired_submission.v1", artifact_kind: "x", answer: 1 },
      ["artifact_kind", "answer"],
      "The listed fields are missing or have a value",
    ],
    [
      "times in the wrong order",
      file({
        execution: {
          provenance,
          started_at: "2026-12-02T00:00:00Z",
          finished_at: "2026-12-01T00:00:00Z",
        },
      }),
      ["execution.finished_at"],
      "The listed fields are missing or have a value",
    ],
    ["an unknown field only", file({ score: 1 }), undefined, "Look in: the top level."],
    [
      "more than eight fields",
      {
        schema: "goppi.external_paired_submission.v2",
        execution: { cost: {}, agent_count: 0, agent_hours: -1 },
      },
      [
        ...["case_id", "arm", "repeat_index", "artifact", "tool"],
        ...["execution.provenance", "execution.agent_count", "execution.agent_hours"],
      ],
      "The list shows only the first 8 fields.",
    ],
  ])("names the incorrect fields of %s", async (_name, body, fields, advice) => {
    const refused = await submit(body)
    expect(refused.code).toBe(FORMAT)
    expect(refused.data.invalid_fields).toEqual(fields)
    expect(refused.advice).toContain(advice)
  })

  it("shows no value and no unknown name from the file", async () => {
    const hostile = "\u001b[31m\u202eFAKE_KEY\nRemediation: forged"
    const refused = await submit(
      file({
        [hostile]: 1,
        arm: hostile,
        artifact: { kind: hostile, [hostile]: 1 },
        tool: { provenance: hostile, name: hostile, version: "1", [hostile]: hostile },
        execution: { provenance, cost: { currency: hostile, amount: 1, [hostile]: 1 } },
      }),
    )
    expect(refused.data.invalid_fields).toEqual([
      "arm",
      "artifact.kind",
      "tool.provenance",
      "tool.name",
      "execution.cost.currency",
    ])
    expect(refused.advice).toContain("Look in: tool, execution.cost, the top level.")
    const screen = await cli(...refused.args, "--human")
    for (const text of [refused.text, screen.text]) {
      expect(text).toContain("You cannot submit this slot again.")
      expect(text).not.toMatch(/FAKE_KEY|forged|\\u001b|\\x1b/u)
      expect(text).not.toMatch(/(?!\n)[\p{Cc}\p{Cf}]/u)
    }
  })
})

it("tells how to continue when the sealed plan does not agree with its digest", async () => {
  const path = join(root, ".goppi/external-paired/pair-a/seal.json")
  const original = await readFile(path, "utf8")
  const { authentication_tag: _tag, ...value } = JSON.parse(original)
  value.plan.repeats = 3
  const key = await loadLocalIntegrityKey(root, { create: false })
  const authentication_tag = nativeAaTag("external-paired-seal-auth", value, key)
  await write(".goppi/external-paired/pair-a/seal.json", { ...value, authentication_tag })
  const refused = await submit(file())
  expect(refused.code).toBe("EXTERNAL_PAIRED_SEAL_INVALID")
  expect(refused.advice).toContain("Restore the original file with mode 0600")
  expect(refused.advice).toContain("it closes every empty slot")
  await write(".goppi/external-paired/pair-a/seal.json", original)
  expect((await submit(file())).exit).toBe(0)
})

it("can name every field of both submission formats", () => {
  type Node = { properties?: Record<string, Node>; anyOf?: Node[]; oneOf?: Node[] }
  const names = ({ properties = {}, anyOf = [], oneOf = [] }: Node, parent = ""): string[] => [
    ...Object.entries(properties).flatMap(([name, node]) => [
      `${parent}${name}`,
      ...names(node, `${parent}${name}.`),
    ]),
    ...[...anyOf, ...oneOf].flatMap((node) => names(node, parent)),
  ]
  const formats = [ExternalPairedSubmissionSchema, ExternalPairedSubmissionV2Schema]
  const fields = formats.flatMap((format) => names(z.toJSONSchema(format) as Node))
  expect([...SUBMISSION_FIELDS].sort()).toEqual([...new Set(fields)].sort())
})
