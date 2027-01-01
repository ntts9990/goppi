import { rm } from "node:fs/promises"

import { afterEach, describe, expect, it } from "vitest"

import {
  computeLegacyVector,
  LEGACY_CASES,
  type LegacyVector,
  legacyCaseName,
  sealedLegacyPlanDigest,
} from "./legacy-vector-builder.js"

// Stored plan/result vectors predate opt-in held-out exposure receipts. Report-view digests track
// renderer changes: next_action copy, stage reasons, repeat stability, paired counts, explicit
// sealed/local classification labels, and the evidence-scope limitation. This last intentional
// view changes update report and gate view digests, while plan/run identity, authentication tags,
// and stored result bytes stay fixed. The v5 writer adds the negative local evidence-scope
// projection to these historical runs. The v6 writer adds the `improvement_observed` projection
// and its exit code, the comparison result with its reason, the hard failures, and the pair
// outcomes of each measured stage. Canonical report bytes have separate historical vectors.
// Since 2026-12-08 the fixture binds a sealed project config and a stored proposal and leaves the
// verifier evidence a real run leaves, which loading a historical result reopens, so every run
// vector below was computed once again from those inputs.
// Since 2026-12-22 a view names a criterion that can pass more often than alpha. That adds one
// limitation to the report and gate views of the two full v3 runs, which have 4 complete pairs.
// The views also count cut answers since then: `cut_answers`, and one line in the report. Without these
// two, every view of these runs has the digest that it had before. No stored value changed.
// `cut_answers.no_answer` then became `stopped_before_answer`. With the old name, every view has the
// digest that it had before.
// Then the limitation about alpha got easier words. That changed the same four view digests of the two
// full v3 runs once more. No stored value changed.
// Since 2026-12-24 the first cost line of the report repeats the cost line of the accounting. With
// the old line, every report view has the digest that it had before.
// The `next_action` of a run that stopped at `same_batch` then named the same_batch evidence and not
// held-in evidence. With the old sentence, the four paused runs have the digests that they had before.
// Since 2026-12-24 the views name whether the model could read private data: `private_data_access`,
// and one line in the report. Without these two, every view has the digest that it had before.
// Then every view began to name the planned arm order: `arm_order`, and one section in the report. For
// these plans it is every baseline session before any candidate session. Without these two, every view
// has the digest that it had before.
// The two unmeasured gate claims are labelled in Markdown. Removing only that annotation
// restores all four previous report digests. The gate view and every stored value stay fixed.
// Then the views began to say how many tests failed after an image: `unplanned_image_failures`.
// These runs have no model, so it is `not_applicable`. Without it, every view has the digest that it had
// before, and no stored value changed.
const PLAN_DIGESTS = {
  "v5-r1": "sha256:42009605074a8743b5f32b52e619a795cf31f17a9b52985110433b7b2b1e9e88",
  "v5-r2": "sha256:7f738cd73aac2b49496741dc2360ce55bb1a955ec2505a0dd45b9df2138df7a9",
} as const

const RUN_VECTORS: Readonly<Record<string, LegacyVector>> = {
  "v5-r1-paused": {
    plan_digest: "sha256:2ddf6a87de33c4efcfaf9962b2bbacf931d271bd243f6e606aa0ffbd74e7779c",
    run_id: "sha256:44ae87745f71664c4b1ecc69a67862407a292269d30f29eeed9a33d8666091ed",
    result_schema: "goppi.local_run_result.v4",
    authentication_tag: "sha256:f9ae7e87d104d0a7ecf8f5c18d922c028c1903816bf74e55bbf114953d9dce46",
    result_bytes_digest: "sha256:5e131972d93fa07d0426d550e82b1e3dbb46ca1d9f6075211039939926108c28",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:22c5fb37025aeb598ccb1e5186a31366f9bc1106ff3d567d16edb00f27e5252a",
    gate_view_digest: "sha256:07eb64519e01d38caa1dc1759c633e48c35c5664119fee3158b4f22e7467c450",
  },
  "v5-r1-full": {
    plan_digest: "sha256:2ddf6a87de33c4efcfaf9962b2bbacf931d271bd243f6e606aa0ffbd74e7779c",
    run_id: "sha256:44ae87745f71664c4b1ecc69a67862407a292269d30f29eeed9a33d8666091ed",
    result_schema: "goppi.local_run_result.v4",
    authentication_tag: "sha256:a6875c5e0ca6333987a168b4a1ff3bc7ae7805e3d8d2e221c7506b8e0b84bda2",
    result_bytes_digest: "sha256:169712a59f0f4fce6ac0a0c0c8f9d5085098a524032191fab07c9e47be4ff75a",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:6f5edab6e9e47add3864b33440e4bfbe8a3d1cee28900b139bad8c53587836af",
    gate_view_digest: "sha256:bd40b68620f2d4c04aad7c6d8f4ee6059f99eaa8d417b4eab7d9f2ff70ad8c4a",
  },
  "v5-r2-paused": {
    plan_digest: "sha256:bb2c08eeeeb73d432554368b9497a95b5e322b5aaea57d90354fa33945353d64",
    run_id: "sha256:91b0f7a74354f8120e0e4a340f2f0bb3b28b7d0bd20740ca41649183dfd05f7f",
    result_schema: "goppi.local_run_result.v4",
    authentication_tag: "sha256:d180aecff0dac580c946e3f7ccb0d41a5b3472b307f50693b42d6f5d917078e1",
    result_bytes_digest: "sha256:a48456f1fcc8b806c98160d153515d761592da6bc6087d62d1789dfbe842a257",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:8082102908af83cc63457d4afb5facfcda051377c36b4eb2d57db7422053a874",
    gate_view_digest: "sha256:d7e914d30b4b6fb997401f33fdb2e6ae65e2cdb63b6b8c15f095f767259f61c1",
  },
  "v5-r2-full": {
    plan_digest: "sha256:bb2c08eeeeb73d432554368b9497a95b5e322b5aaea57d90354fa33945353d64",
    run_id: "sha256:91b0f7a74354f8120e0e4a340f2f0bb3b28b7d0bd20740ca41649183dfd05f7f",
    result_schema: "goppi.local_run_result.v4",
    authentication_tag: "sha256:171458d6e467422f071a6fb563a30d04baacbc9237ebc2894ba2d0120f549d02",
    result_bytes_digest: "sha256:6dc5f0dbaacb5e29b03a0b975d8c42f4d45b49e7b45fb3e60c44d63758678bdb",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:823a3292b5820c2ff3b8fec366b959a29914d57f2ed2801b9d3e1b11c0a4847c",
    gate_view_digest: "sha256:e838d8e54642829cf2b9da8445fbbbfe7c567657d695b859aecfc2754173147c",
  },
}

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("legacy local evaluation vectors", () => {
  it.each(Object.entries(PLAN_DIGESTS))("keeps the sealed %s plan digest", (name, expected) => {
    const [plan, repeats] = name.split("-r") as ["v5", string]
    expect(sealedLegacyPlanDigest(plan, Number(repeats))).toBe(expected)
  })

  it.each(LEGACY_CASES.map((entry) => [legacyCaseName(entry), entry] as const))(
    "keeps stored result and view bytes for %s",
    async (name, entry) => {
      expect(await computeLegacyVector(entry, roots)).toEqual(RUN_VECTORS[name])
    },
  )
})
