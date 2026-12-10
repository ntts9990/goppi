import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { packReleaseTarball } from "./release-tarball.mjs"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-pack-repeat-"))
const hashes = []

try {
  for (let index = 0; index < 5; index += 1) {
    const destination = join(temporaryRoot, String(index))
    await mkdir(destination)
    const packed = packReleaseTarball(repositoryRoot, destination)
    const tarballs = (await readdir(destination)).filter((name) => name.endsWith(".tgz"))
    assert.deepEqual(tarballs, [packed.name], "the release pack must emit exactly one tarball")
    const bytes = await readFile(join(destination, tarballs[0]))
    hashes.push(createHash("sha256").update(bytes).digest("hex"))
  }
  assert.equal(
    new Set(hashes).size,
    1,
    `identical source produced different package bytes: ${hashes.join(", ")}`,
  )
  process.stdout.write(
    `${JSON.stringify({ schema: "goppi.package_reproducibility.v1", packs: hashes.length, sha256: hashes[0] })}\n`,
  )
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}
