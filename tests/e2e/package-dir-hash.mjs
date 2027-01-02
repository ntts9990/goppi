import { createHash } from "node:crypto"
import { lstat, readdir, readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

/**
 * An independent recomputation of the build digest that the e2e checks compare with goppi's own.
 * It shares no code with src: the dirHash summary (in-toto DigestSet, Go dirhash Hash1 in hex) and
 * the member and name rules are written again from their definitions.
 */
const NAME = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u
const TAR_BLOCK_BYTES = 512
const MAX_TARBALL_FILES = 10_000
const MAX_TARBALL_BYTES = 256 * 1024 * 1024
const MAX_TAR_METADATA_BYTES = 1024 * 1024

/** The members of a gzip tar archive, with pax `path` records and GNU long names applied. */
export async function readTarballMembers(path) {
  const archive = gunzipSync(await readFile(path))
  const members = []
  let offset = 0
  let pending
  let totalMemberBytes = 0
  while (offset + TAR_BLOCK_BYTES <= archive.length) {
    const header = archive.subarray(offset, offset + TAR_BLOCK_BYTES)
    if (header.every((byte) => byte === 0)) break
    const field = (start, length) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0[\s\S]*$/u, "")
    const size = parseOctal(header.subarray(124, 136))
    const type = field(156, 1) || "0"
    const ustar = header.subarray(257, 262).toString("latin1") === "ustar"
    totalMemberBytes += size
    if (totalMemberBytes > MAX_TARBALL_BYTES) throw new Error("TARBALL_MEMBER_LIMIT_EXCEEDED")
    const dataStart = offset + TAR_BLOCK_BYTES
    const dataEnd = dataStart + size
    const nextMember = dataStart + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      dataEnd > archive.length ||
      nextMember > archive.length
    )
      throw new Error("TARBALL_MEMBER_SIZE_INVALID")
    const data = archive.subarray(dataStart, dataEnd)
    offset = nextMember
    if (type === "x") {
      if (size > MAX_TAR_METADATA_BYTES) throw new Error("TARBALL_METADATA_TOO_LARGE")
      pending = paxPath(data) ?? pending
      continue
    }
    if (type === "L") {
      if (size > MAX_TAR_METADATA_BYTES) throw new Error("TARBALL_METADATA_TOO_LARGE")
      pending = data.toString("utf8").replace(/\0[\s\S]*$/u, "")
      continue
    }
    const prefix = ustar ? field(345, 155) : ""
    const name = pending ?? (prefix === "" ? field(0, 100) : `${prefix}/${field(0, 100)}`)
    pending = undefined
    members.push({ name, type, data })
  }
  if (archive.subarray(offset).some((byte) => byte !== 0))
    throw new Error("TARBALL_TRAILING_DATA_INVALID")
  return members
}

/**
 * The tar rules: every member starts with `package/`, which is removed once; directory members are
 * skipped; every other member is a regular file; and the names left are unique, in the name grammar
 * and outside a top-level `node_modules`, with no two paths that differ only in ASCII case.
 */
export async function tarballDirHash(path, limits = {}) {
  const { maxFiles, maxBytes } = parseTarballLimits(limits)
  const members = validateTarballMembers(await readTarballMembers(path), maxFiles, maxBytes)
  const files = members
    .filter(({ name, type }) => type === "file" && !isTopLevelNodeModules(name))
    .map(({ name, bytes }) => ({ name, bytes }))
  return dirHash(files)
}

/** The installed package root: every regular file below it except the top-level node_modules. */
export async function installedDirHash(root, limits = {}) {
  const { maxFiles, maxBytes } = parseTarballLimits(limits)
  const base = await realpath(root)
  const files = []
  let totalBytes = 0
  const visit = async (relative) => {
    for (const entry of await readdir(join(base, relative))) {
      if (relative === "" && entry === "node_modules") continue
      const name = relative === "" ? entry : `${relative}/${entry}`
      const stats = await lstat(join(base, name))
      if (stats.isDirectory()) await visit(name)
      else if (stats.isFile()) {
        const bytes = await readFile(join(base, name))
        files.push({ name, bytes })
        totalBytes += bytes.byteLength
        if (files.length > maxFiles || totalBytes > maxBytes)
          throw new Error("INSTALLED_PACKAGE_MEMBER_LIMIT_EXCEEDED")
      } else throw new Error(`entry is neither a file nor a directory: ${name}`)
    }
  }
  await visit("")
  return dirHash(files)
}

/** What `goppi --version` of the package installed at `root` must print. */
export async function installedVersionLine(root) {
  const { name, version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  return `${name} ${version} (code ${(await installedDirHash(root)).slice(0, 12)})\n`
}

function validateTarballMembers(members, maxFiles, maxBytes) {
  const paths = new Map()
  const validated = []
  let packageRootSeen = false
  let fileCount = 0
  let totalBytes = 0

  for (const member of members) {
    if (!member.name.startsWith("package/")) throw new Error("TARBALL_MEMBER_OUTSIDE_PACKAGE")
    const isDirectory = member.type === "5"
    if (!isDirectory && member.type !== "0") throw new Error("TARBALL_MEMBER_TYPE_INVALID")
    if (isDirectory && member.data.byteLength !== 0)
      throw new Error("TARBALL_DIRECTORY_HAS_CONTENT")

    let name = member.name.slice("package/".length)
    if (isDirectory && name.endsWith("/")) name = name.slice(0, -1)
    if (name === "") {
      if (!isDirectory || packageRootSeen) throw new Error("TARBALL_MEMBER_DUPLICATE")
      packageRootSeen = true
      continue
    }
    assertTarballMemberName(name, isDirectory ? "directory" : "file", paths)

    if (!isDirectory) {
      fileCount += 1
      totalBytes += member.data.byteLength
      if (fileCount > maxFiles || totalBytes > maxBytes)
        throw new Error("TARBALL_MEMBER_LIMIT_EXCEEDED")
    }
    validated.push({ name, type: isDirectory ? "directory" : "file", bytes: member.data })
  }
  return validated
}

function assertTarballMemberName(name, kind, paths) {
  const segments = name.split("/")
  if (
    !NAME.test(name) ||
    segments.some((segment) => segment === "." || segment === "..") ||
    segments[0].startsWith("-")
  )
    throw new Error("TARBALL_MEMBER_PATH_INVALID")

  for (let end = 1; end <= segments.length; end += 1) {
    const path = segments.slice(0, end).join("/")
    const entryKind = end === segments.length ? kind : "directory"
    const key = path.toLowerCase()
    const previous = paths.get(key)
    if (previous !== undefined && previous.path !== path)
      throw new Error("TARBALL_MEMBER_CASE_COLLISION")
    if (previous !== undefined && previous.kind !== entryKind)
      throw new Error("TARBALL_MEMBER_FILE_DIRECTORY_COLLISION")
    if (end === segments.length && previous?.explicit === true)
      throw new Error("TARBALL_MEMBER_DUPLICATE")
    paths.set(key, {
      path,
      kind: entryKind,
      explicit: end === segments.length || previous?.explicit === true,
    })
  }
}

function isTopLevelNodeModules(name) {
  return name === "node_modules" || name.startsWith("node_modules/")
}

function parseTarballLimits(input) {
  const maxFiles = input.maxFiles ?? MAX_TARBALL_FILES
  const maxBytes = input.maxBytes ?? MAX_TARBALL_BYTES
  if (
    !Number.isSafeInteger(maxFiles) ||
    maxFiles < 1 ||
    maxFiles > MAX_TARBALL_FILES ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > MAX_TARBALL_BYTES
  )
    throw new Error("TARBALL_LIMITS_INVALID")
  return { maxFiles, maxBytes }
}

function parseOctal(field) {
  const value = field
    .toString("ascii")
    .replace(/\0[\s\S]*$/u, "")
    .trim()
  if (value === "") return 0
  if (!/^[0-7]+$/u.test(value)) throw new Error("TARBALL_MEMBER_SIZE_INVALID")
  const size = Number.parseInt(value, 8)
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("TARBALL_MEMBER_SIZE_INVALID")
  return size
}

/** Refuses a name set that has no dirHash, then hashes the sorted summary lines. */
export function assertDirHashNames(names) {
  const folded = new Map()
  for (const name of names) {
    const segments = name.split("/")
    if (
      !NAME.test(name) ||
      segments.some((segment) => segment === "." || segment === "..") ||
      segments[0].startsWith("-") ||
      segments[0] === "node_modules"
    )
      throw new Error(`name outside the dirHash grammar: ${JSON.stringify(name)}`)
    for (let end = 1; end <= segments.length; end += 1) {
      const path = segments.slice(0, end).join("/")
      const kind = end === segments.length ? "file" : "directory"
      const prior = folded.get(path.toLowerCase())
      if (prior !== undefined && (prior.path !== path || prior.kind !== kind || kind === "file"))
        throw new Error(`paths collide when case is ignored: ${prior.path} and ${path}`)
      folded.set(path.toLowerCase(), { path, kind })
    }
  }
}

function dirHash(files) {
  assertDirHashNames(files.map(({ name }) => name))
  const lines = files
    .map(({ name, bytes }) => `${createHash("sha256").update(bytes).digest("hex")}  ${name}\n`)
    .sort((left, right) => (left.slice(66) < right.slice(66) ? -1 : 1))
  return createHash("sha256").update(lines.join("")).digest("hex")
}

function paxPath(data) {
  let offset = 0
  let path
  while (offset < data.byteLength) {
    const space = data.indexOf(0x20, offset)
    if (space <= offset) throw new Error("TARBALL_PAX_INVALID")
    const lengthText = data.subarray(offset, space).toString("ascii")
    if (!/^\d+$/u.test(lengthText)) throw new Error("TARBALL_PAX_INVALID")
    const length = Number(lengthText)
    const end = offset + length
    if (
      !Number.isSafeInteger(length) ||
      length <= space - offset + 1 ||
      end > data.byteLength ||
      data[end - 1] !== 0x0a
    )
      throw new Error("TARBALL_PAX_INVALID")
    const record = data.subarray(space + 1, end - 1).toString("utf8")
    const separator = record.indexOf("=")
    if (separator <= 0) throw new Error("TARBALL_PAX_INVALID")
    if (record.slice(0, separator) === "path") path = record.slice(separator + 1)
    offset = end
  }
  return path
}
