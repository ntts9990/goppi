import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { cleanEnvironment, installPackedPiConsumer } from "./pi-host-fixture.mjs"

const repository = fileURLToPath(new URL("../..", import.meta.url))
const fixtureRoot = join(repository, "tests/fixtures/legacy-offline-assessment")
const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-reviewed-assessment-install-"))

try {
  const consumer = await installPackedPiConsumer(repository, temporaryRoot)
  const environment = cleanEnvironment()
  const run = (project, args, expected = 0) => {
    const result = spawnSync(consumer.goppiBin, args, {
      cwd: project,
      env: environment,
      encoding: "utf8",
      timeout: 120_000,
    })
    assert.equal(result.error, undefined, `installed goppi failed to start: ${args.join(" ")}`)
    assert.equal(result.status, expected, result.stdout + result.stderr)
    return result
  }
  const invoke = (project, args, expected = 0) => run(project, args, expected).stdout
  const envelope = (project, args, expected = 0) =>
    JSON.parse(invoke(project, [...args, "--json-envelope"], expected))

  const skillProject = join(temporaryRoot, "codex-skill-project")
  // An explicit mode, so the umask this runs under (Ubuntu's default is 002) decides nothing.
  await mkdir(skillProject, { mode: 0o755 })
  await chmod(skillProject, 0o755)
  const otherSkill = ".agents/skills/other/SKILL.md"
  const codexConfig = ".codex/config.toml"
  await writeFileAt(skillProject, otherSkill, "preserve other skill\n", 0o600)
  await writeFileAt(skillProject, codexConfig, "preserve Codex settings\n", 0o600)
  const installed = envelope(skillProject, ["setup", "codex"])
  assert.equal(installed.status, "success")
  assert.equal(installed.data.outcome, "installed")
  assert.equal(installed.data.codex_discovery, "not_verified")
  assert.equal(installed.data.verifier_process_starts, 0)
  assert.equal(installed.data.model_or_provider_calls, 0)
  const skillPath = ".agents/skills/goppi-assessment/SKILL.md"
  const packagedSkillPath = join(
    consumer.consumerRoot,
    "node_modules/@ntts9990/goppi/resources/codex/goppi-assessment/SKILL.md",
  )
  const packagedSkillBytes = await readFile(packagedSkillPath)
  assert.deepEqual(await readFile(join(skillProject, skillPath)), packagedSkillBytes)
  assert.equal(envelope(skillProject, ["setup", "codex"]).data.outcome, "existing_identical")
  await writeFile(
    join(skillProject, skillPath),
    Buffer.concat([packagedSkillBytes, Buffer.from("\nlocal edit\n")]),
  )
  const conflict = envelope(skillProject, ["setup", "codex"], 3)
  assert.equal(conflict.code, "COMMAND_FAILED")
  assert.equal(conflict.data.failure_code, "CODEX_SKILL_SETUP_CONFLICT")
  const modifiedRemoval = envelope(skillProject, ["setup", "codex", "--remove"], 3)
  assert.equal(modifiedRemoval.code, "COMMAND_FAILED")
  assert.equal(modifiedRemoval.data.failure_code, "CODEX_SKILL_SETUP_CONFLICT")
  await writeFile(join(skillProject, skillPath), packagedSkillBytes)
  assert.equal(envelope(skillProject, ["setup", "codex", "--remove"]).data.outcome, "removed")
  await assert.rejects(access(join(skillProject, skillPath)), { code: "ENOENT" })
  const outsideCanary = join(temporaryRoot, "setup-symlink-canary")
  await writeFile(outsideCanary, "keep outside\n")
  await mkdir(join(skillProject, ".agents/skills/goppi-assessment"), { mode: 0o755 })
  await symlink(outsideCanary, join(skillProject, skillPath))
  const symlinkRefusal = envelope(skillProject, ["setup", "codex"], 3)
  assert.equal(symlinkRefusal.data.failure_code, "CODEX_SKILL_SETUP_PATH_UNSAFE")
  assert.equal(await readFile(outsideCanary, "utf8"), "keep outside\n")
  await rm(join(skillProject, skillPath))
  // Other users' write is refused on every host, naming the directory and the fix.
  await chmod(skillProject, 0o757)
  const writableRefusal = envelope(skillProject, ["setup", "codex"], 3)
  assert.equal(writableRefusal.data.failure_code, "CODEX_SKILL_SETUP_PATH_UNSAFE")
  assert.match(
    writableRefusal.data.remediation,
    /^'\.' can be written by its group or by other users \(mode 0757\)/,
  )
  assert.match(writableRefusal.data.remediation, /From the project root, run: chmod go-w '\.'$/)
  await chmod(skillProject, 0o755)
  assert.equal(await readFile(join(skillProject, otherSkill), "utf8"), "preserve other skill\n")
  assert.equal(await readFile(join(skillProject, codexConfig), "utf8"), "preserve Codex settings\n")

  const project = join(temporaryRoot, "reviewed-project")
  await mkdir(project)
  assert.equal(envelope(project, ["init", "--target", "harness"]).status, "success")
  for (const retired of [
    ["answer-template", "--draft", "old", "--output", ".goppi/authoring/old.json"],
    ["assess-answers", "--spec", ".goppi/authoring/old.json"],
    ["inspect-assessment", "--assessment", "old"],
  ]) {
    const refusal = envelope(project, ["evalset", ...retired], 3)
    assert.equal(refusal.status, "refused")
    assert.equal(refusal.code, "COMMAND_INPUT_INVALID")
    assert.equal(refusal.data.failure_code, "ASSESSMENT_COMMAND_RETIRED")
    assert.match(refusal.data.remediation, /goppi assessment/u)
  }
  const answerPath = "answers/final-message.txt"
  const answer = "selected answer\n"
  await writeFileAt(project, answerPath, answer, 0o644)
  const verifierBody = [
    '"use strict"',
    'const fs = require("node:fs")',
    'const request = JSON.parse(fs.readFileSync(0, "utf8"))',
    'const value = request.task.assistant_output === "known correct\\n" || request.task.assistant_output === "selected answer\\n"',
    'process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:request.request_digest,verifier_runtime_digest:request.verifier.runtime_digest,outcome:{kind:"binary",value}}))',
  ].join("\n")
  await Promise.all([
    writeFileAt(project, "cases/instruction.txt", "Judge the selected answer.", 0o600),
    writeFileAt(project, "cases/private-material.txt", "private installed expected answer", 0o600),
    writeFileAt(project, "cases/verifier.cjs", verifierBody, 0o600),
    writeFileAt(project, "cases/known-correct.txt", "known correct\n", 0o600),
    writeFileAt(project, "cases/known-incorrect.txt", "known wrong\n", 0o600),
  ])
  const assessmentId = "installed-reviewed-one"
  const prepared = envelope(project, [
    "assessment",
    "author",
    "--assessment",
    assessmentId,
    "--instruction",
    "cases/instruction.txt",
    "--private-material",
    "cases/private-material.txt",
    "--verifier",
    "cases/verifier.cjs",
    "--control-pass",
    "cases/known-correct.txt",
    "--control-fail",
    "cases/known-incorrect.txt",
    "--answer",
    answerPath,
    "--family",
    "installed-smoke",
    "--source-kind",
    "synthetic",
    "--source-reference",
    "installed/reviewed-case",
  ])
  assert.equal(prepared.status, "success")
  assert.equal(prepared.data.action, "author")
  assert.equal(prepared.data.state, "pending_human_review")
  assert.equal(prepared.data.verifier_process_starts, 0)
  assert.equal(prepared.data.next_action, "human_private_review_out_of_band")
  assert.ok(!JSON.stringify(prepared).includes("private installed expected answer"))
  const pendingShow = envelope(project, ["assessment", "show", "--assessment", assessmentId], 3)
  assert.equal(pendingShow.data.failure_code, "OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW")
  const pendingExecute = envelope(
    project,
    ["assessment", "execute", "--assessment", assessmentId],
    3,
  )
  assert.equal(pendingExecute.data.failure_code, "OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW")
  assert.equal((await stat(join(project, answerPath))).mode & 0o777, 0o644)
  assert.equal(await readFile(join(project, answerPath), "utf8"), answer)
  const privateReview = invoke(project, [
    "assessment",
    "review-material",
    "--assessment",
    assessmentId,
    "--include-private",
    "--human",
  ])
  assert.match(privateReview, /private installed expected answer/u)
  assert.match(privateReview, /not sandboxed/u)
  const declarationPath = prepared.data.declaration_template_path
  const template = JSON.parse(await readFile(join(project, declarationPath), "utf8"))
  const declaration = {
    ...template,
    reviewer_id: "installed-synthetic-reviewer",
    reviewed_at: "2026-11-03T01:00:00.000Z",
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
    external_exposure: "unknown",
  }
  await writeFileAt(project, declarationPath, `${canonicalJson(declaration)}\n`, 0o600)
  const reviewed = envelope(project, [
    "assessment",
    "review",
    "--assessment",
    assessmentId,
    "--declaration",
    declarationPath,
  ])
  assert.equal(reviewed.status, "success")
  assert.equal(reviewed.data.review_authority, "operator_declaration_unverified_identity")
  const readyShow = envelope(project, ["assessment", "show", "--assessment", assessmentId], 3)
  assert.equal(readyShow.data.failure_code, "OFFLINE_ASSESSMENT_READY_NOT_EXECUTED")
  const executeArgs = ["assessment", "execute", "--assessment", assessmentId]
  const executed = envelope(project, executeArgs)
  assert.equal(executed.status, "success")
  assert.equal(executed.data.assessment.terminal_status, "complete")
  assert.equal(executed.data.assessment.counts.binary_true, 1)
  assert.equal(executed.data.invocation.verifier_process_starts.observed, 3)
  const replay = envelope(project, executeArgs)
  assert.equal(replay.data.invocation.mode, "completed_replay")
  assert.equal(replay.data.invocation.verifier_process_starts.observed, 0)
  const shown = envelope(project, ["assessment", "show", "--assessment", assessmentId])
  assert.equal(shown.data.invocation.mode, "read_only_inspection")
  assert.equal(shown.data.invocation.verifier_process_starts.observed, 0)
  assert.equal(shown.data.assessment.terminal_status, replay.data.assessment.terminal_status)
  assert.ok(!JSON.stringify(shown).includes("private installed expected answer"))

  const reviewedExchangeRoot = join(temporaryRoot, "reviewed-exchange")
  const reviewedSaltRoot = join(temporaryRoot, "reviewed-exchange-salt")
  // Both destinations are checked before either is written, so a refused export leaves nothing.
  for (const saltOutput of [reviewedExchangeRoot, join(project, "reviewed-salt-inside-project")]) {
    const refused = envelope(
      project,
      [
        "assessment",
        "export",
        "--assessment",
        assessmentId,
        "--output",
        reviewedExchangeRoot,
        "--source-salt-output",
        saltOutput,
      ],
      3,
    )
    assert.equal(refused.code, "COMMAND_FAILED")
    assert.equal(refused.data.failure_code, "REVIEWED_ANSWER_EXPORT_SALT_OUTPUT_INVALID")
    for (const path of [reviewedExchangeRoot, saltOutput])
      await assert.rejects(access(path), { code: "ENOENT" })
  }
  const reviewedExport = envelope(project, [
    "assessment",
    "export",
    "--assessment",
    assessmentId,
    "--output",
    reviewedExchangeRoot,
    "--source-salt-output",
    reviewedSaltRoot,
  ])
  assert.equal(reviewedExport.status, "success")
  assert.equal(reviewedExport.data.schema, "goppi.reviewed_answer_exchange_export_result.v1")
  assert.equal(reviewedExport.data.terminal_status, "complete")
  assert.equal(reviewedExport.data.verifier_process_starts, 0)
  assert.equal(reviewedExport.data.source_salt, "written_outside_exchange")
  assert.ok(!JSON.stringify(reviewedExport).includes(answer.trim()))
  assert.ok(!JSON.stringify(reviewedExport).includes(reviewedSaltRoot))
  assert.equal((await stat(reviewedExchangeRoot)).mode & 0o777, 0o700)
  assert.equal((await stat(reviewedSaltRoot)).mode & 0o777, 0o700)
  assert.deepEqual(await readdir(reviewedSaltRoot), ["source-salt.json"])
  assert.equal((await stat(join(reviewedSaltRoot, "source-salt.json"))).mode & 0o777, 0o600)
  // The exchange carries neither the answer's plain digest nor its length.
  const plainAnswerDigest = createHash("sha256").update(answer).digest("hex")
  for (const name of ["assessment.json", "evidence-result.json", "manifest.json"]) {
    const text = await readFile(join(reviewedExchangeRoot, name), "utf8")
    assert.ok(!text.includes(plainAnswerDigest), name)
    assert.ok(!text.includes("source_byte_length"), name)
  }
  for (const name of [
    "assessment.json",
    "evidence-result.json",
    "schemas.json",
    "ume1-schema.json",
    "manifest.json",
  ])
    assert.equal((await stat(join(reviewedExchangeRoot, name))).mode & 0o777, 0o600)
  const saltRecord = JSON.parse(await readFile(join(reviewedSaltRoot, "source-salt.json"), "utf8"))
  // Every verify run, successful or refused, keeps private input off both output streams.
  const verifyExchange = (args, expected = 0, secrets = []) => {
    const result = run(
      project,
      ["assessment", "verify-exchange", ...args, "--json-envelope"],
      expected,
    )
    for (const secret of [
      answer.trim(),
      saltRecord.salt,
      reviewedSaltRoot,
      join(project, answerPath),
      ...secrets,
    ])
      assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret), args.join(" "))
    return JSON.parse(result.stdout)
  }
  const closure = verifyExchange(["--input", reviewedExchangeRoot])
  assert.equal(closure.status, "success")
  assert.equal(closure.data.source_check, "not_checked")
  assert.equal(closure.data.authenticity, "content_digest_only")
  const retained = verifyExchange([
    "--input",
    reviewedExchangeRoot,
    "--source",
    join(project, answerPath),
    "--source-salt",
    reviewedSaltRoot,
  ])
  assert.equal(retained.status, "success")
  assert.equal(retained.data.source_check, "matched_source_commitment")
  // The documented commitment, computed outside Goppi, matches the installed export's.
  assert.equal(
    sourceCommitment(Buffer.from(saltRecord.salt, "base64"), Buffer.from(answer)),
    reviewedExport.data.source_binding.source_commitment,
  )
  // The refusal vectors in fixtures/conformance/reviewed-answer-exchange-rejections, through the
  // installed CLI, each with its outer code.
  const rejections = join(repository, "fixtures/conformance/reviewed-answer-exchange-rejections")
  const verifyRefusal = (args, code, failureCode) => {
    const refusal = verifyExchange(args, 3)
    assert.equal(refusal.code, code, failureCode)
    assert.equal(refusal.data.failure_code, failureCode)
  }
  const retainedPair = ["--source", join(project, answerPath), "--source-salt", reviewedSaltRoot]
  verifyRefusal(
    ["--input", reviewedExchangeRoot, "--source", join(project, answerPath)],
    "COMMAND_INPUT_INVALID",
    "REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE",
  )
  verifyRefusal(
    ["--input", reviewedExchangeRoot, "--source-salt", reviewedSaltRoot],
    "COMMAND_INPUT_INVALID",
    "REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE",
  )
  const sameLengthTamper = join(temporaryRoot, "reviewed-tampered-answer.txt")
  await writeFile(sameLengthTamper, answer.replace("selected", "selectee"), { mode: 0o600 })
  verifyRefusal(
    [
      "--input",
      reviewedExchangeRoot,
      "--source",
      sameLengthTamper,
      "--source-salt",
      reviewedSaltRoot,
    ],
    "COMMAND_FAILED",
    "REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH",
  )
  // P6: what another export of the same answer would write, with its own salt.
  const otherSalt = Buffer.alloc(32, 0xa5)
  const otherExport = join(temporaryRoot, "reviewed-other-export-salt")
  await mkdir(otherExport, { mode: 0o700 })
  await chmod(otherExport, 0o700)
  await writeFile(
    join(otherExport, "source-salt.json"),
    `${JSON.stringify({
      salt: otherSalt.toString("base64"),
      schema: "goppi.reviewed_answer_exchange_source_salt.v1",
      source_commitment: sourceCommitment(otherSalt, Buffer.from(answer)),
    })}\n`,
    { mode: 0o600 },
  )
  verifyRefusal(
    [
      "--input",
      reviewedExchangeRoot,
      "--source",
      join(project, answerPath),
      "--source-salt",
      otherExport,
    ],
    "COMMAND_FAILED",
    "REVIEWED_ANSWER_VERIFY_SOURCE_SALT_MISMATCH",
  )
  const shortSalt = await privateCopies(join(temporaryRoot, "reviewed-short-salt"), [
    join(rejections, "short-source-salt/source-salt.json"),
  ])
  verifyRefusal(
    [
      "--input",
      reviewedExchangeRoot,
      "--source",
      join(project, answerPath),
      "--source-salt",
      shortSalt,
    ],
    "COMMAND_INPUT_INVALID",
    "REVIEWED_ANSWER_VERIFY_SOURCE_SALT_INVALID",
  )
  verifyRefusal(
    ["--input", reviewedExchangeRoot, "--source", temporaryRoot, "--source-salt", reviewedSaltRoot],
    "COMMAND_INPUT_INVALID",
    "REVIEWED_ANSWER_VERIFY_SOURCE_INVALID",
  )
  const exchangeMembers = (root) =>
    [
      "assessment.json",
      "evidence-result.json",
      "schemas.json",
      "ume1-schema.json",
      "manifest.json",
    ].map((name) => join(root, name))
  const saltInside = await privateCopies(join(temporaryRoot, "reviewed-salt-inside"), [
    ...exchangeMembers(reviewedExchangeRoot),
    join(reviewedSaltRoot, "source-salt.json"),
  ])
  verifyRefusal(
    ["--input", saltInside],
    "COMMAND_INPUT_INVALID",
    "REVIEWED_ANSWER_VERIFY_INPUT_INVALID",
  )
  const tamperedClosure = await privateCopies(
    join(temporaryRoot, "reviewed-tampered-closure"),
    exchangeMembers(reviewedExchangeRoot),
  )
  // One byte of the assessment ID: still a valid ID, so only the content binding refuses it.
  const tamperedAssessment = await readFile(join(tamperedClosure, "assessment.json"))
  const idField = `"assessment_id":"${assessmentId}"`
  const idStart = tamperedAssessment.indexOf(idField)
  assert.ok(idStart >= 0)
  tamperedAssessment[idStart + idField.length - 2] ^= 0x03
  await writeFile(join(tamperedClosure, "assessment.json"), tamperedAssessment)
  const g0Wire = await privateCopies(
    join(temporaryRoot, "reviewed-g0-wire"),
    exchangeMembers(join(rejections, "g0-wire")),
  )
  for (const input of [tamperedClosure, g0Wire])
    for (const pair of [[], retainedPair])
      verifyRefusal(
        ["--input", input, ...pair],
        "COMMAND_FAILED",
        "REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID",
      )
  // P11: a salt others can read is a reported finding, not a refusal.
  const openSalt = await privateCopies(join(temporaryRoot, "reviewed-open-salt"), [
    join(reviewedSaltRoot, "source-salt.json"),
  ])
  await chmod(join(openSalt, "source-salt.json"), 0o644)
  await chmod(openSalt, 0o755)
  const openSaltCheck = verifyExchange(
    [
      "--input",
      reviewedExchangeRoot,
      "--source",
      join(project, answerPath),
      "--source-salt",
      openSalt,
    ],
    0,
    [openSalt],
  )
  assert.equal(openSaltCheck.status, "success")
  assert.equal(openSaltCheck.data.source_check, "matched_source_commitment")
  assert.equal(openSaltCheck.data.source_salt_privacy_status, "private_defaults_differ")
  const historicalCommandRefusal = envelope(
    project,
    [
      "evalset",
      "export-assessment",
      "--assessment",
      assessmentId,
      "--output",
      join(temporaryRoot, "reviewed-legacy-export"),
    ],
    3,
  )
  assert.equal(historicalCommandRefusal.data.failure_code, "ASSESSMENT_EXPORT_UNSUPPORTED")

  for (const [signal, expectedExit] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ]) {
    const cancelled = await runCancellationScenario({
      consumer,
      environment,
      envelope,
      signal,
      expectedExit,
      temporaryRoot,
    })
    assert.equal(cancelled.status, "refused")
    assert.equal(cancelled.code, "COMMAND_FAILED")
    assert.equal(cancelled.data.assessment.view_state, "terminal")
    assert.equal(cancelled.data.assessment.terminal_status, "partial_operational")
    assert.deepEqual(cancelled.data.invocation.verifier_process_starts, {
      observed: 1,
      observed_not_started: 0,
      unresolved: 0,
      completeness: "complete",
    })
  }

  const historicalProject = join(temporaryRoot, "historical-project")
  await mkdir(historicalProject)
  assert.equal(envelope(historicalProject, ["init", "--target", "harness"]).status, "success")
  await materializeHistoricalFixture(historicalProject)
  const old = envelope(historicalProject, [
    "assessment",
    "show",
    "--assessment",
    "legacy-v1-terminal",
  ])
  assert.equal(old.status, "success")
  assert.equal(old.data.assessment.schema, "goppi.offline_answer_assessment.v1")
  assert.equal(old.data.invocation.verifier_process_starts.observed, 0)
  const historicalReviewedExport = join(temporaryRoot, "historical-reviewed-export")
  const historicalReviewedSalt = join(temporaryRoot, "historical-reviewed-salt")
  const wrongExporter = envelope(
    historicalProject,
    [
      "assessment",
      "export",
      "--assessment",
      "legacy-v1-terminal",
      "--output",
      historicalReviewedExport,
      "--source-salt-output",
      historicalReviewedSalt,
    ],
    3,
  )
  assert.equal(wrongExporter.code, "COMMAND_FAILED")
  assert.equal(wrongExporter.data.failure_code, "ASSESSMENT_EXPORT_UNSUPPORTED")
  for (const path of [historicalReviewedExport, historicalReviewedSalt])
    await assert.rejects(access(path), { code: "ENOENT" })
  const compared = envelope(historicalProject, [
    "evalset",
    "compare-assessments",
    "--baseline",
    "legacy-v1-terminal",
    "--candidate",
    "legacy-v1-candidate",
  ])
  assert.equal(compared.status, "success")
  const exportRoot = join(temporaryRoot, "historical-export")
  const exported = envelope(historicalProject, [
    "evalset",
    "export-assessment",
    "--assessment",
    "legacy-v1-terminal",
    "--output",
    exportRoot,
  ])
  assert.equal(exported.status, "success")
  const verified = envelope(historicalProject, [
    "evalset",
    "verify-assessment-exchange",
    "--input",
    exportRoot,
  ])
  assert.equal(verified.status, "success")
  console.log("Installed reviewed assessment and historical read/export/compare passed")
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}

async function runCancellationScenario({
  consumer,
  environment,
  envelope,
  expectedExit,
  signal,
  temporaryRoot,
}) {
  const suffix = signal.toLowerCase()
  const project = join(temporaryRoot, `cancelled-${suffix}-project`)
  const marker = join(temporaryRoot, `cancelled-${suffix}-verifier-starts`)
  const assessmentId = `installed-cancelled-${suffix}`
  await mkdir(project)
  assert.equal(envelope(project, ["init", "--target", "harness"]).status, "success")
  await writeFileAt(project, "answers/cancelled.txt", "cancel this verifier\n", 0o644)
  const verifierBody = [
    '"use strict"',
    'const fs = require("node:fs")',
    'const request = JSON.parse(fs.readFileSync(0, "utf8"))',
    `fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({pid:process.pid,cwd:process.cwd()}) + "\\n", {mode: 0o600})`,
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)",
    'process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:request.request_digest,verifier_runtime_digest:request.verifier.runtime_digest,outcome:{kind:"binary",value:true}}))',
  ].join("\n")
  const specPath = `.goppi/authoring/cancelled-${suffix}.json`
  await writeFileAt(
    project,
    specPath,
    `${canonicalJson({
      schema: "goppi.case_inventory_authoring_spec.v1",
      inventory_id: `installed-cancelled-${suffix}-inventory`,
      created_at: "2026-11-03T00:00:00.000Z",
      classification: "synthetic_fixture",
      verifier: {
        verifier_id: `installed-cancelled-${suffix}-verifier`,
        outcome: "binary",
        protocol: "json_stdio_assessment_v1",
        verifier_body: verifierBody,
      },
      cases: [
        {
          case_id: `installed-cancelled-${suffix}-case`,
          family: "installed-signal-cancellation",
          source_group: null,
          source: { kind: "synthetic", reference: `installed/cancelled-${suffix}` },
          instruction: "Wait until the installed CLI is signalled.",
          private_material: "synthetic cancellation fixture",
          controls: [
            {
              control_id: `installed-cancelled-${suffix}-correct`,
              assistant_output: "known correct\n",
              expected_binary: true,
            },
            {
              control_id: `installed-cancelled-${suffix}-wrong`,
              assistant_output: "known wrong\n",
              expected_binary: false,
            },
          ],
        },
      ],
    })}\n`,
    0o600,
  )
  const prepared = envelope(project, [
    "assessment",
    "prepare",
    "--case-spec",
    specPath,
    "--answer",
    "answers/cancelled.txt",
    "--assessment",
    assessmentId,
  ])
  const declarationPath = prepared.data.declaration_template_path
  const declaration = JSON.parse(await readFile(join(project, declarationPath), "utf8"))
  await writeFileAt(
    project,
    declarationPath,
    `${canonicalJson({
      ...declaration,
      reviewer_id: "installed-synthetic-signal-reviewer",
      reviewed_at: "2026-11-03T01:00:00.000Z",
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
      external_exposure: "unknown",
    })}\n`,
    0o600,
  )
  assert.equal(
    envelope(project, [
      "assessment",
      "review",
      "--assessment",
      assessmentId,
      "--declaration",
      declarationPath,
    ]).status,
    "success",
  )

  const child = spawn(
    consumer.goppiBin,
    ["assessment", "execute", "--assessment", assessmentId, "--json-envelope"],
    { cwd: project, env: environment, stdio: ["ignore", "pipe", "pipe"] },
  )
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => (stdout += chunk))
  child.stderr.on("data", (chunk) => (stderr += chunk))
  const closed = new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("close", (status, exitSignal) => resolve({ status, exitSignal }))
  })
  let verifier
  try {
    verifier = await waitForVerifierStart(marker, child, () => stdout + stderr)
    assert.equal(child.kill(signal), true)
    const result = await bounded(closed, `${signal} did not settle the installed assessment CLI`)
    assert.deepEqual(result, { status: expectedExit, exitSignal: null }, stdout + stderr)
    const cancelled = JSON.parse(stdout)
    await waitFor(
      () => !processAlive(verifier.pid),
      `${signal} verifier process ${verifier.pid} exited`,
    )

    const startsBeforeInspection = await verifierStarts(marker)
    assert.deepEqual(startsBeforeInspection, [verifier])
    const replay = envelope(project, ["assessment", "execute", "--assessment", assessmentId], 3)
    assert.equal(replay.status, "refused")
    assert.equal(replay.code, "COMMAND_FAILED")
    assert.equal(replay.data.invocation.mode, "completed_replay")
    assert.equal(replay.data.invocation.verifier_process_starts.observed, 0)
    const shown = envelope(project, ["assessment", "show", "--assessment", assessmentId])
    assert.equal(shown.data.assessment.view_state, "terminal")
    assert.equal(shown.data.assessment.terminal_status, "partial_operational")
    assert.equal(shown.data.invocation.mode, "read_only_inspection")
    assert.equal(shown.data.invocation.verifier_process_starts.observed, 0)
    assert.deepEqual(await verifierStarts(marker), startsBeforeInspection)
    return cancelled
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL")
      await bounded(closed, "installed assessment CLI did not close after SIGKILL", 2_000).catch(
        () => {},
      )
    }
    if (
      verifier !== undefined &&
      processAlive(verifier.pid) &&
      (await ownsVerifierProcess(project, verifier))
    )
      process.kill(verifier.pid, "SIGKILL")
  }
}

async function waitForVerifierStart(marker, child, output) {
  return waitFor(async () => {
    const starts = await verifierStarts(marker)
    if (starts.length > 0) return starts[0]
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`installed assessment exited before verifier start: ${output()}`)
  }, "installed assessment verifier started")
}

async function verifierStarts(marker) {
  try {
    return (await readFile(marker, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const start = JSON.parse(line)
        assert.ok(Number.isSafeInteger(start.pid) && start.pid > 0)
        assert.equal(typeof start.cwd, "string")
        return start
      })
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
}

async function ownsVerifierProcess(project, verifier) {
  if (!/^\.goppi\/native-attempts\/[a-f0-9]{64}\/work$/u.test(relative(project, verifier.cwd)))
    return false
  const expected = await realpath(verifier.cwd).catch(() => undefined)
  if (expected === undefined) return false
  const actual = await processDirectory(verifier.pid)
  return actual === expected
}

async function processDirectory(pid) {
  if (process.platform === "linux") return realpath(`/proc/${pid}/cwd`).catch(() => undefined)
  if (process.platform !== "darwin") return undefined
  const directory = spawnSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
    encoding: "utf8",
  }).stdout?.match(/^n(.+)$/m)?.[1]
  return directory === undefined ? undefined : realpath(directory).catch(() => undefined)
}

async function waitFor(check, description, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${description}`)
}

async function bounded(promise, message, timeoutMs = 15_000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}

/** The documented G1 commitment: SHA-256 over the length-prefixed domain, salt and answer. */
function sourceCommitment(salt, source) {
  const hash = createHash("sha256")
  for (const part of [Buffer.from("goppi:reviewed-answer-source-commitment:v1"), salt, source])
    hash.update(`${part.byteLength}:`).update(part)
  return `sha256:${hash.digest("hex")}`
}

/** Copies files into a new 0700 directory as 0600 files, the private modes Goppi writes. */
async function privateCopies(root, sources) {
  await mkdir(root, { mode: 0o700 })
  await chmod(root, 0o700)
  for (const source of sources) {
    const target = join(root, basename(source))
    await writeFile(target, await readFile(source), { mode: 0o600 })
    await chmod(target, 0o600)
  }
  return root
}

async function writeFileAt(root, relativePath, contents, mode) {
  const path = join(root, relativePath)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, contents, { mode })
  await chmod(path, mode)
}

async function materializeHistoricalFixture(project) {
  const manifest = JSON.parse(await readFile(join(fixtureRoot, "manifest.json"), "utf8"))
  for (const file of manifest.files) {
    const bytes = await readFile(join(fixtureRoot, "project", file.path))
    assert.equal(bytes.length, file.bytes)
    assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256)
    await writeFileAt(project, file.path, bytes, 0o600)
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  return `{${Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
    .join(",")}}`
}
