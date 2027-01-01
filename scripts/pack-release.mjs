#!/usr/bin/env node
// Build and pack the npm tarball the way the release publishes it. The public release workflow
// (.github/workflows/release.yml) and the release gate (scripts/release-gate.mjs) both run this
// file, so the gate installs and checks the same bytes that `npm publish` receives.
//
//   node scripts/pack-release.mjs --pack-destination <empty-dir>
//
// It runs in the package directory (the current directory) and prints one JSON line on stdout:
// { name, sha256, build, command, npm, public_check }. Everything the build and npm print goes to
// stderr. Exit 0 only with exactly one tarball whose package.json and executable bits equal the
// source and whose every file is tracked by Git or build output, so a file a test left behind cannot
// be published. Where the public snapshot manifest is tracked, which is the development repository,
// the name and content of every packed file must also pass the public snapshot's rules. The public
// repository has no manifest, so public_check is null there; its release packs the same SHA-256.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readdir, readFile, stat } from "node:fs/promises"
import { delimiter, dirname, join, posix, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { isDirectRun } from "./direct-run.mjs"
import { checkPackage, decodeText, formatFinding, parseManifest } from "./public-snapshot.mjs"

export const BUILD_COMMAND = Object.freeze(["pnpm", "run", "build"])
// `--ignore-scripts`: the build above already ran, and `prepack` would run it again.
export const PACK_COMMAND = Object.freeze(["npm", "pack", "--ignore-scripts"])
/** Where the build writes; the only packed files Git does not track. */
export const BUILD_OUTPUT = "dist/"

/**
 * The records of a pax extended header, by keyword. Each record is `<length> <keyword>=<value>\n`,
 * where the decimal length counts the whole record, so a value may hold any byte, newlines
 * included (POSIX.1-2017, pax, "pax Extended Header").
 */
function paxRecords(data) {
  const records = new Map()
  for (let offset = 0; offset < data.length; ) {
    const space = data.indexOf(0x20, offset)
    const digits = space === -1 ? "" : data.subarray(offset, space).toString("latin1")
    const length = /^[1-9]\d*$/.test(digits) ? Number(digits) : 0
    if (
      space === -1 ||
      length === 0 ||
      offset + length > data.length ||
      space + 1 >= offset + length
    )
      throw new Error(`malformed pax header record at byte ${offset}`)
    const record = data.subarray(space + 1, offset + length)
    const equals = record.indexOf(0x3d)
    if (record.at(-1) !== 0x0a || equals < 1)
      throw new Error(`malformed pax header record at byte ${offset}`)
    records.set(
      record.subarray(0, equals).toString("utf8"),
      record.subarray(equals + 1, -1).toString("utf8"),
    )
    offset += length
  }
  return records
}

/**
 * The entries of a gzipped tar archive as `{ path, type, mode, data }`, with pax and GNU long
 * names applied. Read from the headers, so the modes are the archive's, not an extraction's. A pax
 * header's `path` and `size` replace the next entry's; a global pax header that sets either, which
 * would apply to every later entry, is refused.
 */
export function tarEntries(gzipped) {
  const archive = gunzipSync(gzipped)
  const entries = []
  let longPath
  let pax = new Map()
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const field = (start, length) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0[\s\S]*$/, "")
    const type = field(156, 1) || "0"
    // A pax size, in decimal, applies to the next entry, never to another extended header.
    const paxSize = type === "x" || type === "g" ? undefined : pax.get("size")
    if (paxSize !== undefined && !/^\d+$/.test(paxSize))
      throw new Error(`malformed pax size ${paxSize}`)
    const size =
      paxSize === undefined ? Number.parseInt(field(124, 12).trim() || "0", 8) : Number(paxSize)
    const data = Buffer.from(archive.subarray(offset + 512, offset + 512 + size))
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === "x") {
      pax = paxRecords(data)
      continue
    }
    if (type === "g") {
      const global = paxRecords(data)
      if (global.has("path") || global.has("size"))
        throw new Error("a global pax header sets path or size for every later entry")
      continue
    }
    if (type === "L") {
      longPath = data.toString("utf8").replace(/\0[\s\S]*$/, "")
      continue
    }
    const prefix = field(345, 155)
    const path =
      pax.get("path") ?? longPath ?? (prefix === "" ? field(0, 100) : `${prefix}/${field(0, 100)}`)
    longPath = undefined
    pax = new Map()
    entries.push({ path, type, mode: Number.parseInt(field(100, 8).trim(), 8), data })
  }
  return entries
}

/**
 * How the packed package differs from the source in `sourceDir`, given the tarball's entries and
 * the paths Git tracks there. Each entry must be a regular file under `package/` with mode 0644
 * or 0755, executable exactly when its source file is, and tracked by Git or build output, and
 * package.json must be byte for byte the source's. `pnpm pack`, for example, rewrites
 * package.json and drops the executable bit of docker/pi-1.8.0/build-and-inspect.sh, and a build
 * under umask 077 writes files that npm packs as 0600.
 */
export async function tarballProblems(entries, sourceDir, tracked) {
  const problems = []
  const executable = (mode) => (mode & 0o111) !== 0
  const octal = (mode) => (mode & 0o7777).toString(8).padStart(3, "0")
  if (!entries.some((entry) => entry.path === "package/package.json"))
    problems.push("the tarball has no package/package.json")
  for (const entry of entries) {
    if (entry.type === "5") continue
    if (!entry.path.startsWith("package/")) {
      problems.push(`${entry.path} is outside package/`)
      continue
    }
    const rawPath = entry.path.slice("package/".length)
    const path = posix.normalize(rawPath)
    if (path === "." || path === ".." || path.startsWith("../") || path.startsWith("/")) {
      problems.push(`${entry.path} is outside package/`)
      continue
    }
    if (rawPath.split("/").includes(".."))
      problems.push(`${entry.path} contains a parent-directory segment`)
    if (entry.type !== "0") {
      problems.push(`${path} is not a regular file`)
      continue
    }
    if (entry.mode !== 0o644 && entry.mode !== 0o755)
      problems.push(`${path} is mode ${octal(entry.mode)} in the tarball, not 644 or 755`)
    if (!tracked.has(path) && !path.startsWith(BUILD_OUTPUT))
      problems.push(`${path} is neither tracked by Git nor build output`)
    const source = await stat(join(sourceDir, path)).catch(() => undefined)
    if (source === undefined) {
      problems.push(`${path} has no source file`)
      continue
    }
    if (executable(entry.mode) !== executable(source.mode))
      problems.push(
        `${path} is mode ${octal(entry.mode)} in the tarball, ${octal(source.mode)} in the source`,
      )
    if (path === "package.json" && !entry.data.equals(await readFile(join(sourceDir, path))))
      problems.push("package.json differs from the source")
  }
  return problems.sort()
}

export class PackError extends Error {}

const SNAPSHOT_MANIFEST = /^release\/[^/]+\/manifest\.json$/

/**
 * Check every packed file with the rules of the public snapshot manifest tracked in `sourceDir`.
 * Returns the manifest's path and the findings, or undefined when no manifest is tracked.
 */
async function checkPublicRules(entries, sourceDir, tracked) {
  const [path, ...others] = [...tracked].filter((name) => SNAPSHOT_MANIFEST.test(name)).sort()
  if (path === undefined) return undefined
  // A second manifest could relax the rules; the script does not choose between them.
  if (others.length > 0)
    throw new PackError(
      `more than one public snapshot manifest: ${[path, ...others].join(", ")}; keep exactly one`,
    )
  const files = entries
    .filter((entry) => entry.type !== "5")
    .map((entry) => {
      const name = posix.normalize(entry.path.slice("package/".length))
      return {
        path: name,
        bytes: entry.data,
        text: decodeText(entry.data),
        built: name.startsWith(BUILD_OUTPUT),
      }
    })
  try {
    const manifest = parseManifest(await readFile(join(sourceDir, path), "utf8"))
    return { path, files: files.length, findings: checkPackage(files, [...tracked], manifest) }
  } catch (error) {
    throw new PackError(`cannot check the packed files with ${path}: ${error.message}`)
  }
}

function run(argv, { cwd, env, capture = false }) {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    // stdout carries only this script's JSON line.
    stdio: ["ignore", capture ? "pipe" : 2, 2],
  })
  if (result.status !== 0)
    throw new PackError(
      `${argv.join(" ")} exited ${result.status ?? result.signal ?? result.error?.message}`,
    )
  return result.stdout ?? ""
}

/**
 * Build, pack into `destination` and check the tarball against the source in `cwd`, a Git checkout.
 * `packCommand` exists for the tests, which show that another pack command's tarball is refused.
 */
export async function packRelease({
  cwd = process.cwd(),
  destination: target,
  packCommand = PACK_COMMAND,
}) {
  const destination = resolve(target)
  if ((await readdir(destination)).length > 0)
    throw new PackError(`pack destination ${destination} is not empty`)
  // The npm beside this Node.js, as on the release runner, not another one earlier on PATH.
  const env = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
  }
  // The runner's umask: npm packs the modes the build writes, so 077 would publish 0600 files.
  const umask = process.umask(0o022)
  try {
    run(BUILD_COMMAND, { cwd, env })
    const npm = run(["npm", "--version"], { cwd, env, capture: true }).trim()
    const tracked = new Set(
      run(["git", "ls-files", "-z"], { cwd, env, capture: true }).split("\0").filter(Boolean),
    )
    run([...packCommand, "--pack-destination", destination], { cwd, env })
    const files = (await readdir(destination)).filter((name) => name.endsWith(".tgz"))
    if (files.length !== 1)
      throw new PackError(`the pack wrote ${files.length} tarballs to ${destination}`)
    const bytes = await readFile(join(destination, files[0]))
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    const entries = tarEntries(bytes)
    const problems = await tarballProblems(entries, cwd, tracked)
    if (problems.length > 0)
      throw new PackError(`${files[0]} does not match the source: ${problems.join("; ")}`)
    const checked = await checkPublicRules(entries, cwd, tracked)
    if (checked === undefined)
      process.stderr.write(
        `no public snapshot manifest: the names and content in ${files[0]} are not checked here\n`,
      )
    else if (checked.findings.length > 0)
      throw new PackError(
        `${checked.findings.map(formatFinding).join("\n")}\n${files[0]} has ${checked.findings.length} findings by the rules in ${checked.path}`,
      )
    return {
      name: files[0],
      sha256,
      build: BUILD_COMMAND.join(" "),
      command: packCommand.join(" "),
      npm,
      public_check:
        checked === undefined
          ? null
          : { manifest: checked.path, files: checked.files, findings: 0 },
    }
  } finally {
    process.umask(umask)
  }
}

if (isDirectRun(import.meta)) {
  const args = process.argv.slice(2)
  if (args.length !== 2 || args[0] !== "--pack-destination") {
    process.stderr.write("Usage: node scripts/pack-release.mjs --pack-destination <empty-dir>\n")
    process.exitCode = 64
  } else {
    try {
      const packed = await packRelease({ destination: args[1] })
      process.stdout.write(`${JSON.stringify(packed)}\n`)
    } catch (error) {
      process.stderr.write(`${error.message}\n`)
      process.exitCode = 1
    }
  }
}
