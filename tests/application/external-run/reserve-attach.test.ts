import { copyFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  attach,
  attachText,
  declareAndReview,
  external,
  externalSpec,
  externalWorkspace,
  IMPORT_ALIAS,
  reserve,
  resultFile,
  reviewDeclaration,
  slotArgs,
  writePrivateJson,
} from "./fixture.js"

const workspace = externalWorkspace()
afterEach(workspace.cleanup)
const refused = (failure_code: string) => ({ exit: 3, data: { failure_code } })
async function reserved(change?: Parameters<typeof workspace.project>[0]) {
  const root = await workspace.project(change)
  await declareAndReview(root)
  return { root, nonce: await reserve(root, "pipe-a", "baseline") }
}

describe("external reservation and attachment", () => {
  it("requires a reason for another reservation and stops at the declared limit", async () => {
    const { root } = await reserved()
    const again = (...reason: string[]) =>
      external(root, "reserve", ...slotArgs("pipe-a", "baseline"), ...reason)
    expect(await again()).toMatchObject(refused("EXTERNAL_RETRY_REASON_REQUIRED"))
    expect(await again("--retry-reason", "runner_crashed")).toMatchObject({
      exit: 0,
      data: { reservation_count: 2 },
    })
    expect(await again("--retry-reason", "runner_crashed")).toMatchObject(
      refused("EXTERNAL_RETRY_LIMIT"),
    )
  })

  it("refuses an unplanned slot and an attachment without a reservation", async () => {
    const { root } = await reserved()
    for (const slot of [slotArgs("pipe-z", "baseline"), slotArgs("pipe-a", "baseline", 1)])
      expect(await external(root, "reserve", ...slot)).toMatchObject(
        refused("EXTERNAL_SLOT_INVALID"),
      )
    expect(
      await attach(root, "pipe-b", "baseline", resultFile("gx1_unreserved", "baseline")),
    ).toMatchObject(refused("EXTERNAL_RESERVATION_REQUIRED"))
  })

  it("keeps the first attached bytes of a slot", async () => {
    const { root, nonce } = await reserved()
    const result = resultFile(nonce, "baseline")
    expect(await attach(root, "pipe-a", "baseline", result)).toMatchObject({
      exit: 0,
      data: { disposition: "created" },
    })
    expect(await attach(root, "pipe-a", "baseline", result)).toMatchObject({
      exit: 0,
      data: { disposition: "existing" },
    })
    expect(await attach(root, "pipe-a", "baseline", { ...result, answer: "pipe-a" })).toMatchObject(
      refused("EXTERNAL_SLOT_ALREADY_ATTACHED"),
    )
    expect(await external(root, "reserve", ...slotArgs("pipe-a", "baseline"))).toMatchObject(
      refused("EXTERNAL_SLOT_ALREADY_ATTACHED"),
    )
  })

  it("refuses the other arm's result", async () => {
    const { root, nonce } = await reserved()
    expect(await attach(root, "pipe-a", "baseline", resultFile(nonce, "candidate"))).toMatchObject(
      refused("EXTERNAL_CONDITION_MISMATCH"),
    )
  })

  it("accepts a commit abbreviation only when it names one arm", async () => {
    const commit = (tail: string) => `${"c".repeat(7)}${tail.repeat(33)}`
    const { root, nonce } = await reserved((spec) => {
      spec.arms.baseline.value = commit("1")
      spec.arms.candidate.value = commit("2")
    })
    const named = (revision: string) =>
      attach(root, "pipe-a", "baseline", resultFile(nonce, "baseline", { revision }))
    // Seven characters are both arms' prefix, so they do not say which arm ran.
    expect(await named(commit("1").slice(0, 7))).toMatchObject(
      refused("EXTERNAL_CONDITION_MISMATCH"),
    )
    expect(await named(commit("1").slice(0, 8))).toMatchObject({ exit: 0 })
  })

  it("does not abbreviate a label", async () => {
    const { root, nonce } = await reserved((spec) => {
      spec.arms.baseline = { kind: "opaque_label", value: "release-1" }
      spec.arms.candidate = { kind: "opaque_label", value: "trial-build-2" }
    })
    const named = (revision: string) =>
      attach(root, "pipe-a", "baseline", resultFile(nonce, "baseline", { revision }))
    expect(await named("release")).toMatchObject(refused("EXTERNAL_CONDITION_MISMATCH"))
    expect(await named("release-1")).toMatchObject({ exit: 0 })
  })

  it.each([
    ["sk-", "A1b2".repeat(6)],
    ["ghp_", "A1b2".repeat(9)],
    ["github_pat_", "A1b2".repeat(9)],
    ["npm_", "A1b2".repeat(9)],
    // Split here because the public tree check refuses this prefix even without a value.
    ["xox", `b-${"1234-".repeat(6)}`],
    ["AKIA", "A1B2".repeat(4)],
  ])("refuses a file that holds a %s token", async (prefix, tail) => {
    const { root, nonce } = await reserved()
    const token = `${prefix}${tail}`
    const result = await attach(
      root,
      "pipe-a",
      "baseline",
      resultFile(nonce, "baseline", { log: `used ${token} here` }),
    )
    expect(result).toMatchObject(refused("EXTERNAL_SECRET_DETECTED"))
    expect(result.stdout).not.toContain(token)
    const escaped = [...token].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    const text = JSON.stringify(resultFile(nonce, "baseline", { log: "LOG" }))
    expect(
      await attachText(root, "pipe-a", "baseline", text.replace("LOG", escaped.join(""))),
    ).toMatchObject(refused("EXTERNAL_SECRET_DETECTED"))
  })

  it.each([
    ["longer than an export can repeat", "x".repeat(1_025)],
    ["not text", 7],
    ["not well-formed text", "\ud800"],
  ])("refuses a fixed condition that is %s", async (_name, inspection_method) => {
    const { root, nonce } = await reserved()
    expect(
      await attach(
        root,
        "pipe-a",
        "baseline",
        resultFile(nonce, "baseline", { inspection_method }),
      ),
    ).toMatchObject(refused("EXTERNAL_CONDITION_INVALID"))
  })

  it("refuses an answer that grading could never read", async () => {
    const { root, nonce } = await reserved()
    expect(
      await attach(root, "pipe-a", "baseline", resultFile(nonce, "baseline", { answer: "\ud800" })),
    ).toMatchObject(refused("EXTERNAL_ANSWER_INVALID"))
  })

  it("accepts an answer that names a package whose name starts like a token", async () => {
    const { root, nonce } = await reserved()
    expect(
      await attach(
        root,
        "pipe-a",
        "baseline",
        resultFile(nonce, "baseline", { answer: "run npm-package-json-lint first" }),
      ),
    ).toMatchObject({ exit: 0 })
  })

  it("refuses a repeated key, which could hide a forbidden field", async () => {
    const { root, nonce } = await reserved()
    const text = JSON.stringify(resultFile(nonce, "baseline")).replace(
      "{",
      '{"environment_guard":{"evidence":{"token":"synthetic"}},"environment_guard":{},',
    )
    expect(await attachText(root, "pipe-a", "baseline", text)).toMatchObject(
      refused("EXTERNAL_FILE_INVALID"),
    )
  })

  it.each([
    ["an item of an array", "/trace/0/gold", { trace: [{ gold: "pipe-a" }] }],
    ["a later item", "/trace/10/gold", { trace: [...Array(10).fill({}), { gold: "pipe-a" }] }],
    ["an array inside an array", "/trace/1/0", { trace: ["step", ["pipe-a"]] }],
    ["a field whose value is null", "/trace/0/gold", { trace: [{ gold: null }] }],
    ["an escaped key in an array", "/a~1b/0/c~0d", { "a/b": [{ "c~d": "pipe-a" }] }],
    ["a numeric key of an object", "/trace/01", { trace: { "01": "pipe-a" } }],
    ["a field without an array", "/trace/gold", { trace: { gold: "pipe-a" } }],
  ])("refuses a forbidden field in %s", async (_name, forbidden, extra) => {
    const { root, nonce } = await reserved((spec) => {
      spec.policy.forbidden_pointers = [forbidden]
    })
    expect(
      await attach(root, "pipe-a", "baseline", resultFile(nonce, "baseline", extra)),
    ).toMatchObject(refused("EXTERNAL_FORBIDDEN_FIELD"))
  })

  it.each([
    "/trace/gold",
    "/trace/-",
    "/trace/00/gold",
    "/trace/-1",
    "/trace/1e0",
    "/trace/",
    "/trace/length",
  ])("refuses an array where the forbidden pointer %s names no item", async (forbidden) => {
    const { root, nonce } = await reserved((spec) => {
      // The array stops the second pointer only, so one readable pointer cannot hide it.
      spec.policy.forbidden_pointers = ["/absent", forbidden]
    })
    const withTrace = (trace: unknown) =>
      attach(root, "pipe-a", "baseline", resultFile(nonce, "baseline", { trace }))
    expect(await withTrace([{ gold: "pipe-a" }])).toMatchObject(
      refused("EXTERNAL_FORBIDDEN_POINTER_UNREADABLE"),
    )
    expect(await withTrace("no array")).toMatchObject({ exit: 0 })
  })

  it.each([
    ["the array lacks the field", { trace: [{ step: "look" }] }],
    ["the array is shorter", { trace: [] }],
    ["the array is absent", {}],
  ])("accepts a file when %s", async (_name, extra) => {
    const { root, nonce } = await reserved((spec) => {
      spec.policy.forbidden_pointers = ["/trace/0/gold", "/trace/99999999999999999999"]
    })
    expect(
      await attach(root, "pipe-a", "baseline", resultFile(nonce, "baseline", extra)),
    ).toMatchObject({ exit: 0 })
  })

  it.each(["", " 0", "00", "0x0", "0e0", "+0", "-0", "0.0"])(
    "refuses the repeat %j as a usage error",
    async (repeat) => {
      const { root } = await reserved()
      for (const args of [
        ["reserve", ...slotArgs("pipe-b", "baseline").with(7, repeat)],
        [
          "attach",
          ...slotArgs("pipe-a", "baseline").with(7, repeat),
          ...[
            "--external-run-id",
            "synthetic-run",
            "--file",
            `result=${join(root, "absent.json")}`,
          ],
        ],
      ])
        expect(await external(root, ...args)).toMatchObject({
          exit: 3,
          data: { application_code: "CLI_USAGE_INVALID" },
        })
    },
  )

  it.each([
    ["quotes", '"'],
    ["line breaks", "\n"],
    ["controls", "\u0001"],
  ])("keeps a full-size file of escaped %s readable", async (_name, unit) => {
    const { root, nonce } = await reserved()
    const empty = JSON.stringify(resultFile(nonce, "baseline", { answer: "" }))
    const perUnit = JSON.stringify(unit).length - 2
    const answer = unit.repeat(Math.floor((1_048_576 - empty.length) / perUnit))
    expect(
      await attach(root, "pipe-a", "baseline", resultFile(nonce, "baseline", { answer })),
    ).toMatchObject({ exit: 0, data: { disposition: "created" } })
    expect(await external(root, "show", "--import", IMPORT_ALIAS)).toMatchObject({
      exit: 0,
      data: { attachment_count: 1 },
    })
  })

  it("refuses a record that the same project signed for another import", async () => {
    const { root } = await reserved()
    const other = "other-check"
    await writePrivateJson(join(root, "other.json"), { ...externalSpec(), import_alias: other })
    const declared = await external(root, "declare", "--spec", "other.json")
    await writePrivateJson(
      join(root, "other-review.json"),
      reviewDeclaration(declared.data.spec_digest, other),
    )
    const ofOther = (args: string[]) => [...args.slice(0, 1), other, ...args.slice(2)]
    for (const args of [
      ["review", "--import", other, "--declaration", "other-review.json"],
      ["reserve", ...ofOther(slotArgs("pipe-a", "baseline"))],
    ])
      expect((await external(root, ...args)).exit).toBe(0)
    const second = (alias: string) => join(root, ".goppi/external", alias, "events/000002.json")
    await copyFile(second(other), second(IMPORT_ALIAS))
    expect(await external(root, "show", "--import", IMPORT_ALIAS)).toMatchObject(
      refused("EXTERNAL_JOURNAL_INVALID"),
    )
  })

  it("names an unreadable result path", async () => {
    const { root } = await reserved()
    expect(
      await external(
        root,
        "attach",
        ...slotArgs("pipe-a", "baseline"),
        "--external-run-id",
        "synthetic-run",
        "--file",
        `result=${join(root, "absent.json")}`,
      ),
    ).toMatchObject(refused("EXTERNAL_FILE_PATH_INVALID"))
  })
})
