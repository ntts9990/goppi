import { createHash } from "node:crypto"
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { initializeProject } from "../../../src/application/init.js"
import { executeAssessmentCommand } from "../../../src/application/offline-assessment/command.js"
import {
  prepareReviewedOfflineAssessment,
  reviewPreparedOfflineAssessment,
} from "../../../src/application/offline-assessment/reviewed-preparation.js"
import { assessReviewedOperatorAnswerSet } from "../../../src/application/offline-assessment/service.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { enrollProjectDataIdentity } from "../../../src/project/project-identity-store.js"
import { completedSingleCaseDeclaration, singleCaseAuthoringSpec } from "./single-case-fixture.js"

const id = "claim-shadow-001"
const golden = join(import.meta.dirname, "../../../fixtures/conformance/reviewed-answer-exchange")
const roots = new Set<string>()
afterEach(async () => {
  await Promise.all([...roots].map((r) => rm(r, { recursive: true, force: true })))
  roots.clear()
})
const sha = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`
const members = [
  "assessment.json",
  "evidence-result.json",
  "schemas.json",
  "ume1-schema.json",
  "manifest.json",
] as const
const cliRequest = (cwd: string, args: string[]) =>
  ({
    schema: "goppi.command_request.v1",
    command: "assessment",
    args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd, env: {}, node_version: process.versions.node, platform: process.platform },
  }) satisfies ApplicationCommandRequest

describe("reviewed exchange G1 entrypoints", () => {
  it("exports the G1 wire and a separate private salt from a real completed assessment", async () => {
    const project = await mkdtemp(join(tmpdir(), "goppi-g0-v2-project-"))
    const parent = await mkdtemp(join(tmpdir(), "goppi-g0-v2-output-"))
    roots.add(project)
    roots.add(parent)
    const output = join(parent, "exchange")
    const saltOutput = join(parent, "salt")
    await mkdir(join(project, "harness"), { recursive: true })
    await writeFile(join(project, "harness/system-prompt.md"), "g0\n")
    await initializeProject(project, "./harness")
    await enrollProjectDataIdentity(project)
    const answer = "answers/packet.json"
    await mkdir(join(project, dirname(answer)), { recursive: true, mode: 0o700 })
    await writeFile(
      join(project, answer),
      await readFile(join(golden, "synthetic-claim-packet.json")),
      { mode: 0o600 },
    )
    await chmod(join(project, answer), 0o600)
    const prepared = await prepareReviewedOfflineAssessment({
      projectRoot: project,
      assessmentId: id,
      finalAnswerPath: answer,
      resources: {
        workload_timeout_ms: 5000,
        termination_grace_ms: 1000,
        stdout_bytes: 65536,
        stderr_bytes: 65536,
      },
      producerClaim: { id: "synthetic-shadow", version: "v1" },
      caseSpec: singleCaseAuthoringSpec(verifier),
    })
    await reviewPreparedOfflineAssessment({
      projectRoot: project,
      assessmentId: id,
      declaration: await completedSingleCaseDeclaration(
        project,
        prepared.declaration_template_path,
      ),
    })
    const done = await assessReviewedOperatorAnswerSet({ projectRoot: project, assessmentId: id })
    expect(done.assessment).toMatchObject({
      terminal_status: "complete",
      controls: { controls_matched: 2 },
      counts: { binary_true: 1 },
    })
    await expect(
      executeAssessmentCommand(
        cliRequest(project, [
          "export",
          "--assessment",
          id,
          "--output",
          output,
          "--source-salt-output",
          saltOutput,
        ]),
      ),
    ).resolves.toMatchObject({
      status: "success",
      data: {
        schema: "goppi.reviewed_answer_exchange_export_result.v1",
        assessment_id: id,
        source_salt: "written_outside_exchange",
      },
    })
    // The salt is private, outside the exchange, and never one of its members.
    expect((await stat(saltOutput)).mode & 0o777).toBe(0o700)
    expect(await readdir(saltOutput)).toEqual(["source-salt.json"])
    expect((await stat(join(saltOutput, "source-salt.json"))).mode & 0o777).toBe(0o600)
    expect((await readdir(output)).sort()).toEqual([...members].sort())
    const salt = JSON.parse(await readFile(join(saltOutput, "source-salt.json"), "utf8"))
    const saltBytes = Buffer.from(salt.salt, "base64")
    expect(saltBytes.byteLength).toBe(32)
    const packet = await readFile(join(golden, "synthetic-claim-packet.json"))
    const commitment = calculateLengthPrefixedSha256([
      "goppi:reviewed-answer-source-commitment:v1",
      saltBytes,
      packet,
    ])
    expect(salt.source_commitment).toBe(commitment)

    // With the golden salt's commitment put back, every member is the G1 golden byte for byte.
    const exported = Object.fromEntries(
      await Promise.all(members.map(async (name) => [name, await readFile(join(output, name))])),
    ) as Record<(typeof members)[number], Buffer>
    const goldenOf = (name: string) => readFile(join(golden, name))
    const assessment = JSON.parse(exported["assessment.json"].toString("utf8"))
    expect(assessment.source.source_commitment).toBe(commitment)
    const goldenAssessment = JSON.parse((await goldenOf("assessment.json")).toString("utf8"))
    expect({
      ...assessment,
      source: {
        ...assessment.source,
        source_commitment: goldenAssessment.source.source_commitment,
      },
    }).toEqual(goldenAssessment)
    const evidence = JSON.parse(exported["evidence-result.json"].toString("utf8"))
    expect(evidence.source.identity.raw_hash).toBe(sha(exported["assessment.json"]))
    const goldenEvidence = JSON.parse((await goldenOf("evidence-result.json")).toString("utf8"))
    expect({
      ...evidence,
      source: {
        ...evidence.source,
        identity: {
          ...evidence.source.identity,
          raw_hash: goldenEvidence.source.identity.raw_hash,
        },
      },
    }).toEqual(goldenEvidence)
    expect(exported["schemas.json"]).toEqual(await goldenOf("schemas.json"))
    expect(exported["ume1-schema.json"]).toEqual(await goldenOf("ume1-schema.json"))
    expect(exported["assessment.json"].toString("utf8")).not.toContain(sha(packet).slice(7))

    await expect(
      executeAssessmentCommand(
        cliRequest(project, [
          "verify-exchange",
          "--input",
          output,
          "--source",
          join(project, answer),
          "--source-salt",
          saltOutput,
        ]),
      ),
    ).resolves.toMatchObject({
      status: "success",
      data: {
        source_check: "matched_source_commitment",
        next_action: "inspect_structural_actions",
      },
    })
  }, 30000)

  it("verifies the exact five-member G1 closure and its retained packet through the supported entrypoint", async () => {
    const input = await mkdtemp(join(tmpdir(), "goppi-g0-v2-verify-"))
    roots.add(input)
    await chmod(input, 0o700)
    for (const name of [
      "assessment.json",
      "evidence-result.json",
      "schemas.json",
      "ume1-schema.json",
      "manifest.json",
    ]) {
      await copyFile(join(golden, name), join(input, name))
      await chmod(join(input, name), 0o600)
    }
    await expect(
      executeAssessmentCommand(cliRequest(input, ["verify-exchange", "--input", input])),
    ).resolves.toMatchObject({
      status: "success",
      data: {
        schema: "goppi.reviewed_answer_exchange_verification_result.v1",
        action: "verify_exchange",
        status: "valid",
        integrity_scope: "self_consistent_content_closure",
        source_check: "not_checked",
        next_action: "check_retained_source",
      },
    })

    const retained = await mkdtemp(join(tmpdir(), "goppi-g1-retained-"))
    roots.add(retained)
    const saltDirectory = join(retained, "salt")
    await mkdir(saltDirectory, { mode: 0o700 })
    await copyFile(join(golden, "source-salt.json"), join(saltDirectory, "source-salt.json"))
    await chmod(join(saltDirectory, "source-salt.json"), 0o600)
    const packet = join(retained, "packet.json")
    await copyFile(join(golden, "synthetic-claim-packet.json"), packet)
    // The retained packet's identity is its bytes; a read-only copy still matches.
    await chmod(packet, 0o400)
    const withSource = ["verify-exchange", "--input", input, "--source", packet]
    await expect(
      executeAssessmentCommand(cliRequest(input, [...withSource, "--source-salt", saltDirectory])),
    ).resolves.toMatchObject({
      status: "success",
      data: {
        source_check: "matched_source_commitment",
        next_action: "inspect_structural_actions",
      },
    })
    await expect(executeAssessmentCommand(cliRequest(input, withSource))).rejects.toMatchObject({
      code: "REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE",
    })
  })
})
const verifier = `"use strict"\nconst fs=require("node:fs")\nconst r=JSON.parse(fs.readFileSync(0,"utf8"))\nconst value=r.task.assistant_output!=="known wrong\\n"\nprocess.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value}}))\n`
