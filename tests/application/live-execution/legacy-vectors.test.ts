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
const PLAN_DIGESTS = {
  "v1-r1": "sha256:4a29cfd0e7deefe9f7eeaada435b6a8115e6a37f6cdfb3fa9823aeb16b6bab12",
  "v2-r2": "sha256:4a0c3fa2ae6a90d863281af5ed25ceeb03aef14dc03d5693fa7c4ec78d73897c",
  "v2-r100": "sha256:b595b72dec02c1511bf3ce79ead7bf3d961bb553a52b543293af9f378b3620fb",
  "v3-r1": "sha256:cdbd53beb02ac6a62183672ddb1383edb1f5023dce22db2e8595c30b81b37292",
  "v3-r2": "sha256:36115be19e712286d71d8a78de70e292374f89983b44cbb5267827ccd1c66eac",
} as const

const RUN_VECTORS: Readonly<Record<string, LegacyVector>> = {
  "v1-r1-paused": {
    plan_digest: "sha256:24ea906f2cd91037195e94335da2a9e5e7401dd5bcb37c04fe5641657b8e377c",
    run_id: "sha256:be0531413766506f77a3f7be4597882fe4f16e87d13466be0c4a9621877b6e9f",
    result_schema: "goppi.local_run_result.v1",
    authentication_tag: "sha256:dd853c76d336b46664cd819e86b9661cfe58c1275c03f71dd41c3c0e5ee4af30",
    result_bytes_digest: "sha256:38f6f9927a2eb96a0a74c0199aa924e3abc712dd096218cbe306ae52e4df1fc3",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:4b5b602b82a73e17afc14710571118850c87c60e07398a47bc349bac98f0505b",
    gate_view_digest: "sha256:5c530f5d5846b3624ad0c3736bde76656589324efdf0d20abb214afbe5a82e63",
  },
  "v1-r1-full": {
    plan_digest: "sha256:24ea906f2cd91037195e94335da2a9e5e7401dd5bcb37c04fe5641657b8e377c",
    run_id: "sha256:be0531413766506f77a3f7be4597882fe4f16e87d13466be0c4a9621877b6e9f",
    result_schema: "goppi.local_run_result.v1",
    authentication_tag: "sha256:01c8fcd6953b4201282c85b9de21fed994bb61ecf2a112c2c72531ab5bdc6411",
    result_bytes_digest: "sha256:70f3286ede2147fcd5f4969d4eddaa1183197086eb6f65add7354e511f72dfdf",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:43fde00481ca20d344254f9ac9aec35d3d846d2c84c6254226274c98dc59c512",
    gate_view_digest: "sha256:5ddb7eed12ed448e0f81f4e1acd8ec11da41ed52c5b72b4d6bb61434df670845",
  },
  "v2-r2-paused": {
    plan_digest: "sha256:55840c459ff3af93efe3d336912fa9899ddb64a0453b4a5d43b21b61e3290d1a",
    run_id: "sha256:e3357eaf34748e65226c506aefada6eace0a697fa1032012fdb357a975b2ef0b",
    result_schema: "goppi.local_run_result.v2",
    authentication_tag: "sha256:319d3ebc46f5f804bf670fe74c8292654aa3e55342aedc5d275325afd9b19ed4",
    result_bytes_digest: "sha256:b278aac5ffd1387d1248a9fab642fe787212f9e894a2f4ceefecbc7d73276c9a",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:5871a9ff53f183c04f31183caea145b96105d58b11118ec37b549fdf882d0a51",
    gate_view_digest: "sha256:61dc089f53bcf627c8fc6411beebbc5c8a2c32a4e2b668a7c70b59d2bc1eb433",
  },
  "v2-r2-full": {
    plan_digest: "sha256:55840c459ff3af93efe3d336912fa9899ddb64a0453b4a5d43b21b61e3290d1a",
    run_id: "sha256:e3357eaf34748e65226c506aefada6eace0a697fa1032012fdb357a975b2ef0b",
    result_schema: "goppi.local_run_result.v2",
    authentication_tag: "sha256:7bd78b36bfd8d14011b9de680ae0c0d7c75951ecf5c81e90624ab0d9e9b7fc2d",
    result_bytes_digest: "sha256:04f72e005bd70552f97859145271581303baa998fac5824d9495339fbc653c36",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:4d13d78ce4df202fd3776059714826afb183e2642aed2311bb72aa2477eb1115",
    gate_view_digest: "sha256:3bbaf9f7484c91c0ff907b03ee50035c4362e65539122f8d74c443617f65ee6f",
  },
  "v3-r1-paused": {
    plan_digest: "sha256:b916892380ca5f4b7f641759f798229d84940e70b833216090c017ea4242dbb5",
    run_id: "sha256:44ae87745f71664c4b1ecc69a67862407a292269d30f29eeed9a33d8666091ed",
    result_schema: "goppi.local_run_result.v1",
    authentication_tag: "sha256:e8f71208ecc23c8b7b4434d3b126db3b5598acf6020df19b5be096f5b5a37de1",
    result_bytes_digest: "sha256:ef07f10bb70e2c93fa71b62e9c352d160a353f5097990b5df7a921a16657bf1f",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:0a36d3bdceeede6d8407b86e3f5ef11d0aee166fc41f6c5982d7161b81eb06f7",
    gate_view_digest: "sha256:8b9a5dfe3a699a6b37b26245b6771ee0bcff16ab8ae58bc4ea49ea24d0671c73",
  },
  "v3-r1-full": {
    plan_digest: "sha256:b916892380ca5f4b7f641759f798229d84940e70b833216090c017ea4242dbb5",
    run_id: "sha256:44ae87745f71664c4b1ecc69a67862407a292269d30f29eeed9a33d8666091ed",
    result_schema: "goppi.local_run_result.v1",
    authentication_tag: "sha256:abd78197a4b3c9fe736ee773e9e80083bea956b090a18e5252245f1a198ef3f6",
    result_bytes_digest: "sha256:769554835e616c41c77b636731acb523a0d8383785a1a2ebac69f22e53059555",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:ca5c5fcc55dec7951a59ac029fac9b56722d0012f4245f0f1f6f3cb89720c079",
    gate_view_digest: "sha256:62cfb5d1229fc7e36368a116dbf269d73ed755389798ca0628ad9ecd1f9bcd94",
  },
  "v3-r2-paused": {
    plan_digest: "sha256:085f67cdfd792375094ca75e5f09e7ef6a2d612d09a18efcd3c364f2045577cd",
    run_id: "sha256:91b0f7a74354f8120e0e4a340f2f0bb3b28b7d0bd20740ca41649183dfd05f7f",
    result_schema: "goppi.local_run_result.v2",
    authentication_tag: "sha256:9c585e77827eab600239bdcb1eac2b8d93db27ac3bf08eaaadcb0680d3d5516d",
    result_bytes_digest: "sha256:4b3b5b91a5cbd60a42f9eee7d5e66dad83dcbea0d8c32b657c58ab717412df15",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:7207114bf0ca02c317b8ff5470ff084622603758e905bae256e21e79d12f5402",
    gate_view_digest: "sha256:0b382c9f997014ed6edfca338b6b581ab89aafc0b9647eb11ace377d5cd39c33",
  },
  "v3-r2-full": {
    plan_digest: "sha256:085f67cdfd792375094ca75e5f09e7ef6a2d612d09a18efcd3c364f2045577cd",
    run_id: "sha256:91b0f7a74354f8120e0e4a340f2f0bb3b28b7d0bd20740ca41649183dfd05f7f",
    result_schema: "goppi.local_run_result.v2",
    authentication_tag: "sha256:5e2c113d31045356bff750ec3dd503a509e71705dc3ad3c85cc7635416ee0e9d",
    result_bytes_digest: "sha256:6b0cb9ce47c393e676e02c24c0fe5de8a99959c5907a2805460bdea78667d321",
    view_schema: "goppi.local_run_view.v6",
    report_view_digest: "sha256:3ebd5ae0e97c8c4848f70670c40c3038a139dfdbe47bb6f6675921fb11a1ec94",
    gate_view_digest: "sha256:c6b20a06a90e10561c741e7030c1db124e2a635f9f1667984ca4768dc5f8845a",
  },
}

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("legacy local evaluation vectors", () => {
  it.each(Object.entries(PLAN_DIGESTS))("keeps the sealed %s plan digest", (name, expected) => {
    const [plan, repeats] = name.split("-r") as ["v1" | "v2" | "v3", string]
    expect(sealedLegacyPlanDigest(plan, Number(repeats))).toBe(expected)
  })

  it.each(LEGACY_CASES.map((entry) => [legacyCaseName(entry), entry] as const))(
    "keeps stored result and view bytes for %s",
    async (name, entry) => {
      expect(await computeLegacyVector(entry, roots)).toEqual(RUN_VECTORS[name])
    },
  )
})
