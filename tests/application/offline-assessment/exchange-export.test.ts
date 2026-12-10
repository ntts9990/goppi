import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { exportOperatorAnswerAssessment } from "../../../src/application/offline-assessment/exchange-export.js"
import {
  type OperatorAnswerExchangeArtifactName,
  validateOperatorAnswerExchangeClosure,
} from "../../../src/application/offline-assessment/exchange-profile.js"
import { materializeLegacyOfflineAssessmentFixture } from "./legacy-fixture-helper.js"

const TERMINAL_ASSESSMENT_ID = "legacy-v1-terminal"

const cleanup = new Set<string>()
afterEach(async () => {
  await Promise.all([...cleanup].map((path) => rm(path, { force: true, recursive: true })))
  cleanup.clear()
})

describe("operator-answer exchange export", () => {
  it("publishes an authenticated terminal assessment in private manifest-last order", async () => {
    const projectRoot = await materializeLegacyOfflineAssessmentFixture()
    cleanup.add(projectRoot)
    const parent = await mkdtemp(join(tmpdir(), "goppi-answer-exchange-"))
    cleanup.add(parent)
    const outputRoot = join(parent, "exchange")
    const written: OperatorAnswerExchangeArtifactName[] = []
    const result = await exportOperatorAnswerAssessment(
      { projectRoot, assessmentId: TERMINAL_ASSESSMENT_ID, outputRoot },
      {
        beforeWrite: (name) => {
          written.push(name)
        },
      },
    )
    expect(result).toMatchObject({
      schema: "goppi.operator_answer_exchange_export_result.v1",
      status: "exported",
      terminal_status: "complete",
      subject_count: 3,
      source_local_authentication_checked: true,
      producer_execution_authenticated: false,
      independent_provenance_established: false,
    })
    expect(written).toEqual([
      "assessment.json",
      "evidence-result.json",
      "schema.json",
      "ume1-schema.json",
      "manifest.json",
    ])
    expect((await stat(outputRoot)).mode & 0o777).toBe(0o700)
    const artifacts = await Promise.all(
      written.map(async (name) => {
        const path = join(outputRoot, name)
        expect((await stat(path)).mode & 0o777).toBe(0o600)
        return { name, bytes: await readFile(path) }
      }),
    )
    expect(validateOperatorAnswerExchangeClosure(artifacts).manifest.content_digest).toBe(
      result.manifest_digest,
    )
    const allBytes = artifacts.map(({ bytes }) => bytes.toString("utf8")).join("\n")
    expect(allBytes).not.toContain("hmac-sha256:")
    expect(allBytes).not.toContain(projectRoot)
    await expect(
      exportOperatorAnswerAssessment({
        projectRoot,
        assessmentId: TERMINAL_ASSESSMENT_ID,
        outputRoot,
      }),
    ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_EXPORT_OUTPUT_INVALID" })
    const insideProject = join(projectRoot, "exchange")
    await expect(
      exportOperatorAnswerAssessment({
        projectRoot,
        assessmentId: TERMINAL_ASSESSMENT_ID,
        outputRoot: insideProject,
      }),
    ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_EXPORT_OUTPUT_INVALID" })
    await expect(stat(insideProject)).rejects.toMatchObject({ code: "ENOENT" })
  }, 30_000)

  it("refuses missing source before reserving output, and leaves an invalid prefix after interruption", async () => {
    const projectRoot = await materializeLegacyOfflineAssessmentFixture()
    cleanup.add(projectRoot)
    const parent = await mkdtemp(join(tmpdir(), "goppi-answer-exchange-"))
    cleanup.add(parent)
    const outputRoot = join(parent, "exchange")
    await expect(
      exportOperatorAnswerAssessment({
        projectRoot,
        assessmentId: "missing-assessment",
        outputRoot,
      }),
    ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_EXPORT_SOURCE_INVALID" })
    await expect(stat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(
      exportOperatorAnswerAssessment(
        { projectRoot, assessmentId: TERMINAL_ASSESSMENT_ID, outputRoot },
        {
          beforeWrite: (name) => {
            if (name === "manifest.json") throw new Error("injected stop")
          },
        },
      ),
    ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_EXPORT_OUTPUT_INVALID" })
    expect((await readdir(outputRoot)).sort()).toEqual(
      ["assessment.json", "evidence-result.json", "schema.json", "ume1-schema.json"].sort(),
    )
    expect(await readFile(join(outputRoot, "assessment.json"), "utf8")).toContain(
      "goppi.operator_answer_exchange_assessment.v1",
    )
    await expect(
      exportOperatorAnswerAssessment({
        projectRoot,
        assessmentId: TERMINAL_ASSESSMENT_ID,
        outputRoot,
      }),
    ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_EXPORT_OUTPUT_INVALID" })
  }, 30_000)

  it("maps an oversized stored source artifact to source-invalid before output reservation", async () => {
    const projectRoot = await materializeLegacyOfflineAssessmentFixture()
    cleanup.add(projectRoot)
    await writeFile(
      join(projectRoot, ".goppi/offline-assessments", TERMINAL_ASSESSMENT_ID, "intent.json"),
      "x".repeat(1024 * 1024 + 1),
      { mode: 0o600 },
    )
    const parent = await mkdtemp(join(tmpdir(), "goppi-answer-exchange-"))
    cleanup.add(parent)
    const outputRoot = join(parent, "exchange")
    await expect(
      exportOperatorAnswerAssessment({
        projectRoot,
        assessmentId: TERMINAL_ASSESSMENT_ID,
        outputRoot,
      }),
    ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_EXPORT_SOURCE_INVALID" })
    await expect(stat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
  })
})
