import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join, posix } from "node:path"
import test from "node:test"

const fixture = "tests/fixtures/paired-cycle-baseline"

test("every captured baseline fixture member is tracked with its recorded bytes", async () => {
  const manifest = JSON.parse(await readFile(join(fixture, "manifest.json"), "utf8"))
  assert.equal(manifest.schema, "goppi.paired_cycle_baseline_fixture_manifest.v1")
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0)
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z", "--", fixture])
      .toString("utf8")
      .split("\0")
      .filter(Boolean),
  )
  const seen = new Set()
  for (const member of manifest.files) {
    const relative = member.path
    assert.equal(typeof relative, "string")
    assert.ok(
      relative !== "" &&
        !relative.startsWith("/") &&
        !relative.split("/").includes("..") &&
        posix.normalize(relative) === relative,
      `invalid fixture path: ${relative}`,
    )
    assert.ok(!seen.has(relative), `duplicate fixture path: ${relative}`)
    seen.add(relative)
    const file = `${fixture}/project/${relative}`
    assert.ok(tracked.has(file), `untracked fixture member: ${relative}`)
    const bytes = await readFile(file)
    assert.equal(bytes.length, member.bytes, `fixture size changed: ${relative}`)
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      member.sha256,
      `fixture digest changed: ${relative}`,
    )
  }
})
