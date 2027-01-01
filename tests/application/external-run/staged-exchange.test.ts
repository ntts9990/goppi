import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { verifyExternalStagedExchange } from "../../../src/application/offline-assessment/external-run/staged-exchange-verify.js"

const root = process.cwd()
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

describe("fixed synthetic staged exchanges", () => {
  it.each([
    ["external-staged-v1-normal", 18, ["screened", "screened", "indeterminate"]],
    ["external-staged-v1-blocked", 6, ["indeterminate", null, null]],
    ["external-staged-v1-verifier-missing", 6, ["indeterminate", null, null]],
  ] as const)("verifies %s and its exact fixture bytes", async (name, rows, classes) => {
    const list = await readFile(join(root, `tests/fixtures/${name}.sha256`), "utf8")
    for (const line of list.trimEnd().split("\n")) {
      const match =
        /^([a-f0-9]{64}) {2}(tests\/fixtures\/external-staged-v1-[a-z-]+\/[^/]+\.json)$/.exec(line)
      if (match === null) throw new Error("invalid synthetic hash list")
      expect(hash(await readFile(join(root, match[2] ?? "")))).toBe(match[1])
    }
    const verified = await verifyExternalStagedExchange(join(root, `tests/fixtures/${name}`))
    expect(verified).toMatchObject({
      verified: true,
      row_count: rows,
      unsupported_units: rows,
      claims: { confirmed: false, execution_observed_by_goppi: false },
    })
    expect(verified.stages.map((stage) => stage.classification)).toEqual(classes)
  })
})
