import { describe, expect, it } from "vitest"

// allow: SIZE_OK — the exhaustive tamper matrix is a single immutable compatibility data table.

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { PatchManifestSchema } from "../../src/contracts/patch-manifest.js"
import type { PatchManifestV2 } from "../../src/contracts/patch-manifest-v2.js"
import {
  PatchManifestV2Schema,
  sealPatchManifestV2,
} from "../../src/contracts/patch-manifest-v2.js"
import {
  createPatchManifest,
  createPatchManifestV2Payload,
  DIGEST_A,
  DIGEST_B,
  DIGEST_C,
} from "./fixtures.js"

type TamperExpectation = "content_digest" | "structural"

type TamperScenario = Readonly<{
  readonly name: string
  readonly expectation: TamperExpectation
  readonly mutate: (manifest: PatchManifestV2) => unknown
}>

const V2_GOLDEN_DIGEST = "sha256:d353a83c924a4bdd25e843ddd719e50aaf6ec8441be444700b3af93fe33e3c74"

const tamperScenarios = [
  {
    name: "schema tag",
    expectation: "structural",
    mutate: (manifest) => ({ ...manifest, schema: "goppi.patch_manifest.v1" }),
  },
  {
    name: "patch identity",
    expectation: "content_digest",
    mutate: (manifest) => ({ ...manifest, patch_id: "patch-002" }),
  },
  {
    name: "creation timestamp",
    expectation: "content_digest",
    mutate: (manifest) => ({ ...manifest, created_at: "2026-08-26T09:01:00Z" }),
  },
  {
    name: "parent harness version",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      parent: { ...manifest.parent, harness_version: DIGEST_B },
    }),
  },
  {
    name: "parent and candidate nested manifest component",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      parent: {
        ...manifest.parent,
        manifest: { ...manifest.parent.manifest, memory: DIGEST_B },
      },
      candidate: {
        ...manifest.candidate,
        manifest: { ...manifest.candidate.manifest, memory: DIGEST_B },
      },
    }),
  },
  {
    name: "candidate harness version",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      candidate: { ...manifest.candidate, harness_version: DIGEST_C },
    }),
  },
  {
    name: "candidate nested manifest component",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      candidate: {
        ...manifest.candidate,
        manifest: { ...manifest.candidate.manifest, skills: DIGEST_C },
      },
    }),
  },
  {
    name: "ladder ablation attribution and declared second change",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      candidate: {
        ...manifest.candidate,
        manifest: { ...manifest.candidate.manifest, memory: DIGEST_B },
      },
      attribution: {
        mode: "ladder_ablation",
        components: ["skills", "memory"],
        plan_digest: DIGEST_C,
      },
      changes: [
        ...manifest.changes,
        {
          component: "memory",
          path: "harness/memory/lessons.md",
          operation: "modify",
          before_digest: DIGEST_A,
          after_digest: DIGEST_B,
        },
      ],
    }),
  },
  {
    name: "evidence reference",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      evidence_refs: [{ ...manifest.evidence_refs[0], digest: DIGEST_A }],
    }),
  },
  {
    name: "additional evidence reference",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      evidence_refs: [...manifest.evidence_refs, { kind: "evidence", digest: DIGEST_A }],
    }),
  },
  {
    name: "root cause hypothesis and nested evidence reference",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      root_cause: {
        ...manifest.root_cause,
        hypothesis: "A different root cause was asserted.",
        evidence_refs: [DIGEST_A],
      },
    }),
  },
  {
    name: "change file digest",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      changes: [{ ...manifest.changes[0], after_digest: DIGEST_C }],
    }),
  },
  {
    name: "change operation invariant",
    expectation: "structural",
    mutate: (manifest) => ({
      ...manifest,
      changes: [{ ...manifest.changes[0], operation: "delete" }],
    }),
  },
  {
    name: "prediction benefit and nested regression case",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      prediction: {
        ...manifest.prediction,
        benefit: "A different benefit is expected.",
        regressions: [{ ...manifest.prediction.regressions[0], case_ids: ["case-003"] }],
      },
    }),
  },
  {
    name: "rollout budget",
    expectation: "content_digest",
    mutate: (manifest) => ({
      ...manifest,
      constraints: {
        ...manifest.constraints,
        rollout_budget: { ...manifest.constraints.rollout_budget, max_runs: 21 },
      },
    }),
  },
  {
    name: "write scope",
    expectation: "structural",
    mutate: (manifest) => ({
      ...manifest,
      constraints: { ...manifest.constraints, write_scope: "workspace" },
    }),
  },
  {
    name: "top-level unknown addition",
    expectation: "structural",
    mutate: (manifest) => ({ ...manifest, unbound_field: "unexpected" }),
  },
  {
    name: "required top-level omission",
    expectation: "structural",
    mutate: (manifest) => {
      const { evidence_refs: _evidenceRefs, ...withoutEvidenceRefs } = manifest
      return withoutEvidenceRefs
    },
  },
  {
    name: "required nested omission",
    expectation: "structural",
    mutate: (manifest) => {
      const { manifest: _candidateManifest, ...candidateWithoutManifest } = manifest.candidate
      return { ...manifest, candidate: candidateWithoutManifest }
    },
  },
] satisfies readonly TamperScenario[]

describe("PatchManifestV2Schema", () => {
  it("seals the fixed payload deterministically with its literal v2 digest", () => {
    // Given
    const payload = createPatchManifestV2Payload()

    // When
    const first = sealPatchManifestV2(payload)
    const second = sealPatchManifestV2(payload)
    const v1StyleDigest = calculateLengthPrefixedSha256([
      "goppi:patch-manifest-digest:v1",
      canonicalJson(payload),
    ])

    // Then
    expect(first).toEqual(second)
    expect(first.content_digest).toBe(V2_GOLDEN_DIGEST)
    expect(first.content_digest).not.toBe(v1StyleDigest)
    expect(PatchManifestV2Schema.safeParse(first).success).toBe(true)
  })

  it.each(tamperScenarios)(
    "rejects $name while retaining the original content digest",
    ({ expectation, mutate }) => {
      // Given
      const sealed = sealPatchManifestV2(createPatchManifestV2Payload())
      const tampered = mutate(sealed)

      // When
      const result = PatchManifestV2Schema.safeParse(tampered)

      // Then
      expect(tampered).toHaveProperty("content_digest", sealed.content_digest)
      expect(result.success).toBe(false)
      expectIssueClass(result, expectation)
    },
  )

  it("keeps the v1 parser compatible with v1 fixtures", () => {
    // Given
    const v1Manifest = createPatchManifest()

    // When
    const result = PatchManifestSchema.safeParse(v1Manifest)

    // Then
    expect(result.success).toBe(true)
  })
})

function expectIssueClass(
  result: ReturnType<typeof PatchManifestV2Schema.safeParse>,
  expectation: TamperExpectation,
): void {
  if (result.success) {
    throw new Error("tampered patch manifest unexpectedly parsed")
  }
  switch (expectation) {
    case "content_digest":
      expect(result.error.issues.some((issue) => issue.path[0] === "content_digest")).toBe(true)
      return
    case "structural":
      expect(result.error.issues.some((issue) => issue.path[0] !== "content_digest")).toBe(true)
      return
    default:
      assertNever(expectation)
  }
}

function assertNever(value: never): never {
  throw new Error(`unexpected tamper expectation: ${value}`)
}
