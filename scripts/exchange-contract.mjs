import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { isDirectRun } from "./direct-run.mjs"

const CONTRACT_DIRECTORY = "exchange-contract"
export const CONTRACT_PATH = `${CONTRACT_DIRECTORY}/contract.json`
export const ACCEPTANCE_PATH = `${CONTRACT_DIRECTORY}/eosa-acceptance.json`
const EOSA_REPOSITORY = "https://github.com/ntts9990/eosa"
export const EOSA_CONTRACT_ROOT = "fixtures/conformance/goppi-exchange-contract"
const EOSA_CONTRACT_PATH = `${EOSA_CONTRACT_ROOT}/${CONTRACT_PATH}`
const CONTRACT_SCHEMA = "goppi_eosa.exchange_contract.v1"
const EOSA_PINS_SCHEMA = "eosa.goppi_exchange_contract_pins.v1"
export const MAX_CONTRACT_BYTES = 1_048_576
const contractJsonDecoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true })
export const decodeContractText = (bytes) => contractJsonDecoder.decode(bytes)
const MAX_JSON_DEPTH = 128
const REQUEST_TIMEOUT_MS = 20_000
const RETRY_WAITS_MS = [5_000, 15_000, 30_000]
/** The CI step stops after 2 minutes. This limit keeps the reason in the log. */
const TOTAL_LIMIT_MS = 90_000
const TEMPORARY_STATUSES = new Set([408, 429])
const usage = "Usage: node scripts/exchange-contract.mjs <write|check|check-eosa|check-eosa-copy>"

/** Compare decimal values without depending on exponent notation or insignificant zeros. */
function decimalValue(token) {
  const negative = token.startsWith("-")
  const [significand, exponent = "0"] = (negative ? token.slice(1) : token).toLowerCase().split("e")
  const [whole, fraction = ""] = significand.split(".")
  const digits = (whole + fraction).replace(/^0+/, "")
  if (digits.length === 0) return "0"
  let end = digits.length
  while (digits[end - 1] === "0") end -= 1
  return `${negative ? "-" : ""}${digits.slice(0, end)}e${Number(exponent) - fraction.length + digits.length - end}`
}

function checkJsonString(value) {
  if (!value.isWellFormed()) throw new SyntaxError("unpaired surrogate in JSON string")
}

/**
 * JSON.parse owns the grammar. Scan keys first because a reviver only sees the last member of a
 * duplicate, and limit nesting before the reviver visits the parsed tree.
 */
export function parseContractJsonText(text) {
  if (Buffer.byteLength(text, "utf8") > MAX_CONTRACT_BYTES)
    throw new SyntaxError(`JSON exceeds ${MAX_CONTRACT_BYTES} bytes`)
  if (text.startsWith("\uFEFF")) throw new SyntaxError("UTF-8 BOM is not allowed in JSON")
  const scopes = []
  const colon = /[ \t\r\n]*:/y
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/gs)) {
    const [source] = token
    if (source === "{" || source === "[") {
      scopes.push(source === "{" ? new Set() : null)
      if (scopes.length > MAX_JSON_DEPTH) throw new SyntaxError("JSON values are nested too deeply")
    } else if (source === "}" || source === "]") {
      scopes.pop()
    } else {
      const keys = scopes.at(-1)
      colon.lastIndex = token.index + source.length
      if (keys && colon.test(text)) {
        const key = JSON.parse(source)
        checkJsonString(key)
        if (keys.has(key)) throw new SyntaxError("duplicate JSON object key")
        keys.add(key)
      }
    }
  }
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === "string") checkJsonString(value)
    if (typeof value !== "number") return value
    if (!Number.isFinite(value)) throw new SyntaxError("non-finite JSON number")
    if (Number.isInteger(value) && !Number.isSafeInteger(value))
      throw new SyntaxError("JSON integer outside the safe range")
    if (decimalValue(context.source) !== decimalValue(String(value)))
      throw new SyntaxError("JSON number changes value when read as binary64")
    if (Object.is(value, -0)) throw new SyntaxError("negative zero JSON number")
    return value
  })
}

export function parseContractJson(bytes) {
  if (bytes.byteLength > MAX_CONTRACT_BYTES)
    throw new SyntaxError(`JSON exceeds ${MAX_CONTRACT_BYTES} bytes`)
  return parseContractJsonText(decodeContractText(bytes))
}

/** Whether `value` is a full commit ID. A regular expression alone would accept `["<commit>"]`. */
export const isCommit = (value) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value)

/** Whether `value` is a `sha256:<64 lowercase hex>` digest string. */
export const isContractDigest = (value) =>
  typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value)

/** Whether `value` is a plain JSON object (neither null nor an array). */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Whether `name` is a clean relative POSIX path that cannot escape a directory. */
export function isSafeRelativePath(name) {
  if (typeof name !== "string" || name.length === 0) return false
  if (!name.isWellFormed()) return false
  if (name.includes("\\") || name.includes("\0") || name.startsWith("/") || name.endsWith("/"))
    return false
  return name.split("/").every((part) => part.length > 0 && part !== "." && part !== "..")
}

/** @param {Uint8Array} bytes */
function sha256(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

export const contractDigest = sha256

/** Every file under `directory`, relative to the fixtures root. */
async function filesUnder(fixturesRoot, directory) {
  const entries = await readdir(join(fixturesRoot, directory), { withFileTypes: true })
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = `${directory}/${entry.name}`
      return entry.isDirectory() ? filesUnder(fixturesRoot, path) : [path]
    }),
  )
  return nested.flat()
}

/** The files that the contract's formats use, in path order. */
export async function contractFiles(fixturesRoot, contract) {
  const paths = new Set(Object.keys(contract.schemas))
  for (const format of contract.formats) {
    for (const example of format.examples) {
      if (Object.keys(format.members).some((member) => member.startsWith("#"))) {
        paths.add(example.path)
      } else {
        const present = await readdir(join(fixturesRoot, example.path), { recursive: true })
        for (const member of Object.keys(format.members)) {
          if (present.includes(member)) paths.add(`${example.path}/${member}`)
        }
      }
      if (example.verifier !== undefined) paths.add(example.verifier.result)
      if (example.inputs?.policy !== undefined) paths.add(example.inputs.policy)
    }
  }
  return [...paths].sort()
}

/** List each difference between the contract's file list and the files on disk. */
export async function contractFileProblems(fixturesRoot, contract) {
  const problems = []
  const expected = await contractFiles(fixturesRoot, contract)
  for (const path of expected) {
    if (!Object.hasOwn(contract.files, path)) problems.push(`${path}: not in the file list`)
  }
  for (const [path, claim] of Object.entries(contract.files)) {
    if (!expected.includes(path)) problems.push(`${path}: no format uses this file`)
    const bytes = await readFile(join(fixturesRoot, path)).catch(() => undefined)
    if (bytes === undefined) problems.push(`${path}: missing`)
    else if (sha256(bytes) !== claim.sha256 || bytes.byteLength !== claim.bytes)
      problems.push(`${path}: bytes differ from the contract`)
  }
  for (const path of await filesUnder(fixturesRoot, CONTRACT_DIRECTORY)) {
    if (path === CONTRACT_PATH || path === ACCEPTANCE_PATH) continue
    if (!Object.hasOwn(contract.files, path)) problems.push(`${path}: not in the contract`)
  }
  return [...new Set(problems)]
}

/** Compare the recorded eosa acceptance with the current contract bytes. No network. */
export function acceptanceProblems(contractBytes, acceptance) {
  const contract = JSON.parse(contractBytes.toString("utf8"))
  const problems = []
  if (acceptance.schema !== "goppi_eosa.exchange_contract_acceptance.v1")
    problems.push("eosa-acceptance.json: unknown schema")
  if (acceptance.repository !== EOSA_REPOSITORY)
    problems.push("eosa-acceptance.json: unknown repository")
  if (acceptance.path !== EOSA_CONTRACT_PATH) problems.push("eosa-acceptance.json: unknown path")
  if (!isCommit(acceptance.commit))
    problems.push("eosa-acceptance.json: commit must be 40 lowercase hex characters")
  if (acceptance.contract_version !== contract.contract_version)
    problems.push(
      `eosa accepted contract version ${acceptance.contract_version}, not ${contract.contract_version}`,
    )
  const digest = sha256(contractBytes)
  if (acceptance.contract_sha256 !== digest)
    problems.push(`eosa accepted contract ${acceptance.contract_sha256}, not ${digest}`)
  return problems
}

/** The JSON object in a contract file's `bytes`, or why there is none. */
function jsonObject(path, bytes) {
  let value
  try {
    value = JSON.parse(bytes.toString("utf8"))
  } catch (error) {
    return { problem: `fixtures/${path} is not JSON: ${errorText(error)}` }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? { value }
    : { problem: `fixtures/${path} is not a JSON object` }
}

/**
 * The eosa commit that accepted the contract under `fixturesRoot`, or why there is none. The
 * release gate and the release workflow look for this commit in eosa. No network.
 */
export async function acceptedEosaCommit(fixturesRoot) {
  const files = {}
  for (const path of [CONTRACT_PATH, ACCEPTANCE_PATH]) {
    const bytes = await readFile(join(fixturesRoot, path)).catch(() => undefined)
    if (bytes === undefined) return { problem: `cannot read fixtures/${path}` }
    const { value, problem } = jsonObject(path, bytes)
    if (problem !== undefined) return { problem }
    files[path] = { bytes, value }
  }
  const acceptance = files[ACCEPTANCE_PATH].value
  const problems = acceptanceProblems(files[CONTRACT_PATH].bytes, acceptance)
  return problems.length > 0 ? { problem: problems.join("; ") } : { commit: acceptance.commit }
}

/** An error and its causes: `fetch` reports a DNS failure and a redirect only in the cause. */
function errorText(error) {
  const messages = []
  for (let item = error; item instanceof Error && messages.length < 4; item = item.cause)
    messages.push(item.message || item.code || item.name)
  return messages.length > 0 ? messages.join(": ") : String(error)
}

/** `Retry-After` is a number of seconds or an HTTP date. */
function retryAfterMs(value, now) {
  if (value === null) return 0
  const milliseconds = /^\d+$/.test(value) ? Number(value) * 1_000 : Date.parse(value) - now()
  return Number.isNaN(milliseconds) ? 0 : milliseconds
}

async function limitedBytes(body) {
  const chunks = []
  let size = 0
  for await (const chunk of body ?? []) {
    size += chunk.byteLength
    if (size > MAX_CONTRACT_BYTES) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Send one request. `retryMs` is the shortest wait before the next one, if one can help. */
async function requestContract(url, timeoutMs, { fetchImplementation, now }) {
  try {
    const response = await fetchImplementation(url, {
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.ok) {
      const bytes = await limitedBytes(response.body)
      return bytes ? { bytes } : { failure: `more than ${MAX_CONTRACT_BYTES} bytes` }
    }
    await response.body?.cancel()
    const failure = `HTTP ${response.status}`
    return response.status >= 500 || TEMPORARY_STATUSES.has(response.status)
      ? { failure, retryMs: retryAfterMs(response.headers.get("retry-after"), now) }
      : { failure }
  } catch (error) {
    return { failure: errorText(error), retryMs: 0 }
  }
}

/**
 * Read the contract at the recorded eosa commit and compare its bytes with the record. All pull
 * requests need this check, so a short network failure must not fail it.
 */
export async function eosaCopyProblems(
  acceptance,
  { fetchImplementation = fetch, wait = delay, now = Date.now } = {},
) {
  const { hostname, pathname } = new URL(acceptance.repository)
  if (acceptance.repository !== EOSA_REPOSITORY || !isCommit(acceptance.commit))
    return [`eosa-acceptance.json: refuse to read ${hostname}${pathname}@${acceptance.commit}`]
  const url = `https://raw.githubusercontent.com${pathname}/${acceptance.commit}/${EOSA_CONTRACT_PATH}`
  const deadline = now() + TOTAL_LIMIT_MS
  for (let request = 1; ; request += 1) {
    const { bytes, failure, retryMs } = await requestContract(
      url,
      Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - now())),
      { fetchImplementation, now },
    )
    if (bytes) {
      const digest = sha256(bytes)
      return digest === acceptance.contract_sha256
        ? []
        : [`${url} has ${digest}, not ${acceptance.contract_sha256}`]
    }
    const problem = `cannot read ${url} (requests: ${request}): ${failure}`
    const backoffMs = RETRY_WAITS_MS[request - 1]
    if (retryMs === undefined || backoffMs === undefined) return [problem]
    const waitMs = Math.max(backoffMs, retryMs)
    if (now() + waitMs >= deadline)
      return [`${problem}. A wait of ${waitMs} ms passes the limit of ${TOTAL_LIMIT_MS} ms`]
    await wait(waitMs)
  }
}

async function writeContract(fixturesRoot) {
  const path = join(fixturesRoot, CONTRACT_PATH)
  const contract = JSON.parse(await readFile(path, "utf8"))
  const files = {}
  for (const file of await contractFiles(fixturesRoot, contract)) {
    const bytes = await readFile(join(fixturesRoot, file))
    files[file] = { sha256: sha256(bytes), bytes: bytes.byteLength }
  }
  await writeFile(path, `${JSON.stringify({ ...contract, files }, null, 2)}\n`)
}

/**
 * Read a regular file inside `root` without following any symbolic link at `root` or below it.
 * Paths must stay strictly inside `root`.
 */
export async function readSafeRegularFile(root, relPath, { maxBytes } = {}) {
  if (!isSafeRelativePath(relPath)) return { problem: `${relPath}: not a relative contract path` }
  const rootStat = await lstat(root).catch(() => undefined)
  if (!rootStat) return { problem: `${relPath}: contract directory is missing` }
  if (rootStat.isSymbolicLink()) return { problem: `${relPath}: symbolic link is not allowed` }
  if (!rootStat.isDirectory()) return { problem: `${relPath}: contract directory is missing` }
  let realRoot
  try {
    realRoot = await realpath(root)
  } catch {
    return { problem: `${relPath}: contract directory cannot be resolved` }
  }
  const parts = relPath.split("/")
  let current = root
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index])
    const stat = await lstat(current).catch(() => undefined)
    if (!stat) return { problem: `${relPath}: missing` }
    if (stat.isSymbolicLink()) return { problem: `${relPath}: symbolic link is not allowed` }
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) return { problem: `${relPath}: missing` }
    } else {
      if (!stat.isFile()) return { problem: `${relPath}: not a regular file` }
      if (maxBytes !== undefined && stat.size > maxBytes)
        return { problem: `${relPath}: exceeds ${maxBytes} bytes` }
    }
  }
  let realTarget
  try {
    realTarget = await realpath(current)
  } catch {
    return { problem: `${relPath}: cannot be resolved` }
  }
  if (!realTarget.startsWith(`${realRoot}${sep}`))
    return { problem: `${relPath}: escapes the contract directory` }
  let bytes
  try {
    bytes = await readFile(current)
  } catch {
    return { problem: `${relPath}: cannot be read` }
  }
  if (maxBytes !== undefined && bytes.byteLength > maxBytes)
    return { problem: `${relPath}: exceeds ${maxBytes} bytes` }
  return { bytes }
}

/** Parse and validate an exchange contract index JSON buffer. */
function parseContractIndex(bytes, label) {
  if (bytes.byteLength > MAX_CONTRACT_BYTES)
    return { problems: [`${label}: exceeds ${MAX_CONTRACT_BYTES} bytes`] }
  let value
  try {
    value = parseContractJson(bytes)
  } catch (error) {
    return { problems: [`${label} is not JSON: ${errorText(error)}`] }
  }
  if (!isPlainObject(value)) return { problems: [`${label} is not a JSON object`] }
  const problems = []
  if (value.schema !== CONTRACT_SCHEMA)
    problems.push(
      `${label}: unknown schema${typeof value.schema === "string" ? ` ${value.schema}` : ""}`,
    )
  if (typeof value.contract_version !== "string" || value.contract_version.length === 0)
    problems.push(`${label}: missing contract_version`)
  if (!isPlainObject(value.schemas)) problems.push(`${label}: schemas must be a JSON object`)
  if (!Array.isArray(value.formats) || value.formats.length === 0)
    problems.push(`${label}: formats must be a non-empty array`)
  if (!isPlainObject(value.files) || Object.keys(value.files).length === 0)
    problems.push(`${label}: files must be a non-empty JSON object`)
  if (problems.length > 0) return { problems }

  for (const [path, claim] of Object.entries(value.files)) {
    if (!isSafeRelativePath(path)) problems.push(`${label}: ${path}: not a relative contract path`)
    else if (
      !isPlainObject(claim) ||
      !isContractDigest(claim.sha256) ||
      !Number.isSafeInteger(claim.bytes) ||
      claim.bytes < 0
    )
      problems.push(`${label}: ${path}: invalid file digest or byte count`)
  }
  for (const [path, meta] of Object.entries(value.schemas)) {
    if (!isSafeRelativePath(path)) problems.push(`${label}: ${path}: not a relative contract path`)
    else if (!isPlainObject(meta)) problems.push(`${label}: schema ${path}: must be a JSON object`)
    else if (!Object.hasOwn(value.files, path))
      problems.push(`${label}: schema ${path}: not in the file list`)
  }
  const seenFormats = new Set()
  for (const format of value.formats) {
    if (!isPlainObject(format) || typeof format.id !== "string" || format.id.length === 0) {
      problems.push(`${label}: format entry must be a JSON object with a non-empty id`)
      continue
    }
    if (seenFormats.has(format.id)) problems.push(`${label}: duplicate format ${format.id}`)
    seenFormats.add(format.id)
    if (!isPlainObject(format.members) || Object.keys(format.members).length === 0) {
      problems.push(`${label}: format ${format.id}: members must be a non-empty JSON object`)
    } else {
      for (const [member, rule] of Object.entries(format.members)) {
        if (!isPlainObject(rule)) {
          problems.push(`${label}: format ${format.id}: member ${member} must be a JSON object`)
        } else if (Object.hasOwn(rule, "optional") && typeof rule.optional !== "boolean") {
          problems.push(
            `${label}: format ${format.id}: member ${member}.optional must be a boolean`,
          )
        }
      }
    }
    if (!Array.isArray(format.examples)) {
      problems.push(`${label}: format ${format.id}: examples must be an array`)
    } else {
      const seenExamples = new Set()
      for (const example of format.examples) {
        if (
          !isPlainObject(example) ||
          typeof example.name !== "string" ||
          example.name.length === 0
        ) {
          problems.push(`${label}: format ${format.id}: example entry must have a non-empty name`)
          continue
        }
        if (seenExamples.has(example.name))
          problems.push(`${label}: format ${format.id}: duplicate example ${example.name}`)
        seenExamples.add(example.name)
        if (!isSafeRelativePath(example.path)) {
          const path = typeof example.path === "string" ? `${example.path}: ` : ""
          problems.push(
            `${label}: format ${format.id}/${example.name}: ${path}not a relative contract path`,
          )
        }
      }
    }
  }
  return problems.length > 0 ? { problems } : { value }
}

/**
 * Whether every fact value recorded by `goppiValue` is present and equal in `eosaValue`.
 * Extra keys in objects on eosa's side are allowed so newer contracts can assert additional facts.
 */
export function factsContained(goppiValue, eosaValue) {
  if (isPlainObject(goppiValue)) {
    if (!isPlainObject(eosaValue)) return false
    for (const [key, value] of Object.entries(goppiValue)) {
      if (!Object.hasOwn(eosaValue, key)) return false
      if (!factsContained(value, eosaValue[key])) return false
    }
    return true
  }
  if (Array.isArray(goppiValue)) {
    if (!Array.isArray(eosaValue) || goppiValue.length !== eosaValue.length) return false
    return goppiValue.every((item, index) => factsContained(item, eosaValue[index]))
  }
  return typeof goppiValue === typeof eosaValue && goppiValue === eosaValue
}

function stripKey(object, omittedKey) {
  return Object.fromEntries(Object.entries(object).filter(([key]) => key !== omittedKey))
}

function stripKeys(object, omittedKeys) {
  return Object.fromEntries(Object.entries(object).filter(([key]) => !omittedKeys.has(key)))
}

function memberContained(goppiRule, eosaRule) {
  if (goppiRule.optional === true && eosaRule.optional !== true) return false
  return isDeepStrictEqual(stripKey(goppiRule, "optional"), stripKey(eosaRule, "optional"))
}

function exampleContained(goppiExample, eosaExample) {
  if (!isDeepStrictEqual(stripKey(goppiExample, "facts"), stripKey(eosaExample, "facts")))
    return false
  if (Object.hasOwn(goppiExample, "facts")) {
    if (!Object.hasOwn(eosaExample, "facts")) return false
    return factsContained(goppiExample.facts, eosaExample.facts)
  }
  return true
}

/**
 * Verify that an eosa exchange-contract copy directory matches its own `pins.json` and contains
 * every file, schema, format, member and example of `goppiContractBytes`.
 */
export async function contractContainmentProblems(goppiContractBytes, eosaCopyRoot) {
  const goppiParsed = parseContractIndex(goppiContractBytes, "goppi contract.json")
  if (goppiParsed.problems !== undefined) return goppiParsed.problems
  const goppiContract = goppiParsed.value

  const pinsRead = await readSafeRegularFile(eosaCopyRoot, "pins.json", {
    maxBytes: MAX_CONTRACT_BYTES,
  })
  if (pinsRead.problem !== undefined) return [`eosa ${pinsRead.problem}`]
  let pins
  try {
    pins = parseContractJson(pinsRead.bytes)
  } catch (error) {
    return [`eosa pins.json is not JSON: ${errorText(error)}`]
  }
  if (
    !isPlainObject(pins) ||
    pins.schema !== EOSA_PINS_SCHEMA ||
    typeof pins.contract_version !== "string" ||
    pins.contract_version.length === 0 ||
    !isContractDigest(pins.contract_sha256)
  )
    return ["eosa pins.json is invalid or missing contract_version/contract_sha256"]

  const eosaContractRead = await readSafeRegularFile(eosaCopyRoot, CONTRACT_PATH, {
    maxBytes: MAX_CONTRACT_BYTES,
  })
  if (eosaContractRead.problem !== undefined) return [`eosa ${eosaContractRead.problem}`]
  const actualEosaDigest = sha256(eosaContractRead.bytes)
  if (actualEosaDigest !== pins.contract_sha256)
    return [
      `eosa ${CONTRACT_PATH} has ${actualEosaDigest}, not pins.json's ${pins.contract_sha256}`,
    ]

  const eosaParsed = parseContractIndex(eosaContractRead.bytes, `eosa ${CONTRACT_PATH}`)
  if (eosaParsed.problems !== undefined) return eosaParsed.problems
  const eosaContract = eosaParsed.value
  if (eosaContract.contract_version !== pins.contract_version)
    return [
      `eosa ${CONTRACT_PATH} version is ${eosaContract.contract_version}, not pins.json's ${pins.contract_version}`,
    ]

  const problems = []
  for (const [path, claim] of Object.entries(eosaContract.files)) {
    const fileRead = await readSafeRegularFile(eosaCopyRoot, path, { maxBytes: claim.bytes })
    if (fileRead.problem !== undefined) {
      problems.push(`eosa ${fileRead.problem}`)
      continue
    }
    if (sha256(fileRead.bytes) !== claim.sha256 || fileRead.bytes.byteLength !== claim.bytes)
      problems.push(`eosa ${path}: bytes differ from eosa's contract.json`)
  }

  try {
    compareContractContents(goppiContract, eosaContract, problems)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    problems.push("exchange contract values are nested too deeply")
  }
  return [...new Set(problems)]
}

function compareContractContents(goppiContract, eosaContract, problems) {
  for (const [path, gClaim] of Object.entries(goppiContract.files)) {
    if (!Object.hasOwn(eosaContract.files, path)) {
      problems.push(`file ${path}: missing from eosa's exchange contract`)
      continue
    }
    const eClaim = eosaContract.files[path]
    if (eClaim.sha256 !== gClaim.sha256 || eClaim.bytes !== gClaim.bytes)
      problems.push(`file ${path}: differs in eosa's exchange contract`)
  }

  for (const [path, gSchema] of Object.entries(goppiContract.schemas)) {
    if (!Object.hasOwn(eosaContract.schemas, path))
      problems.push(`schema ${path}: missing from eosa's exchange contract`)
    else if (!isDeepStrictEqual(eosaContract.schemas[path], gSchema))
      problems.push(`schema ${path}: differs in eosa's exchange contract`)
  }

  const eosaFormats = new Map(eosaContract.formats.map((format) => [format.id, format]))
  const formatOmitted = new Set(["members", "examples"])
  for (const gFormat of goppiContract.formats) {
    const eFormat = eosaFormats.get(gFormat.id)
    if (eFormat === undefined) {
      problems.push(`format ${gFormat.id}: missing from eosa's exchange contract`)
      continue
    }
    if (!isDeepStrictEqual(stripKeys(gFormat, formatOmitted), stripKeys(eFormat, formatOmitted)))
      problems.push(`format ${gFormat.id}: metadata differs in eosa's exchange contract`)
    for (const [member, gRule] of Object.entries(gFormat.members)) {
      if (!Object.hasOwn(eFormat.members, member))
        problems.push(
          `format ${gFormat.id}: member ${member} is missing from eosa's exchange contract`,
        )
      else if (!memberContained(gRule, eFormat.members[member]))
        problems.push(`format ${gFormat.id}: member ${member} differs in eosa's exchange contract`)
    }
    for (const [member, eRule] of Object.entries(eFormat.members)) {
      if (!Object.hasOwn(gFormat.members, member) && eRule.optional !== true)
        problems.push(`format ${gFormat.id}: eosa requires extra member ${member}`)
    }
    const eExamples = new Map(eFormat.examples.map((example) => [example.name, example]))
    for (const gExample of gFormat.examples) {
      const eExample = eExamples.get(gExample.name)
      if (eExample === undefined)
        problems.push(
          `format ${gFormat.id}: example ${gExample.name} is missing from eosa's exchange contract`,
        )
      else if (!exampleContained(gExample, eExample))
        problems.push(
          `format ${gFormat.id}: example ${gExample.name} differs in eosa's exchange contract`,
        )
    }
  }
}

function parseCheckEosaCopyArgs(args) {
  const options = {}
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]
    const value = args[index + 1]
    if (
      typeof flag !== "string" ||
      !flag.startsWith("--") ||
      typeof value !== "string" ||
      value.length === 0 ||
      value.startsWith("--")
    )
      throw new Error(
        "Usage: node scripts/exchange-contract.mjs check-eosa-copy --eosa <eosa-dir> [--commit <goppi-commit>]",
      )
    const key = flag.slice(2)
    if (!["eosa", "commit"].includes(key) || options[key] !== undefined)
      throw new Error(`exchange contract: unknown or duplicate option ${flag}`)
    options[key] = value
  }
  if (!options.eosa)
    throw new Error(
      "Usage: node scripts/exchange-contract.mjs check-eosa-copy --eosa <eosa-dir> [--commit <goppi-commit>]",
    )
  return options
}

async function runCheckEosaCopy(args, { fixturesRoot, cwd = process.cwd(), write = console.log }) {
  const options = parseCheckEosaCopyArgs(args)
  let contractBytes
  if (options.commit !== undefined) {
    if (!isCommit(options.commit)) {
      write(
        `exchange contract: --commit must be 40 lowercase hex characters, got ${JSON.stringify(options.commit)}`,
      )
      return 1
    }
    const shown = spawnSync("git", ["show", `${options.commit}:fixtures/${CONTRACT_PATH}`], {
      cwd,
      maxBuffer: MAX_CONTRACT_BYTES * 2,
    })
    if (shown.status !== 0) {
      const detail =
        shown.stderr?.toString("utf8").trim() || shown.error?.message || "git show failed"
      write(
        `exchange contract: cannot read fixtures/${CONTRACT_PATH} at commit ${options.commit}: ${detail}`,
      )
      write("Check GOPPI_RELEASE_GATE_COMMIT or fetch that commit, then run the check again.")
      return 1
    }
    contractBytes = shown.stdout
  } else {
    try {
      contractBytes = await readFile(join(fixturesRoot, CONTRACT_PATH))
    } catch (error) {
      write(`exchange contract: cannot read fixtures/${CONTRACT_PATH}: ${errorText(error)}`)
      return 1
    }
  }
  const problems = await contractContainmentProblems(
    contractBytes,
    join(options.eosa, EOSA_CONTRACT_ROOT),
  )
  for (const problem of problems) write(`exchange contract: ${problem}`)
  if (problems.length > 0) {
    write(
      "Update eosa's exchange contract copy with scripts/import_goppi_exchange_contract.py or use an eosa commit that contains goppi's contract.",
    )
    return 1
  }
  const contract = parseContractJson(contractBytes)
  write(
    `Exchange contract ${contract.contract_version}: eosa copy at ${options.eosa} contains every file, schema, format and example.`,
  )
  return 0
}

export async function runExchangeContract(
  mode,
  { fixturesRoot, network, write = console.log, args = [], cwd = process.cwd() },
) {
  if (mode === "check-eosa-copy") return runCheckEosaCopy(args, { fixturesRoot, cwd, write })
  if (!["write", "check", "check-eosa"].includes(mode)) throw new Error(usage)
  if (mode === "write") await writeContract(fixturesRoot)
  const contractBytes = await readFile(join(fixturesRoot, CONTRACT_PATH))
  if (mode === "write") {
    write(`Contract digest: ${sha256(contractBytes)}`)
    return 0
  }
  const files = [
    jsonObject(CONTRACT_PATH, contractBytes),
    jsonObject(ACCEPTANCE_PATH, await readFile(join(fixturesRoot, ACCEPTANCE_PATH))),
  ]
  const [contract, acceptance] = files.map(({ value }) => value)
  const unusable = files.flatMap(({ problem }) => problem ?? [])
  const problems =
    unusable.length > 0
      ? unusable
      : [
          ...(await contractFileProblems(fixturesRoot, contract)),
          ...acceptanceProblems(contractBytes, acceptance),
          ...(mode === "check-eosa" ? await eosaCopyProblems(acceptance, network) : []),
        ]
  for (const problem of problems) write(`exchange contract: ${problem}`)
  if (problems.length > 0) {
    write("See docs/EXCHANGE_CONTRACT.md for the change procedure.")
    return 1
  }
  write(
    `Exchange contract ${contract.contract_version}: ${Object.keys(contract.files).length} files match, eosa ${acceptance.commit} accepted it.`,
  )
  return 0
}

if (isDirectRun(import.meta)) {
  const [mode, ...args] = process.argv.slice(2)
  process.exitCode = await runExchangeContract(mode, {
    fixturesRoot: fileURLToPath(new URL("../fixtures", import.meta.url)),
    args,
  })
}
