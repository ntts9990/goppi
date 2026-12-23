import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import {
  EXTERNAL_SUBMISSION_MAX_BYTES,
  ExternalPairedSubmissionV2Schema,
} from "../../src/contracts/external-paired-submission.js"

const readJson = async (path: string) =>
  JSON.parse(await readFile(new URL(`../../${path}`, import.meta.url), "utf8"))
const document = await readJson(
  "resources/external-paired-submission/external_paired_submission.v2.schema.json",
)
const repoHead = await readJson("examples/external-submission/repo-head.submission.json")
const published = z.fromJSONSchema(document)

const provenance = "operator_declared_unverified"
const base = {
  schema: "goppi.external_paired_submission.v2",
  case_id: "one",
  arm: "candidate",
  repeat_index: 0,
  artifact: { kind: "final_answer", text: "42" },
  tool: { provenance, name: "some-cli", version: "1.2.3 (Some CLI)" },
}
const withExecution = (execution: object) => ({ ...base, execution: { provenance, ...execution } })
const withModel = (model: unknown) => ({ ...base, tool: { ...base.tool, model } })
const withRepoHead = (change: object) => ({
  ...base,
  artifact: { ...repoHead.artifact, ...change },
})

/**
 * The packaged patterns must mean the same in JavaScript and in Python. In Python, `$` also matches
 * before a last line feed, and `\d` also matches the digits of other scripts.
 */
const portable = (pattern: string) =>
  pattern.replaceAll("\\d", "[0-9]").replaceAll("$", "(?![\\s\\S])")

/** The packaged JSON Schema and Goppi's own reader must agree on a submission. */
function verdicts(value: unknown) {
  return [
    ExternalPairedSubmissionV2Schema.safeParse(value).success,
    published.safeParse(value).success,
  ]
}

describe("external paired submission v2", () => {
  it("packages the exact schema that Goppi reads", () => {
    const patterns: string[] = []
    const openNumbers: string[] = []
    const source = JSON.stringify(z.toJSONSchema(ExternalPairedSubmissionV2Schema))
    expect(document).toEqual(
      JSON.parse(source, (key, value) => (key === "pattern" ? portable(value) : value)),
    )
    JSON.parse(JSON.stringify(document), (key, value) => {
      if (key === "pattern") patterns.push(value)
      // Python reads `Infinity`, so only a maximum refuses it.
      if (/^(?:number|integer)$/u.test(value?.type) && !Number.isFinite(value.maximum))
        openNumbers.push(key)
      return value
    })
    expect(patterns.length).toBeGreaterThan(0)
    expect(patterns.filter((pattern) => /\$|\\[dw]/u.test(pattern))).toEqual([])
    expect(openNumbers).toEqual([])
  })

  it("accepts the synthetic repo_head example", () => {
    expect(verdicts(repoHead)).toEqual([true, true])
    expect(repoHead.artifact.kind).toBe("repo_head")
    expect(repoHead.execution.cost).toEqual({ currency: "USD", amount: 12.34 })
  })

  it.each([
    ["an answer without execution metadata", base],
    ["a patch", { ...base, artifact: { kind: "patch", text: "diff --git a/x b/x\n" } }],
    ["an empty answer", { ...base, artifact: { kind: "final_answer", text: "" } }],
    ["metadata without a cost", withExecution({ agent_count: 1, agent_hours: 0.25 })],
    ["the largest number of agent hours", withExecution({ agent_hours: Number.MAX_VALUE })],
    ["a declared zero cost", withExecution({ cost: { currency: "KRW", amount: 0 } })],
    ["a repo_head with a hidden build directory", withRepoHead({ build_script: ".ci/build.sh" })],
    ...[
      "openrouter/auto",
      "ollama/qwen4-35b-a3b:q4_k_xl",
      "claude-opus-5-6[1m]",
      "publisher/model@20261201",
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.example.model-v1:0",
      "m".repeat(128),
    ].map((model): [string, object] => [`the model ${model}`, withModel(model)]),
  ])("accepts %s", (_name, value) => {
    expect(verdicts(value)).toEqual([true, true])
  })

  const claims = {
    passed: true,
    score: 1,
    verdict: "pass",
    result: "success",
    outcome: 1,
    grade: "A",
    grader_isolation: "unreadable",
  }
  const places: [string, (claim: object) => object][] = [
    ["submission", (claim) => ({ ...base, ...claim })],
    ["answer", (claim) => ({ ...base, artifact: { ...base.artifact, ...claim } })],
    ["repo_head", (claim) => withRepoHead(claim)],
    ["tool", (claim) => ({ ...base, tool: { ...base.tool, ...claim } })],
    ["execution", (claim) => withExecution(claim)],
    ["cost", (claim) => withExecution({ cost: { currency: "USD", amount: 1, ...claim } })],
  ]
  it.each(
    places.flatMap(([place, build]) =>
      Object.entries(claims).map(([name, value]) => [name, place, build({ [name]: value })]),
    ),
  )("refuses a %s field in the %s", (_name, _place, value) => {
    expect(verdicts(value)).toEqual([false, false])
  })

  it.each([
    ["no case", { ...base, case_id: undefined }],
    ["no repeat", { ...base, repeat_index: undefined }],
    ["no tool", { ...base, tool: undefined }],
    ["a tool without the unverified mark", { ...base, tool: { name: "a", version: "1" } }],
    ["a verified tool claim", { ...base, tool: { ...base.tool, provenance: "verified" } }],
    ["metadata without the unverified mark", { ...base, execution: { agent_count: 1 } }],
    ...[
      "",
      " ",
      " m",
      "m ",
      "m\n",
      "a\u001b[31mb",
      "a\u007fb",
      "a\u0085b",
      "모델",
      "m".repeat(129),
    ].map((model): [string, object] => [`the model ${JSON.stringify(model)}`, withModel(model)]),
    ["a null model", withModel(null)],
    ["zero agents", withExecution({ agent_count: 0 })],
    ["negative agent hours", withExecution({ agent_hours: -1 })],
    ["a cost without a currency", withExecution({ cost: { amount: 1 } })],
    ["a lower case currency", withExecution({ cost: { currency: "usd", amount: 1 } })],
    ["a local time", withExecution({ started_at: "2026-12-01T09:00:00+09:00" })],
    [
      "a time with digits of another script",
      withExecution({ started_at: "２026-12-01T00:00:00Z" }),
    ],
    ["a short commit", withRepoHead({ commit: "1111111" })],
    ["a bare bundle hash", withRepoHead({ bundle_digest: "2".repeat(64) })],
    ["repo_head without a build script", withRepoHead({ build_script: undefined })],
    ...["/bin/sh", "../build.sh", "a/../b.sh", "./b.sh", "a//b.sh", "a/", "-c", "a b.sh", ""].map(
      (path): [string, object] => [
        `the build script ${JSON.stringify(path)}`,
        withRepoHead({ build_script: path }),
      ],
    ),
  ])("refuses %s", (_name, value) => {
    // A missing field is absent, as in a JSON file, not a property that holds undefined.
    expect(verdicts(JSON.parse(JSON.stringify(value)))).toEqual([false, false])
  })

  // Both readers here are JavaScript. For Python, the check of the packaged patterns above applies.
  it.each([
    ["case ID", { ...base, case_id: "one\n" }],
    ["tool name", { ...base, tool: { ...base.tool, name: "some-cli\n" } }],
    ["tool version", { ...base, tool: { ...base.tool, version: "1.2.3\n" } }],
    ["currency", withExecution({ cost: { currency: "USD\n", amount: 1 } })],
    ["time", withExecution({ started_at: "2026-12-01T00:00:00Z\n" })],
    ["commit", withRepoHead({ commit: `${repoHead.artifact.commit}\n` })],
    ["bundle digest", withRepoHead({ bundle_digest: `${repoHead.artifact.bundle_digest}\n` })],
    ["build script", withRepoHead({ build_script: "build.sh\n" })],
  ])("refuses a line feed after the %s", (_name, value) => {
    expect(verdicts(value)).toEqual([false, false])
  })

  // JSON Schema cannot state these rules; docs/EXTERNAL_SUBMISSION_FORMAT.md names them.
  it.each([
    [
      "an end before the start",
      withExecution({ started_at: "2026-12-01T01:00:00Z", finished_at: "2026-12-01T00:00:00Z" }),
    ],
    [
      "text above the byte limit",
      {
        ...base,
        artifact: { kind: "patch", text: "é".repeat(EXTERNAL_SUBMISSION_MAX_BYTES / 2 + 1) },
      },
    ],
    [
      "text that is not well-formed Unicode",
      { ...base, artifact: { kind: "final_answer", text: "\ud800" } },
    ],
  ])("refuses %s beyond the JSON Schema", (_name, value) => {
    expect(verdicts(value)).toEqual([false, true])
  })
})
