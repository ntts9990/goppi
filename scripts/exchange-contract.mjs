import { createHash } from "node:crypto"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const CONTRACT_DIRECTORY = "exchange-contract"
const CONTRACT_PATH = `${CONTRACT_DIRECTORY}/contract.json`
export const ACCEPTANCE_PATH = `${CONTRACT_DIRECTORY}/eosa-acceptance.json`
const EOSA_REPOSITORY = "https://github.com/ntts9990/eosa"
const EOSA_CONTRACT_PATH =
  "fixtures/conformance/goppi-exchange-contract/exchange-contract/contract.json"
const COMMIT = /^[0-9a-f]{40}$/
const MAX_CONTRACT_BYTES = 1_048_576
const REQUEST_TIMEOUT_MS = 20_000
const RETRY_WAITS_MS = [5_000, 15_000, 30_000]
/** The CI step stops after 2 minutes. This limit keeps the reason in the log. */
const TOTAL_LIMIT_MS = 90_000
const TEMPORARY_STATUSES = new Set([408, 429])
const usage = "Usage: node scripts/exchange-contract.mjs <write|check|check-eosa>"

/** @param {Uint8Array} bytes */
function sha256(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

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
  if (!COMMIT.test(acceptance.commit))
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

/**
 * The eosa commit that accepted the contract under `fixturesRoot`, or why there is none. The
 * release gate and the release workflow look for this commit in eosa. No network.
 */
export async function acceptedEosaCommit(fixturesRoot) {
  const files = {}
  for (const path of [CONTRACT_PATH, ACCEPTANCE_PATH]) {
    const bytes = await readFile(join(fixturesRoot, path)).catch(() => undefined)
    if (bytes === undefined) return { problem: `cannot read fixtures/${path}` }
    try {
      files[path] = { bytes, value: Object(JSON.parse(bytes.toString("utf8"))) }
    } catch (error) {
      return { problem: `fixtures/${path} is not JSON: ${errorText(error)}` }
    }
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
  if (acceptance.repository !== EOSA_REPOSITORY || !COMMIT.test(acceptance.commit))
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

export async function runExchangeContract(mode, { fixturesRoot, network, write = console.log }) {
  if (!["write", "check", "check-eosa"].includes(mode)) throw new Error(usage)
  if (mode === "write") await writeContract(fixturesRoot)
  const contractBytes = await readFile(join(fixturesRoot, CONTRACT_PATH))
  if (mode === "write") {
    write(`Contract digest: ${sha256(contractBytes)}`)
    return 0
  }
  const acceptance = JSON.parse(await readFile(join(fixturesRoot, ACCEPTANCE_PATH), "utf8"))
  const contract = JSON.parse(contractBytes.toString("utf8"))
  const problems = [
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runExchangeContract(process.argv[2], {
    fixturesRoot: fileURLToPath(new URL("../fixtures", import.meta.url)),
  })
}
