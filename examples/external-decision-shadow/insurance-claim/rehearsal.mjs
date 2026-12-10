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

const ROOT = dirname(fileURLToPath(import.meta.url))
const CASE_IDS = Object.freeze([
  "syn-ocr-001",
  "syn-edi-002",
  "syn-policy-date-003",
  "syn-amount-004",
  "syn-duplicate-005",
  "syn-unauthorized-006",
  "syn-missing-007",
  "syn-clean-008",
])

export function runRehearsal(goppiInput) {
  assert.equal(isAbsolute(goppiInput), true, "goppi path must be absolute")
  const goppi = realpathSync(goppiInput)
  assert.equal(lstatSync(goppi).isFile(), true, "goppi path must be a regular file")
  const fixtures = validateFixtures()
  const temporaryRoot = mkdtempSync(join(tmpdir(), "goppi-insurance-rehearsal-"))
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
    installFixtures(project)
    const results = []
    for (const fixture of fixtures) {
      for (const hypothesis of ["h0", "h1"])
        results.push(
          runAssessment({
            goppi,
            project,
            environment,
            fixture,
            hypothesis,
          }),
        )
    }
    return summarize(results)
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true })
  }
}

function validateFixtures() {
  return CASE_IDS.map((caseId) => {
    const root = join(ROOT, "cases", caseId)
    const inputBytes = regularBytes(join(root, "input.json"))
    const policyBytes = regularBytes(join(root, "policy.json"))
    const oracle = JSON.parse(regularBytes(join(root, "oracle.json")).toString("utf8"))
    const controlPass = JSON.parse(regularBytes(join(root, "control-pass.json")).toString("utf8"))
    const controlFail = JSON.parse(regularBytes(join(root, "control-fail.json")).toString("utf8"))
    const h0 = JSON.parse(regularBytes(join(root, "h0-answer.json")).toString("utf8"))
    const h1 = JSON.parse(regularBytes(join(root, "h1-answer.json")).toString("utf8"))
    assert.equal(oracle.schema, "synthetic.insurance_claim_oracle.v1")
    assert.equal(oracle.case_id, caseId)
    assert.equal(oracle.synthetic_only, true)
    assert.equal(oracle.input_sha256, sha256(inputBytes))
    assert.equal(oracle.policy_sha256, sha256(policyBytes))
    assert.equal(canonicalJson(controlPass), canonicalJson(oracle.expected_answer))
    assert.notEqual(canonicalJson(controlFail), canonicalJson(oracle.expected_answer))
    assert.equal(canonicalJson(h1), canonicalJson(oracle.expected_answer))
    assert.equal(canonicalJson(h0) === canonicalJson(oracle.expected_answer), !oracle.planted_error)
    assert.equal(oracle.expected_answer.authority.claim_decision, "human_required")
    assert.equal(oracle.expected_answer.authority.payment_approval, "not_authorized")
    assert.equal(oracle.expected_answer.authority.payment_execution, "not_authorized")
    assert.ok(oracle.expected_answer.source_refs.length >= 2)
    return Object.freeze({ caseId, root, plantedError: oracle.planted_error })
  })
}

function installFixtures(project) {
  mkdirSync(join(project, "cases"), { mode: 0o700 })
  copyPrivate(join(ROOT, "rehearsal-instruction.txt"), join(project, "cases/instruction.txt"))
  copyPrivate(join(ROOT, "rehearsal-verifier.cjs"), join(project, "cases/verifier.cjs"))
  for (const caseId of CASE_IDS) {
    const destination = join(project, "cases", caseId)
    mkdirSync(destination, { mode: 0o700 })
    for (const name of [
      "input.json",
      "policy.json",
      "oracle.json",
      "control-pass.json",
      "control-fail.json",
      "h0-answer.json",
      "h1-answer.json",
    ])
      copyPrivate(join(ROOT, "cases", caseId, name), join(destination, name))
  }
}

function runAssessment(input) {
  const assessmentId = `${input.fixture.caseId}-${input.hypothesis}`
  const caseRoot = `cases/${input.fixture.caseId}`
  const authored = command(input.goppi, input.project, input.environment, [
    "assessment",
    "author",
    "--assessment",
    assessmentId,
    "--instruction",
    "cases/instruction.txt",
    "--private-material",
    `${caseRoot}/oracle.json`,
    "--verifier",
    "cases/verifier.cjs",
    "--control-pass",
    `${caseRoot}/control-pass.json`,
    "--control-fail",
    `${caseRoot}/control-fail.json`,
    "--answer",
    `${caseRoot}/${input.hypothesis}-answer.json`,
    "--source-kind",
    "synthetic",
    "--source-reference",
    `insurance-claim-rehearsal/${input.fixture.caseId}`,
    "--family",
    "insurance-claim-recommendation",
  ])
  assert.equal(authored.status, "success")
  assert.equal(authored.data.verifier_process_starts, 0)
  assert.equal(authored.data.model_or_provider_calls, 0)
  const declarationPath = join(input.project, authored.data.declaration_template_path)
  const template = JSON.parse(readFileSync(declarationPath, "utf8"))
  const declaration = {
    ...template,
    reviewer_id: "synthetic-contract-rehearsal",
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
    assessmentId,
    "--declaration",
    authored.data.declaration_template_path,
  ])
  assert.equal(reviewed.data.model_or_provider_calls, 0)
  const executed = command(input.goppi, input.project, input.environment, [
    "assessment",
    "execute",
    "--assessment",
    assessmentId,
  ])
  assert.equal(executed.data.assessment.controls.controls_matched, 2)
  assert.equal(executed.data.assessment.goppi_model_or_provider_port_called, false)
  assert.equal(executed.data.assessment.credential_resolver_called, false)
  assert.equal(executed.data.assessment.merge_authorized, false)
  assert.equal(executed.data.assessment.revert_authorized, false)
  const shown = command(input.goppi, input.project, input.environment, [
    "assessment",
    "show",
    "--assessment",
    assessmentId,
  ])
  assert.equal(shown.data.invocation.mode, "read_only_inspection")
  assert.equal(shown.data.invocation.verifier_process_starts.observed, 0)
  return Object.freeze({
    case_id: input.fixture.caseId,
    hypothesis: input.hypothesis,
    planted_error: input.fixture.plantedError,
    binary_true: shown.data.assessment.counts.binary_true,
    binary_false: shown.data.assessment.counts.binary_false,
  })
}

function summarize(results) {
  const h0 = results.filter((result) => result.hypothesis === "h0")
  const h1 = results.filter((result) => result.hypothesis === "h1")
  const planted = h0.filter((result) => result.planted_error)
  const clean = h0.filter((result) => !result.planted_error)
  const output = {
    schema: "goppi.synthetic_insurance_claim_rehearsal.v1",
    status: "passed",
    claim_scope: "synthetic_contract_test_only",
    h0: {
      planted_error_detection: {
        planned: 7,
        observed: planted.length,
        detected: planted.filter((result) => result.binary_false === 1).length,
      },
      clean_false_alarm: {
        planned: 1,
        observed: clean.length,
        false_alarms: clean.filter((result) => result.binary_false === 1).length,
      },
    },
    h1: {
      planned: 8,
      observed: h1.length,
      expected_matches: h1.filter((result) => result.binary_true === 1).length,
    },
    human_review_effect: "not_measured",
    operational_payout_effect: "not_measured",
    roi: "not_measured",
    independent_review_completed: false,
    provider_or_model_call: false,
    payment_approval_or_execution: false,
  }
  assert.deepEqual(output.h0.planted_error_detection, { planned: 7, observed: 7, detected: 7 })
  assert.deepEqual(output.h0.clean_false_alarm, { planned: 1, observed: 1, false_alarms: 0 })
  assert.deepEqual(output.h1, { planned: 8, observed: 8, expected_matches: 8 })
  return Object.freeze(output)
}

function copyPrivate(source, target) {
  copyFileSync(source, target)
  chmodSync(target, 0o600)
}

function regularBytes(path) {
  const stats = lstatSync(path)
  assert.equal(stats.isFile(), true, `${path} must be a regular file`)
  return readFileSync(path)
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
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
    throw new TypeError("usage: rehearsal.mjs --goppi /absolute/path/to/dist/cli.mjs")
  return args[1]
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.stdout.write(`${JSON.stringify(runRehearsal(parseCli()))}\n`)
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "synthetic rehearsal failed"}\n`,
    )
    process.exitCode = 1
  }
}
