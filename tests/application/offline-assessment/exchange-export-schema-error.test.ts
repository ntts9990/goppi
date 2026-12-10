import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const loadOperatorAnswerUme1SchemaBytes = vi.hoisted(() =>
  vi.fn(async (): Promise<Uint8Array> => {
    throw new RangeError("bundled schema resource size mismatch")
  }),
)

vi.mock("../../../src/operator-answer-exchange-resource.js", () => ({
  loadOperatorAnswerUme1SchemaBytes,
}))

import { exportOperatorAnswerAssessment } from "../../../src/application/offline-assessment/exchange-export.js"
import { materializeLegacyOfflineAssessmentFixture } from "./legacy-fixture-helper.js"

const cleanup = new Set<string>()

afterEach(async () => {
  await Promise.all([...cleanup].map((path) => rm(path, { force: true, recursive: true })))
  cleanup.clear()
})

describe("operator-answer exchange bundled schema failures", () => {
  it("classifies a bundled schema resource mismatch as an invalid source before output reservation", async () => {
    const projectRoot = await materializeLegacyOfflineAssessmentFixture()
    cleanup.add(projectRoot)
    const parent = await mkdtemp(join(tmpdir(), "goppi-answer-exchange-schema-error-"))
    cleanup.add(parent)
    const outputRoot = join(parent, "exchange")

    await expect(
      exportOperatorAnswerAssessment({
        projectRoot,
        assessmentId: "legacy-v1-terminal",
        outputRoot,
      }),
    ).rejects.toMatchObject({ code: "OPERATOR_ANSWER_EXPORT_SOURCE_INVALID" })
    expect(loadOperatorAnswerUme1SchemaBytes).toHaveBeenCalledOnce()
    await expect(stat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
  })
})
