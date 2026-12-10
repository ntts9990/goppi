import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"

const packScript = fileURLToPath(new URL("../../scripts/pack-release.mjs", import.meta.url))

/**
 * Pack the checkout at `repositoryRoot` as the release does, with scripts/pack-release.mjs, into
 * the empty `destination`, and return the script's report ({ name, sha256, build, command, npm }).
 * It runs `node` from PATH, as the release workflow does, not a Node.js runtime under test.
 */
export function packReleaseTarball(repositoryRoot, destination) {
  return JSON.parse(
    execFileSync("node", [packScript, "--pack-destination", destination], {
      cwd: repositoryRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
      timeout: 600_000,
    }),
  )
}

/**
 * Put one release tarball into `directory` and return its path. With GOPPI_ACCEPTANCE_TARBALL it
 * is a copy of that tarball, which must have the SHA-256 GOPPI_ACCEPTANCE_TARBALL_SHA256 names when
 * that is set; otherwise it is packed from `repositoryRoot` as the release packs it. The release
 * gate sets both, so a lane it runs that lost the tarball fails instead of packing its own.
 */
export async function releaseTarballIn(repositoryRoot, directory, environment = process.env) {
  const retained = environment.GOPPI_ACCEPTANCE_TARBALL
  const expected = environment.GOPPI_ACCEPTANCE_TARBALL_SHA256
  if (retained !== undefined) {
    const tarball = join(directory, basename(retained))
    await copyFile(retained, tarball)
    const actual = createHash("sha256")
      .update(await readFile(tarball))
      .digest("hex")
    if (expected !== undefined && actual !== expected)
      throw new Error(`GOPPI_ACCEPTANCE_TARBALL has SHA-256 ${actual}, expected ${expected}`)
    return tarball
  }
  if (expected !== undefined)
    throw new Error("GOPPI_ACCEPTANCE_TARBALL_SHA256 is set without GOPPI_ACCEPTANCE_TARBALL")
  const packed = await mkdtemp(join(tmpdir(), "goppi-release-pack-"))
  try {
    packReleaseTarball(repositoryRoot, packed)
    const [name, ...others] = (await readdir(packed)).filter((file) => file.endsWith(".tgz"))
    if (name === undefined || others.length > 0)
      throw new Error(`the release pack wrote ${others.length + (name ? 1 : 0)} tarballs`)
    const tarball = join(directory, name)
    await copyFile(join(packed, name), tarball)
    return tarball
  } finally {
    await rm(packed, { recursive: true, force: true })
  }
}
