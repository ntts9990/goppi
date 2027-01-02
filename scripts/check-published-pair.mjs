#!/usr/bin/env node
// Check that installed goppi (npm) and eosa (PyPI) packages work together.
//
//   node scripts/check-published-pair.mjs release --tag <vX.Y.Z> --eosa-ref <commit> --goppi-sha256 <hex> [--goppi-tarball <file>]
//   node scripts/check-published-pair.mjs --goppi <X.Y.Z> --eosa <X.Y.Z> --eosa-ref <commit> [options]
//
// The first form checks every pair that RELEASE_PAIRS lists for the release. The Release workflow
// runs it on the packed tarball before the npm approval and, without --goppi-tarball, on what npm
// serves after publication. The second form checks one pair.
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual, promisify } from "node:util"

import { isDirectRun } from "./direct-run.mjs"
import {
  CONTRACT_PATH,
  contractContainmentProblems,
  EOSA_CONTRACT_ROOT,
  isCommit,
  parseContractJson,
} from "./exchange-contract.mjs"
import { appendSummary, registryTarball, releasePairs } from "./release-workflow.mjs"
import { versionLineCode } from "./version-line.mjs"

const PACKAGE = "@ntts9990/goppi"
const DEFAULT_GOPPI_CONTRACT_PATH = fileURLToPath(
  new URL(`../fixtures/${CONTRACT_PATH}`, import.meta.url),
)
const execute = promisify(execFile)

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u
const SHA = /^[a-f0-9]{64}$/u
const isVersion = (value) => typeof value === "string" && VERSION.test(value)
const isSha256 = (value) => typeof value === "string" && SHA.test(value)

export class PairError extends Error {}

export function checkVersions(goppi, eosa, core, profile = "default") {
  const versions = [goppi, eosa, core]
  if (versions.some((version) => !isVersion(version)))
    throw new PairError("all package versions must be canonical stable X.Y.Z versions")
  if (profile === "candidate") {
    if (new Set(versions).size !== 1)
      throw new PairError("candidate requires identical goppi, eosa and eosa-core versions")
  } else if (profile === "default") {
    if (new Set(versions.map((version) => version.split(".").slice(0, 2).join("."))).size !== 1)
      throw new PairError("packages must share major.minor")
  } else throw new PairError(`unknown profile ${profile}`)
  return {
    goppi,
    eosa,
    eosa_core: core,
    rule: profile === "candidate" ? "exact_candidate_version" : "same_major_minor",
  }
}

export function checkCandidateRecord(record, fixture, versions, tarballSha256) {
  if (!record || !fixture || typeof record !== "object" || typeof fixture !== "object")
    throw new PairError("candidate record and fixture pins are required")
  if (
    fixture.schema !== "eosa.goppi_execution_v2_fixture_pins.v1" ||
    fixture.producer?.goppi_version !== versions.goppi ||
    !isCommit(fixture.source_commit) ||
    !isSha256(fixture.goppi_tarball_sha256) ||
    !fixture.members ||
    typeof fixture.members !== "object" ||
    Object.keys(fixture.members).length === 0
  )
    throw new PairError("candidate fixture does not identify the selected version")
  for (const field of ["schema", "source_commit", "producer", "members", "goppi_tarball_sha256"])
    if (Object.hasOwn(record, field) && !isDeepStrictEqual(record[field], fixture[field]))
      throw new PairError(`candidate record differs from fixture in ${field}`)
  const release = record.release
  const evidence = record.candidate_verification
  if (
    !release ||
    !evidence ||
    release.goppi_version !== versions.goppi ||
    evidence.goppi_version !== versions.goppi ||
    !isCommit(release.source_commit) ||
    release.source_commit !== evidence.source_commit ||
    !isSha256(release.tarball_sha256) ||
    release.tarball_sha256 !== tarballSha256 ||
    evidence.tarball_sha256 !== tarballSha256 ||
    !isSha256(evidence.package_json_sha256) ||
    evidence.status !== "match" ||
    evidence.schema !== "eosa.goppi_candidate_verification.v1"
  )
    throw new PairError(
      "candidate version, source commit, tarball hash or verification record differs",
    )
  return { ...fixture, release, candidate_verification: evidence }
}

function readOptions(args, allowed) {
  const options = {}
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]
    const value = args[i + 1]
    const key = typeof flag === "string" ? flag.slice(2) : undefined
    if (
      typeof flag !== "string" ||
      !flag.startsWith("--") ||
      typeof value !== "string" ||
      value.length === 0 ||
      value.startsWith("--") ||
      !allowed.includes(key) ||
      options[key] !== undefined
    )
      throw new PairError(`invalid argument ${flag ?? "(missing)"}`)
    options[key] = value
  }
  if (options["goppi-sha256"] !== undefined && !isSha256(options["goppi-sha256"]))
    throw new PairError("--goppi-sha256 must be 64 lowercase hex digits")
  return options
}

export function parseArgs(args) {
  const options = readOptions(args, [
    "goppi",
    "eosa",
    "eosa-core",
    "eosa-ref",
    "profile",
    "candidate-pins",
    "goppi-tarball",
    "goppi-sha256",
    "eosa-wheel",
    "eosa-core-wheel",
  ])
  if (!options.goppi || !options.eosa || !isCommit(options["eosa-ref"]))
    throw new PairError("--goppi, --eosa and a full --eosa-ref are required")
  options.profile ??= "default"
  if (options.profile === "candidate" ? !options["candidate-pins"] : !!options["candidate-pins"])
    throw new PairError("--candidate-pins is required only for the candidate profile")
  if (Boolean(options["eosa-wheel"]) !== Boolean(options["eosa-core-wheel"]))
    throw new PairError("both local eosa and eosa-core wheels are required together")
  const versions = checkVersions(
    options.goppi,
    options.eosa,
    options["eosa-core"] ?? options.eosa,
    options.profile,
  )
  return { ...options, versions }
}

/** One checkPair() call for each installed pair of the release; its own goppi has one SHA-256. */
export function parseReleaseArgs(args) {
  const options = readOptions(args, ["tag", "eosa-ref", "goppi-sha256", "goppi-tarball"])
  if (!options.tag || !options["goppi-sha256"] || !isCommit(options["eosa-ref"]))
    throw new PairError("release needs --tag, a full --eosa-ref and --goppi-sha256")
  const { tag, "eosa-ref": eosaRef, ...release } = options
  return releasePairs(tag).map(({ goppi, eosa, profile }) => ({
    ...(tag === `v${goppi}` ? release : {}),
    "eosa-ref": eosaRef,
    profile,
    ...(profile === "candidate" ? { "candidate-pins": "eosa-record" } : {}),
    versions: checkVersions(goppi, eosa, eosa, profile),
  }))
}

export async function run(command, args, cwd, timeout = 600_000) {
  try {
    const running = execute(command, args, { cwd, maxBuffer: 8 * 1024 * 1024, timeout })
    running.child.stdin?.end()
    return (await running).stdout.trim()
  } catch (error) {
    // Node sets `killed` when it stopped the command at the time limit.
    const outcome = error.killed
      ? `was stopped at its limit of ${timeout / 1000} seconds`
      : "failed"
    throw new PairError(
      `${command} ${args[0]} ${outcome}: ${(error.stderr || error.message).slice(-2000)}`,
    )
  }
}

/** The bytes npm serves for `version`, which must match the integrity npm recorded for them. */
async function downloadGoppi(version) {
  const published = await registryTarball(PACKAGE, version, {
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) }),
  })
  if (published === undefined) throw new PairError(`npm has no ${PACKAGE}@${version}`)
  const actual = `sha512-${createHash("sha512").update(published.bytes).digest("base64")}`
  if (!String(published.integrity).split(/\s+/).includes(actual))
    throw new PairError(
      `the ${PACKAGE}@${version} tarball npm serves (${actual}) does not match its registry integrity ${published.integrity}`,
    )
  return published.bytes
}

/**
 * Download eosa and eosa-core at exact versions into `wheelDir`. `pip download` accepts a yanked
 * release that is named exactly, so pip's installation report is read first: it says whether the
 * index yanked each file and which SHA-256 the index lists.
 */
async function downloadEosa(versions, wheelDir, work) {
  const packages = [
    ["eosa", versions.eosa],
    ["eosa-core", versions.eosa_core],
  ]
  const requirements = packages.map(([name, version]) => `${name}==${version}`)
  const options = ["--disable-pip-version-check", "--no-deps", "--only-binary=:all:"]
  const reportPath = join(work, "pip-report.json")
  await run(
    "python3",
    [
      ...["-m", "pip", "install", "--dry-run", "--ignore-installed", "--quiet"],
      ...options,
      ...["--report", reportPath],
      ...requirements,
    ],
    work,
  )
  const report = JSON.parse(await readFile(reportPath, "utf8"))
  await run("python3", ["-m", "pip", "download", ...options, "-d", wheelDir, ...requirements], work)
  const wheels = []
  for (const [name, version] of packages) {
    const selected = report.install.filter(
      ({ metadata }) => metadata.name.replaceAll("_", "-") === name && metadata.version === version,
    )
    if (selected.length !== 1) throw new PairError(`pip did not report one ${name} ${version}`)
    if (selected[0].is_yanked === true) throw new PairError(`${name} ${version} is yanked on PyPI`)
    if (selected[0].is_yanked !== false)
      throw new PairError(
        `pip did not report whether ${name} ${version} is yanked; use a newer pip`,
      )
    const wheel = await oneFile(wheelDir, `${name.replace("-", "_")}-${version}-py3-none-any.whl`)
    const listed = selected[0].download_info?.archive_info?.hashes?.sha256
    const actual = await digest(wheel)
    if (actual !== listed)
      throw new PairError(
        `the ${name} ${version} wheel has SHA-256 ${actual}, but PyPI lists ${listed}`,
      )
    wheels.push(wheel)
  }
  return wheels
}

async function oneFile(dir, suffix) {
  const names = (await readdir(dir)).filter((name) => name.endsWith(suffix))
  if (names.length !== 1) throw new PairError(`expected one ${suffix} artifact in ${dir}`)
  return join(dir, names[0])
}

async function digest(path) {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex")
}

export async function loadCandidatePins(eosaSource, selection, versions, tarballSha256, work) {
  const patch = versions.goppi.split(".")[2].padStart(3, "0")
  const fixturePath = `fixtures/conformance/goppi-execution-v2-candidate-${patch}/pins.json`
  const fixture = parseContractJson(
    await readFile(join(eosaSource, fixturePath)).catch((error) => {
      if (error.code !== "ENOENT") throw error
      throw new PairError(
        `this eosa commit has no candidate record for goppi ${versions.goppi} (${fixturePath}); name the eosa commit made for this release`,
      )
    }),
  )
  const sourceRecord = selection === "eosa-record"
  const recordPath = sourceRecord
    ? join(eosaSource, "fixtures/conformance/goppi-execution-v2/pins.json")
    : resolve(selection)
  const record = parseContractJson(await readFile(recordPath))
  const fields = sourceRecord
    ? { release: record.release, candidate_verification: record.candidate_verification }
    : record
  const candidatePins = checkCandidateRecord(fields, fixture, versions, tarballSha256)
  const candidatePinsPath = join(work, "candidate-pins.json")
  await writeFile(candidatePinsPath, JSON.stringify(candidatePins))
  return candidatePinsPath
}

/** The error of eosa's candidate check: the reason in its report, when readable, then `message`. */
async function candidateError(report, message) {
  const failure = await readFile(report, "utf8")
    .then((text) => JSON.parse(text).failure)
    .catch(() => undefined)
  if (typeof failure?.phase !== "string" || typeof failure.reason !== "string")
    return new PairError(message)
  const location = failure.location ? ` at ${failure.location}` : ""
  const action = failure.next_action ? `, next action ${failure.next_action}` : ""
  return new PairError(
    `eosa's candidate check failed in ${failure.phase}: ${failure.reason}${location}${action}\n${message}`,
  )
}

/**
 * Verify that `eosaSource` still contains goppi's exchange contract unchanged and matches its own
 * `pins.json`. Stops before any package install or publication when eosa dropped or altered files.
 */
export async function checkExchangeContractContainment(
  eosaSource,
  goppiContractPath = DEFAULT_GOPPI_CONTRACT_PATH,
) {
  let goppiContractBytes
  try {
    goppiContractBytes = await readFile(goppiContractPath)
  } catch (error) {
    throw new PairError(
      `cannot read goppi exchange contract at ${goppiContractPath}: ${error.message}`,
    )
  }
  const problems = await contractContainmentProblems(
    goppiContractBytes,
    join(eosaSource, EOSA_CONTRACT_ROOT),
  )
  if (problems.length > 0)
    throw new PairError(
      `eosa commit does not contain goppi's exchange contract: ${problems.join("; ")}. Update eosa's exchange contract copy with scripts/import_goppi_exchange_contract.py or pass an eosa commit that contains goppi's contract.`,
    )
}

export async function checkPair(options, { contractPath = DEFAULT_GOPPI_CONTRACT_PATH } = {}) {
  const work = await realpath(await mkdtemp(join(tmpdir(), "goppi-published-pair-")))
  try {
    const { versions } = options
    const eosaSource = join(work, "eosa-source")
    await run("git", ["init", "-q", eosaSource], work)
    await run(
      "git",
      [
        "-C",
        eosaSource,
        "fetch",
        "-q",
        "--depth=1",
        "https://github.com/ntts9990/eosa.git",
        options["eosa-ref"],
      ],
      work,
    )
    await run("git", ["-C", eosaSource, "checkout", "-q", "FETCH_HEAD"], work)
    const actualRef = await run("git", ["-C", eosaSource, "rev-parse", "HEAD"], work)
    if (actualRef !== options["eosa-ref"])
      throw new PairError("eosa source commit differs from pin")
    await checkExchangeContractContainment(eosaSource, contractPath)

    let tarball = options["goppi-tarball"] && resolve(options["goppi-tarball"])
    let eosaWheel = options["eosa-wheel"] && resolve(options["eosa-wheel"])
    let coreWheel = options["eosa-core-wheel"] && resolve(options["eosa-core-wheel"])
    if (!tarball) {
      tarball = join(work, `goppi-${versions.goppi}.tgz`)
      await writeFile(tarball, await downloadGoppi(versions.goppi))
    }
    const tarballSha256 = await digest(tarball)
    if (options["goppi-sha256"] !== undefined && tarballSha256 !== options["goppi-sha256"])
      throw new PairError(
        `goppi ${versions.goppi} has SHA-256 ${tarballSha256}, not ${options["goppi-sha256"]}`,
      )
    if (!eosaWheel) {
      const wheelDir = join(work, "wheels")
      await mkdir(wheelDir)
      ;[eosaWheel, coreWheel] = await downloadEosa(versions, wheelDir, work)
    }
    const candidatePinsPath =
      options.profile === "candidate"
        ? await loadCandidatePins(
            eosaSource,
            options["candidate-pins"],
            versions,
            tarballSha256,
            work,
          )
        : undefined
    const consumer = join(work, "consumer")
    await mkdir(consumer)
    await run(
      "npm",
      ["install", "--prefix", consumer, "--ignore-scripts", "--no-audit", "--no-fund", tarball],
      work,
    )
    const venv = join(work, "venv")
    await run("python3", ["-m", "venv", venv], work)
    const python = join(venv, "bin/python")
    await run(
      python,
      ["-m", "pip", "install", "--disable-pip-version-check", eosaWheel, coreWheel],
      work,
    )
    const installed = JSON.parse(
      await run(
        python,
        [
          "-c",
          "import importlib.metadata,json; print(json.dumps({n:importlib.metadata.version(n) for n in ('eosa','eosa-core')}))",
        ],
        work,
      ),
    )
    const cli = join(consumer, "node_modules/.bin/goppi")
    const goppiVersion = await run(cli, ["--version"], work)
    const code = versionLineCode(goppiVersion, "@ntts9990/goppi", versions.goppi)
    // Releases up to 0.0.6 print no code number. An installed package never has an unknown one.
    if (code === undefined || code === "unknown") throw new PairError(`installed ${goppiVersion}`)
    checkVersions(versions.goppi, installed.eosa, installed["eosa-core"], options.profile)
    if (installed.eosa !== versions.eosa || installed["eosa-core"] !== versions.eosa_core)
      throw new PairError("installed Python versions differ from requested versions")
    const exchange = join(eosaSource, "fixtures/conformance/goppi-trajectory/exchange")
    const audit = JSON.parse(
      await run(
        join(venv, "bin/eosa"),
        ["audit-trajectory", "--exchange", exchange, "--goppi-executable", cli, "--json"],
        work,
      ),
    )
    if (
      audit.schema !== "goppi_trajectory_review.v3" ||
      audit.state !== "analyzed" ||
      audit.trust_scope?.verifier_report_state !== "report_accepted" ||
      audit.trust_scope?.content_closure !== "verifier_reported_valid" ||
      audit.trust_scope?.verifier_source !== "operator_configured_executable" ||
      !(audit.populations?.paired_rows > 0)
    )
      throw new PairError("installed pair did not accept the verifier report")
    let candidateReport
    if (options.profile === "candidate") {
      const report = join(work, "candidate-report.json")
      await run(
        python,
        [
          join(eosaSource, "scripts/check_goppi_installed_pair.py"),
          "--goppi-tarball",
          tarball,
          "--goppi-tarball-sha256",
          `sha256:${tarballSha256}`,
          "--eosa-wheel",
          eosaWheel,
          "--eosa-core-wheel",
          coreWheel,
          "--fixture-profile",
          "candidate",
          "--candidate-pins",
          candidatePinsPath,
          "--node",
          process.execPath,
          "--report",
          report,
        ],
        work,
      ).catch(async (error) => {
        // Read before the work directory goes. The end of eosa's long output does not hold the reason.
        throw await candidateError(report, error.message)
      })
      try {
        candidateReport = JSON.parse(await readFile(report, "utf8"))
        if (candidateReport === null) throw new Error("it is null")
      } catch (error) {
        throw new PairError(
          `eosa's candidate check exited 0, but its report cannot be read: ${error.message}`,
        )
      }
      if (candidateReport.status !== "passed")
        throw await candidateError(report, "eosa installed candidate check failed")
    }
    return {
      status: "passed",
      versions,
      tarball_sha256: tarballSha256,
      eosa_ref: actualRef,
      audit_schema: audit.schema,
      paired_rows: audit.populations.paired_rows,
      candidate_report: candidateReport?.status ?? null,
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

/** Check every pair of a release and report each one, whatever the others do. */
export async function checkRelease(pairs) {
  // No failed pair is a pass only when there were pairs to check.
  if (pairs.length === 0)
    throw new PairError("the release's pair list is empty: nothing was checked")
  const check = async (options) => {
    const { profile, versions } = options
    try {
      return { profile, ...(await checkPair(options)) }
    } catch (error) {
      return { profile, status: "failed", versions, reason: error.message }
    }
  }
  // eosa's candidate check stops after 180 seconds, so it does not share the machine with others.
  const candidate = ({ profile }) => profile === "candidate"
  const reports = await Promise.all(pairs.filter((pair) => !candidate(pair)).map(check))
  for (const pair of pairs.filter(candidate)) reports.push(await check(pair))
  return reports
}

async function main([command, ...rest]) {
  if (command !== "release") {
    console.log(JSON.stringify(await checkPair(parseArgs([command, ...rest].filter(Boolean)))))
    return
  }
  const reports = await checkRelease(parseReleaseArgs(rest))
  for (const { profile, status, versions, reason } of reports)
    await appendSummary(
      `- Installed pair goppi ${versions.goppi} with eosa ${versions.eosa} (${profile}): ${status}${reason === undefined ? "" : `: ${reason.split("\n")[0]}`}\n`,
    )
  for (const report of reports) console.log(JSON.stringify(report))
  if (reports.some(({ status }) => status !== "passed")) process.exitCode = 1
}

if (isDirectRun(import.meta)) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
