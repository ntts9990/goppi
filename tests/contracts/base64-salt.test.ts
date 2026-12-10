import { randomBytes } from "node:crypto"

import { describe, expect, it } from "vitest"

import { Base64Salt32Schema } from "../../src/contracts/common.js"

const zeroSalt = `${"A".repeat(43)}=`

describe("Base64Salt32Schema", () => {
  it("accepts the canonical padded base64 of exactly 32 bytes", () => {
    for (const salt of [zeroSalt, randomBytes(32).toString("base64")]) {
      expect(Base64Salt32Schema.parse(salt)).toBe(salt)
    }
  })

  it.each([
    ["43 characters without padding", "A".repeat(43)],
    ["45 characters", `${"A".repeat(44)}=`],
    ["31 bytes with two padding characters", randomBytes(31).toString("base64")],
    ["33 bytes", randomBytes(33).toString("base64")],
    ["the URL-safe alphabet", `${"-".repeat(43)}=`],
    ["a non-canonical last character", `${"A".repeat(42)}B=`],
    ["surrounding whitespace", ` ${zeroSalt}`],
    ["an empty string", ""],
  ])("refuses %s", (_name, salt) => {
    expect(Base64Salt32Schema.safeParse(salt).success).toBe(false)
  })
})
