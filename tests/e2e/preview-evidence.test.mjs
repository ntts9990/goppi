import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "vitest"
import { reservePreviewEvidence } from "./preview-evidence.mjs"

const roots = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-preview-evidence-test-"))
  roots.push(root)
  const bytes = Buffer.from("exact tested package bytes\n")
  const tarball = join(root, "ntts9990-goppi-0.0.1.tgz")
  await writeFile(tarball, bytes)
  return {
    root,
    bytes,
    tarball,
    summary: {
      package: "ntts9990-goppi-0.0.1.tgz",
      package_sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  }
}

describe("preview evidence retention", () => {
  it("refuses an existing directory without changing its sentinel", async () => {
    const { root } = await fixture()
    const target = join(root, "evidence")
    await mkdir(target)
    await writeFile(join(target, "keep.txt"), "keep")
    await assert.rejects(() => reservePreviewEvidence(target), { code: "EEXIST" })
    assert.deepEqual((await readdir(target)).sort(), ["keep.txt"])
    assert.equal(await readFile(join(target, "keep.txt"), "utf8"), "keep")
  })

  it("refuses an existing file without changing its bytes", async () => {
    const { root } = await fixture()
    const target = join(root, "evidence")
    await writeFile(target, "keep")
    await assert.rejects(() => reservePreviewEvidence(target), { code: "EEXIST" })
    assert.equal(await readFile(target, "utf8"), "keep")
  })

  it("refuses a symlink leaf without changing it or its target", async () => {
    const { root } = await fixture()
    const real = join(root, "real")
    const target = join(root, "evidence")
    await mkdir(real)
    await writeFile(join(real, "keep.txt"), "keep")
    await symlink(real, target)
    await assert.rejects(() => reservePreviewEvidence(target), { code: "EEXIST" })
    assert.equal((await lstat(target)).isSymbolicLink(), true)
    assert.equal(await readFile(join(real, "keep.txt"), "utf8"), "keep")
  })

  it("creates private missing parents and retains the three exact evidence files", async () => {
    const { root, tarball, bytes, summary } = await fixture()
    const target = join(root, "new", "nested", "evidence")
    const evidence = await reservePreviewEvidence(target)
    assert.equal((await lstat(join(root, "new"))).mode & 0o777, 0o700)
    assert.equal((await lstat(join(root, "new", "nested"))).mode & 0o777, 0o700)
    assert.equal((await lstat(target)).mode & 0o777, 0o700)
    await evidence.publish({ tarball, reportText: "tested report\n", summary })
    await evidence.cleanup()
    assert.deepEqual((await readdir(target)).sort(), [
      "ntts9990-goppi-0.0.1.tgz",
      "report.md",
      "summary.json",
    ])
    assert.deepEqual(await readFile(join(target, summary.package)), bytes)
    assert.equal(await readFile(join(target, "report.md"), "utf8"), "tested report\n")
    assert.deepEqual(JSON.parse(await readFile(join(target, "summary.json"), "utf8")), summary)
    for (const name of await readdir(target)) {
      assert.equal((await lstat(join(target, name))).mode & 0o777, 0o600)
    }
  })

  it("removes only its leaf after a missing source copy fails", async () => {
    const { root, summary } = await fixture()
    const parent = join(root, "parent")
    const target = join(parent, "evidence")
    await mkdir(parent)
    await writeFile(join(parent, "keep.txt"), "keep")
    const evidence = await reservePreviewEvidence(target)
    await assert.rejects(
      () =>
        evidence.publish({
          tarball: join(root, "missing", summary.package),
          reportText: "",
          summary,
        }),
      { code: "ENOENT" },
    )
    await evidence.cleanup()
    await assert.rejects(() => lstat(target), { code: "ENOENT" })
    assert.equal(await readFile(join(parent, "keep.txt"), "utf8"), "keep")
  })

  it("rejects a copied package with the wrong hash and removes the owned leaf", async () => {
    const { root, tarball, summary } = await fixture()
    const target = join(root, "parent", "evidence")
    const evidence = await reservePreviewEvidence(target)
    await assert.rejects(
      () =>
        evidence.publish({
          tarball,
          reportText: "",
          summary: { ...summary, package_sha256: "0".repeat(64) },
        }),
      /retained package SHA-256 changed/u,
    )
    await evidence.cleanup()
    await assert.rejects(() => lstat(target), { code: "ENOENT" })
    assert.equal((await lstat(join(root, "parent"))).isDirectory(), true)
  })

  it("cleans a partial report write without deleting neighboring data", async () => {
    const { root, tarball, summary } = await fixture()
    const parent = join(root, "parent")
    await mkdir(parent)
    await writeFile(join(parent, "keep.txt"), "keep")
    const target = join(parent, "evidence")
    const evidence = await reservePreviewEvidence(target)
    async function* partialReport() {
      yield "partial report"
      const error = new Error("simulated full disk")
      error.code = "ENOSPC"
      throw error
    }
    await assert.rejects(
      () => evidence.publish({ tarball, reportText: partialReport(), summary }),
      { code: "ENOSPC" },
    )
    assert.deepEqual((await readdir(target)).sort(), ["ntts9990-goppi-0.0.1.tgz", "report.md"])
    assert.equal(await readFile(join(target, "report.md"), "utf8"), "partial report")
    await evidence.cleanup()
    await assert.rejects(() => lstat(target), { code: "ENOENT" })
    assert.equal(await readFile(join(parent, "keep.txt"), "utf8"), "keep")
  })

  it("does not delete a later occupant when cleanup is called twice", async () => {
    const { root } = await fixture()
    const target = join(root, "evidence")
    const evidence = await reservePreviewEvidence(target)
    await evidence.cleanup()
    await mkdir(target)
    await writeFile(join(target, "keep.txt"), "keep")
    await evidence.cleanup()
    assert.equal(await readFile(join(target, "keep.txt"), "utf8"), "keep")
    await assert.rejects(() => evidence.publish({}), /no longer reserved/u)
  })

  it("refuses a second publish without changing the retained files", async () => {
    const { root, tarball, summary } = await fixture()
    const target = join(root, "evidence")
    const evidence = await reservePreviewEvidence(target)
    await evidence.publish({ tarball, reportText: "original", summary })
    await assert.rejects(
      () => evidence.publish({ tarball, reportText: "changed", summary }),
      /no longer reserved/u,
    )
    await evidence.cleanup()
    assert.equal(await readFile(join(target, "report.md"), "utf8"), "original")
  })
})
