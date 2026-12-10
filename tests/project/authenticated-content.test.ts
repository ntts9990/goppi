import { describe, expect, it } from "vitest"

import {
  canonicalContentAuthenticationMatches,
  canonicalContentAuthenticationTag,
  createCanonicalAuthenticatedRecord,
} from "../../src/project/authenticated-content.js"
import {
  sealWorkspaceAuthorityRecord,
  verifyWorkspaceAuthorityRecord,
} from "../../src/project/workspace-authority-contracts.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)

describe("canonical authenticated content primitive", () => {
  it("constructs one exact digest-bearing authenticated record", () => {
    expect(
      createCanonicalAuthenticatedRecord(
        "fixture:record:v1",
        "fixture:record:auth:v1\0",
        { z: "한글", a: 1 },
        KEY,
      ),
    ).toEqual({
      z: "한글",
      a: 1,
      content_digest: "sha256:0dd42c9f7989af131d8542a3c3177d32f752b9114d21c96350553020c91b28a4",
      authentication_tag: "sha256:862b0f1c41a9e224f94bb71687331b8bd16211f8dbefe358b3fbc423fbb9db16",
    })
  })

  it("pins exact caller-supplied domain bytes and canonical JSON", () => {
    const payload = { z: "한글", a: 1 }
    const tag = canonicalContentAuthenticationTag("fixture-domain\0", payload, KEY)
    expect(tag).toBe("sha256:a63215cd3438cf520c609e3b836c64678ce1f8fe5579cf13dc199fc6779528ea")
    expect(canonicalContentAuthenticationMatches("fixture-domain\0", payload, KEY, tag)).toBe(true)
    expect(canonicalContentAuthenticationTag("fixture-domain", payload, KEY)).not.toBe(tag)
    expect(canonicalContentAuthenticationMatches("changed-domain\0", payload, KEY, tag)).toBe(false)
  })

  it.each(["", "sha256:00", `sha256:${"g".repeat(64)}`, null, 3])(
    "refuses malformed tag %j without a timing comparison error",
    (tag) => {
      expect(canonicalContentAuthenticationMatches("fixture-domain\0", {}, KEY, tag)).toBe(false)
    },
  )

  it("preserves the workspace authority record bytes and feature error", () => {
    const key = new Uint8Array(32).fill(9)
    const digest = (character: string) => `sha256:${character.repeat(64)}`
    const record = sealWorkspaceAuthorityRecord(
      {
        schema: "goppi.workspace_authority.v1",
        authority_id: "11111111-1111-4111-8111-111111111111",
        epoch: 1,
        data_identity_digest: digest("a"),
        required_marker_digest: digest("b"),
        workspace_root_digest: digest("c"),
        key_digest: digest("d"),
      },
      key,
    )
    expect(record.content_digest).toBe(
      "sha256:069c5bb0b4f866d5559ee43dc024d3a1bb22949670af2fb5fb271e27b97ba5ff",
    )
    expect(record.authentication_tag).toBe(
      "sha256:3518063770dd08435d9f90456826dab31b1d14c0773a0a710acde52e4b4c3c29",
    )
    expect(verifyWorkspaceAuthorityRecord(record, key)).toEqual(record)
    expect(() =>
      verifyWorkspaceAuthorityRecord(
        { ...record, authentication_tag: `sha256:${"0".repeat(64)}` },
        key,
      ),
    ).toThrow("WORKSPACE_AUTHORITY_AUTHENTICATION_INVALID")
  })
})
