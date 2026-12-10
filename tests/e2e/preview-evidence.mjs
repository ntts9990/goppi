import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

// This handle owns only the new leaf. Existing parents and rejected targets are never removed.
export async function reservePreviewEvidence(directory) {
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 })
  await mkdir(directory, { mode: 0o700 })
  let state = "reserved"

  return {
    async publish({ tarball, reportText, summary }) {
      assert.equal(state, "reserved", "evidence handle is no longer reserved")
      assert.equal(
        summary.package,
        basename(tarball),
        "summary package must name the tested tarball",
      )
      const retained = join(directory, summary.package)
      await copyFile(tarball, retained, constants.COPYFILE_EXCL)
      await chmod(retained, 0o600)
      const retainedSha256 = createHash("sha256")
        .update(await readFile(retained))
        .digest("hex")
      assert.equal(retainedSha256, summary.package_sha256, "retained package SHA-256 changed")
      await writeFile(join(directory, "report.md"), reportText, { flag: "wx", mode: 0o600 })
      await writeFile(join(directory, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      })
      state = "published"
    },
    async cleanup() {
      if (state !== "reserved") return
      await rm(directory, { recursive: true, force: true })
      state = "cleaned"
    },
  }
}
