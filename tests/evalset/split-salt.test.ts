import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { Base64Salt32Schema } from "../../src/contracts/common.js"
import { assignSplit } from "../../src/evalset/split.js"
import {
  chooseGeneratedSplitSalt,
  SplitSaltViewSchema,
  splitSaltRecordPath,
  splitSaltView,
} from "../../src/evalset/split-salt.js"

const CASE_IDS = ["split-salt-unit-a", "split-salt-unit-b"] as const

describe("generated split salt", () => {
  it("returns the first draw that leaves both splits nonempty", () => {
    const empty = bytesWith((splits) => new Set(splits).size === 1, 2)
    const both = bytesWith((splits) => new Set(splits).size === 2, 1)
    const draws = [...empty, ...both]
    let calls = 0

    const salt = chooseGeneratedSplitSalt(() => requiredDraw(draws[calls++]), CASE_IDS, 0.5)

    expect(calls).toBe(3)
    expect(salt).toBe(Buffer.from(requiredDraw(both[0])).toString("base64"))
    expect(Base64Salt32Schema.parse(salt)).toBe(salt)
  })

  it("stops after 64 draws that each leave a split empty", () => {
    const empty = bytesWith((splits) => new Set(splits).size === 1, 65)
    let calls = 0

    const salt = chooseGeneratedSplitSalt(() => requiredDraw(empty[calls++]), CASE_IDS, 0.5)

    expect(salt).toBeUndefined()
    expect(calls).toBe(64)
  })

  it("refuses a draw that is not exactly 32 bytes", () => {
    expect(() => chooseGeneratedSplitSalt(() => new Uint8Array(31), CASE_IDS, 0.5)).toThrow()
  })

  it("keeps one private record per evalset_id at a path named by its digest", () => {
    const digest = calculateLengthPrefixedSha256(["goppi:private-split-salt-key:v1", "ev/one"])
    expect(splitSaltRecordPath("ev/one")).toBe(
      `.goppi/authoring/private/split-salts/${digest.slice("sha256:".length)}.json`,
    )
    expect(splitSaltRecordPath("ev/one")).not.toBe(splitSaltRecordPath("ev/two"))
  })
})

describe("split salt view", () => {
  it.each([
    ["curated_development", "csprng_generated", "csprng_generated", []],
    ["synthetic_fixture", "csprng_generated", "csprng_generated", []],
    ["synthetic_fixture", undefined, "synthetic_fixture_fixed", ["split_salt_guessable"]],
    ["curated_development", undefined, "human_supplied", ["split_salt_guessable"]],
  ] as const)(
    "reads a %s record with origin %s as %s",
    (classification, recorded, origin, limitations) => {
      expect(splitSaltView({ classification, split_salt_origin: recorded })).toEqual({
        origin,
        limitations,
      })
    },
  )

  it("refuses limitations that do not match the origin", () => {
    for (const view of [
      { origin: "csprng_generated", limitations: ["split_salt_guessable"] },
      { origin: "human_supplied", limitations: [] },
      { origin: "synthetic_fixture_fixed", limitations: [] },
      {
        origin: "human_supplied",
        limitations: ["split_salt_guessable", "split_salt_guessable"],
      },
      { origin: "not_recorded", limitations: ["split_salt_guessable"] },
    ])
      expect(SplitSaltViewSchema.safeParse(view).success).toBe(false)
  })
})

function bytesWith(accept: (splits: readonly string[]) => boolean, count: number) {
  const found: Uint8Array[] = []
  for (let index = 0; found.length < count; index += 1) {
    if (index > 100_000) throw new Error("no deterministic draw found")
    const bytes = createHash("sha256").update(`split-salt-unit-${index}`).digest()
    const salt = bytes.toString("base64")
    const splits = CASE_IDS.map((caseId) =>
      assignSplit(caseId, {
        schema: "goppi.split_policy.v1",
        algorithm: "sha256_threshold_v1",
        salt,
        confirm_fraction: 0.5,
      }),
    )
    if (accept(splits)) found.push(new Uint8Array(bytes))
  }
  return found
}

function requiredDraw(value: Uint8Array | undefined): Uint8Array {
  if (value === undefined) throw new Error("ran out of draws")
  return value
}
