import assert from "node:assert/strict"
import { readFile, realpath } from "node:fs/promises"
import { findPackageJSON } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

/**
 * Every package that an install of Goppi may add. Users install the agents themselves, so no AI
 * provider SDK, and no agent that contains one, belongs in this list.
 */
export const REVIEWED_INSTALL_PACKAGES = Object.freeze([
  "@modelcontextprotocol/core",
  "@modelcontextprotocol/server",
  "zod",
])

export function assertReviewedInstall(names) {
  const unreviewed = [...names].filter((name) => !REVIEWED_INSTALL_PACKAGES.includes(name))
  assert.deepEqual(
    unreviewed,
    [],
    `Goppi's install must not add ${unreviewed.join(", ")}: it may add only ${REVIEWED_INSTALL_PACKAGES.join(", ")}, and no AI provider SDK`,
  )
}

/**
 * An install takes exactly the reviewed bytes only from an exact registry version: a range can
 * choose a later release, and a URL, a repository, a file or an alias other bytes under the same
 * name. npm lets an optional dependency replace a dependency of the same name, so each field counts.
 */
export function assertExactVersions(manifest) {
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"])
    for (const [name, version] of Object.entries(manifest[field] ?? {}))
      assert.match(
        version,
        /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u,
        `package.json's ${field} must name one exact version of ${name}, not ${version}`,
      )
}

/**
 * The names of the packages that the package at `manifestPath` brings to an install, read from
 * the manifests that Node.js resolves for them. A package installed under an alias has both names.
 * The package's own optional peers count too, although npm does not install them.
 */
export async function dependencyClosure(manifestPath) {
  const root = await realpath(manifestPath)
  const names = new Set()
  const pending = [root]
  const visited = new Set()
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    if (visited.has(path)) continue
    visited.add(path)
    const manifest = JSON.parse(await readFile(path, "utf8"))
    if (path !== root) names.add(manifest.name)
    const { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta } = manifest
    for (const name of Object.keys({
      ...dependencies,
      ...optionalDependencies,
      ...peerDependencies,
    })) {
      if (path !== root && peerDependenciesMeta?.[name]?.optional) continue
      names.add(name)
      const installed = installedManifest(name, path)
      if (installed !== undefined) pending.push(await realpath(installed))
    }
  }
  return names
}

function installedManifest(name, from) {
  try {
    return findPackageJSON(name, pathToFileURL(from))
  } catch {
    return undefined // Not installed here; its name still counts.
  }
}

/** The packages that npm put below `consumerRoot`, apart from `installed` itself. */
export async function npmInstalledPackages(consumerRoot, installed) {
  const lock = JSON.parse(
    await readFile(join(consumerRoot, "node_modules/.package-lock.json"), "utf8"),
  )
  const names = Object.entries(lock.packages).flatMap(([path, entry]) => [
    path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length),
    ...(entry.name === undefined ? [] : [entry.name]),
  ])
  assert.ok(names.includes(installed), `npm must have installed ${installed}`)
  return new Set(names.filter((name) => name !== installed))
}
