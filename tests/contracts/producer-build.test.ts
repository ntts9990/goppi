import { describe, expect, it } from "vitest"

import { ProducerBuildSchema } from "../../src/contracts/producer-build.js"

const digest = "4700ec2d5679e5454bf7eaa5eb59429cc0ff452e736f4828bbc91695c64df7d4"
const recorded = {
  package_name: "goppi",
  package_version: "0.1.0",
  build_digest: { dirHash: digest },
  build_digest_unavailable_reason: null,
}

describe("producer build record", () => {
  it("holds a dirHash DigestSet or one closed reason", () => {
    expect(ProducerBuildSchema.parse(recorded)).toEqual(recorded)
    for (const reason of ["source_checkout", "package_unverifiable", "package_changed_during_run"])
      expect(
        ProducerBuildSchema.safeParse({
          ...recorded,
          build_digest: null,
          build_digest_unavailable_reason: reason,
        }).success,
      ).toBe(true)
  })

  it.each([
    ["both a digest and a reason", { build_digest_unavailable_reason: "source_checkout" }],
    ["neither a digest nor a reason", { build_digest: null }],
    ["another package name", { package_name: "goppi-fork" }],
    ["a version outside SemVer 2.0.0", { package_version: "0.1" }],
    ["a v-prefixed version", { package_version: "v0.1.0" }],
    ["a leading zero", { package_version: "01.0.0" }],
    ["the in-toto example key dirHash1", { build_digest: { dirHash1: digest } }],
    ["a second algorithm", { build_digest: { dirHash: digest, sha256: digest } }],
    ["uppercase hex", { build_digest: { dirHash: digest.toUpperCase() } }],
    [
      "an h1 value",
      { build_digest: { dirHash: "h1:RwDsLVZ55UVL9+ql61lCnMD/RS5zb0gou8kWlcZN99Q=" } },
    ],
    ["an unknown reason", { build_digest: null, build_digest_unavailable_reason: "not_recorded" }],
    ["an extra field", { build_sha256: digest }],
  ])("refuses %s", (_name, change) => {
    expect(ProducerBuildSchema.safeParse({ ...recorded, ...change }).success).toBe(false)
  })

  it("accepts SemVer pre-release and build metadata", () => {
    for (const version of ["1.0.0-alpha.1", "0.1.0-alpha.1+build.5", "10.20.30"])
      expect(ProducerBuildSchema.safeParse({ ...recorded, package_version: version }).success).toBe(
        true,
      )
  })
})
