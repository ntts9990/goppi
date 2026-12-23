import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, it } from "vitest"
import { verifyEvalsetAuthoringExchange } from "../../src/application/evalset-authoring-exchange.js"

const root = fileURLToPath(
  new URL(
    "../../fixtures/exchange-contract/examples/evalset-authoring-exchange.v1/",
    import.meta.url,
  ),
)

it("verifies approved and pending public projections without private material", async () => {
  const approved = await verifyEvalsetAuthoringExchange(join(root, "approved"))
  expect(approved).toMatchObject({
    state: "evalset_approved",
    draft_digest: "sha256:105248a75b97521453bc4f04b325806d8f4a2435049a26ddb5c08ef89c1e732d",
    approval_receipt_digest:
      "sha256:a18f343e6c7d090c9bc962e8ebcb429512bd89c38af616391c25abc068b40a6f",
    manifest_digest: "sha256:4b0471b901e78107ffcc181e6914fbb6cdaa14df0f97b1472abff17820098b9e",
    private_draft_digest_independently_recomputed: false,
    profile_criteria_sealed: false,
  })
  const pending = await verifyEvalsetAuthoringExchange(join(root, "pending"))
  expect(pending).toMatchObject({
    state: "draft_pending_review",
    approval_receipt_digest: null,
    manifest_digest: "sha256:e2db89f49c754814003a072419536fa8a7bf27a747603ab8985908346351b7dc",
  })
  for (const state of ["approved", "pending"]) {
    const path = join(root, state)
    const bytes = (
      await Promise.all((await readdir(path)).map((name) => readFile(join(path, name), "utf8")))
    ).join("")
    expect(bytes).not.toContain('"salt":')
    expect(bytes).not.toContain("Return the number 42 for case-a")
    expect(bytes).not.toContain("PRIVATE_EXPECTED_CANARY_42")
    expect(bytes).not.toContain("PRIVATE_VERIFIER_SOURCE_CANARY")
  }
  const draft = await readFile(join(root, "approved", "draft-binding.json"), "utf8")
  expect(draft).toContain('"split_salt_origin":"csprng_generated"')
})

it.each(["missing", "tampered", "cross-mismatch"])("refuses %s public evidence", async (name) => {
  await expect(verifyEvalsetAuthoringExchange(join(root, name))).rejects.toMatchObject({
    code: "AUTHORING_EXCHANGE_INVALID",
  })
})
