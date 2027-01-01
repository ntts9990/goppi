#!/usr/bin/env node
// The decisions of the public release workflow (.github/workflows/release.yml). They live here,
// tested, so that every workflow step is one plain command (docs/LOCAL_CI.md, "Commands in CI
// steps"), and every step can run again on the same tag without publishing anything twice.
//
//   node scripts/release-workflow.mjs tag --tag <vX.Y.Z> --notes <file>
//   node scripts/release-workflow.mjs eosa-tag --eosa-commit <sha>
//   node scripts/release-workflow.mjs pack --event <push|workflow_dispatch> --destination <dir> [--expected-sha256 <hex>]
//   node scripts/release-workflow.mjs acceptance
//   node scripts/release-workflow.mjs publish --tarball <file> --expected-sha256 <hex> [--tag <vX.Y.Z>] [--dry-run|--submit-only]
//   node scripts/release-workflow.mjs read-back --tarball <file> --expected-sha256 <hex> [--tag <vX.Y.Z>]
//   node scripts/release-workflow.mjs github-release --tarball <file> --expected-sha256 <hex> (--tag <vX.Y.Z> --title <text> --notes <file> [--draft] | --dry-run)
//   node scripts/release-workflow.mjs summary --job <name> --status <job.status> --steps <toJSON(steps)>
//
// Each command prints one JSON line on stdout, writes its outputs to $GITHUB_OUTPUT when that is
// set, and exits non-zero with the reason on stderr when the release must stop. With
// $GITHUB_STEP_SUMMARY set, the run summary starts with what the maintainer who pushed the tag
// hands over (repository, tag, commit, expected SHA-256, run link, how to re-run), then one line
// per result, and a failure names the step and the reason.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { isDirectRun } from "./direct-run.mjs"
import { acceptedEosaCommit, isCommit } from "./exchange-contract.mjs"
import { packRelease, tarEntries } from "./pack-release.mjs"
import { getAcceptanceCiStages } from "./quality.mjs"
import { EOSA_PIN } from "./release-gate.mjs"

export const REGISTRY = "https://registry.npmjs.org"
const QUALITY_SCRIPT = fileURLToPath(new URL("./quality.mjs", import.meta.url))
/**
 * The tag message lines the release reads. `line` is the exact form; `label` finds any line that
 * tries to name the value, so a misspelled or misformatted one stops the release.
 */
const TARBALL_LINE = {
  name: "the tarball SHA-256",
  prefix: "Tarball SHA-256: ",
  digits: 64,
  line: /^Tarball SHA-256: ([0-9a-f]{64})$/,
  label: /^\s*tarball\s*sha-?256\b/i,
}
/**
 * The eosa commit whose release pins name this goppi release. It is in the tag message, not in a
 * file of the tagged commit: the eosa commit records the goppi commit, so the goppi commit cannot
 * also record the eosa commit.
 */
const EOSA_LINE = {
  name: "the eosa commit",
  prefix: "eosa commit: ",
  digits: 40,
  line: /^eosa commit: ([0-9a-f]{40})$/,
  label: /^\s*eosa\s*commit\b/i,
}
const SHA256 = /^[0-9a-f]{64}$/
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/
/** The branch a release tag's commit must be on: what was reviewed and merged. */
export const RELEASE_BRANCH = "main"
// Trusted publishing needs npm 11.5.1 or newer (https://docs.npmjs.com/trusted-publishers/).
const TRUSTED_PUBLISHING_NPM = [11, 5, 1]
/**
 * How long a release waits for npm to serve the new version: reads spaced by 10 seconds within a
 * 20-minute monotonic deadline. npm recorded 0.0.4 about 4 minutes, and 0.0.5 about 5 minutes,
 * after the publish command ended. The wait ends when the version appears. The readback job's
 * timeout-minutes in release.yml must be longer.
 */
export const READ_BACK_ATTEMPTS = 120
export const READ_BACK_DELAY_MS = 10_000
export const READ_BACK_TIMEOUT_MS = READ_BACK_ATTEMPTS * READ_BACK_DELAY_MS
/**
 * The longest time for one read of a version: npm's record and its tarball, about 1 MB. A read that
 * hangs then costs at most one minute of the wait, or the remaining read-back budget when less.
 */
export const REGISTRY_READ_TIMEOUT_MS = 60_000
/**
 * The longest time for one `gh api` read. gh has no limit of its own, so without this one only the
 * verify job's 300-minute time limit would end a read that hangs. Such a read took 0.4 to 1.8
 * seconds on 2026-12-24.
 */
export const GH_API_TIMEOUT_MS = 60_000

/**
 * The goppi and eosa versions whose installed packages must work together before and after each
 * release is published (scripts/check-published-pair.mjs). A version without a list is refused
 * when its tag is read, so a release never goes out with its pairs unchecked.
 */
export const RELEASE_PAIRS = Object.freeze({
  "0.0.6": [
    { goppi: "0.0.6", eosa: "0.0.6", profile: "default" },
    { goppi: "0.0.5", eosa: "0.0.6", profile: "default" },
    { goppi: "0.0.6", eosa: "0.0.5", profile: "default" },
    { goppi: "0.0.4", eosa: "0.0.5", profile: "default" },
    { goppi: "0.0.6", eosa: "0.0.6", profile: "candidate" },
  ],
  "0.0.7": [
    { goppi: "0.0.7", eosa: "0.0.7", profile: "default" },
    { goppi: "0.0.6", eosa: "0.0.7", profile: "default" },
    { goppi: "0.0.7", eosa: "0.0.6", profile: "default" },
    { goppi: "0.0.5", eosa: "0.0.6", profile: "default" },
    { goppi: "0.0.7", eosa: "0.0.7", profile: "candidate" },
  ],
})

export class ReleaseError extends Error {}

/** npm could not be read this time. The same read can succeed later. */
class RegistryReadError extends ReleaseError {}

/**
 * The installed pairs of the release `tag`, such as v0.0.6. They must include the release itself
 * with eosa of the same version, as a default and as the candidate pair.
 */
export function releasePairs(tag, lists = RELEASE_PAIRS) {
  const version = /^v(.+)$/.exec(tag)?.[1]
  if (version === undefined || !Object.hasOwn(lists, version))
    throw new ReleaseError(
      `RELEASE_PAIRS in scripts/release-workflow.mjs lists no installed pairs for ${tag}; a release needs them before its tag`,
    )
  const pairs = lists[version]
  for (const profile of ["default", "candidate"])
    if (
      !pairs.some(
        (pair) => pair.goppi === version && pair.eosa === version && pair.profile === profile,
      )
    )
      throw new ReleaseError(
        `RELEASE_PAIRS in scripts/release-workflow.mjs lists no ${profile} pair of goppi ${version} with eosa ${version}; a release needs it before its tag`,
      )
  return pairs
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

/** The value of the one line of a tag message that `field` describes. */
function messageValue(lines, { name, prefix, digits, line, label }) {
  const named = lines
    .map((text, index) => ({ text, number: index + 1 }))
    .filter(({ text }) => label.test(text))
  if (named.length === 0)
    throw new ReleaseError(
      `the tag message has no \`${prefix}<${digits} lowercase hex digits>\` line`,
    )
  if (named.length > 1)
    throw new ReleaseError(
      `the tag message names ${name} on ${named.length} lines (${named.map(({ number }) => number).join(", ")}); write it once`,
    )
  const match = line.exec(named[0].text)
  if (match === null)
    throw new ReleaseError(
      `line ${named[0].number} of the tag message is not \`${prefix}\` followed by ${digits} lowercase hex digits: ${JSON.stringify(named[0].text)}`,
    )
  return match[1]
}

/**
 * The release title, tarball SHA-256, eosa commit and notes of an annotated tag's message. The
 * format:
 *
 *   goppi 0.0.6                  first line: the GitHub Release title
 *   <free text>                  the release notes; the whole message is the Release body
 *   Tarball SHA-256: <64 hex>    exactly once, on its own line, lowercase hex
 *   eosa commit: <40 hex>        exactly once, on its own line, lowercase hex
 *
 * A trailing PGP or SSH signature is not part of the message. A message without one of those
 * lines, with one more than once, or with a line that names the value in another form is refused.
 */
export function parseTagMessage(message) {
  const signature = message.search(/^-----BEGIN (?:PGP|SSH) SIGNATURE-----$/m)
  const text = (signature === -1 ? message : message.slice(0, signature)).replace(/\n+$/, "")
  const lines = text.split("\n")
  const title = lines[0].trim()
  if (title === "") throw new ReleaseError("the tag message has no title on its first line")
  return {
    title,
    sha256: messageValue(lines, TARBALL_LINE),
    eosaCommit: messageValue(lines, EOSA_LINE),
    notes: `${text}\n`,
  }
}

function run(argv, { cwd, env, input, capture = true, timeoutMs } = {}) {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd,
    env,
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? "ignore" : "pipe", capture ? "pipe" : 2, capture ? "pipe" : 2],
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs, killSignal: "SIGKILL" }),
  })
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    // Why the command did not start or did not end by itself, such as ENOENT or ETIMEDOUT.
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.signal ? { signal: result.signal } : {}),
  }
}

/**
 * `text` without the tokens of the environment, GitHub and npm tokens of the usual forms, the login
 * and the token parameters of a URL, and the values of npm's login settings, such as `_authToken=`.
 * The names of npm's variables stay. So does a token of 40 hex digits: it looks like a commit.
 */
function withoutSecrets(text) {
  const tokens = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
    .map((name) => process.env[name]?.trim())
    .filter(Boolean)
  return tokens
    .reduce((rest, token) => rest.replaceAll(token, "***"), text)
    .replace(/\b(?:gh[a-z]_|github_pat_)[\w.-]+/g, "***")
    .replace(/(_(?:auth(?:_?token)?|password)\s*=\s*["']?)[^\s&#"']+/gi, "$1***")
    .replace(/\bnpm_(?!config_|[a-z_]+\b)\w+/g, "***")
    .replace(/([?&][\w.-]*token=)[^\s&#"']+/gi, "$1***")
    .replace(/(\bauthorization:\s*(?:(?:basic|bearer|token)\s+)?)\S+/gi, "$1***")
    .replace(/(:\/\/)[^\s/@]+@/g, "$1***@")
}

/** What a failed command said, on one line and never empty. */
function failureText({ status, stderr = "", error, signal }) {
  const said = withoutSecrets(stderr)
    .trim()
    .replace(/\s*\n\s*/g, " ")
  const ended =
    error !== undefined
      ? error.message
      : signal !== undefined
        ? `it was ended by ${signal}`
        : `it exited ${status} and printed no reason`
  if (said === "") return ended
  return error === undefined && signal === undefined ? said : `${ended}: ${said}`
}

function git(cwd, args) {
  const result = run(["git", ...args], { cwd })
  if (result.status !== 0)
    throw new ReleaseError(`git ${args.join(" ")} failed: ${failureText(result)}`)
  return result.stdout
}

export function ghCommand(args, { timeoutMs } = {}) {
  return run(["gh", ...args], { timeoutMs })
}

/** The network failures gh prints without an HTTP status: its own text, and those of Go. */
const NO_CONNECTION =
  /error connecting to|\bdial (?:tcp|udp)\b|no such host|connection (?:refused|reset)|(?:connection|operation) timed out|network is unreachable|TLS handshake|\btls: |\bx509: |i\/o timeout|deadline exceeded|Client\.Timeout exceeded|\bEOF\b|connection lost|GOAWAY|broken pipe/i

/**
 * Why a `gh api` read failed, from what gh reported. Only an HTTP 404 means that `missing` may not
 * exist. A failure of no known kind is called unknown.
 */
function ghFailureReason(result, missing) {
  const { status, stderr, error } = result
  if (error?.code === "ENOENT") return "the GitHub CLI (gh) is not installed or not on PATH"
  if (error?.code === "ETIMEDOUT")
    return `gh did not answer within ${GH_API_TIMEOUT_MS / 1000} seconds and was stopped`
  const http = Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1])
  // gh exits 4 when it has no login at all.
  if (http === 401 || status === 4)
    return "GitHub did not accept the login: gh has no token, or the token is wrong or expired"
  if (http === 429 || (http === 403 && /rate limit/i.test(stderr)))
    return "GitHub refused the read because of its rate limit; wait before the next try"
  if (http === 403) return "GitHub refused the permission: the token may not read this repository"
  if (http === 404) return `${missing} may not exist`
  if (http >= 500) return "GitHub had an error on its side; try again later"
  if (Number.isNaN(http) && NO_CONNECTION.test(stderr))
    return "GitHub could not be reached; check the network connection"
  return "the reason is unknown"
}

/** What each commit in the eosa tag did, for the messages of `checkEosaTag`. */
const ACCEPTED_ROLE = "which accepted the exchange contract"
const TESTED_ROLE = "which the release gate tested"

/**
 * GitHub's comparison `<base>...<head>`: its status, such as "ahead", "identical" or "behind".
 * `missing` names what may not exist when GitHub answers 404.
 */
function compareOnGitHub(repository, base, head, gh, missing, query = ".status") {
  const path = `repos/${repository}/compare/${base}...${head}`
  const result = gh(["api", path, "--jq", query], { timeoutMs: GH_API_TIMEOUT_MS })
  if (result.status !== 0)
    throw new ReleaseError(
      `${ghFailureReason(result, missing)}: gh api ${path} failed: ${failureText(result)}`,
    )
  return result.stdout.trim()
}

/** The reason for an answer that is not one of a comparison: it says nothing about the commit. */
const unknownAnswer = (answer) =>
  `GitHub gave an answer of no known form: ${JSON.stringify(withoutSecrets(answer))}`

/**
 * How GitHub compares `commit` with the release branch: "identical" or "behind" when the branch
 * contains it. The checkout is shallow, so GitHub answers rather than local history.
 */
export function compareWithReleaseBranch(
  commit,
  { repository = process.env.GITHUB_REPOSITORY, gh = ghCommand } = {},
) {
  if (!repository)
    throw new ReleaseError(`GITHUB_REPOSITORY is not set, so ${RELEASE_BRANCH} cannot be read`)
  try {
    const status = compareOnGitHub(
      repository,
      RELEASE_BRANCH,
      commit,
      gh,
      "the branch or the commit",
    )
    if (!/^(?:identical|behind|ahead|diverged)$/.test(status))
      throw new ReleaseError(unknownAnswer(status))
    return status
  } catch (error) {
    throw new ReleaseError(
      `cannot confirm that ${RELEASE_BRANCH} of ${repository} contains ${commit}; ${error.message}`,
    )
  }
}

/**
 * The released eosa must contain two commits: the one that accepted this tree's exchange contract,
 * and `testedCommit`, the one the release gate tested. The gate runs before the eosa release, so
 * only this check reads the eosa tag. The version is the gate's EOSA_PIN.version, which the gate's
 * `docs` check compares with both READMEs. A malformed commit, a missing tag, a tag without a
 * commit and a failed read all stop the release. The tag may be ahead of either commit; the result
 * says by how many commits.
 */
export async function checkEosaTag(testedCommit, { cwd = process.cwd(), gh = ghCommand } = {}) {
  if (!isCommit(testedCommit))
    throw new ReleaseError(
      `the eosa commit that the release gate tested is not 40 lowercase hex digits: ${JSON.stringify(testedCommit)}`,
    )
  const { commit, problem } = await acceptedEosaCommit(join(cwd, "fixtures"))
  if (problem !== undefined) throw new ReleaseError(problem)
  const tag = `v${EOSA_PIN.version}`
  const repository = new URL(EOSA_PIN.repository).pathname.slice(1)
  /** How many commits the tag is ahead of `base`, which it must contain. */
  const aheadOf = (base, role) => {
    let answer
    try {
      answer = compareOnGitHub(
        repository,
        base,
        `refs/tags/${tag}`,
        gh,
        "the tag or the commit",
        '"\\(.status) \\(.ahead_by)"',
      )
    } catch (error) {
      throw new ReleaseError(
        `cannot confirm that eosa tag ${tag} contains ${base}, ${role}; ${error.message}`,
      )
    }
    const [, status, count] = /^(identical|ahead|behind|diverged) (\d+)$/.exec(answer) ?? []
    const ahead = Number(count)
    const expectsZero = status === "identical" || status === "behind"
    if (!Number.isSafeInteger(ahead) || (expectsZero ? ahead !== 0 : ahead <= 0))
      throw new ReleaseError(
        `cannot confirm that eosa tag ${tag} contains ${base}, ${role}; ${unknownAnswer(answer)}`,
      )
    if (status === "behind" || status === "diverged")
      throw new ReleaseError(
        `eosa tag ${tag} does not contain ${base}, ${role} (GitHub compares it as ${JSON.stringify(answer)})`,
      )
    return ahead
  }
  return {
    eosa_tag: tag,
    accepted_commit: commit,
    accepted_ahead_by: aheadOf(commit, ACCEPTED_ROLE),
    tested_commit: testedCommit,
    tested_ahead_by: aheadOf(testedCommit, TESTED_ROLE),
  }
}

/**
 * The annotated tag `tag` in the checkout `cwd`: it must name a release version that equals
 * package.json's and point at the checked-out commit, which the release branch must contain.
 * Returns the parsed message.
 */
export async function readReleaseTag(
  tag,
  cwd = process.cwd(),
  { compare = compareWithReleaseBranch } = {},
) {
  if (!TAG.test(tag)) throw new ReleaseError(`${tag} is not a release tag such as v1.2.3`)
  const version = JSON.parse(await readFile(join(cwd, "package.json"), "utf8")).version
  if (tag !== `v${version}`)
    throw new ReleaseError(`tag ${tag} does not match package.json version ${version}`)
  const ref = `refs/tags/${tag}`
  const type = git(cwd, ["cat-file", "-t", ref]).trim()
  if (type !== "tag")
    throw new ReleaseError(
      `${tag} is a lightweight tag; a release tag must be annotated and carry the tarball SHA-256`,
    )
  const raw = git(cwd, ["cat-file", "tag", ref])
  const split = raw.indexOf("\n\n")
  const header = split === -1 ? raw : raw.slice(0, split)
  const fields = new Map(
    header
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)]),
  )
  if (fields.get("tag") !== tag || fields.get("type") !== "commit")
    throw new ReleaseError(`${tag} is not an annotated tag of a commit named ${tag}`)
  const head = git(cwd, ["rev-parse", "HEAD"]).trim()
  if (fields.get("object") !== head)
    throw new ReleaseError(`${tag} names ${fields.get("object")}, but the checkout is ${head}`)
  const message = parseTagMessage(split === -1 ? "" : raw.slice(split + 2))
  const status = compare(head)
  if (status !== "identical" && status !== "behind")
    throw new ReleaseError(
      `${tag} names ${head}, which ${RELEASE_BRANCH} does not contain (GitHub compares it as ${JSON.stringify(status)}); tag a commit merged into ${RELEASE_BRANCH}`,
    )
  return { tag, commit: head, ...message }
}

/** The SHA-256 the pack must equal: required for a tag push, optional for a dry run. */
export function expectedPackSha256(event, value = "") {
  if (event !== "push" && event !== "workflow_dispatch")
    throw new ReleaseError(`the release workflow does not run on ${JSON.stringify(event)}`)
  if (value === "" && event === "workflow_dispatch") return undefined
  if (!SHA256.test(value))
    throw new ReleaseError(
      event === "push"
        ? "a tag push needs the tag message's tarball SHA-256, and none was given"
        : `the sha256 input ${JSON.stringify(value)} is not 64 lowercase hex digits`,
    )
  return value
}

/** Pack once from the clean checkout and compare with the expected SHA-256 when there is one. */
export async function pack({
  event,
  destination,
  expectedSha256,
  cwd = process.cwd(),
  packer = packRelease,
}) {
  const expected = expectedPackSha256(event, expectedSha256)
  const status = git(cwd, ["status", "--porcelain", "--untracked-files=all"])
  if (status !== "") throw new ReleaseError(`the checkout is not clean before packing:\n${status}`)
  await mkdir(destination, { recursive: true })
  const packed = await packer({ cwd, destination })
  if (expected !== undefined && packed.sha256 !== expected)
    throw new ReleaseError(
      `packed ${packed.name} with SHA-256 ${packed.sha256}, but the tag names ${expected}`,
    )
  return { ...packed, package: packed.name }
}

/** Run the acceptance stages after the full gate one at a time, each under its own limit. */
export function acceptance({ stages = getAcceptanceCiStages(), runStage }) {
  const labels = stages.map(({ label }) => label)
  if (labels.length === 0 || !labels.every((label) => /^\S+$/.test(label)))
    throw new ReleaseError("scripts/quality.mjs lists no acceptance stages after the full gate")
  for (const label of labels) {
    const status = runStage(label)
    if (status !== 0) throw new ReleaseError(`acceptance stage ${label} exited ${status}`)
  }
  return { stages: labels }
}

/** Whether `version` of npm supports trusted publishing. */
export function supportsTrustedPublishing(version) {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number)
  if (parts === undefined) return false
  for (let index = 0; index < 3; index += 1)
    if (parts[index] !== TRUSTED_PUBLISHING_NPM[index])
      return parts[index] > TRUSTED_PUBLISHING_NPM[index]
  return true
}

/** The npm channel: a version with a hyphen is a prerelease and goes to `next`. */
export const channelOf = (version) => (version.includes("-") ? "next" : "latest")

/**
 * What to do with npm, given the SHA-256 of the registry's tarball for this version (undefined
 * when the registry has no such version): publish, skip a publication that already happened with
 * the same bytes, or stop because npm holds different bytes that can never be replaced.
 */
export function publicationAction(expectedSha256, registrySha256) {
  if (registrySha256 === undefined) return "publish"
  if (registrySha256 === expectedSha256) return "skip"
  throw new ReleaseError(
    `npm already has this version with SHA-256 ${registrySha256}, not ${expectedSha256}; npm never replaces a version, so release a new one`,
  )
}

/** The statuses that say "not now": the server, or a limit on the number of requests, is the cause. */
const isTemporaryStatus = (status) => status >= 500 || status === 408 || status === 429

/** An error and its causes: `fetch` names a DNS failure or a lost connection only in the cause. */
function errorText(error) {
  const messages = []
  for (let item = error; item instanceof Error && messages.length < 4; item = item.cause)
    messages.push(item.message || item.code || item.name)
  return messages.join(": ") || String(error)
}

/**
 * GET `url` and read its body with `body`; undefined for a 404 when `optional`. A lost connection,
 * a timeout, a temporary status and a body that `body` cannot read are RegistryReadErrors.
 */
async function getFromRegistry(
  url,
  { fetch, headers, signal, optional = false, deadline, now = monotonicNow },
  body,
) {
  const unreadable = (error) =>
    new RegistryReadError(withoutSecrets(`GET ${url} failed: ${errorText(error)}`))
  if (signal?.aborted || (deadline !== undefined && !(now() < deadline)))
    throw unreadable(
      signal?.aborted
        ? signal.reason
        : new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    )
  let response
  try {
    response = await fetch(url, { headers, signal })
  } catch (error) {
    throw unreadable(error)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (optional && response.status === 404) return undefined
    const Failure = isTemporaryStatus(response.status) ? RegistryReadError : ReleaseError
    throw new Failure(withoutSecrets(`GET ${url} answered ${response.status}`))
  }
  try {
    return await body(response)
  } catch (error) {
    throw unreadable(error)
  }
}

const MAX_TIMER_MS = 2_147_483_647

/**
 * The tarball npm serves for `name@version` with the `integrity` npm recorded for it, or undefined
 * when npm has no such version. A version npm recorded and then removed can never be published
 * again, so it stops.
 */
export async function registryTarball(
  name,
  version,
  {
    fetch = globalThis.fetch,
    registry = REGISTRY,
    timeoutMs = REGISTRY_READ_TIMEOUT_MS,
    deadline,
    now = monotonicNow,
  } = {},
) {
  const url = `${registry}/${name.replace("/", "%2f")}`
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS)
    throw new ReleaseError(
      `the registry read time limit must be between 0 and ${MAX_TIMER_MS} ms: ${timeoutMs}`,
    )
  if (deadline !== undefined && !Number.isFinite(deadline))
    throw new ReleaseError(`the registry read deadline must be a finite number: ${deadline}`)
  const startedAt = now()
  const limitMs = Math.floor(timeoutMs)
  const effectiveLimitMs = Math.floor(
    deadline === undefined ? limitMs : Math.min(limitMs, deadline - startedAt),
  )
  if (!Number.isFinite(startedAt) || !(effectiveLimitMs >= 1))
    throw new RegistryReadError(
      withoutSecrets(`GET ${url} failed: The operation was aborted due to timeout`),
    )
  const readDeadline =
    deadline === undefined
      ? startedAt + effectiveLimitMs
      : Math.min(deadline, startedAt + effectiveLimitMs)
  const signal = AbortSignal.timeout(effectiveLimitMs)
  const found = await getFromRegistry(
    url,
    {
      fetch,
      signal,
      deadline: readDeadline,
      now,
      headers: { accept: "application/json", "cache-control": "no-cache" },
      optional: true,
    },
    async (response) => {
      const document = await response.json()
      if (document === null || typeof document !== "object" || Array.isArray(document))
        throw new Error("the answer is not a JSON object")
      const entry = document.versions?.[version]
      if (entry !== undefined && !URL.canParse(entry?.dist?.tarball))
        throw new Error(`the answer has no tarball address for ${version}`)
      return {
        dist: entry?.dist,
        removed: entry === undefined && document.time?.[version] !== undefined,
      }
    },
  )
  if (found?.removed)
    throw new ReleaseError(
      `npm recorded ${name}@${version} and it was removed; npm never accepts that version again`,
    )
  if (found?.dist === undefined) return undefined
  const { tarball, integrity } = found.dist
  const bytes = await getFromRegistry(
    tarball,
    { fetch, signal, deadline: readDeadline, now, headers: { "cache-control": "no-cache" } },
    async (response) => Buffer.from(await response.arrayBuffer()),
  )
  return { bytes, integrity }
}

/** The SHA-256 of the tarball npm serves for `name@version`, or undefined when npm has none. */
export async function registrySha256(name, version, options) {
  const published = await registryTarball(name, version, options)
  return published === undefined ? undefined : sha256(published.bytes)
}

/** The name and version in a tarball's own package.json. */
export function tarballPackage(bytes) {
  const entry = tarEntries(bytes).find(({ path }) => path === "package/package.json")
  if (entry === undefined) throw new ReleaseError("the tarball has no package/package.json")
  const { name, version } = JSON.parse(entry.data.toString("utf8"))
  return { name, version }
}

async function verifiedTarball(tarball, expectedSha256) {
  if (!SHA256.test(expectedSha256 ?? ""))
    throw new ReleaseError(
      `the expected SHA-256 ${JSON.stringify(expectedSha256)} is not 64 lowercase hex digits`,
    )
  const bytes = await readFile(tarball)
  const actual = sha256(bytes)
  if (actual !== expectedSha256)
    throw new ReleaseError(`${tarball} has SHA-256 ${actual}, not the verified ${expectedSha256}`)
  return bytes
}

/** The npm beside this Node.js, as pack-release.mjs uses, not another one earlier on PATH. */
const npmEnvironment = () => ({
  ...process.env,
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
})

/** Monotonic milliseconds: wall-clock jumps cannot extend or shorten a deadline. */
const monotonicNow = () => performance.now()

/**
 * Publish the verified tarball unless npm already has those exact bytes, then read the registry's
 * tarball back until it appears and require the same SHA-256. With `dryRun`, read npm only and run
 * `npm publish --dry-run` when a real run would publish. With `submitOnly`, leave read-back to a
 * separate job, so a retry of that job never repeats an accepted npm publish.
 */
export async function publish({
  tarball,
  expectedSha256,
  tag,
  dryRun = false,
  submitOnly = false,
  npm = (args) => run(["npm", ...args], { env: npmEnvironment(), capture: false }),
  npmVersion = () => run(["npm", "--version"], { env: npmEnvironment() }).stdout.trim(),
  readRegistry = registrySha256,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  readBackAttempts = READ_BACK_ATTEMPTS,
  readBackDelayMs = READ_BACK_DELAY_MS,
  readBackTimeoutMs = READ_BACK_TIMEOUT_MS,
  now = monotonicNow,
}) {
  const bytes = await verifiedTarball(tarball, expectedSha256)
  const { name, version } = tarballPackage(bytes)
  const releaseTag = tag ?? `v${version}`
  if (releaseTag !== `v${version}`)
    throw new ReleaseError(`tarball version ${version} does not match tag ${releaseTag}`)
  const npmAt = npmVersion()
  if (!supportsTrustedPublishing(npmAt))
    throw new ReleaseError(`npm ${npmAt} is older than ${TRUSTED_PUBLISHING_NPM.join(".")}`)
  const channel = channelOf(version)
  const action = publicationAction(expectedSha256, await readRegistry(name, version))
  if (action === "publish") {
    const args = ["publish", resolve(tarball), "--access", "public", "--tag", channel]
    const { status } = npm(dryRun ? [...args, "--dry-run"] : args)
    if (status !== 0)
      throw new ReleaseError(`npm ${args.join(" ")}${dryRun ? " --dry-run" : ""} exited ${status}`)
  }
  const result = { name, version, channel, sha256: expectedSha256, npm: action, dry_run: dryRun }
  if (dryRun || submitOnly) return result
  return {
    ...result,
    registry_sha256: await readBackRegistry({
      name,
      version,
      expectedSha256,
      readRegistry,
      sleep,
      readBackAttempts,
      readBackDelayMs,
      readBackTimeoutMs,
      now,
    }),
  }
}

/** Read only: a failed read-back job can repeat without calling npm publish again. */
export async function readBack({
  tarball,
  expectedSha256,
  tag,
  readRegistry = registrySha256,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  readBackAttempts = READ_BACK_ATTEMPTS,
  readBackDelayMs = READ_BACK_DELAY_MS,
  readBackTimeoutMs = READ_BACK_TIMEOUT_MS,
  now = monotonicNow,
}) {
  const bytes = await verifiedTarball(tarball, expectedSha256)
  const { name, version } = tarballPackage(bytes)
  const releaseTag = tag ?? `v${version}`
  if (releaseTag !== `v${version}`)
    throw new ReleaseError(`tarball version ${version} does not match tag ${releaseTag}`)
  const registrySha = await readBackRegistry({
    name,
    version,
    expectedSha256,
    readRegistry,
    sleep,
    readBackAttempts,
    readBackDelayMs,
    readBackTimeoutMs,
    now,
  })
  return { name, version, sha256: expectedSha256, registry_sha256: registrySha }
}

/**
 * The SHA-256 of the tarball npm serves, which must be the expected one. The registry can answer
 * before the new version reaches every reader, so a missing version is read again, and so is a read
 * that failed for now. Other bytes and any other refusal stop at once. The whole wait runs under
 * one monotonic deadline: every read and any sleep stay within the remaining budget, and a response
 * received at or after expiry fails even if its bytes match.
 */
async function readBackRegistry({
  name,
  version,
  expectedSha256,
  readRegistry,
  sleep,
  readBackAttempts,
  readBackDelayMs,
  readBackTimeoutMs,
  now,
}) {
  if (!Number.isFinite(readBackTimeoutMs) || readBackTimeoutMs < 1)
    throw new ReleaseError(
      `the npm read-back time limit must be at least 1 millisecond: ${readBackTimeoutMs}`,
    )
  if (!Number.isInteger(readBackAttempts) || readBackAttempts < 1)
    throw new ReleaseError(
      `the npm read-back attempt limit must be a positive integer: ${readBackAttempts}`,
    )
  if (!Number.isFinite(readBackDelayMs) || readBackDelayMs < 0)
    throw new ReleaseError(
      `the npm read-back delay must be a non-negative number of milliseconds: ${readBackDelayMs}`,
    )
  const deadline = now() + readBackTimeoutMs
  const failures = []
  let reads = 0
  for (let attempt = 1; attempt <= readBackAttempts; attempt += 1) {
    const remaining = deadline - now()
    const timeoutMs = Math.floor(Math.min(REGISTRY_READ_TIMEOUT_MS, remaining))
    if (!(timeoutMs >= 1)) break
    reads = attempt
    let published
    try {
      published = await readRegistry(name, version, { timeoutMs, deadline, now })
    } catch (error) {
      if (!(error instanceof RegistryReadError)) throw error
      failures.push(error.message)
    }
    if (published !== undefined) {
      if (published !== expectedSha256)
        throw new ReleaseError(
          `npm serves ${name}@${version} with SHA-256 ${published}, not the verified ${expectedSha256}`,
        )
      if (!(now() < deadline))
        throw new ReleaseError(
          `npm did not serve ${name}@${version} within the deadline after ${reads} reads (response arrived at or after expiry)${failures.length === 0 ? "" : `; ${failures.length} earlier reads failed, the last one with: ${failures.at(-1)}`}`,
        )
      return published
    }
    const left = deadline - now()
    if (attempt >= readBackAttempts || !(left - readBackDelayMs >= 1)) break
    if (readBackDelayMs > 0) await sleep(Math.min(readBackDelayMs, left))
  }
  throw new ReleaseError(
    `npm did not serve ${name}@${version} after ${reads} reads${failures.length === 0 ? "" : `; ${failures.length} of them failed, the last one with: ${failures.at(-1)}`}`,
  )
}

/**
 * What a GitHub Release needs, given the existing release (undefined when there is none): create
 * it with the tarball, upload a missing tarball, check the attached tarball's SHA-256, and publish
 * a draft. Only a draft's tarball in a state GitHub documents as an unfinished upload ("open" or
 * "starter") is deleted and uploaded again. A completed upload ("uploaded") is checked by its
 * bytes, with or without a digest, and never deleted; nothing attached to a published release is
 * ever deleted. A missing or unknown state stops, deleting nothing. With `draft`, the release is
 * prepared and left a draft.
 */
export function releaseActions(release, asset, { draft = false } = {}) {
  if (release === undefined) return ["create", "verify"]
  const attached = release.assets.find(({ name }) => name === asset)
  const actions = []
  const byHand =
    "nothing was deleted: a maintainer checks the asset on the Release page, deletes it by hand when it is broken and re-runs the failed jobs"
  if (attached === undefined) actions.push("upload")
  else if (UNFINISHED_STATES.has(attached.state)) {
    if (release.isDraft !== true)
      throw new ReleaseError(
        `the published GitHub Release has ${asset} in state ${JSON.stringify(attached.state)}, an upload that never completed; ${byHand}`,
      )
    actions.push("replace")
  } else if (attached.state !== "uploaded")
    throw new ReleaseError(
      `GitHub reports the unknown asset state ${JSON.stringify(attached.state ?? null)} for ${asset}; ${byHand}`,
    )
  actions.push("verify")
  if (release.isDraft && !draft) actions.push("undraft")
  return actions
}

/** The asset states GitHub documents for an upload that has not completed. */
const UNFINISHED_STATES = new Set(["open", "starter"])
/** Downloads of an attached tarball, before a failure stops the run. */
const DOWNLOAD_ATTEMPTS = 3
const DOWNLOAD_DELAY_MS = 10_000

/** An asset's numeric REST id from its API URL, or GitHub's node id. */
const assetId = (asset) => /\/releases\/assets\/(\d+)$/.exec(asset?.apiUrl ?? "")?.[1] ?? asset?.id

const STABLE = /^v(\d+)\.(\d+)\.(\d+)$/

/** Whether stable `tag` is older than stable `than`; false when either is not vX.Y.Z. */
export function olderRelease(tag, than) {
  const [a, b] = [STABLE.exec(tag), STABLE.exec(than ?? "")]
  if (a === null || b === null) return false
  for (let index = 1; index <= 3; index += 1)
    if (Number(a[index]) !== Number(b[index])) return Number(a[index]) < Number(b[index])
  return false
}

/**
 * The existing release for `tag`, or undefined when GitHub has none. Without `tag`, the release
 * GitHub marks latest. A token that cannot write the repository does not see draft releases.
 */
export function viewRelease(tag, gh = ghCommand) {
  const fields = tag === undefined ? "tagName" : "tagName,isDraft,isPrerelease,assets"
  const result = gh(["release", "view", ...(tag === undefined ? [] : [tag]), "--json", fields])
  if (result.status === 0) return JSON.parse(result.stdout)
  if (/release not found/i.test(result.stderr)) return undefined
  throw new ReleaseError(`gh release view ${tag ?? "(latest)"} failed: ${failureText(result)}`)
}

/**
 * Make the GitHub Release for `tag` public with the verified tarball attached, or with `draft`
 * prepare it as a draft, or with `dryRun` only report what a real run would do. Safe to run again:
 * an existing release is checked, not replaced, and a tarball attached with other bytes stops the
 * run. A stable release is marked latest unless a higher version already is.
 */
export async function githubRelease({
  tarball,
  expectedSha256,
  tag,
  title,
  notes,
  draft = false,
  dryRun = false,
  gh = ghCommand,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  downloadAttempts = DOWNLOAD_ATTEMPTS,
  downloadDelayMs = DOWNLOAD_DELAY_MS,
}) {
  const bytes = await verifiedTarball(tarball, expectedSha256)
  const { version } = tarballPackage(bytes)
  const releaseTag = tag ?? `v${version}`
  if (releaseTag !== `v${version}`)
    throw new ReleaseError(`tarball version ${version} does not match tag ${releaseTag}`)
  if (!dryRun && (!title || !notes))
    throw new ReleaseError("a release needs the title and notes from the tag message")
  const asset = tarball.split(/[\\/]/).at(-1)
  const call = (args) => {
    const result = gh(args)
    if (result.status !== 0)
      throw new ReleaseError(`gh ${args.slice(0, 2).join(" ")} failed: ${failureText(result)}`)
    return result
  }
  const existing = viewRelease(releaseTag, gh)
  const actions = releaseActions(existing, asset, { draft })
  // The digest GitHub lists for a completed upload, when it lists one; a replaced asset has none yet.
  const digest = actions.includes("replace")
    ? undefined
    : existing?.assets.find(({ name }) => name === asset)?.digest
  // Made public now: latest unless it is a prerelease or a higher version is the latest release.
  const publishing = !draft && (actions.includes("undraft") || actions.includes("create"))
  const prerelease = channelOf(version) === "next"
  const latest = publishing
    ? !prerelease && !olderRelease(releaseTag, viewRelease(undefined, gh)?.tagName)
    : undefined
  const latestFlags = prerelease ? ["--prerelease", "--latest=false"] : [`--latest=${latest}`]
  const done = []
  // The assets this run deleted, so every later stop says what was deleted.
  const deleted = []
  const keep = () =>
    `${
      deleted.length === 0
        ? "nothing was deleted"
        : `this run deleted only unfinished uploads from the draft (${deleted.map(({ name, id }) => `${name}, id ${id}`).join("; ")})`
    }: a maintainer checks where the attached bytes came from, deletes the asset by hand only when it is broken and re-runs the failed jobs`
  try {
    for (const action of actions) {
      if ((await runAction(action)) !== "skipped") done.push(action)
    }
  } catch (error) {
    if (!(error instanceof ReleaseError) || deleted.length === 0 || error.message.includes(keep()))
      throw error
    throw new ReleaseError(`${error.message}; ${keep()}`)
  }
  return {
    tag: releaseTag,
    asset,
    sha256: expectedSha256,
    actions: done,
    deleted,
    public: !draft || (existing !== undefined && !existing.isDraft),
    latest,
    dry_run: dryRun,
  }

  async function runAction(action) {
    if (action === "verify") {
      // A dry run checks an attached tarball; one a real run would create or upload is not there.
      if (dryRun && actions.some((step) => ["create", "upload", "replace"].includes(step)))
        return "skipped"
      // Never deleted from here on: a mismatch or a failed check stops for a maintainer.
      const dir = await mkdtemp(join(tmpdir(), "goppi-release-asset-"))
      try {
        let download
        let bytes
        for (let attempt = 1; bytes === undefined && attempt <= downloadAttempts; attempt += 1) {
          if (attempt > 1) await sleep(downloadDelayMs)
          download = gh([
            "release",
            "download",
            releaseTag,
            "--pattern",
            asset,
            "--dir",
            dir,
            "--clobber",
          ])
          bytes =
            download.status === 0
              ? await readFile(join(dir, asset)).catch(() => undefined)
              : undefined
        }
        if (bytes === undefined)
          throw new ReleaseError(
            `could not download ${asset} from the GitHub Release ${releaseTag} to check it after ${downloadAttempts} attempts (${download.status === 0 ? "no file" : failureText(download)}); ${keep()}`,
          )
        const attached = sha256(bytes)
        if (attached !== expectedSha256)
          throw new ReleaseError(
            `the GitHub Release ${releaseTag} has ${asset} with SHA-256 ${attached}, not the verified ${expectedSha256}; ${keep()}`,
          )
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
      if (digest && digest !== `sha256:${expectedSha256}`)
        throw new ReleaseError(
          `the GitHub Release ${releaseTag} lists ${asset} with digest ${digest}, not sha256:${expectedSha256}; ${keep()}`,
        )
    } else if (!dryRun) {
      if (action === "create")
        call([
          "release",
          "create",
          releaseTag,
          tarball,
          "--verify-tag",
          "--title",
          title,
          "--notes-file",
          notes,
          ...(draft ? ["--draft"] : latestFlags),
        ])
      if (action === "replace") {
        // Read the release again right before deleting: only a release that is still a draft
        // (the boolean true) with the asset still unfinished loses that asset.
        const now = viewRelease(releaseTag, gh)
        const still = now?.assets.find(({ name }) => name === asset)
        if (now?.isDraft !== true || !UNFINISHED_STATES.has(still?.state))
          throw new ReleaseError(
            `the GitHub Release ${releaseTag} is no longer a draft with ${asset} unfinished (draft: ${JSON.stringify(now?.isDraft ?? null)}, state: ${JSON.stringify(still?.state ?? null)}); ${keep()}`,
          )
        call(["release", "delete-asset", releaseTag, asset, "--yes"])
        deleted.push({ name: asset, id: assetId(still) })
      }
      if (action === "upload" || action === "replace")
        call(["release", "upload", releaseTag, tarball])
      if (action === "undraft")
        call(["release", "edit", releaseTag, "--draft=false", ...latestFlags])
    }
  }
}

/** The run this process belongs to, from the variables GitHub Actions sets. */
export function runContext(env = process.env) {
  const server = env.GITHUB_SERVER_URL || "https://github.com"
  const repository = env.GITHUB_REPOSITORY || "<owner>/<repository>"
  const runId = env.GITHUB_RUN_ID || "<run-id>"
  return {
    server,
    repository,
    runId,
    runUrl: `${server}/${repository}/actions/runs/${runId}`,
    ref: env.GITHUB_REF_NAME ?? "",
    commit: env.GITHUB_SHA ?? "",
  }
}

const code = (text) => `\`${text}\``
const rerun = (context) =>
  code(`gh run rerun ${context.runId} --failed --repo ${context.repository}`)

/**
 * The top of the run summary: everything the maintainer who pushed the tag hands to the one who
 * approves the publication, and how to re-run a failed job.
 */
export function summaryHeader({ title, rows, context }) {
  return [
    `## ${title}`,
    "",
    "| | |",
    "| --- | --- |",
    ...rows.map(([key, value]) => `| ${key} | ${value} |`),
    `| Run | ${context.runUrl} |`,
    "",
    `If a job fails, re-run only the failed jobs with ${rerun(context)}; a re-run publish job asks for the \`npm\` approval again.`,
    "",
    "",
  ].join("\n")
}

/** The summary line of a finished job: passed, or the first step that failed. */
export function jobSummaryLine({ job, status, steps, context }) {
  // A blank line first, so Markdown does not continue the result list into this line.
  if (status === "success") return `\n**${job}: passed.**\n`
  const failed = Object.entries(steps ?? {}).find(([, step]) => step?.outcome === "failure")?.[0]
  return `\n**${job} ${status === "cancelled" ? "was cancelled" : "failed"}${failed === undefined ? "" : ` at step ${code(failed)}`}.** Re-run only the failed jobs with ${rerun(context)}.\n`
}

/** One result line of the run summary for each command's outcome. */
export function resultLine(command, result, context = runContext()) {
  if (command === "pack")
    return `- Packed ${code(result.package)} with SHA-256 ${code(result.sha256)}: ${result.expected ? "equals the expected SHA-256" : "no expected SHA-256 was given to compare"}.\n`
  if (command === "eosa-tag")
    return [
      [result.accepted_commit, ACCEPTED_ROLE, result.accepted_ahead_by],
      [result.tested_commit, TESTED_ROLE, result.tested_ahead_by],
    ]
      .map(
        ([commit, role, ahead]) =>
          `- eosa ${code(result.eosa_tag)} contains ${code(commit)}, ${role}. The tag is ${ahead} commits ahead of it.\n`,
      )
      .join("")
  if (command === "publish") {
    const id = code(`${result.name}@${result.version}`)
    if (result.dry_run)
      return result.npm === "publish"
        ? `- npm (plan): the publish job would publish ${id} to ${code(result.channel)}; \`npm publish --dry-run\` passed.\n`
        : `- npm (plan): the publish job would skip the publication; npm already has ${id} with these bytes.\n`
    const publication =
      result.npm === "publish"
        ? `- npm: published ${id} to ${code(result.channel)}.`
        : `- npm: skipped the publication; npm already had ${id} with these bytes.`
    if (result.registry_sha256 === undefined)
      return `${publication}\n- npm read-back: pending in the next job.\n`
    return `${publication}\n- npm read-back: the registry tarball's SHA-256 ${code(result.registry_sha256)} equals the expected SHA-256.\n`
  }
  if (command === "read-back")
    return `- npm read-back: ${code(`${result.name}@${result.version}`)} tarball SHA-256 ${code(result.registry_sha256)} equals the approved SHA-256.\n`
  if (command === "github-release") {
    const url = `${context.server}/${context.repository}/releases/tag/${result.tag}`
    const latest = { true: ", marked latest", false: ", not marked latest" }[result.latest] ?? ""
    if (result.dry_run) {
      if (result.actions.length === 1 && result.actions[0] === "verify")
        return `- GitHub Release (plan): ${url} already has ${code(result.asset)} with these bytes; the publish job would change nothing.\n`
      // A token that cannot write the repository does not see draft releases.
      const drafts = result.actions.includes("create")
        ? " This job's read-only token cannot see a draft Release; the publish job prepares the Release as a draft and checks its tarball before npm."
        : ""
      return `- GitHub Release (plan): the publish job would ${result.actions.join(", ")} ${url}${latest}.${drafts}\n`
    }
    const changed = result.actions.filter((action) => action !== "verify")
    const removed = (result.deleted ?? []).map(({ name, id }) => `${code(name)} (id ${id})`)
    const checked = `${removed.length === 0 ? "" : `deleted the unfinished upload ${removed.join(", ")}, `}${changed.length === 0 ? "checked" : `${changed.join(", ")}, then checked`} ${code(result.asset)} (SHA-256 equals the expected one)`
    if (result.public)
      return `- GitHub Release: ${changed.length === 0 ? "already published; " : ""}${checked}${latest}: ${url}\n`
    return `- GitHub Release draft: ${checked}; it stays a draft until npm serves the same bytes: ${url}\n`
  }
  return ""
}

export function parseArguments(args) {
  const [command, ...rest] = args
  const flags = { "dry-run": false, draft: false }
  const values = new Set([
    "tag",
    "notes",
    "event",
    "destination",
    "expected-sha256",
    "tarball",
    "title",
    "job",
    "status",
    "steps",
    "eosa-commit",
  ])
  for (let index = 0; index < rest.length; index += 1) {
    const key = /^--([\w-]+)$/.exec(rest[index])?.[1]
    if (key === "dry-run" || key === "draft" || key === "submit-only") flags[key] = true
    else if (values.has(key) && index + 1 < rest.length) flags[key] = rest[++index]
    else throw new ReleaseError(`unknown or incomplete argument ${JSON.stringify(rest[index])}`)
  }
  const required = {
    tag: ["tag", "notes"],
    "eosa-tag": ["eosa-commit"],
    pack: ["event", "destination"],
    acceptance: [],
    summary: ["job", "status", "steps"],
    publish: ["tarball", "expected-sha256"],
    "read-back": ["tarball", "expected-sha256"],
    "github-release": flags["dry-run"]
      ? ["tarball", "expected-sha256"]
      : ["tarball", "expected-sha256", "tag", "title", "notes"],
  }[command]
  if (required === undefined) throw new ReleaseError(`unknown command ${JSON.stringify(command)}`)
  if (flags.draft && (command !== "github-release" || flags["dry-run"]))
    throw new ReleaseError(
      "--draft prepares a real GitHub Release and goes only with github-release",
    )
  if (flags["submit-only"] && (command !== "publish" || flags["dry-run"]))
    throw new ReleaseError("--submit-only goes only with a real publish")
  if (command === "read-back" && flags["dry-run"])
    throw new ReleaseError("read-back does not accept --dry-run")
  for (const key of required)
    if (flags[key] === undefined) throw new ReleaseError(`${command} needs --${key}`)
  return { command, ...flags }
}

async function writeOutputs(outputs) {
  const file = process.env.GITHUB_OUTPUT
  if (!file) return
  const lines = Object.entries(outputs).map(([key, value]) => {
    if (/[\r\n]/.test(String(value))) throw new ReleaseError(`output ${key} spans several lines`)
    return `${key}=${value}\n`
  })
  await appendFile(file, lines.join(""))
}

export async function appendSummary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, text)
}

export async function main(args) {
  const options = parseArguments(args)
  const context = runContext()
  if (options.command === "summary") {
    await appendSummary(
      jobSummaryLine({
        job: options.job,
        status: options.status,
        steps: JSON.parse(options.steps),
        context,
      }),
    )
    return { job: options.job, status: options.status }
  }
  if (options.command === "tag") {
    // The header comes first even when the tag is refused, so the summary shows what was pushed.
    const commit = git(process.cwd(), ["rev-parse", "HEAD"]).trim()
    const header = (expected, eosaCommit = expected) =>
      appendSummary(
        summaryHeader({
          title: `Release ${options.tag}`,
          rows: [
            ["Repository", context.repository],
            ["Tag", code(options.tag)],
            ["Commit", code(commit)],
            ["Expected tarball SHA-256 (tag message)", expected],
            ["eosa commit (tag message)", eosaCommit],
          ],
          context,
        }),
      )
    let tag
    try {
      tag = await readReleaseTag(options.tag)
      releasePairs(options.tag)
    } catch (error) {
      await header("not read: the tag was refused")
      throw error
    }
    await header(code(tag.sha256), code(tag.eosaCommit))
    await writeFile(options.notes, tag.notes)
    await writeOutputs({ sha256: tag.sha256, eosa_commit: tag.eosaCommit, title: tag.title })
    return {
      tag: tag.tag,
      commit: tag.commit,
      title: tag.title,
      sha256: tag.sha256,
      eosa_commit: tag.eosaCommit,
    }
  }
  if (options.command === "eosa-tag") {
    const result = await checkEosaTag(options["eosa-commit"])
    await appendSummary(resultLine("eosa-tag", result, context))
    return result
  }
  if (options.command === "pack") {
    if (options.event === "workflow_dispatch")
      await appendSummary(
        summaryHeader({
          title: `Release dry run on ${context.ref}`,
          rows: [
            ["Repository", context.repository],
            ["Branch", code(context.ref)],
            ["Commit", code(context.commit)],
            [
              "Expected tarball SHA-256",
              options["expected-sha256"] ? code(options["expected-sha256"]) : "none given",
            ],
          ],
          context,
        }),
      )
    const packed = await pack({
      event: options.event,
      destination: options.destination,
      expectedSha256: options["expected-sha256"],
    })
    await writeOutputs({ package: packed.package, sha256: packed.sha256 })
    await appendSummary(
      resultLine("pack", { ...packed, expected: Boolean(options["expected-sha256"]) }, context),
    )
    return packed
  }
  if (options.command === "acceptance")
    return acceptance({
      runStage: (label) =>
        run([process.execPath, QUALITY_SCRIPT, "acceptance", `--ci-stage=${label}`], {
          capture: false,
        }).status,
    })
  if (options.command === "publish") {
    const result = await publish({
      tarball: options.tarball,
      expectedSha256: options["expected-sha256"],
      tag: options.tag,
      dryRun: options["dry-run"],
      submitOnly: options["submit-only"],
    })
    await writeOutputs({ channel: result.channel, npm: result.npm })
    await appendSummary(resultLine("publish", result, context))
    return result
  }
  if (options.command === "read-back") {
    const result = await readBack({
      tarball: options.tarball,
      expectedSha256: options["expected-sha256"],
      tag: options.tag,
    })
    await appendSummary(resultLine("read-back", result, context))
    return result
  }
  const result = await githubRelease({
    tarball: options.tarball,
    expectedSha256: options["expected-sha256"],
    tag: options.tag,
    title: options.title,
    notes: options.notes,
    draft: options.draft,
    dryRun: options["dry-run"],
  })
  await appendSummary(resultLine("github-release", result, context))
  return result
}

if (isDirectRun(import.meta)) {
  try {
    process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)))}\n`)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = error instanceof ReleaseError ? 1 : 2
    await appendSummary(`- **Stopped:** ${error.message.split("\n")[0]}\n`).catch(() => {})
  }
}
