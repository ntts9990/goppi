import { describe, expect, it } from "vitest"

import {
  CompanionTestVerifierBodySchema,
  parseCompanionTestVerifierBody,
  serializeCompanionTestVerifierBody,
} from "../../src/evalset/companion-test-verifier-body.js"

describe("companion test verifier body", () => {
  it("serializes deterministically regardless of the input key order", () => {
    const body = verifierBody()
    const shuffled = Object.fromEntries(Object.entries(body).reverse())

    expect(serializeCompanionTestVerifierBody(shuffled)).toBe(
      serializeCompanionTestVerifierBody(body),
    )
    expect(serializeCompanionTestVerifierBody(body)).not.toContain("\n")
    expect(parseCompanionTestVerifierBody(serializeCompanionTestVerifierBody(body))).toEqual(body)
  })

  it("accepts only a `git-` identifier of twelve lowercase hex characters", () => {
    expect(CompanionTestVerifierBodySchema.safeParse(verifierBody()).success).toBe(true)

    for (const caseId of [
      "git-0fa59d61aaa",
      "git-0fa59d61aaaaa",
      "git-0FA59D61AAAA",
      "git-0fa59d61aaag",
      "0fa59d61aaaa",
      " git-0fa59d61aaaa",
      "leak-1",
    ]) {
      expect(
        CompanionTestVerifierBodySchema.safeParse({ ...verifierBody(), case_id: caseId }).success,
      ).toBe(false)
    }
  })

  it("requires a positive test count on every pinned test", () => {
    for (const pinned of [
      { path: "tests/a.test.ts", sha256: "b".repeat(64) },
      { path: "tests/a.test.ts", sha256: "b".repeat(64), test_count: 0 },
      { path: "tests/a.test.ts", sha256: "b".repeat(64), test_count: 1.5 },
    ]) {
      expect(
        CompanionTestVerifierBodySchema.safeParse({ ...verifierBody(), pinned_tests: [pinned] })
          .success,
      ).toBe(false)
    }
  })

  it("serializes to the pre-field bytes when support_files is absent or empty", () => {
    const body = verifierBody()

    expect(serializeCompanionTestVerifierBody(body)).toBe(BODY_BYTES_BEFORE_SUPPORT_FILES)
    // An empty list drops the key too, so an authoring path that always passes the field
    // cannot change the digest of a case that lists no support file.
    expect(serializeCompanionTestVerifierBody({ ...body, support_files: [] })).toBe(
      BODY_BYTES_BEFORE_SUPPORT_FILES,
    )
    expect(BODY_BYTES_BEFORE_SUPPORT_FILES).not.toContain("support_files")
    const withSupport = serializeCompanionTestVerifierBody({
      ...body,
      support_files: [{ path: "tests/helper.ts", sha256: "c".repeat(64) }],
    })
    expect(withSupport).not.toBe(BODY_BYTES_BEFORE_SUPPORT_FILES)
    expect(withSupport).toContain('"support_files":[{"path":"tests/helper.ts"')
  })

  it("accepts support files under tests/ and refuses a test file or a path outside it", () => {
    const body = verifierBody()
    const withSupport = (support: unknown) =>
      CompanionTestVerifierBodySchema.safeParse({ ...body, support_files: support }).success

    expect(
      withSupport([{ path: "tests/reviews/store-race-worker.ts", sha256: "c".repeat(64) }]),
    ).toBe(true)
    for (const path of [
      "tests/a.test.ts",
      "tests/a.test.mts",
      "tests/a.test.js",
      // `.spec` is a vitest default too, and so is every jsx/tsx spelling.
      "tests/a.spec.ts",
      "tests/a.spec.mjs",
      "tests/a.test.tsx",
      "tests/a.test.cts",
      "src/a.ts",
      "helpers/a.ts",
      "/tests/a.ts",
      "tests/../src/a.ts",
    ]) {
      expect(withSupport([{ path, sha256: "c".repeat(64) }])).toBe(false)
    }
    expect(withSupport([{ path: "tests/a.ts", sha256: "C".repeat(64) }])).toBe(false)
    expect(withSupport([{ path: "tests/a.ts", sha256: "c".repeat(64), test_count: 1 }])).toBe(false)
    expect(
      withSupport(
        Array.from({ length: 65 }, (_, index) => ({
          path: `tests/helper-${String(index).padStart(3, "0")}.ts`,
          sha256: "c".repeat(64),
        })),
      ),
    ).toBe(false)
  })

  it("refuses support files that are unsorted, duplicated or already pinned", () => {
    const body = verifierBody()
    const withSupport = (support: unknown) =>
      CompanionTestVerifierBodySchema.safeParse({ ...body, support_files: support }).success

    expect(
      withSupport([
        { path: "tests/b.ts", sha256: "c".repeat(64) },
        { path: "tests/a.ts", sha256: "c".repeat(64) },
      ]),
    ).toBe(false)
    expect(
      withSupport([
        { path: "tests/a.ts", sha256: "c".repeat(64) },
        { path: "tests/a.ts", sha256: "d".repeat(64) },
      ]),
    ).toBe(false)
    // The pinned path carries a test count and is overlaid by the pinned loop; listing it
    // twice would make the same file arrive through two channels.
    expect(
      CompanionTestVerifierBodySchema.safeParse({
        ...body,
        pinned_tests: [{ path: "tests/shared.ts", sha256: "b".repeat(64), test_count: 1 }],
        support_files: [{ path: "tests/shared.ts", sha256: "c".repeat(64) }],
      }).success,
    ).toBe(false)
  })

  it("refuses unsorted, duplicated or overlapping path lists", () => {
    const body = verifierBody()

    expect(
      CompanionTestVerifierBodySchema.safeParse({
        ...body,
        allowed_write_paths: ["src/b.ts", "src/a.ts"],
      }).success,
    ).toBe(false)
    expect(
      CompanionTestVerifierBodySchema.safeParse({
        ...body,
        allowed_write_paths: ["src/a.ts", "src/a.ts"],
      }).success,
    ).toBe(false)
    expect(
      CompanionTestVerifierBodySchema.safeParse({
        ...body,
        allowed_write_paths: ["src/a.ts", "tests/a.test.ts"],
      }).success,
    ).toBe(false)
  })
})

/**
 * The exact bytes `verifierBody()` serialized to before `support_files` existed, written
 * out rather than derived from the schema. Every already-sealed case's `verifier_digest`
 * is taken over these bytes, so a change here is a change to case identity.
 */
const BODY_BYTES_BEFORE_SUPPORT_FILES = [
  '{"allowed_write_paths":["src/a.ts","src/b.ts"]',
  ',"case_id":"git-0fa59d61aaaa"',
  `,"lockfile_blob":"${"2".repeat(40)}"`,
  `,"parent_commit":"${"0".repeat(40)}"`,
  `,"parent_tree":"${"1".repeat(40)}"`,
  `,"pinned_tests":[{"path":"tests/a.test.ts","sha256":"${"b".repeat(64)}","test_count":3}]`,
  ',"schema":"goppi.companion_test_verifier_body.v1"',
  ',"vitest_args":["run","--maxWorkers=1","--reporter=json"]}',
].join("")

function verifierBody() {
  return {
    schema: "goppi.companion_test_verifier_body.v1" as const,
    case_id: "git-0fa59d61aaaa",
    parent_commit: "0".repeat(40),
    parent_tree: "1".repeat(40),
    lockfile_blob: "2".repeat(40),
    pinned_tests: [{ path: "tests/a.test.ts", sha256: "b".repeat(64), test_count: 3 }],
    allowed_write_paths: ["src/a.ts", "src/b.ts"],
    vitest_args: ["run", "--maxWorkers=1", "--reporter=json"],
  }
}
