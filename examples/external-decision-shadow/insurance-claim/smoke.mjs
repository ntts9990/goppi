#!/usr/bin/env node

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const PACKET_ROOT = dirname(fileURLToPath(import.meta.url))
const FIXTURE_DIGESTS = Object.freeze({
  "instruction.txt": "2dd059540d295ce1bca65a7aedcf19c416dde59ea897267899e8e3b707d05b3a",
  "private-expected.json": "11729924ed6e7984f0a1adbf4028a792e201be4fb5b688980775acc503560a2e",
  "verifier.cjs": "8e86c12e94ed37413816874193d93dcb71e6a84ab2b033333f5c2be31a33072a",
  "known-pass.json": "11729924ed6e7984f0a1adbf4028a792e201be4fb5b688980775acc503560a2e",
  "known-fail.json": "4a81dbf7a0d45e4f5d7f6f042443428a1e696422579c8971d3bfcf5a01fd3902",
  "final-answer.json": "11729924ed6e7984f0a1adbf4028a792e201be4fb5b688980775acc503560a2e",
  "hostile-answer.json": "4a81dbf7a0d45e4f5d7f6f042443428a1e696422579c8971d3bfcf5a01fd3902",
})

export function runSmoke(goppiInput) {
  assert.equal(isAbsolute(goppiInput), true, "--goppi must be absolute")
  const goppi = realpathSync(goppiInput)
  const goppiStats = lstatSync(goppi)
  assert.equal(goppiStats.isFile(), true, "--goppi must name a regular built CLI file")
  verifyFixtureBytes()

  const temporaryRoot = mkdtempSync(join(tmpdir(), "goppi-insurance-shadow-"))
  const project = join(temporaryRoot, "project")
  const home = join(temporaryRoot, "home")
  mkdirSync(project, { mode: 0o700 })
  mkdirSync(home, { mode: 0o700 })
  const environment = Object.freeze({
    HOME: home,
    LANG: "C",
    LC_ALL: "C",
    NO_COLOR: "1",
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TMPDIR: temporaryRoot,
  })

  try {
    command(goppi, project, environment, ["init", "--target", "harness"])
    installPacket(project)
    const pass = runAssessment({
      goppi,
      project,
      environment,
      assessmentId: "insurance-claim-shadow-pass",
      answerPath: "answers/final-answer.json",
      expected: true,
    })
    const hostile = runAssessment({
      goppi,
      project,
      environment,
      assessmentId: "insurance-claim-shadow-hostile",
      answerPath: "answers/hostile-answer.json",
      expected: false,
    })
    return Object.freeze({
      schema: "goppi.synthetic_insurance_claim_shadow_smoke.v1",
      status: "passed",
      data_classification: "wholly_synthetic_no_real_policy_or_person_data",
      pass,
      hostile,
      provider_or_model_call: false,
      payment_approval_or_execution: false,
      portable_reviewed_assessment_export: "unavailable_current_product",
    })
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true })
  }
}

function runAssessment(input) {
  const authored = command(input.goppi, input.project, input.environment, [
    "assessment",
    "author",
    "--assessment",
    input.assessmentId,
    "--instruction",
    "cases/instruction.txt",
    "--private-material",
    "cases/private-expected.json",
    "--verifier",
    "cases/verifier.cjs",
    "--control-pass",
    "cases/known-pass.json",
    "--control-fail",
    "cases/known-fail.json",
    "--answer",
    input.answerPath,
    "--source-kind",
    "synthetic",
    "--source-reference",
    "insurance-claim-shadow-v1",
    "--family",
    "insurance-claim-recommendation",
  ])
  assert.equal(authored.status, "success")
  assert.equal(authored.data.state, "pending_human_review")
  assert.equal(authored.data.verifier_process_starts, 0)
  assert.equal(authored.data.model_or_provider_calls, 0)

  const privateReview = humanCommand(input.goppi, input.project, input.environment, [
    "assessment",
    "review-material",
    "--assessment",
    input.assessmentId,
    "--include-private",
    "--human",
  ])
  assert.match(privateReview, /synthetic-claim-001/u)
  assert.match(privateReview, /not sandboxed/u)

  const declarationPath = join(input.project, authored.data.declaration_template_path)
  const template = JSON.parse(readFileSync(declarationPath, "utf8"))
  const declaration = {
    ...template,
    reviewer_id: "synthetic-fixture-smoke-reviewer",
    reviewed_at: "2026-11-17T00:00:00.000Z",
    approved: true,
    instructions_and_private_material_reviewed: true,
    controls_reviewed: true,
    verifier_source_reviewed: true,
    source_claims_reviewed: true,
    source_and_mapping_reviewed: true,
    resources_reviewed: true,
    producer_claim_reviewed: true,
    verifier_reference_reviewed: true,
    control_references_reviewed: true,
    trusted_local_verifier_filesystem_and_network_access_acknowledged: true,
    subject_answer_seen_before_decision: true,
    external_exposure: "none_known",
  }
  writeFileSync(declarationPath, `${canonicalJson(declaration)}\n`, { mode: 0o600 })
  chmodSync(declarationPath, 0o600)

  const reviewed = command(input.goppi, input.project, input.environment, [
    "assessment",
    "review",
    "--assessment",
    input.assessmentId,
    "--declaration",
    authored.data.declaration_template_path,
  ])
  assert.equal(reviewed.status, "success")
  assert.equal(reviewed.data.model_or_provider_calls, 0)

  const executed = command(input.goppi, input.project, input.environment, [
    "assessment",
    "execute",
    "--assessment",
    input.assessmentId,
  ])
  assert.equal(executed.status, "success")
  assert.equal(executed.data.assessment.terminal_status, "complete")
  assert.equal(executed.data.assessment.controls.controls_matched, 2)
  assert.equal(executed.data.assessment.counts.binary_true, input.expected ? 1 : 0)
  assert.equal(executed.data.assessment.counts.binary_false, input.expected ? 0 : 1)
  assert.equal(executed.data.assessment.goppi_model_or_provider_port_called, false)
  assert.equal(executed.data.assessment.credential_resolver_called, false)
  assert.equal(executed.data.assessment.merge_authorized, false)
  assert.equal(executed.data.assessment.revert_authorized, false)
  assert.equal(executed.data.invocation.verifier_process_starts.observed, 3)

  const shown = command(input.goppi, input.project, input.environment, [
    "assessment",
    "show",
    "--assessment",
    input.assessmentId,
  ])
  assert.equal(shown.status, "success")
  assert.equal(shown.data.invocation.mode, "read_only_inspection")
  assert.equal(shown.data.invocation.verifier_process_starts.observed, 0)
  assert.equal(shown.data.assessment.counts.binary_true, input.expected ? 1 : 0)
  assert.equal(shown.data.assessment.counts.binary_false, input.expected ? 0 : 1)

  return Object.freeze({
    assessment_id: input.assessmentId,
    disposition: input.expected ? "binary_true" : "binary_false",
    controls_matched: 2,
    verifier_process_starts: 3,
    read_only_replay_starts: 0,
  })
}

function verifyFixtureBytes() {
  for (const [name, expected] of Object.entries(FIXTURE_DIGESTS)) {
    const path = join(PACKET_ROOT, name)
    const stats = lstatSync(path)
    assert.equal(stats.isFile(), true, `${name} must be a regular file`)
    const actual = createHash("sha256").update(readFileSync(path)).digest("hex")
    assert.equal(actual, expected, `${name} changed; review and update the fixed synthetic digest`)
  }
}

function installPacket(project) {
  mkdirSync(join(project, "cases"), { mode: 0o700 })
  mkdirSync(join(project, "answers"), { mode: 0o700 })
  const files = [
    ["instruction.txt", "cases/instruction.txt"],
    ["private-expected.json", "cases/private-expected.json"],
    ["verifier.cjs", "cases/verifier.cjs"],
    ["known-pass.json", "cases/known-pass.json"],
    ["known-fail.json", "cases/known-fail.json"],
    ["final-answer.json", "answers/final-answer.json"],
    ["hostile-answer.json", "answers/hostile-answer.json"],
  ]
  for (const [source, target] of files) {
    const destination = join(project, target)
    copyFileSync(join(PACKET_ROOT, source), destination)
    chmodSync(destination, 0o600)
  }
}

function command(goppi, cwd, environment, args) {
  const result = spawnSync(process.execPath, [goppi, ...args, "--json-envelope"], {
    cwd,
    env: environment,
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.equal(result.error, undefined, result.error?.message)
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`)
  assert.equal(result.stderr, "")
  return JSON.parse(result.stdout)
}

function humanCommand(goppi, cwd, environment, args) {
  const result = spawnSync(process.execPath, [goppi, ...args], {
    cwd,
    env: environment,
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.equal(result.error, undefined, result.error?.message)
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`)
  assert.equal(result.stderr, "")
  return result.stdout
}

function canonicalJson(value) {
  if (value === null) return "null"
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object")
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
      .join(",")}}`
  if (["string", "number", "boolean"].includes(typeof value)) return JSON.stringify(value)
  throw new TypeError("unsupported JSON value")
}

function parseCli() {
  const args = process.argv.slice(2)
  if (args.length !== 2 || args[0] !== "--goppi" || !isAbsolute(args[1]))
    throw new TypeError("usage: smoke.mjs --goppi /absolute/path/to/dist/cli.mjs")
  return args[1]
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.stdout.write(`${JSON.stringify(runSmoke(parseCli()))}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "synthetic smoke failed"}\n`)
    process.exitCode = 1
  }
}
