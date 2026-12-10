import { rm } from "node:fs/promises"
import { afterEach, describe, expect, it } from "vitest"
import { loadRunSummarySource } from "../../scripts/run-summary-table/load.js"
import { buildRunSummaryTable, renderMarkdown } from "../../scripts/run-summary-table/table.js"
import { createEvalset } from "../evalset/fixtures.js"
import { createRunProject } from "./run-summary-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("sealed case image bindings in the summary", () => {
  it.each([1, 2] as const)(
    "renders every binding from an offline %s-repeat run",
    async (repeats) => {
      const caseImages = createEvalset().cases.map((evalCase, index) => ({
        case_id: evalCase.case_id,
        runner_image_repo_digest: `case-runner@sha256:${String(index + 1).repeat(64)}`,
        verifier_image_repo_digest: `case-verifier@sha256:${String(index + 1).repeat(64)}`,
      }))
      const project = await createRunProject({ repeats, caseImages })
      roots.push(project.root)
      const source = await loadRunSummarySource({
        projectRoot: project.root,
        alias: project.alias,
        generatedAt: "2026-09-20T00:00:00.000Z",
      })
      const result = buildRunSummaryTable(source)
      const markdown = renderMarkdown(result)

      expect(result.digests.some((row) => row.label === "runner 이미지")).toBe(false)
      expect(result.digests.some((row) => row.label === "verifier 이미지")).toBe(false)
      for (const binding of caseImages) {
        for (const role of ["runner", "verifier"] as const) {
          expect(
            result.digests.find((row) => row.label === `${role} 이미지 (${binding.case_id})`),
          ).toMatchObject({
            value: { status: "measured", value: binding[`${role}_image_repo_digest`] },
          })
          expect(markdown).toContain(binding[`${role}_image_repo_digest`])
        }
      }
      expect(markdown).toContain(project.plan.content_digest)
      expect(markdown).toContain("**human_review: required**")
    },
  )
})
