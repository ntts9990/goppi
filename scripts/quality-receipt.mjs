import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmod, lstat, open, readFile, readlink, realpath, rename, rm } from "node:fs/promises"
import { arch, platform, release, type } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const receiptSchema = 1
const receiptName = "goppi-quality-receipt.json"
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))

function hashFields(fields) {
  const hash = createHash("sha256")
  for (const field of fields) {
    const value = Buffer.isBuffer(field) ? field : Buffer.from(String(field))
    const length = Buffer.alloc(8)
    length.writeBigUInt64BE(BigInt(value.length))
    hash.update(length)
    hash.update(value)
  }
  return hash.digest("hex")
}

function git(root, args, encoding = "utf8") {
  return execFileSync("git", args, {
    cwd: root,
    encoding,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function relevantEnvironment(environment) {
  const exact = new Set([
    "CI",
    "FORCE_COLOR",
    "HOME",
    "LANG",
    "LC_ALL",
    "LD_PRELOAD",
    "NODE_OPTIONS",
    "NODE_PATH",
    "PATH",
    "SHELL",
    "SOURCE_DATE_EPOCH",
    "TEMP",
    "TERM",
    "TMP",
    "TMPDIR",
    "TZ",
    "UV_THREADPOOL_SIZE",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
  ])
  const prefixes = [
    "ANTHROPIC_",
    "DYLD_",
    "GIT_",
    "GOPPI_",
    "NODE_",
    "NPM_CONFIG_",
    "OMX_",
    "OPENAI_",
    "PNPM_",
    "TSX_",
    "VITEST_",
    "npm_config_",
  ]
  return Object.keys(environment)
    .filter((name) => exact.has(name) || prefixes.some((prefix) => name.startsWith(prefix)))
    .sort()
    .map((name) => [name, environment[name]])
}

async function sourceDigest(root) {
  const output = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], null)
  const paths = output
    .subarray(0, output.length === 0 ? 0 : output.length - 1)
    .toString("binary")
    .split("\0")
    .filter((path) => path.length > 0)
    .map((path) => Buffer.from(path, "binary"))
    .sort(Buffer.compare)
  const fields = ["goppi-source-v2"]
  const rootPrefix = Buffer.from(`${resolve(root)}${sep}`)
  for (const relativePath of paths) {
    const absolutePath = Buffer.concat([rootPrefix, relativePath])
    let stats
    try {
      stats = await lstat(absolutePath)
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
      continue
    }
    fields.push(relativePath)
    const mode = (stats.mode & 0o7777).toString(8)
    if (stats.isFile()) {
      fields.push(
        "file",
        mode,
        createHash("sha256")
          .update(await readFile(absolutePath))
          .digest(),
      )
    } else if (stats.isSymbolicLink()) {
      fields.push(
        "symlink",
        mode,
        createHash("sha256")
          .update(await readlink(absolutePath, { encoding: "buffer" }))
          .digest(),
      )
    } else {
      throw new Error(
        `quality receipt cannot fingerprint unsupported source entry: ${relativePath.toString("utf8")}`,
      )
    }
  }
  return hashFields(fields)
}

async function dependencyMetadataDigest(root) {
  const fields = ["goppi-dependency-metadata-v1"]
  for (const relativePath of ["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml"]) {
    const path = join(root, relativePath)
    const stats = await lstat(path)
    if (!stats.isFile()) throw new Error(`${relativePath} must be a regular file`)
    fields.push(
      relativePath,
      (stats.mode & 0o7777).toString(8),
      createHash("sha256")
        .update(await readFile(path))
        .digest(),
    )
  }
  fields.push("node_modules-realpath", await realpath(join(root, "node_modules")))
  return hashFields(fields)
}

function toolchainDigest(root, environment) {
  const commandEnvironment = { ...process.env, ...environment }
  const versions = {
    git: execFileSync("git", ["--version"], {
      cwd: root,
      encoding: "utf8",
      env: commandEnvironment,
    }).trim(),
    nodeExecutable: process.execPath,
    node: process.version,
    nodeComponents: process.versions,
    nodeRelease: process.release,
    pnpm: execFileSync("pnpm", ["--version"], {
      cwd: root,
      encoding: "utf8",
      env: commandEnvironment,
    }).trim(),
    platform: { arch: arch(), platform: platform(), release: release(), type: type() },
  }
  return hashFields([
    "goppi-toolchain-v1",
    JSON.stringify(versions),
    JSON.stringify(relevantEnvironment(environment)),
  ])
}

export function getQualityReceiptPath(root = repositoryRoot) {
  const gitDirectory = git(root, ["rev-parse", "--absolute-git-dir"]).trim()
  return join(gitDirectory, receiptName)
}

export async function removeQualityReceipt(root = repositoryRoot) {
  await rm(getQualityReceiptPath(root), { force: true })
}

export async function createVerificationSnapshot({
  root = repositoryRoot,
  gateIdentity,
  environment = process.env,
}) {
  if (typeof gateIdentity !== "string" || gateIdentity.length === 0)
    throw new Error("gate identity is required")
  const [source, dependencies] = await Promise.all([
    sourceDigest(root),
    dependencyMetadataDigest(root),
  ])
  const toolchain = toolchainDigest(root, environment)
  return {
    digest: hashFields(["goppi-verification-v1", source, dependencies, toolchain, gateIdentity]),
    source,
    dependencies,
    toolchain,
    gateIdentity,
  }
}

export async function writeQualityReceipt({
  root = repositoryRoot,
  completedGate,
  completedGateIdentity = undefined,
  snapshot,
}) {
  if (completedGate !== "full" && completedGate !== "acceptance")
    throw new Error("only successful full or acceptance gates can create a quality receipt")
  const path = getQualityReceiptPath(root)
  const temporary = join(dirname(path), `.${receiptName}.${process.pid}.${randomUUID()}.tmp`)
  const receipt = {
    schema: receiptSchema,
    completedGate,
    satisfies: completedGate === "acceptance" ? ["full", "acceptance"] : ["full"],
    coverage: {
      full: snapshot.gateIdentity,
      completed: completedGateIdentity ?? snapshot.gateIdentity,
    },
    verification: {
      digest: snapshot.digest,
      source: snapshot.source,
      dependencies: snapshot.dependencies,
      toolchain: snapshot.toolchain,
    },
  }
  let handle
  try {
    handle = await open(temporary, "wx", 0o600)
    await handle.writeFile(`${JSON.stringify(receipt)}\n`, "utf8")
    await handle.sync()
    await handle.close()
    handle = undefined
    await chmod(temporary, 0o600)
    await rename(temporary, path)
  } finally {
    await handle?.close().catch(() => {})
    await rm(temporary, { force: true }).catch(() => {})
  }
}

function exactKeys(value, expected) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort())
  )
}

function isDigest(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}

function validReceipt(receipt, requiredGate, gateIdentity, completedGateIdentities) {
  if (
    !exactKeys(receipt, ["schema", "completedGate", "satisfies", "coverage", "verification"]) ||
    !exactKeys(receipt.coverage, ["full", "completed"]) ||
    !exactKeys(receipt.verification, ["digest", "source", "dependencies", "toolchain"]) ||
    receipt.schema !== receiptSchema ||
    (receipt.completedGate !== "full" && receipt.completedGate !== "acceptance") ||
    !Array.isArray(receipt.satisfies) ||
    receipt.coverage.full !== gateIdentity ||
    !isDigest(receipt.coverage.full) ||
    !isDigest(receipt.coverage.completed) ||
    !isDigest(receipt.verification.digest) ||
    !isDigest(receipt.verification.source) ||
    !isDigest(receipt.verification.dependencies) ||
    !isDigest(receipt.verification.toolchain)
  )
    return false
  const expectedSatisfies =
    receipt.completedGate === "acceptance" ? ["full", "acceptance"] : ["full"]
  const expectedCompletedIdentity =
    completedGateIdentities?.[receipt.completedGate] ??
    (receipt.completedGate === "full" ? gateIdentity : undefined)
  return (
    JSON.stringify(receipt.satisfies) === JSON.stringify(expectedSatisfies) &&
    receipt.satisfies.includes(requiredGate) &&
    receipt.coverage.completed === expectedCompletedIdentity
  )
}

export async function checkQualityReceipt({
  root = repositoryRoot,
  requiredGate,
  gateIdentity,
  completedGateIdentities,
  environment = process.env,
}) {
  try {
    const path = getQualityReceiptPath(root)
    const stats = await lstat(path)
    if (!stats.isFile() || (stats.mode & 0o777) !== 0o600)
      return { reusable: false, reason: "invalid receipt permissions" }
    const receipt = JSON.parse(await readFile(path, "utf8"))
    if (!validReceipt(receipt, requiredGate, gateIdentity, completedGateIdentities))
      return { reusable: false, reason: "invalid receipt metadata" }
    const snapshot = await createVerificationSnapshot({ root, gateIdentity, environment })
    if (
      receipt.verification.digest !== snapshot.digest ||
      receipt.verification.source !== snapshot.source ||
      receipt.verification.dependencies !== snapshot.dependencies ||
      receipt.verification.toolchain !== snapshot.toolchain
    )
      return { reusable: false, reason: "source or environment changed" }
    return { reusable: true, completedGate: receipt.completedGate, snapshot }
  } catch {
    return { reusable: false, reason: "missing, unreadable, or malformed receipt" }
  }
}
