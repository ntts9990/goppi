import { createHmac } from "node:crypto"

import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  StoredArtifactAttestationSchema,
  sealStoredArtifactAttestation,
  verifyStoredArtifactAuthentication,
} from "../../src/measurement/stored-artifact-attestation.js"

const KEY = new Uint8Array(32).fill(7)
const BINDING = {
  run_id: `sha256:${"1".repeat(64)}`,
  stage: "held_in",
  stage_input_digest: `sha256:${"2".repeat(64)}`,
  artifact_digest: `sha256:${"3".repeat(64)}`,
  ledger_digest: `sha256:${"4".repeat(64)}`,
} as const
const BUILD = {
  package_name: "goppi",
  package_version: "0.1.0",
  build_digest: { dirHash: "4700ec2d5679e5454bf7eaa5eb59429cc0ff452e736f4828bbc91695c64df7d4" },
  build_digest_unavailable_reason: null,
} as const

describe("stored artifact attestation", () => {
  it("keeps v1 bytes, tag and digest", () => {
    const v1 = sealStoredArtifactAttestation(
      { schema: "goppi.stored_artifact_attestation.v1", ...BINDING },
      KEY,
    )
    // Recorded from the v1-only implementation before v2 was added.
    expect(canonicalJson(v1)).toBe(
      '{"artifact_digest":"sha256:3333333333333333333333333333333333333333333333333333333333333333","authentication_tag":"sha256:188ef7c5208daa2125716ba40793c2c95a93a0b93bcb54d3e864406516f77f74","content_digest":"sha256:76d70709c545066d4f29a7c9cee129038852a5c31e12062b908eda9a04c41085","ledger_digest":"sha256:4444444444444444444444444444444444444444444444444444444444444444","run_id":"sha256:1111111111111111111111111111111111111111111111111111111111111111","schema":"goppi.stored_artifact_attestation.v1","stage":"held_in","stage_input_digest":"sha256:2222222222222222222222222222222222222222222222222222222222222222"}',
    )
    expect(verifyStoredArtifactAuthentication(v1, KEY)).toBe(true)
  })

  it("authenticates the producer build of a v2 record under its own domains", () => {
    const unsigned = {
      schema: "goppi.stored_artifact_attestation.v2",
      ...BINDING,
      producer_build: BUILD,
    } as const
    const v2 = sealStoredArtifactAttestation(unsigned, KEY)
    const tag = `sha256:${createHmac("sha256", KEY)
      .update(`goppi:stored-artifact-attestation-auth:v2\0${canonicalJson(unsigned)}`)
      .digest("hex")}`
    const { content_digest: _digest, ...payload } = v2
    expect(v2).toEqual({
      ...unsigned,
      authentication_tag: tag,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:stored-artifact-attestation:v2",
        canonicalJson(payload),
      ]),
    })
    expect(verifyStoredArtifactAuthentication(v2, KEY)).toBe(true)
    expect(verifyStoredArtifactAuthentication(v2, new Uint8Array(32))).toBe(false)
  })

  it.each([
    ["another digest", { ...BUILD, build_digest: { dirHash: "0".repeat(64) } }],
    [
      "a reason in place of the digest",
      { ...BUILD, build_digest: null, build_digest_unavailable_reason: "source_checkout" },
    ],
    ["another version", { ...BUILD, package_version: "0.1.1" }],
  ])("refuses a v2 record whose producer build was changed to %s", (_name, build) => {
    const v2 = sealStoredArtifactAttestation(
      { schema: "goppi.stored_artifact_attestation.v2", ...BINDING, producer_build: BUILD },
      KEY,
    )
    const { content_digest: _digest, ...payload } = { ...v2, producer_build: build }
    const forged = StoredArtifactAttestationSchema.parse({
      ...payload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:stored-artifact-attestation:v2",
        canonicalJson(payload),
      ]),
    })
    expect(verifyStoredArtifactAuthentication(forged, KEY)).toBe(false)
  })

  it("refuses a v2 record without a well-formed producer build", () => {
    for (const producer_build of [
      undefined,
      { ...BUILD, build_digest_unavailable_reason: "source_checkout" },
      { ...BUILD, package_name: "other" },
    ])
      expect(() =>
        sealStoredArtifactAttestation(
          { schema: "goppi.stored_artifact_attestation.v2", ...BINDING, producer_build },
          KEY,
        ),
      ).toThrow()
    expect(() =>
      sealStoredArtifactAttestation(
        { schema: "goppi.stored_artifact_attestation.v1", ...BINDING, producer_build: BUILD },
        KEY,
      ),
    ).toThrow()
  })
})
