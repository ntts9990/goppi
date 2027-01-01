import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  attach,
  declareAndReview,
  external,
  externalWorkspace,
  IMPORT_ALIAS,
  resultFile,
  reviewDeclaration,
  slotArgs,
  writePrivateJson,
} from "./fixture.js"

const workspace = externalWorkspace()
afterEach(workspace.cleanup)

describe("external declaration and review", () => {
  it("returns the existing declaration for the same spec and refuses a different one", async () => {
    const root = await workspace.project()
    const created = await external(root, "declare", "--spec", "spec.json")
    const again = await external(root, "declare", "--spec", "spec.json")
    expect(again).toMatchObject({
      exit: 0,
      data: { disposition: "existing", spec_digest: created.data.spec_digest },
    })
    const spec = JSON.parse(await readFile(join(root, "spec.json"), "utf8"))
    await writePrivateJson(join(root, "other.json"), { ...spec, repeats: 2 })
    expect(await external(root, "declare", "--spec", "other.json")).toMatchObject({
      exit: 3,
      data: { failure_code: "EXTERNAL_IMPORT_EXISTS_DIFFERENT" },
    })
  })

  it("requires the review before a reservation, an attachment or a grade", async () => {
    const root = await workspace.project()
    await external(root, "declare", "--spec", "spec.json")
    const pending = { exit: 2, data: { failure_code: "EXTERNAL_REVIEW_REQUIRED" } }
    expect(await external(root, "reserve", ...slotArgs("pipe-a", "baseline"))).toMatchObject(
      pending,
    )
    expect(
      await attach(root, "pipe-a", "baseline", resultFile("gx1_unreserved", "baseline")),
    ).toMatchObject(pending)
    expect(await external(root, "grade", "--import", IMPORT_ALIAS)).toMatchObject(pending)
  })

  it("refuses a review of other material and a second, different review", async () => {
    const root = await workspace.project()
    const review = (path: string) =>
      external(root, "review", "--import", IMPORT_ALIAS, "--declaration", path)
    const { data } = await external(root, "declare", "--spec", "spec.json")
    await writePrivateJson(
      join(root, "other-review.json"),
      reviewDeclaration(`sha256:${"0".repeat(64)}`),
    )
    expect(await review("other-review.json")).toMatchObject({
      exit: 3,
      data: { failure_code: "EXTERNAL_REVIEW_DECLARATION_MISMATCH" },
    })
    await declareAndReview(root)
    expect(await review("review.json")).toMatchObject({
      exit: 0,
      data: { disposition: "existing", identity_authenticated: false },
    })
    await writePrivateJson(join(root, "second-review.json"), {
      ...reviewDeclaration(data.spec_digest),
      reviewer_id: "another-reviewer",
    })
    expect(await review("second-review.json")).toMatchObject({
      exit: 3,
      data: { failure_code: "EXTERNAL_REVIEW_ALREADY_RECORDED" },
    })
  })

  it("refuses a repeated key in the spec, which could seal a value the reader did not see", async () => {
    const root = await workspace.project()
    const text = await readFile(join(root, "spec.json"), "utf8")
    for (const repeated of [
      text.replace("{", '{"repeats":5,'),
      text.replace('"policy":{', '"policy":{"max_infra_retri\\u0065s":3,'),
    ]) {
      expect(JSON.parse(repeated)).toEqual(JSON.parse(text))
      await writeFile(join(root, "repeated.json"), repeated, { mode: 0o600 })
      expect(await external(root, "declare", "--spec", "repeated.json")).toMatchObject({
        exit: 3,
        data: { failure_code: "EXTERNAL_SPEC_INVALID" },
      })
    }
  })

  it("refuses a repeated key in the review declaration", async () => {
    const root = await workspace.project()
    const { data } = await external(root, "declare", "--spec", "spec.json")
    const text = JSON.stringify(reviewDeclaration(data.spec_digest))
    await writeFile(
      join(root, "review.json"),
      text.replace("{", '{"reviewed_private_material":false,'),
      { mode: 0o600 },
    )
    expect(
      await external(root, "review", "--import", IMPORT_ALIAS, "--declaration", "review.json"),
    ).toMatchObject({ exit: 3, data: { failure_code: "EXTERNAL_REVIEW_INVALID" } })
  })

  it("keeps the largest accepted declaration readable", async () => {
    const instruction = "x".repeat(200_000)
    const root = await workspace.project((spec) => {
      spec.cases = Array.from({ length: 40 }, (_, index) => ({
        case_id: `pipe-${String(index).padStart(2, "0")}`,
        instruction,
        private_material: "leak",
        verifier_source: "synthetic",
        control_pass: "leak",
        control_fail: "wrong",
      }))
    })
    const declared = await external(root, "declare", "--spec", "spec.json")
    expect(declared.exit).toBe(0)
    expect(await external(root, "show", "--import", IMPORT_ALIAS)).toMatchObject({
      exit: 0,
      data: { state: "pending_human_review", spec_digest: declared.data.spec_digest },
    })
  })

  it.each([
    ["an alias that was never declared", "never-declared"],
    ["text that cannot be an alias", "../water-check"],
  ])("names %s as not found", async (_name, alias) => {
    const root = await workspace.project()
    await external(root, "declare", "--spec", "spec.json")
    expect(await external(root, "show", "--import", alias)).toMatchObject({
      exit: 3,
      data: { failure_code: "EXTERNAL_IMPORT_NOT_FOUND" },
    })
  })
})
