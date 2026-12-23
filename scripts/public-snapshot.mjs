#!/usr/bin/env node
// Build a history-free public tree from one commit and check it before publication.
//
//   node scripts/public-snapshot.mjs build --commit <rev> --manifest <repo-path> --out <new-dir> [--repo <dir>]
//   node scripts/public-snapshot.mjs check --commit <rev> --manifest <repo-path> --tree <dir> [--repo <dir>]
//   node scripts/public-snapshot.mjs check-commit --commit <rev> --manifest <repo-path> --tree <dir> [--repo <dir>]
//
// The manifest and overlay are read from the same commit as the source files, so one commit
// always yields the same tree. Every exclusion and overlay file carries a one-line reason.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { lstat, mkdir, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises"
import { dirname, join, posix, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

const MANIFEST_SCHEMA = "goppi.public_snapshot_manifest.v1"
const usage =
  "Usage: node scripts/public-snapshot.mjs <build|check|check-commit> --commit <rev> --manifest <repo-path> (--out <new-dir> | --tree <dir>) [--repo <dir>]"
const TEXT_PROBE_BYTES = 8192
const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const MARKDOWN_FILE = /\.md$/
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/
/** The write scopes a public workflow job may hold behind an environment. */
const ENVIRONMENT_WRITE_SCOPES = new Set(["id-token", "contents"])
const INVISIBLE = /[\u00ad\u200b-\u200f\u2060-\u2064\ufeff]/g

export class SnapshotError extends Error {}

export function parseArguments(args) {
  const [command, ...rest] = args
  if (!["build", "check", "check-commit"].includes(command)) throw new SnapshotError(usage)
  const options = {}
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index]
    const value = rest[index + 1]
    if (!["--commit", "--manifest", "--out", "--tree", "--repo"].includes(key) || !value)
      throw new SnapshotError(usage)
    options[key.slice(2)] = value
  }
  const target = command === "build" ? "out" : "tree"
  if (!options.commit || !options.manifest || !options[target]) throw new SnapshotError(usage)
  if (options[command === "build" ? "tree" : "out"]) throw new SnapshotError(usage)
  return { command, ...options }
}

// Read only the repository at `repo`, as stored: no inherited repository location and no
// replacement objects or grafts that could hide a parent or change a blob.
const GIT_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      ![
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_COMMON_DIR",
      ].includes(name),
  ),
)

function git(repo, args, input) {
  const result = spawnSync("git", args, {
    cwd: repo,
    input,
    maxBuffer: 1024 * 1024 * 1024,
    env: { ...GIT_ENV, GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" },
  })
  if (result.status !== 0)
    throw new SnapshotError(`git ${args[0]} failed: ${result.stderr.toString().trim()}`)
  return result.stdout
}

export function resolveCommit(repo, rev) {
  return git(repo, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`])
    .toString()
    .trim()
}

export function listCommit(repo, commit) {
  const entries = []
  for (const record of git(repo, ["ls-tree", "-r", "-z", "--full-tree", commit])
    .toString()
    .split("\0")) {
    if (record === "") continue
    const tab = record.indexOf("\t")
    const [mode, type, object] = record.slice(0, tab).split(" ")
    const path = record.slice(tab + 1)
    if (type !== "blob") throw new SnapshotError(`unsupported ${type} entry: ${path}`)
    entries.push({ mode, object, path })
  }
  return entries
}

function readBlobs(repo, objects) {
  const output = git(repo, ["cat-file", "--batch"], `${objects.join("\n")}\n`)
  const blobs = new Map()
  let offset = 0
  for (const object of objects) {
    const newline = output.indexOf(10, offset)
    const [name, type, size] = output.subarray(offset, newline).toString().split(" ")
    if (name !== object || type !== "blob") throw new SnapshotError(`cannot read blob ${object}`)
    const start = newline + 1
    blobs.set(object, output.subarray(start, start + Number(size)))
    offset = start + Number(size) + 1
  }
  return blobs
}

function readCommitFile(repo, commit, path) {
  return git(repo, ["show", `${commit}:${path}`])
}

function requireReason(entry, where) {
  if (typeof entry.reason !== "string" || entry.reason.trim() === "" || entry.reason.includes("\n"))
    throw new SnapshotError(`${where} ${entry.path} needs a one-line reason`)
}

export function parseManifest(text) {
  const manifest = JSON.parse(text)
  if (manifest.schema !== MANIFEST_SCHEMA)
    throw new SnapshotError(`manifest schema must be ${MANIFEST_SCHEMA}`)
  for (const key of ["exclude", "overlay", "markers", "allow", "binary"])
    if (!Array.isArray(manifest[key])) throw new SnapshotError(`manifest ${key} must be an array`)
  if (typeof manifest.overlay_root !== "string" || !manifest.overlay_root.endsWith("/"))
    throw new SnapshotError("manifest overlay_root must be a directory ending in /")
  for (const entry of manifest.exclude) requireReason(entry, "exclusion")
  for (const entry of manifest.overlay) requireReason(entry, "overlay file")
  for (const entry of manifest.binary) requireReason(entry, "binary file")
  for (const entry of manifest.allow) {
    requireReason(entry, "allowance")
    if (!manifest.markers.some((marker) => marker.id === entry.marker))
      throw new SnapshotError(`allowance ${entry.path} names unknown marker ${entry.marker}`)
  }
  const markers = manifest.markers.map((marker) => {
    if (typeof marker.id !== "string" || typeof marker.pattern !== "string")
      throw new SnapshotError("each marker needs an id and a pattern")
    const names = marker.public_repositories ?? []
    if (
      !Array.isArray(names) ||
      names.some((name) => typeof name !== "string" || !/^[\w./-]+$/.test(name))
    )
      throw new SnapshotError(`marker ${marker.id} public_repositories must be repository names`)
    if (names.length > 0 && !marker.pattern.includes("(?<public>"))
      throw new SnapshotError(
        `marker ${marker.id} public_repositories needs a (?<public>...) group`,
      )
    const name = `(?<![\\w-])(?:${names.map((entry) => entry.replaceAll(".", "\\.")).join("|")})`
    const publicName =
      names.length === 0
        ? null
        : {
            // A parenthesized or bracketed number names the repository only on the same line.
            sameLine: new RegExp(`${name}[ \\t]+$`, "i"),
            // Other forms may follow the name after one line break, but not after a blank line.
            oneBreak: new RegExp(`${name}(?:[ \\t]+|[ \\t]*\\r?\\n[ \\t]*)$`, "i"),
          }
    return { ...marker, regex: new RegExp(marker.pattern, `g${marker.flags ?? ""}`), publicName }
  })
  if (!isExcluded(manifest.overlay_root, manifest.exclude))
    throw new SnapshotError("the overlay root must itself be excluded")
  return { ...manifest, markers }
}

export function isExcluded(path, exclude) {
  return exclude.some((entry) =>
    entry.path.endsWith("/") ? path.startsWith(entry.path) : path === entry.path,
  )
}

/** Plan the public tree: source files minus exclusions, then the declared overlay files. */
export function planTree(entries, manifest) {
  const files = new Map()
  for (const exclusion of manifest.exclude)
    if (!entries.some((entry) => isExcluded(entry.path, [exclusion])))
      throw new SnapshotError(`exclusion matches no file: ${exclusion.path}`)
  for (const entry of entries)
    if (!isExcluded(entry.path, manifest.exclude)) files.set(entry.path, entry)
  const declared = new Set(manifest.overlay.map((entry) => entry.path))
  const overlayEntries = entries.filter((entry) => entry.path.startsWith(manifest.overlay_root))
  for (const entry of overlayEntries) {
    const target = entry.path.slice(manifest.overlay_root.length)
    if (!declared.delete(target))
      throw new SnapshotError(`overlay file is not declared in the manifest: ${target}`)
    files.set(target, { ...entry, path: target, overlay: true })
  }
  if (declared.size > 0)
    throw new SnapshotError(`declared overlay file is missing: ${[...declared].join(", ")}`)
  return [...files.values()].sort((left, right) => (left.path < right.path ? -1 : 1))
}

export async function writeTree(plan, blobs, out) {
  try {
    await lstat(out)
    throw new SnapshotError(`output already exists: ${out}`)
  } catch (error) {
    if (error instanceof SnapshotError || error.code !== "ENOENT") throw error
  }
  await mkdir(out, { recursive: true, mode: 0o755 })
  for (const entry of plan) {
    const target = join(out, ...entry.path.split("/"))
    await mkdir(dirname(target), { recursive: true })
    const bytes = blobs.get(entry.object)
    if (entry.mode === "120000") await symlink(bytes.toString(), target)
    else if (entry.mode === "100644" || entry.mode === "100755")
      await writeFile(target, bytes, { mode: entry.mode === "100755" ? 0o755 : 0o644 })
    else throw new SnapshotError(`unsupported mode ${entry.mode}: ${entry.path}`)
  }
}

async function walk(root, directory = root) {
  const files = []
  for (const dirent of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, dirent.name)
    if (dirent.isDirectory()) {
      if (dirent.name === ".git" || dirent.name === "node_modules") continue
      files.push(...(await walk(root, path)))
    } else files.push(relative(root, path).split(sep).join("/"))
  }
  return files.sort()
}

/** Read one file as written: its kind (l, x or f) and its bytes, or a link's target. */
async function readEntry(root, path) {
  const target = join(root, path)
  const info = await lstat(target)
  if (info.isSymbolicLink()) return { kind: "l", bytes: Buffer.from(await readlink(target)) }
  return { kind: info.mode & 0o111 ? "x" : "f", bytes: await readFile(target) }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

/** Digest the tree by path, file kind and bytes (or link target) to compare builds exactly. */
export async function treeDigest(root) {
  const files = []
  for (const path of await walk(root)) files.push({ path, ...(await readEntry(root, path)) })
  return digestFiles(files)
}

function digestFiles(files) {
  const hash = createHash("sha256")
  const sorted = [...files].sort((left, right) => (left.path < right.path ? -1 : 1))
  for (const { path, kind, bytes } of sorted) hash.update(`${path}\0${kind}\0${sha256(bytes)}\n`)
  return `sha256:${hash.digest("hex")}`
}

function entryKind(mode) {
  return mode === "120000" ? "l" : mode === "100755" ? "x" : "f"
}

/** Decode UTF-8 and BOM-marked UTF-16 text; anything else with a NUL byte is binary. */
export function decodeText(bytes) {
  const utf16 = bytes.length % 2 === 0 ? bytes.subarray(2) : undefined
  if (utf16 && bytes[0] === 0xff && bytes[1] === 0xfe) return utf16.toString("utf16le")
  if (utf16 && bytes[0] === 0xfe && bytes[1] === 0xff)
    return Buffer.from(utf16).swap16().toString("utf16le")
  return bytes.subarray(0, TEXT_PROBE_BYTES).includes(0) ? undefined : bytes.toString("utf8")
}

function lineOf(text, index) {
  let line = 1
  for (let cursor = text.indexOf("\n"); cursor !== -1 && cursor < index; )
    [line, cursor] = [line + 1, text.indexOf("\n", cursor + 1)]
  return line
}

function excludedOnly(path, manifest, kept) {
  return isExcluded(path, manifest.exclude) && !kept.has(path)
}

function relativeTargets(path, text) {
  const targets = []
  const base = posix.dirname(path)
  const add = (raw, index) => {
    const clean = raw.split(/[?#]/)[0]
    if (clean === "" || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith("/")) return
    const resolved = posix.normalize(posix.join(base, decodeURI(clean)))
    if (!resolved.startsWith("..")) targets.push({ resolved, index })
  }
  if (MARKDOWN_FILE.test(path)) {
    for (const match of text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g))
      add(match[1], match.index)
    for (const match of text.matchAll(/^\s*\[[^\]]+\]:\s*<?(\S+?)>?\s*$/gm))
      add(match[1], match.index)
    for (const match of text.matchAll(/\b(?:src|href)="([^"]+)"/g)) add(match[1], match.index)
  }
  if (CODE_FILE.test(path))
    for (const match of text.matchAll(
      /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bnew URL\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g,
    ))
      add(match[1], match.index)
  return targets
}

function sourceCandidates(resolved) {
  const candidates = [resolved, resolved.replace(/\/$/, "")]
  if (/\.[cm]?js$/.test(resolved)) candidates.push(resolved.replace(/js$/, "ts"))
  return candidates
}

/**
 * Find public files that still point at excluded material, by path text and by resolved
 * relative links/imports, and check package.json and workflow policy.
 */
export function checkReferences(files, manifest) {
  const findings = []
  const kept = new Set(files.map((file) => file.path))
  const excludedPaths = manifest.exclude
    .map((entry) => entry.path)
    .filter((path) => !kept.has(path))
  for (const file of files) {
    if (!file.text) continue
    for (const excluded of excludedPaths) {
      let index = file.text.indexOf(excluded)
      while (index !== -1) {
        if (!/[\w-]/.test(file.text[index - 1] ?? ""))
          findings.push({
            check: "reference",
            path: file.path,
            line: lineOf(file.text, index),
            detail: `names excluded path ${excluded}`,
          })
        index = file.text.indexOf(excluded, index + excluded.length)
      }
    }
    for (const target of relativeTargets(file.path, file.text))
      if (
        sourceCandidates(target.resolved).some((candidate) =>
          excludedOnly(candidate, manifest, kept),
        ) ||
        excludedPaths.some(
          (excluded) => excluded.endsWith("/") && `${target.resolved}/`.startsWith(excluded),
        )
      )
        findings.push({
          check: "reference",
          path: file.path,
          line: lineOf(file.text, target.index),
          detail: `links to excluded ${target.resolved}`,
        })
  }
  const packageFile = files.find((file) => file.path === "package.json")
  if (packageFile) {
    const pkg = JSON.parse(packageFile.text)
    for (const entry of pkg.files ?? [])
      if (![...kept].some((path) => path === entry || path.startsWith(`${entry}/`)))
        if (!entry.startsWith("dist"))
          findings.push({
            check: "package",
            path: "package.json",
            line: lineOf(packageFile.text, packageFile.text.indexOf(`"${entry}"`)),
            detail: `files entry ${entry} matches no public file`,
          })
    for (const [name, command] of Object.entries(pkg.scripts ?? {}))
      for (const token of command.split(/\s+/))
        if (/^(?:\.\/)?[\w.-]+\/[\w./-]+\.[cm]?[jt]s$/.test(token)) {
          const path = token.replace(/^\.\//, "")
          if (!kept.has(path))
            findings.push({
              check: "package",
              path: "package.json",
              line: lineOf(packageFile.text, packageFile.text.indexOf(`"${name}"`)),
              detail: `script ${name} runs missing ${path}`,
            })
        }
  }
  for (const file of files.filter((candidate) => WORKFLOW_FILE.test(candidate.path)))
    findings.push(...checkWorkflow(file))
  return findings
}

/** Split a permissions value (inline or an indented block) into scope/level grants. */
function permissionGrants(lines, index, indent, inline) {
  if (inline !== "") return inline.replace(/[{}]/g, "").split(",")
  const grants = []
  for (let next = index + 1; next < lines.length; next += 1) {
    if (lines[next].trim() === "" || lines[next].trimStart().startsWith("#")) continue
    if (lines[next].search(/\S/) <= indent) break
    grants.push(lines[next])
  }
  return grants
}

/** A YAML mapping key, plain or quoted. */
const yamlKey = (name) => `["']?${name}["']?\\s*:`

/** Blank the contents of `|` and `>` block scalars (scripts, configs) but keep every offset. */
function yamlStructure(text) {
  const lines = text.split("\n")
  let scalarIndent = -1
  return lines
    .map((line) => {
      const indent = line.search(/\S/)
      if (scalarIndent !== -1 && (indent === -1 || indent > scalarIndent))
        return " ".repeat(line.length)
      scalarIndent = /^\s*(?:-\s+)?(?:["']?[\w-]+["']?\s*:\s*)?[|>][+-]?\d?[+-]?\s*(?:#.*)?$/.test(
        line,
      )
        ? indent
        : -1
      return line
    })
    .join("\n")
}

/**
 * Public workflows: GitHub-hosted runners, a read-only top-level token, and no write scope
 * except `id-token: write` (npm trusted publishing) and `contents: write` (the GitHub Release) in
 * an approved job. The readback job may publish a Release only after the approved publish job
 * succeeds, and that job must wait for the plan and the installed pair check. Triggers that run
 * with the base repository's secrets for untrusted code are forbidden. The check reads block-style
 * YAML; flow mappings, anchors, aliases and merge keys could hide keys from it, so they fail.
 */
export function checkWorkflow(file) {
  const findings = []
  const report = (index, detail) =>
    findings.push({ check: "workflow", path: file.path, line: lineOf(file.text, index), detail })
  const structure = yamlStructure(file.text)
  for (const match of structure.matchAll(new RegExp(`^\\s*${yamlKey("runs-on")}\\s*(.+)$`, "gm")))
    if (!/^(?:ubuntu|macos|windows)-[\w.-]+$/.test(match[1].trim()))
      report(match.index, `runs-on must name a GitHub-hosted runner image: ${match[1].trim()}`)
  for (const match of file.text.matchAll(/self-hosted|pull_request_target|workflow_run|write-all/g))
    report(match.index, `forbidden in public workflows: ${match[0]}`)
  for (const match of structure.matchAll(
    /^[ \t]*(?:-[ \t]+)?(?:["']?([\w-]+)["']?[ \t]*:[ \t]*)?\{(?!\{)/gm,
  ))
    if (match[1] !== "permissions")
      report(match.index, "flow mappings are not allowed in public workflows")
  for (const match of structure.matchAll(
    /^[ \t]*(?:-[ \t]+)?(?:<<[ \t]*:|(?:["']?[\w-]+["']?[ \t]*:[ \t]*)?[&*][A-Za-z_][\w-]*)/gm,
  ))
    report(match.index, "YAML anchors, aliases and merge keys are not allowed in public workflows")
  const lines = structure.split("\n")
  const offsets = []
  for (
    let index = 0, offset = 0;
    index < lines.length;
    offset += lines[index].length + 1, index += 1
  )
    offsets.push(offset)
  const jobStart = (index) => {
    for (let line = index; line >= 0; line -= 1)
      if (/^ {2}["']?[\w-]+["']?\s*:\s*$/.test(lines[line])) return line
    return -1
  }
  const jobLines = (start) => {
    const body = [lines[start]]
    for (let line = start + 1; line < lines.length && !/^ {0,2}\S/.test(lines[line]); line += 1)
      body.push(lines[line])
    return body.join("\n")
  }
  const publishStart = lines.indexOf("  publish:")
  const publishBody = publishStart === -1 ? "" : jobLines(publishStart)
  const approvedReadback = (job, grant) => {
    if (file.path !== ".github/workflows/release.yml" || lines[job] !== "  readback:") return false
    const body = jobLines(job)
    return (
      grant === "contents: write" &&
      /^ {4}needs: \[verify, publish\]$/m.test(body) &&
      /^ {4}if: github\.event_name == 'push'$/m.test(body) &&
      /^ {4}needs: \[verify, plan, candidate-pairs\]$/m.test(publishBody) &&
      /^ {4}if: github\.event_name == 'push'$/m.test(publishBody) &&
      /^ {4}environment: npm$/m.test(publishBody)
    )
  }
  let topLevel = false
  lines.forEach((line, index) => {
    const match = line.match(new RegExp(`^(\\s*)${yamlKey("permissions")}[ \\t]*([^#]*)`))
    if (!match) return
    const indent = match[1].length
    if (indent === 0) topLevel = true
    const job = indent === 0 ? -1 : jobStart(index)
    // Only the job's own `environment` key counts, not one nested in a step's `with:`.
    const environment =
      job !== -1 && new RegExp(`^ {4}${yamlKey("environment")}`, "m").test(jobLines(job))
    for (const raw of permissionGrants(lines, index, indent, match[2].trim())) {
      const grant = raw.trim()
      if (grant === "" || grant === "read-all") continue
      const [scope, level] = grant.split(":").map((part) => part.trim())
      if (level === "read" || level === "none") continue
      if (indent > 0 && environment && ENVIRONMENT_WRITE_SCOPES.has(scope) && level === "write")
        continue
      if (indent > 0 && approvedReadback(job, grant)) continue
      report(
        offsets[index],
        indent === 0
          ? "top-level permissions must be read-only"
          : `write permission ${grant} is allowed only as id-token: write or contents: write in a job with an environment`,
      )
    }
  })
  if (!topLevel) report(0, "missing top-level permissions")
  return findings
}

/**
 * Find internal identifiers in public file paths, text and link targets, after Unicode
 * normalization and removal of invisible characters, minus declared allowances and a marker's
 * `public` matches right after one of its public repository names. A file that is
 * not readable as text must be declared as a reviewed binary.
 */
/**
 * Whether a match of the marker's `public` group comes right after one of its public repository
 * names. Other groups of the pattern, such as a development repository name, a URL or a comment
 * head, never pass this way.
 */
function namesPublicRepository(marker, text, match) {
  if (marker.publicName === null || match.groups?.public === undefined) return false
  const before = text.slice(Math.max(0, match.index - 80), match.index)
  const separator = /^[([]/.test(match[0]) ? marker.publicName.sameLine : marker.publicName.oneBreak
  return separator.test(before)
}

export function checkMarkers(files, manifest) {
  const findings = []
  const allowed = (path, marker, match) =>
    manifest.allow.some(
      (entry) => entry.path === path && entry.marker === marker && (entry.match ?? match) === match,
    )
  const normalize = (text) => text.normalize("NFKC").replace(INVISIBLE, "")
  for (const file of files) {
    if (file.text === undefined && !manifest.binary.some((entry) => entry.path === file.path))
      findings.push({
        check: "marker",
        path: file.path,
        line: 0,
        detail: "binary file is not declared in the manifest",
      })
    for (const marker of manifest.markers) {
      for (const [source, text] of [
        ["path", normalize(file.path)],
        ["text", normalize(file.text ?? "")],
      ])
        for (const match of text.matchAll(marker.regex))
          if (
            !allowed(file.path, marker.id, match[0]) &&
            !namesPublicRepository(marker, text, match)
          )
            findings.push({
              check: "marker",
              path: file.path,
              line: source === "path" ? 0 : lineOf(text, match.index),
              detail: `${marker.id}: ${match[0]}${source === "path" ? " in the path" : ""}`,
            })
    }
  }
  return findings
}

export function runChecks(files, manifest) {
  return [...checkReferences(files, manifest), ...checkMarkers(files, manifest)]
}

async function readTree(root) {
  const files = []
  for (const path of await walk(root)) {
    const { kind, bytes } = await readEntry(root, path)
    files.push({ path, kind, bytes, text: kind === "l" ? bytes.toString() : decodeText(bytes) })
  }
  return files
}

/** Compare every written file with the commit: same kind (link, executable, file) and bytes. */
function checkContents(plan, blobs, files) {
  const written = new Map(files.map((file) => [file.path, file]))
  const findings = []
  for (const entry of plan) {
    const file = written.get(entry.path)
    if (!file) continue
    const kind = entryKind(entry.mode)
    if (file.kind !== kind || sha256(file.bytes) !== sha256(blobs.get(entry.object)))
      findings.push({
        check: "tree",
        path: entry.path,
        line: 0,
        detail: "content or file kind differs from the commit",
      })
  }
  return findings
}

/**
 * Compare the commit made in a published tree with the plan: HEAD must be one root commit whose
 * paths, modes and blob ids equal the planned files. The committed files' tree_digest is reported
 * so it can be compared with the build's. A plain `git add` can drop planned files that
 * the public `.gitignore` matches, and a commit made after installing can add files.
 */
export function checkPublishedCommit(plan, tree) {
  const head = resolveCommit(tree, "HEAD")
  const finding = (path, detail) => ({ check: "commit", path, line: 0, detail })
  const findings = []
  const [, ...parents] = git(tree, ["rev-list", "--parents", "--max-count=1", head])
    .toString()
    .trim()
    .split(" ")
  if (parents.length > 0) findings.push(finding(".", "HEAD has a parent; publish one root commit"))
  const committed = listCommit(tree, head)
  const blobs = readBlobs(tree, [...new Set(committed.map((entry) => entry.object))])
  const digest = digestFiles(
    committed.map(({ path, mode, object }) => ({
      path,
      kind: entryKind(mode),
      bytes: blobs.get(object),
    })),
  )
  const published = new Map(committed.map((entry) => [entry.path, entry]))
  const count = published.size
  for (const entry of plan) {
    const found = published.get(entry.path)
    published.delete(entry.path)
    if (!found) findings.push(finding(entry.path, "planned file is missing from the commit"))
    else if (found.mode !== entry.mode || found.object !== entry.object)
      findings.push(finding(entry.path, "committed mode or content differs from the plan"))
  }
  for (const path of published.keys()) findings.push(finding(path, "committed file is not planned"))
  return { head, files: count, treeDigest: digest, findings }
}

export async function main(args, repo = process.cwd()) {
  const options = parseArguments(args)
  const commit = resolveCommit(options.repo ?? repo, options.commit)
  const source = options.repo ?? repo
  const manifest = parseManifest(readCommitFile(source, commit, options.manifest).toString())
  const entries = listCommit(source, commit)
  const plan = planTree(entries, manifest)
  const root = options.command === "build" ? options.out : options.tree
  if (options.command === "check-commit") {
    const { head, files, treeDigest: digest, findings } = checkPublishedCommit(plan, root)
    return {
      schema: "goppi.public_snapshot_commit_result.v1",
      source_commit: commit,
      published_commit: head,
      files,
      planned_files: plan.length,
      tree_digest: digest,
      findings,
    }
  }
  const blobs = readBlobs(source, [...new Set(plan.map((entry) => entry.object))])
  if (options.command === "build") await writeTree(plan, blobs, root)
  const files = await readTree(root)
  const expected = plan.map((entry) => entry.path)
  const actual = files.map((file) => file.path)
  const findings = [...checkContents(plan, blobs, files), ...runChecks(files, manifest)]
  if (JSON.stringify(expected) !== JSON.stringify(actual))
    findings.unshift({
      check: "tree",
      path: ".",
      line: 0,
      detail: `tree differs from the planned file list (${actual.length} files, expected ${expected.length})`,
    })
  return {
    schema: "goppi.public_snapshot_result.v1",
    source_commit: commit,
    files: files.length,
    overlay_files: plan.filter((entry) => entry.overlay).map((entry) => entry.path),
    excluded_files: entries.filter((entry) => isExcluded(entry.path, manifest.exclude)).length,
    tree_digest: await treeDigest(root),
    findings,
  }
}

/** One line per finding: the check, the public path (and line, for text), and the detail. */
export function formatFinding({ check, path, line, detail }) {
  return `${check}\t${path}${line ? `:${line}` : ""}\t${detail}`
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    const result = await main(process.argv.slice(2))
    for (const finding of result.findings) process.stderr.write(`${formatFinding(finding)}\n`)
    process.stdout.write(`${JSON.stringify({ ...result, findings: result.findings.length })}\n`)
    process.exitCode = result.findings.length === 0 ? 0 : 1
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
}
