"use strict"

// The lockfile group a pilot case belongs to, and the four things the build does with it:
// derive the key, stage the group directory the image installs, link each case at its own
// group inside the image, and verify in a built image that every case resolved the install
// its own bytes determine.
//
// A group covers exactly what determines the installed tree and nothing else. Two cases
// share a group when their `pnpm-lock.yaml` bytes are identical and their manifests agree
// on the fields pnpm resolves against. Everything else in a manifest is incidental here:
// the install runs `--frozen-lockfile --ignore-scripts`, so `engines` (a constraint check),
// `pnpm.executionEnv` (which Node runs lifecycle scripts that never run), `scripts`,
// `name`, `version` and the rest cannot change what lands in `node_modules`. Fifteen cases
// of goppi's own history share one lockfile and differ only in `engines.node` and
// `pnpm.executionEnv`; splitting them into separate installs would buy nothing.
//
// `packageManager` is determining, not incidental: it selects the pnpm that performs the
// install, and one lockfile installed by two different pnpm versions is not guaranteed to
// produce one tree. It is also the field corepack reads, so a group's manifest has to carry
// it or the install would silently borrow another group's installer.
//
// Top-level `overrides` is the npm spelling, and pnpm 9 reads `pnpm.overrides` and
// `resolutions` instead, so keying it is defensive rather than required. The asymmetry
// decides it: keying a field pnpm ignores costs one extra install at worst, while leaving an
// npm-shaped manifest unkeyed would merge two cases that meant different trees. Read the
// list as the fields that may change the install, not as a claim that pnpm reads each one.
//
// Some install inputs are not manifest fields at all. See UNREPRODUCIBLE_INSTALL_INPUTS:
// those are refused rather than keyed, because keying cannot stage them.
//
// The group manifest is synthesised from the determining fields alone, never copied from a
// member. Copying would let one member's `engines` and `executionEnv` govern the whole
// group, which is the quiet substitution this file exists to prevent. The synthesised
// manifest is in the image at `/groups/<key>/package.json` and in the build's success
// output, so an operator can read exactly what governed each group.
//
// Run as a script:
//   node group-key.cjs key    <case parent directory>
//   node group-key.cjs stage  <case id> <case parent directory> <groups root>
//   node group-key.cjs link   <cases root> <groups root>
//   node group-key.cjs verify <cases root>
//   node group-key.cjs report <groups root> <group map tsv>

const fs = require("node:fs")
const path = require("node:path")
const crypto = require("node:crypto")

/** Manifest fields that can change what `pnpm install --frozen-lockfile` puts on disk. */
const DETERMINING_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "dependenciesMeta",
  "overrides",
  "resolutions",
  "packageManager",
  "pnpm",
]

/**
 * Install inputs this pipeline cannot reproduce. A group directory holds a manifest and a
 * lockfile and nothing else, so a parent tree carrying any of these would be installed
 * without it: `.npmrc` alone can move the whole tree with `node-linker=hoisted`. Keying
 * them would not help, because the group directory would still not carry them, so a case
 * that stages one is refused instead. No commit in goppi's history touches any of the
 * three; the refusal is what keeps that from becoming a silent substitution later.
 */
const UNREPRODUCIBLE_INSTALL_INPUTS = [".npmrc", "pnpm-workspace.yaml", ".pnpmfile.cjs"]

/**
 * Kept out of the group key even though they sit under a determining field. `executionEnv`
 * picks a Node for lifecycle scripts, and no lifecycle script runs. Every other `pnpm`
 * setting stays in, because overrides, packageExtensions and patchedDependencies do change
 * resolution.
 */
const IGNORED_PNPM_FIELDS = ["executionEnv"]

/**
 * Identity of the rules above. Changing what counts as determining must change every key,
 * so a stale group directory can never match a case hashed under new rules.
 */
const KEY_PREFIX = "goppi-cases-group-v1"

/** Belongs to no case, so no member's identity governs the group's install. */
const NEUTRAL_MANIFEST = {
  name: "goppi-cases-lockfile-group",
  private: true,
  version: "0.0.0",
}

/**
 * Object keys sorted at every depth, arrays left in their own order because order can carry
 * meaning, and empty objects dropped so a cosmetic `"overrides": {}` cannot split a group.
 */
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value === null || typeof value !== "object") return value
  const result = Object.create(null)
  for (const key of Object.keys(value).sort()) {
    const child = canonicalize(value[key])
    if (child === undefined) continue
    if (isEmptyObject(child)) continue
    result[key] = child
  }
  return result
}

function isEmptyObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  )
}

function determiningFields(manifest) {
  const selected = Object.create(null)
  for (const field of DETERMINING_FIELDS) {
    if (!Object.hasOwn(manifest, field)) continue
    if (field !== "pnpm" || manifest.pnpm === null || typeof manifest.pnpm !== "object") {
      selected[field] = manifest[field]
      continue
    }
    const settings = Object.create(null)
    for (const [key, value] of Object.entries(manifest.pnpm)) {
      if (IGNORED_PNPM_FIELDS.includes(key)) continue
      settings[key] = value
    }
    selected.pnpm = settings
  }
  return canonicalize(selected)
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex")
}

function readFile(file, description) {
  let descriptor
  try {
    const entry = fs.lstatSync(file)
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`${description} must be a regular file, not a symlink: ${file}`)
    }
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    if (!fs.fstatSync(descriptor).isFile()) {
      throw new Error(`${description} must be a regular file: ${file}`)
    }
    return fs.readFileSync(descriptor)
  } catch (cause) {
    throw new Error(
      `${description} is missing, nonregular or unreadable: ${file}: ${cause.message}`,
      { cause },
    )
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
  }
}

/**
 * Everything a directory holding a `package.json` and a `pnpm-lock.yaml` contributes to its
 * group: the key, the canonical determining manifest it hashes, and the lockfile bytes.
 */
function groupMaterial(directory) {
  for (const name of UNREPRODUCIBLE_INSTALL_INPUTS) {
    if (!fs.existsSync(path.join(directory, name))) continue
    throw new Error(
      `${name} changes what pnpm installs and this pipeline stages only package.json and pnpm-lock.yaml, so the install it describes cannot be reproduced: ${directory}/${name}`,
    )
  }
  const lockfile = readFile(path.join(directory, "pnpm-lock.yaml"), "a lockfile")
  const manifestBytes = readFile(path.join(directory, "package.json"), "a package.json")
  let manifest = null
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"))
  } catch (cause) {
    throw new Error(`package.json is not valid JSON: ${directory}/package.json`, { cause })
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`package.json is not a JSON object: ${directory}/package.json`)
  }
  const determining = determiningFields(manifest)
  const canonical = JSON.stringify(determining)
  const lockfileDigest = sha256(lockfile)
  const key = sha256(Buffer.from([KEY_PREFIX, lockfileDigest, canonical].join("\n"), "utf8"))
  return { key, canonical, determining, lockfile, lockfileDigest }
}

/**
 * Places one case in its group, creating the group on first sight and otherwise proving the
 * existing group is the one this case's own bytes determine. Returns the key.
 */
function stageCase(caseId, caseParentDirectory, groupsRoot) {
  let material = null
  try {
    material = groupMaterial(caseParentDirectory)
  } catch (cause) {
    throw new Error(`case ${caseId} cannot be grouped: ${cause.message}`, { cause })
  }
  const groupDirectory = path.join(groupsRoot, material.key)
  if (!fs.existsSync(groupDirectory)) {
    fs.mkdirSync(groupDirectory, { recursive: true, mode: 0o755 })
    fs.writeFileSync(path.join(groupDirectory, "pnpm-lock.yaml"), material.lockfile)
    fs.writeFileSync(
      path.join(groupDirectory, "package.json"),
      `${JSON.stringify(canonicalize({ ...NEUTRAL_MANIFEST, ...material.determining }), null, 2)}\n`,
    )
  }
  const staged = groupMaterial(groupDirectory)
  // The synthesised manifest must hash back to the same group, which is what makes the
  // directory name a statement about its contents rather than a label.
  if (staged.key !== material.key) {
    throw new Error(
      `case ${caseId} hashes to group ${material.key} but that group's staged manifest hashes to ${staged.key}`,
    )
  }
  if (!staged.lockfile.equals(material.lockfile)) {
    throw new Error(`case ${caseId} does not carry the lockfile bytes of group ${material.key}`)
  }
  return material.key
}

function caseDirectories(casesRoot) {
  return fs
    .readdirSync(casesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

/**
 * Links every case at the install its own staged bytes determine. Used by the image build.
 * Every case is resolved before any link is created, so a case that reaches no install
 * leaves the tree untouched rather than half linked.
 */
function linkCases(casesRoot, groupsRoot) {
  const planned = []
  for (const caseId of caseDirectories(casesRoot)) {
    const material = groupMaterial(path.join(casesRoot, caseId, "parent"))
    const install = path.join(groupsRoot, material.key, "node_modules")
    let installed = null
    try {
      installed = fs.statSync(install)
    } catch (cause) {
      throw new Error(
        `case ${caseId} belongs to lockfile group ${material.key}, which this image did not install`,
        { cause },
      )
    }
    if (!installed.isDirectory()) {
      throw new Error(`lockfile group ${material.key} holds no install directory`)
    }
    planned.push({ install, link: path.join(casesRoot, caseId, "node_modules") })
  }
  for (const link of planned) fs.symlinkSync(link.install, link.link)
}

/**
 * Proves, inside a built image, that each case resolves an install built from its own
 * lockfile bytes and its own determining manifest fields. Byte-identical files are not the
 * claim: two cases that differ only in `engines` share one install on purpose. Throws on
 * the first violation, and otherwise returns which group each case reached, so a caller
 * that wants the reading rather than the proof does not repeat the walk.
 */
function verifyCaseInstalls(casesRoot) {
  const installs = []
  for (const caseId of caseDirectories(casesRoot)) {
    const caseRoot = path.join(casesRoot, caseId)
    const link = path.join(caseRoot, "node_modules")
    if (!fs.lstatSync(link).isSymbolicLink()) {
      throw new Error(`case ${caseId} does not link its node_modules`)
    }
    const groupRoot = path.dirname(fs.realpathSync(link))
    const material = groupMaterial(path.join(caseRoot, "parent"))
    if (path.basename(groupRoot) !== material.key) {
      throw new Error(
        `case ${caseId} determines lockfile group ${material.key} but resolves ${path.basename(groupRoot)}`,
      )
    }
    const staged = groupMaterial(groupRoot)
    if (staged.key !== material.key || staged.canonical !== material.canonical) {
      throw new Error(`case ${caseId} is installed against manifest fields it did not determine`)
    }
    if (!staged.lockfile.equals(material.lockfile)) {
      throw new Error(`case ${caseId} is installed against a lockfile it was not staged with`)
    }
    if (!fs.statSync(path.join(groupRoot, "node_modules")).isDirectory()) {
      throw new Error(`case ${caseId} resolves to no install`)
    }
    installs.push({
      case_id: caseId,
      group: material.key,
      lockfile_sha256: material.lockfileDigest,
    })
  }
  return installs
}

/**
 * The record of which manifest governed each group: JSON on stdout for the build's success
 * output, and a short human summary on stderr so it is visible even if a later check fails.
 */
function reportGroups(groupsRoot, groupMapPath) {
  const members = new Map()
  const mapping = fs.readFileSync(groupMapPath, "utf8")
  for (const line of mapping.split("\n")) {
    if (line.length === 0) continue
    const [group, caseId] = line.split("\t")
    if (group === undefined || caseId === undefined) throw new Error(`malformed group map: ${line}`)
    members.set(group, [...(members.get(group) ?? []), caseId])
  }
  const groups = [...members.keys()].sort().map((group) => {
    const staged = groupMaterial(path.join(groupsRoot, group))
    if (staged.key !== group) throw new Error(`group ${group} no longer hashes to its own name`)
    return {
      group,
      lockfile_sha256: staged.lockfileDigest,
      manifest: JSON.parse(staged.canonical),
      cases: [...(members.get(group) ?? [])].sort(),
    }
  })
  for (const entry of groups) {
    process.stderr.write(
      `lockfile group ${entry.group}\n  cases: ${entry.cases.join(" ")}\n  governing manifest: /groups/${entry.group}/package.json (${sha256(Buffer.from(JSON.stringify(entry.manifest), "utf8"))})\n`,
    )
  }
  process.stdout.write(JSON.stringify(groups))
}

// The command line runs only when a mode was actually passed. The build's in-image check
// feeds this file to `node -` and appends its own call, and `require.main` is not `module`
// for a stdin script on the Node this repository pins. That is a property of one Node, not
// a contract, so the mode test is what keeps the dispatch out of the way: a Node where the
// first condition held would otherwise abort the build reporting an unknown mode instead of
// the install check it was asked to run.
const [mode, ...args] = process.argv.slice(2)
if (require.main === module && mode !== undefined) {
  if (mode === "key") {
    const material = groupMaterial(args[0])
    process.stdout.write(`${material.key}\n${material.canonical}\n`)
  } else if (mode === "stage") {
    process.stdout.write(stageCase(args[0], args[1], args[2]))
  } else if (mode === "link") {
    linkCases(args[0], args[1])
  } else if (mode === "verify") {
    process.stdout.write(JSON.stringify(verifyCaseInstalls(args[0])))
  } else if (mode === "report") {
    reportGroups(args[0], args[1])
  } else {
    throw new Error(`unknown mode: ${String(mode)}`)
  }
}
