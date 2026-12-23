import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const source = fileURLToPath(new URL("../../src", import.meta.url))
const table = "application/offline-assessment/external-paired-refusals.ts"

/** The codes that a source text uses as a string, in any kind of quotes. */
const usedCodes = (text) =>
  [...text.matchAll(/(["'`])(EXTERNAL_PAIRED_[A-Z0-9_]+)\1/gu)].map((match) => match[2])

function codesWithoutAdvice(files) {
  const advised = new Set(
    [...files.get(table).matchAll(/^ {2}(EXTERNAL_PAIRED_[A-Z0-9_]+):/gmu)].map((it) => it[1]),
  )
  assert.ok(advised.size > 0, "the table of advice was not found")
  const used = new Set([...files.values()].flatMap(usedCodes))
  return {
    missing: [...used].filter((code) => !advised.has(code)).sort(),
    unused: [...advised].filter((code) => !used.has(code)).sort(),
  }
}

const files = new Map(
  readdirSync(source, { recursive: true })
    .filter((path) => path.endsWith(".ts"))
    .map((path) => [path.replaceAll("\\", "/"), readFileSync(join(source, path), "utf8")]),
)

test("every external paired refusal code has its own advice", () => {
  assert.deepEqual(
    codesWithoutAdvice(files),
    { missing: [], unused: [] },
    `Add the advice for each missing code to EXTERNAL_PAIRED_REMEDIATIONS in src/${table}, and remove each unused one. The advice must be true: tests/e2e/external-paired-refusals.mjs shows how to check it.`,
  )
})

test("a new code without advice is found in any source file", () => {
  const changed = new Map(files).set("other.ts", "throw new Other('EXTERNAL_PAIRED_FAKE_CODE')")
  assert.deepEqual(codesWithoutAdvice(changed).missing, ["EXTERNAL_PAIRED_FAKE_CODE"])
})
