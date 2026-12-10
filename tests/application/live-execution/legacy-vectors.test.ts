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
// projection to these historical runs. Canonical report bytes have separate historical vectors.
// Since 2026-12-08 the fixture binds a sealed project config and a stored proposal and leaves the
// verifier evidence a real run leaves, which loading a historical result reopens, so every run
// vector below was computed once again from those inputs.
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
    view_schema: "goppi.local_run_view.v5",
    report_view_digest: "sha256:5411d06dda0251c0993aadcbc3365e6089dfa0811e870771e4230c5ca785a319",
    gate_view_digest: "sha256:93cf54b8e062bea318f29d621c629b16722990c3def35742fc53dbcd92f9b4ba",
  },
  "v1-r1-full": {
    plan_digest: "sha256:24ea906f2cd91037195e94335da2a9e5e7401dd5bcb37c04fe5641657b8e377c",
    run_id: "sha256:be0531413766506f77a3f7be4597882fe4f16e87d13466be0c4a9621877b6e9f",
    result_schema: "goppi.local_run_result.v1",
    authentication_tag: "sha256:01c8fcd6953b4201282c85b9de21fed994bb61ecf2a112c2c72531ab5bdc6411",
    result_bytes_digest: "sha256:70f3286ede2147fcd5f4969d4eddaa1183197086eb6f65add7354e511f72dfdf",
    view_schema: "goppi.local_run_view.v5",
    report_view_digest: "sha256:9265e86f80fd4929bff4f108c306a719bac41a894c564ef3133603595b8cbaf2",
    gate_view_digest: "sha256:9bbe8bbfa6188e74c03ac3abef336ceef3adc625bba75aa358301ec06e82680d",
  },
  "v2-r2-paused": {
    plan_digest: "sha256:55840c459ff3af93efe3d336912fa9899ddb64a0453b4a5d43b21b61e3290d1a",
    run_id: "sha256:e3357eaf34748e65226c506aefada6eace0a697fa1032012fdb357a975b2ef0b",
    result_schema: "goppi.local_run_result.v2",
    authentication_tag: "sha256:319d3ebc46f5f804bf670fe74c8292654aa3e55342aedc5d275325afd9b19ed4",
    result_bytes_digest: "sha256:b278aac5ffd1387d1248a9fab642fe787212f9e894a2f4ceefecbc7d73276c9a",
    view_schema: "goppi.local_run_view.v5",
    report_view_digest: "sha256:52d322f1e326ddc454ad58f798d9ae3c12ab915ceaa945a17ec13b99ec1b64ed",
    gate_view_digest: "sha256:910abb92142ff6d931a0bcd860b37680cd0322fcb84235398d0652e7c96ef90e",
  },
  "v2-r2-full": {
    plan_digest: "sha256:55840c459ff3af93efe3d336912fa9899ddb64a0453b4a5d43b21b61e3290d1a",
    run_id: "sha256:e3357eaf34748e65226c506aefada6eace0a697fa1032012fdb357a975b2ef0b",
    result_schema: "goppi.local_run_result.v2",
    authentication_tag: "sha256:7bd78b36bfd8d14011b9de680ae0c0d7c75951ecf5c81e90624ab0d9e9b7fc2d",
    result_bytes_digest: "sha256:04f72e005bd70552f97859145271581303baa998fac5824d9495339fbc653c36",
    view_schema: "goppi.local_run_view.v5",
    report_view_digest: "sha256:b274032779131bffa6860c6fe9b1b65e525c4e505774d653b2cbb907b5535cd1",
    gate_view_digest: "sha256:4ad8d07ff11121abdf58cea10997c7888cf3e9e062309874a058029b4659d9ae",
  },
  "v3-r1-paused": {
    plan_digest: "sha256:b916892380ca5f4b7f641759f798229d84940e70b833216090c017ea4242dbb5",
    run_id: "sha256:44ae87745f71664c4b1ecc69a67862407a292269d30f29eeed9a33d8666091ed",
    result_schema: "goppi.local_run_result.v1",
    authentication_tag: "sha256:e8f71208ecc23c8b7b4434d3b126db3b5598acf6020df19b5be096f5b5a37de1",
    result_bytes_digest: "sha256:ef07f10bb70e2c93fa71b62e9c352d160a353f5097990b5df7a921a16657bf1f",
    view_schema: "goppi.local_run_view.v5",
    report_view_digest: "sha256:7de40f6b427ab9ff9c1db449407fa6ed5d3bdbf78b499ba4c915212fb0ca759f",
    gate_view_digest: "sha256:9897ca02c56d4bcfa1f687ebbb92f7c7649559e7c28ec11c3f5524d7b838978f",
  },
  "v3-r1-full": {
    plan_digest: "sha256:b916892380ca5f4b7f641759f798229d84940e70b833216090c017ea4242dbb5",
    run_id: "sha256:44ae87745f71664c4b1ecc69a67862407a292269d30f29eeed9a33d8666091ed",
    result_schema: "goppi.local_run_result.v1",
    authentication_tag: "sha256:abd78197a4b3c9fe736ee773e9e80083bea956b090a18e5252245f1a198ef3f6",
    result_bytes_digest: "sha256:769554835e616c41c77b636731acb523a0d8383785a1a2ebac69f22e53059555",
    view_schema: "goppi.local_run_view.v5",
    report_view_digest: "sha256:73e1c4d9ce165de4b8c850b6b8b062f07659e72f0cc2231b544bd614de8a3fb9",
    gate_view_digest: "sha256:50b0d19a34d7d8ce277c4c90f8d9ff7dcbd139dd9ac66e517da80c9aeb2710c7",
  },
  "v3-r2-paused": {
    plan_digest: "sha256:085f67cdfd792375094ca75e5f09e7ef6a2d612d09a18efcd3c364f2045577cd",
    run_id: "sha256:91b0f7a74354f8120e0e4a340f2f0bb3b28b7d0bd20740ca41649183dfd05f7f",
    result_schema: "goppi.local_run_result.v2",
    authentication_tag: "sha256:9c585e77827eab600239bdcb1eac2b8d93db27ac3bf08eaaadcb0680d3d5516d",
    result_bytes_digest: "sha256:4b3b5b91a5cbd60a42f9eee7d5e66dad83dcbea0d8c32b657c58ab717412df15",
    view_schema: "goppi.local_run_view.v5",
    report_view_digest: "sha256:5172aa43477aba3db1944aa78c430a3479bd2389d3e812fdb953f5252ac3f5e5",
    gate_view_digest: "sha256:eaf5360133fab975991cf12e4649ae86d87d9d5154cc67e68645458a16958845",
  },
  "v3-r2-full": {
    plan_digest: "sha256:085f67cdfd792375094ca75e5f09e7ef6a2d612d09a18efcd3c364f2045577cd",
    run_id: "sha256:91b0f7a74354f8120e0e4a340f2f0bb3b28b7d0bd20740ca41649183dfd05f7f",
    result_schema: "goppi.local_run_result.v2",
    authentication_tag: "sha256:5e2c113d31045356bff750ec3dd503a509e71705dc3ad3c85cc7635416ee0e9d",
    result_bytes_digest: "sha256:6b0cb9ce47c393e676e02c24c0fe5de8a99959c5907a2805460bdea78667d321",
    view_schema: "goppi.local_run_view.v5",
    report_view_digest: "sha256:ffdb41147c6968697255b2648a0ba3f6b1d1f647225aa7707ff6df4728e4da86",
    gate_view_digest: "sha256:a7cacfcaaf1ee618cb1bf17d5e6ae2870f555e43194a5ac89687d212b6581f71",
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
