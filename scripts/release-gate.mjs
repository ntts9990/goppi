#!/usr/bin/env node
// Decide whether one commit is a public release candidate. docs/release/RELEASE_GATE.md lists each
// criterion, the command behind it and what passes.
//
//   node scripts/release-gate.mjs [--skip-docker] [--quality=ci|local|skip] [--node <path>]...
//                                 [--agent-run] [--partial] [--out <new-dir>]
//                                 [--repo <checkout>]
//   node scripts/release-gate.mjs merge --out <new-dir> <result.json> <result.json>...
//
// Every check ends passed, failed or not_checked. A skipped or unavailable check is not_checked and
// never counts as passed: the verdict is pass only when every check passed. Exit codes: 0 pass,
// 1 fail, 2 incomplete, 64 usage error. `--partial` marks one part of a verdict that `merge`
// completes, such as a Linux run without Docker plus a macOS run with it; it exits 0 unless a
// check failed, and its verdict still says incomplete.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createWriteStream, realpathSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isDirectRun } from "./direct-run.mjs"
import {
  ACCEPTANCE_PATH,
  acceptedEosaCommit,
  CONTRACT_PATH,
  contractDigest,
  decodeContractText,
  isContractDigest,
  isSafeRelativePath,
  MAX_CONTRACT_BYTES,
  parseContractJson,
  parseContractJsonText,
  readSafeRegularFile,
} from "./exchange-contract.mjs"
import { PACK_COMMAND } from "./pack-release.mjs"
import {
  SUPPORTED_NODE_MAJORS,
  SUPPORTED_NODE_MINIMUMS,
  supportedNodeText,
} from "./supported-node.mjs"
import { versionLineCode } from "./version-line.mjs"

export const RESULT_SCHEMA = "goppi.release_gate_result.v1"
const SNAPSHOT_MANIFEST_SCHEMA = "goppi.public_snapshot_manifest.v1"
const gateCheckout = fileURLToPath(new URL("..", import.meta.url))
const usage =
  "Usage: node scripts/release-gate.mjs [--skip-docker] [--quality=ci|local|skip] [--node <path>]... [--eosa-ref <commit>] [--agent-run] [--partial] [--out <new-dir>] [--repo <checkout>]\n       node scripts/release-gate.mjs merge --out <new-dir> <result.json> <result.json>..."
const MINUTE = 60_000

/**
 * eosa is published on PyPI. The gate installs the source commit from ntts9990/eosa so it can
 * use the commit that pins the exact goppi tarball. `version` tracks the release line (`0.0.7`),
 * while `commit` remains the last released `0.0.2` baseline so neither source has to pin the other
 * first; pass the confirmed eosa `0.0.7` commit explicitly with `--eosa-ref` on every run.
 */
export const EOSA_PIN = Object.freeze({
  version: "0.0.7",
  repository: "https://github.com/ntts9990/eosa",
  commit: "b4557d79b9ab92331a17b34253f763ba0e0ffad7",
})

/**
 * The file at the eosa commit whose `release` names the candidate tarball and source commit.
 * Older supported pins use `goppi_tarball_sha256`. The gate reads only this pins file, not eosa's
 * `tests/fixtures/goppi-trajectory-pi15/pins.json`, which pins a different tarball in `sha256:` form.
 */
export const EOSA_TARBALL_PINS = "fixtures/conformance/goppi-execution-v2/pins.json"

/**
 * What the `agent-run` check runs, pinned. `images` holds one linux/amd64 manifest per Node.js
 * version that `.nvmrc` can name; a version without one fails the check. Each test must run and
 * pass: a later end-to-end test of the same kind is one more entry. `claude` holds the oldest and the
 * newest version of `CLAUDE_CODE_NATIVE_VERSIONS`, in that order; the check fails when it does not.
 */
export const AGENT_RUN = Object.freeze({
  claude: Object.freeze([
    Object.freeze({
      version: "2.1.341",
      url: "https://downloads.claude.ai/claude-code-releases/2.1.341/linux-x64/claude",
      sha256: "7ed575937424744e244f16560d71438c1f4e77f3d1487b24d153d2750eb4baaa",
    }),
    Object.freeze({
      version: "2.1.356",
      url: "https://downloads.claude.ai/claude-code-releases/2.1.356/linux-x64/claude",
      sha256: "556830751c7013615cc6a1effdffc6fa8b6f7e851ac618426c58cc319fff68bc",
    }),
  ]),
  images: Object.freeze({
    "26.14.0":
      "docker.io/library/node:26.14.0-bookworm@sha256:e3099fbcc726405fd7fcbfe6035f2c12b432dcb92e738bc89e9519fa8845244a",
    "26.15.1":
      "docker.io/library/node:26.15.1-bookworm@sha256:10fbc0fcadadb5e50baddde6449c020e252e81fd49b7e23a3845c47b86079c2b",
  }),
  tests: Object.freeze([
    Object.freeze({
      file: "tests/application/baseline-discovery.test.ts",
      title: "runs the installed Claude CLI against a sandboxed loopback baseline provider",
    }),
    Object.freeze({
      file: "tests/application/live-execution/native-cycle.test.ts",
      title:
        "runs the installed Claude CLI through the paired cycle against a sandboxed loopback provider",
    }),
  ]),
})

/** Every check the gate runs, in order. Titles appear in the table. */
export const CHECKS = Object.freeze([
  ["candidate", "Committed, complete checkout"],
  ["toolchain", "Pinned Node.js and pnpm"],
  ["docs", "README, CHANGELOG and package agree"],
  ["public-tree", "Public snapshot has no internal or secret markers"],
  ...SUPPORTED_NODE_MAJORS.map((major) => [
    `install-node-${major}`,
    `Packed tarball installs and runs the Quickstart on Node ${major}`,
  ]),
  [
    "eosa",
    `eosa ${EOSA_PIN.version} pins this tarball, reads its exports and accepts its verifier report`,
  ],
  ["eosa-acceptance", "eosa main and the pinned eosa commit contain the contract acceptance"],
  ["homebrew-node", "Homebrew Node.js behavior matches the CHANGELOG"],
  ["docker", "Real Docker gate"],
  [
    "agent-run",
    "Oldest and newest accepted Claude Code run on this commit, offline with a fake provider",
  ],
  // Last, so that a CI run dispatched with the gate can finish while the local checks run.
  ["quality", "Full quality gate (types, lint, tests, build, package)"],
])

/** Checks about one run's own tree and tools: a merged PASS needs every run to pass them. */
export const PER_RUN = Object.freeze(["candidate", "toolchain"])

export class UsageError extends Error {}

export function parseArguments(rawArgs) {
  // `pnpm run release:gate -- <options>` passes the `--` through.
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs
  if (args[0] === "merge") {
    const options = { command: "merge", inputs: [], out: undefined }
    for (let index = 1; index < args.length; index += 1) {
      if (args[index] === "--out") options.out = args[++index]
      else if (args[index].startsWith("--")) throw new UsageError(usage)
      else options.inputs.push(args[index])
    }
    if (options.out === undefined || options.inputs.length < 2) throw new UsageError(usage)
    return options
  }
  const options = {
    command: "run",
    docker: true,
    quality: "ci",
    nodes: [],
    eosa: EOSA_PIN,
    eosaRefExplicit: false,
    agentRun: false,
    partial: false,
    out: undefined,
    repo: gateCheckout,
    only: undefined,
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    const value = () => {
      const next = args[++index]
      if (next === undefined || next.startsWith("--")) throw new UsageError(usage)
      return next
    }
    if (arg === "--skip-docker") options.docker = false
    else if (arg === "--agent-run") options.agentRun = true
    else if (arg === "--partial") options.partial = true
    else if (arg === "--node") options.nodes.push(value())
    else if (arg === "--eosa-ref") {
      const commit = value()
      if (!/^[0-9a-f]{40}$/.test(commit))
        throw new UsageError(
          `--eosa-ref takes a full eosa commit, 40 lowercase hex characters, not ${JSON.stringify(commit)}`,
        )
      options.eosa = Object.freeze({ ...EOSA_PIN, commit })
      options.eosaRefExplicit = true
    } else if (arg === "--out") options.out = value()
    else if (arg === "--repo") options.repo = value()
    else if (arg === "--only") {
      options.only = value().split(",")
      const known = CHECKS.map(([id]) => id)
      if (options.only.some((id) => !known.includes(id))) throw new UsageError(usage)
    } else if (/^--quality=(?:ci|local|skip)$/.test(arg)) options.quality = arg.slice(10)
    else throw new UsageError(usage)
  }
  return options
}

/**
 * pass only when every check passed; any failure is fail. A run of selected checks (`--only`) is
 * partial even when all of them passed, so it never reads as a whole verdict; otherwise a check
 * that did not pass makes it incomplete.
 */
export function verdictOf(checks, { selected = false } = {}) {
  if (checks.some((check) => check.status === "failed")) return "fail"
  if (selected) return "partial"
  if (checks.length === 0 || checks.some((check) => check.status !== "passed")) return "incomplete"
  return "pass"
}

export function exitCodeOf(result) {
  if (result.verdict === "pass") return 0
  if (result.verdict === "fail") return 1
  return result.partial ? 0 : 2
}

/**
 * Combine runs of the same commit, such as Linux and macOS. A check failed if any run failed it,
 * passed if no run failed it and at least one passed it, and is otherwise not_checked; a per-run
 * check passes only when every run passed it.
 */
export function mergeResults(results) {
  if (results.length < 2) throw new UsageError("merge needs at least two results")
  for (const result of results)
    if (result.schema !== RESULT_SCHEMA) throw new UsageError(`not a ${RESULT_SCHEMA} result`)
  const hasManifest = (result) => result.options?.snapshot_manifest != null
  const missingManifest = (result) =>
    result.checks?.some(
      (check) =>
        check.id === "public-tree" &&
        typeof check.reason === "string" &&
        check.reason.includes("has no public snapshot manifest"),
    )
  const crossRepo = results.some(hasManifest) && results.some(missingManifest)
  const commits = new Set(results.map((result) => result.commit))
  if (commits.size !== 1 || commits.has(undefined))
    throw new UsageError(
      crossRepo
        ? `results are for different commits (${[...commits].join(", ")}): cannot merge a snapshot or public repository run with a development repository run; run both Linux and macOS release gates on the same development repository commit`
        : `results are for different commits: ${[...commits].join(", ")}; merge only runs of the same candidate commit (a snapshot or rehearsal root commit cannot be merged with a development commit)`,
    )
  if (crossRepo)
    throw new UsageError(
      "cannot merge a snapshot or public repository run (no public snapshot manifest) with a development repository run; run both Linux and macOS release gates on the same development repository commit",
    )
  // Results combine only when the same gate judged the same bytes against the same eosa.
  const same = (label, values) => {
    const distinct = new Set(values.map((value) => JSON.stringify(value)))
    if (distinct.size !== 1)
      throw new UsageError(`results differ in ${label}: ${[...distinct].join(" vs ")}`)
  }
  same(
    "gate commit",
    results.map((result) => result.gate?.commit),
  )
  if (results.some((result) => result.gate?.commit === undefined || !result.gate.clean))
    throw new UsageError("every result must come from a committed, clean gate checkout")
  same(
    "eosa pin",
    results.map((result) => result.eosa_pin),
  )
  if (results.some((result) => result.options?.eosa_ref_explicit !== true))
    throw new UsageError("every merged result must name its eosa commit explicitly with --eosa-ref")
  const packages = results.map((result) => result.package).filter((value) => value != null)
  if (packages.length > 0) same("package tarball", packages)
  const manifests = results
    .map((result) => result.options?.snapshot_manifest)
    .filter((value) => value != null)
  if (manifests.length > 0) same("snapshot manifest", manifests)
  // A pass counts only for the commit under judgment, with the run that shows it.
  for (const result of results) {
    const agentRun = result.checks.find((check) => check.id === "agent-run")
    const problem = agentRunProblem(result.agent_run, result.commit)
    if (agentRun?.status === "passed" && problem !== undefined)
      throw new UsageError(`a result says agent-run passed, but ${problem}`)
  }
  const agentRuns = results.map((result) => result.agent_run).filter((value) => value != null)
  // A check this gate does not know would otherwise drop out of the verdict, failures included.
  const known = new Set(CHECKS.map(([id]) => id))
  const unknown = [
    ...new Set(results.flatMap((result) => result.checks.map((check) => check.id))),
  ].filter((id) => !known.has(id))
  if (unknown.length > 0)
    throw new UsageError(
      `results contain checks this gate does not know: ${unknown.join(", ")}; merge with the gate that produced them`,
    )
  const checks = CHECKS.map(([id, title]) => {
    const parts = results.map((result, index) => {
      const check = result.checks.find((candidate) => candidate.id === id)
      return { run: index, host: result.host, status: check?.status ?? "not_checked", check }
    })
    const statuses = parts.map((part) => part.status)
    const status = statuses.includes("failed")
      ? "failed"
      : PER_RUN.includes(id)
        ? statuses.every((value) => value === "passed")
          ? "passed"
          : "not_checked"
        : statuses.includes("passed")
          ? "passed"
          : "not_checked"
    const deciding = parts.filter((part) => part.status === status)
    const warnings = [...new Set(parts.flatMap((part) => part.check?.warnings ?? []))]
    return {
      id,
      title,
      status,
      ...(warnings.length === 0 ? {} : { warnings }),
      reason: deciding
        .map((part) => `${hostLabel(part.host)}: ${part.check?.reason ?? "not run"}`)
        .join("; "),
      sources: parts.map((part) => ({
        run: part.run,
        host: hostLabel(part.host),
        status: part.status,
      })),
    }
  })
  return {
    schema: RESULT_SCHEMA,
    kind: "merged",
    commit: results[0].commit,
    partial: false,
    gate: results[0].gate,
    eosa_pin: results[0].eosa_pin,
    package: packages[0] ?? null,
    agent_run: agentRuns.find((value) => value.status === "failed") ?? agentRuns[0] ?? null,
    runs: results.map((result) => ({
      host: result.host,
      started_at: result.started_at,
      finished_at: result.finished_at,
      options: result.options,
      verdict: result.verdict,
    })),
    checks,
    verdict: verdictOf(checks),
  }
}

function hostLabel(host) {
  return host === undefined ? "unknown host" : `${host.platform}-${host.arch} Node ${host.node}`
}

const STATUS_LABEL = Object.freeze({
  passed: "PASS",
  failed: "FAIL",
  not_checked: "NOT CHECKED",
})

/** The human-readable table, as Markdown. */
export function renderTable(result) {
  const lines = [
    `# Release gate: ${result.verdict.toUpperCase()}${result.partial ? " (partial run, not a release verdict)" : ""}`,
    "",
    `Commit: \`${result.commit ?? "unknown"}\``,
  ]
  if (result.kind === "merged")
    for (const run of result.runs)
      lines.push(`Run: ${hostLabel(run.host)}, ${run.started_at} to ${run.finished_at}`)
  else lines.push(`Host: ${hostLabel(result.host)}, ${result.started_at} to ${result.finished_at}`)
  const pkg = result.package
  if (pkg != null)
    lines.push(
      `Package: \`${pkg.name}\`, SHA-256 \`${pkg.sha256}\`, packed with \`${pkg.command}\` (npm ${pkg.npm})`,
    )
  const agentRun = result.agent_run
  if (agentRun != null)
    lines.push(
      `Agent run: ${agentRun.status} on commit \`${agentRun.commit ?? "unknown"}\`, ${agentRun.run_url ?? "no run link"}`,
    )
  lines.push("", "| Check | Status | Evidence or reason |", "| --- | --- | --- |")
  for (const check of result.checks)
    lines.push(
      `| ${check.id}: ${check.title} | ${STATUS_LABEL[check.status]} | ${cell(check.reason)} |`,
    )
  const warnings = result.checks.flatMap((check) =>
    (check.warnings ?? []).map((warning) => `${check.id}: ${warning}`),
  )
  if (warnings.length > 0)
    lines.push("", "Warnings (they do not change a status; read them before relying on a PASS):")
  for (const warning of warnings) lines.push(`- ${cell(warning)}`)
  const counts = Object.keys(STATUS_LABEL).map(
    (status) =>
      `${result.checks.filter((check) => check.status === status).length} ${STATUS_LABEL[status].toLowerCase()}`,
  )
  lines.push("", `${counts.join(", ")}. Only PASS counts as passed; NOT CHECKED is not a pass.`)
  return `${lines.join("\n")}\n`
}

function cell(text) {
  return String(text ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\s*\n\s*/g, " ")
}

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure", "action_required"])
// GitHub records a job that hits its timeout as `cancelled`, so earlier attempts of a rerun treat
// `cancelled` alongside failures to keep a rerun-hidden timeout visible as a warning.
const RERUN_FAILED_CONCLUSIONS = new Set([...FAILED_CONCLUSIONS, "cancelled"])
const SHARD_JOB = /^(?:Product tests \/ Linux|Full \/ Linux \/ product tests) \(\d+\/\d+\)$/
const MERGED_JOBS = ["Product tests / Linux", "Full / Linux"]

/**
 * Judge every CI workflow run of one commit, each as `{ run, jobs }` with the latest attempt's
 * jobs. Any run still going makes the result pending, and any run with a failed job makes it
 * failed, whatever older or newer runs show. Otherwise it passed when one completed run ran the
 * full profile: product-test shards that ran, the merged product-test job (`Product tests /
 * Linux` in the development workflow, `Full / Linux` in the public one) and `Quality / Linux`
 * all succeeded. A quick run has no shard that ran, and a cancelled run is not evidence.
 */
export function evaluateCiRuns(entries) {
  const warnings = entries.flatMap(({ run, earlier = [] }) =>
    earlier
      .map(({ attempt, jobs }) => ({
        attempt,
        failed: jobs.filter((job) => RERUN_FAILED_CONCLUSIONS.has(job.conclusion)),
      }))
      .filter(({ failed }) => failed.length > 0)
      .map(
        ({ attempt, failed }) =>
          `CI run ${run.id} attempt ${attempt} of ${run.run_attempt} failed ${failed
            .map((job) =>
              job.conclusion === "failure" ? job.name : `${job.name} (${job.conclusion})`,
            )
            .join(", ")} before a rerun; a flaky job is not fixed by rerunning it`,
      ),
  )
  const outcome = judgeCiRuns(entries)
  return warnings.length === 0 ? outcome : { ...outcome, warnings }
}

function judgeCiRuns(entries) {
  const going = entries.filter(({ run }) => run.status !== "completed")
  if (going.length > 0)
    return {
      status: "not_checked",
      reason: `CI run ${going.map(({ run }) => run.id).join(", ")} is still ${going[0].run.status}; wait for it to finish`,
    }
  const failed = entries
    .map(({ run, jobs }) => ({
      run,
      jobs: jobs.filter((job) => FAILED_CONCLUSIONS.has(job.conclusion)),
    }))
    .filter(({ run, jobs }) => jobs.length > 0 || FAILED_CONCLUSIONS.has(run.conclusion))
  if (failed.length > 0)
    return {
      status: "failed",
      reason: failed
        .map(
          ({ run, jobs }) =>
            `CI run ${run.id} (${run.html_url}) concluded ${run.conclusion}; failed jobs: ${
              jobs.map((job) => job.name).join(", ") || "none listed"
            }`,
        )
        .join("; "),
    }
  // A pull-request run tests the merge with its base, not exactly this commit.
  const full = entries.filter(({ run, jobs }) => {
    if (/^pull_request/.test(run.event ?? "")) return false
    const succeeded = (name) =>
      jobs.some((job) => job.name === name && job.conclusion === "success")
    return (
      run.conclusion === "success" &&
      jobs.some((job) => SHARD_JOB.test(job.name) && job.conclusion === "success") &&
      MERGED_JOBS.some(succeeded) &&
      succeeded("Quality / Linux")
    )
  })
  if (full.length === 0)
    return {
      status: "not_checked",
      reason: `none of the ${entries.length} CI runs of this commit ran the full profile to success outside a pull request`,
    }
  const { run, jobs } = full[0]
  return {
    status: "passed",
    reason: `CI run ${run.id} (${run.html_url}) ran the full profile: ${
      jobs.filter((job) => job.conclusion === "success").length
    } jobs succeeded; no CI run of this commit has a failed job in its latest attempt (${entries.length} runs read)`,
  }
}

/** The quickstart's two expected result lines, read from the README. */
export function quickstartLines(readme) {
  const match = /The first two result lines are exactly:\s*```text\n([^\n]+)\n([^\n]+)\n```/.exec(
    readme,
  )
  if (match === null) throw new Error("README no longer shows the Quickstart's two result lines")
  return [match[1], match[2]]
}

/**
 * Disagreements between the package manifest, the runtime gate's lowest Node.js releases
 * (`minimums`, SUPPORTED_NODE_MINIMUMS) and the documents.
 */
export function documentFindings({ pkg, readme, readmeKo, changelog, minimums }) {
  const findings = []
  const majors = minimums.map((minimum) => minimum.split(".")[0])
  const version = pkg.version
  const versionRow = new RegExp(
    `^> \\| \`${escapeRegExp(version)}\` \\(npm \`${escapeRegExp(pkg.name)}\`\\) \\| \`([^\`]+)\` \\(PyPI \`eosa\`\\) \\|$`,
    "m",
  )
  for (const [name, text] of [
    ["README.md", readme],
    ["README.ko.md", readmeKo],
  ]) {
    const row = versionRow.exec(text)
    if (row === null) findings.push(`${name} has no compatibility row for ${pkg.name} ${version}`)
    else if (row[1] !== EOSA_PIN.version)
      findings.push(`${name} pairs goppi ${version} with eosa ${row[1]}, not ${EOSA_PIN.version}`)
    const badge = `Node.js-${majors.join("%20%7C%20")}-`
    if (!text.includes(badge))
      findings.push(`${name} Node.js badge does not show ${majors.join(" | ")}`)
  }
  // Each README states the releases in its requirement sentence and in its support table.
  const releases = (from) =>
    minimums.map((minimum, index) =>
      minimum.endsWith(".0.0") ? `${majors[index]}.x` : from(minimum, `${majors[index]}.x`),
    )
  const english = releases((minimum, line) => `${minimum} and later ${line}`).join(", or ")
  const korean = releases((minimum, line) => `${minimum} 이상의 ${line}`).join(", 또는 ")
  for (const [name, text, stated, row] of [
    ["README.md", readme, english, "Node.js version"],
    ["README.ko.md", readmeKo, korean, "Node.js 버전"],
  ]) {
    if (!text.includes(`Node.js **${stated}**`))
      findings.push(`${name} does not require Node.js ${stated}`)
    if (!text.includes(`\n| ${row} | ${stated} |`))
      findings.push(`${name} support table does not state Node.js ${stated}`)
  }
  const engines = minimums.map((minimum) => `^${minimum}`).join(" || ")
  if (pkg.engines?.node !== engines)
    findings.push(`package.json engines.node is ${pkg.engines?.node}, expected exactly ${engines}`)
  if (changelogEntry(changelog, version) === undefined)
    findings.push(`CHANGELOG.md has no entry for ${version}`)
  return findings
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** The CHANGELOG section for one version, without the next section. */
export function changelogEntry(changelog, version) {
  const start = changelog.search(new RegExp(`^## \\[${escapeRegExp(version)}\\]`, "m"))
  if (start === -1) return undefined
  const next = changelog.slice(start + 1).search(/^## \[/m)
  return next === -1 ? changelog.slice(start) : changelog.slice(start, start + 1 + next)
}

/** Whether the version's Known limitations say that native execution refuses Homebrew's node. */
export function changelogListsHomebrewLimitation(changelog, version) {
  const entry = changelogEntry(changelog, version) ?? ""
  const limits = /^### Known limitations$([\s\S]*?)(?=^### |(?![\s\S]))/m.exec(entry)
  return limits !== null && /Homebrew's `node`/.test(limits[1])
}

// ---------------------------------------------------------------------------------------------
// Running commands

/**
 * The variables that bind Git to one repository, such as GIT_DIR. A hook or a caller can set them,
 * and Git then ignores the checkout that `-C` names.
 */
const GIT_VARIABLE_LIST = spawnSync("git", ["rev-parse", "--local-env-vars"], {
  encoding: "utf8",
  env: { PATH: process.env.PATH },
})
const GIT_REPOSITORY_VARIABLES = (GIT_VARIABLE_LIST.stdout ?? "").split("\n")

/** Without that list the gate would follow a caller's GIT_DIR, so it does not start. */
function requireGitVariables() {
  const { status, signal, error } = GIT_VARIABLE_LIST
  // Neither output stream is safe to include in the diagnostic.
  let reason
  if (error)
    reason = error.code === "ENOENT" ? "git was not found (ENOENT)" : `git failed (${error.code})`
  else if (signal) reason = `it was ended by ${signal}`
  else if (status !== 0) reason = `it exited ${status}`
  else if (!GIT_REPOSITORY_VARIABLES.includes("GIT_DIR"))
    reason = "it exited 0 without GIT_DIR in its output"
  else return
  throw new Error(`the release gate did not start: \`git rev-parse --local-env-vars\`: ${reason}`)
}

/**
 * The environment for every command but the GitHub API reads: no GitHub token, and no variable that
 * binds Git to another repository. The commands run as the same user as the gate, so this keeps the
 * token out of their arguments and environment but does not hide the gate's own environment from
 * them; give the gate only a read-only token.
 */
const COMMAND_ENVIRONMENT = Object.freeze(
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !["GH_TOKEN", "GITHUB_TOKEN", ...GIT_REPOSITORY_VARIABLES].includes(name),
    ),
  ),
)

export class Gate {
  constructor(root, out) {
    this.root = root
    this.out = out
    this.logCount = 0
  }

  /** Run one command, log its output and return its exit status and stdout. */
  async run(
    checkId,
    argv,
    { cwd = this.root, env = COMMAND_ENVIRONMENT, timeoutMs = 10 * MINUTE, rawStdoutLimit } = {},
  ) {
    this.logCount += 1
    const log = join("logs", `${String(this.logCount).padStart(3, "0")}-${checkId}.log`)
    const stream = createWriteStream(join(this.out, log))
    stream.write(`$ ${argv.join(" ")}\n# cwd ${cwd}\n\n`)
    const started = Date.now()
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    const rawStdout = rawStdoutLimit === undefined ? undefined : []
    let rawStdoutSize = 0
    child.stdout.on("data", (chunk) => {
      if (rawStdout !== undefined) {
        rawStdoutSize += chunk.length
        if (rawStdoutSize > rawStdoutLimit) return
        rawStdout.push(chunk)
      } else stdout += chunk
      stream.write(chunk)
    })
    child.stderr.on("data", (chunk) => stream.write(chunk))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {}
    }, timeoutMs)
    const [code, signal] = await new Promise((resolve) => {
      child.on("error", (error) => {
        stream.write(`\n${error.message}\n`)
        resolve([127, null])
      })
      child.on("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal]))
    })
    clearTimeout(timer)
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    stream.end(
      `\n# exit ${code}${signal ? ` signal ${signal}` : ""}${timedOut ? " (timed out)" : ""} after ${seconds}s\n`,
    )
    await new Promise((resolve) => stream.on("finish", resolve))
    return {
      code: timedOut ? 124 : code,
      stdout: rawStdout === undefined ? stdout : Buffer.concat(rawStdout),
      stdoutTooLarge: rawStdoutSize > rawStdoutLimit,
      log,
      seconds,
      timedOut,
    }
  }
}

function describe(step, outcome) {
  return `${step} exited ${outcome.code}${outcome.timedOut ? " (timed out)" : ""}; see ${outcome.log}`
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function physicalTemp(prefix) {
  return realpath(await mkdtemp(join(tmpdir(), prefix)))
}

// ---------------------------------------------------------------------------------------------
// Checks. Each returns { status, reason, details? } and never throws for a product failure.

/** Ignored paths a candidate may hold: installed dependencies, the build and gate evidence. */
export const ALLOWED_IGNORED = Object.freeze(["node_modules/", "dist/", "qa-evidence/"])

/**
 * The commit and what keeps a checkout from being exactly that commit: changed or untracked
 * files, a sparse checkout, and files hidden from `git status` by the assume-unchanged (lowercase
 * tag) or skip-worktree (`S`) bits.
 */
export async function checkoutState(run, directory, { ignored = false } = {}) {
  const git = (args) => run(["git", "-C", directory, ...args])
  const head = await git(["rev-parse", "HEAD"])
  const status = await git(["status", "--porcelain", "--untracked-files=all"])
  const sparse = await git(["config", "--bool", "core.sparseCheckout"])
  const flags = await git(["ls-files", "-v"])
  const problems = []
  if (head.code !== 0) problems.push(describe("git rev-parse HEAD", head))
  if (status.code !== 0 || status.stdout.trim() !== "")
    problems.push(`uncommitted or untracked files (see ${status.log})`)
  if (sparse.stdout.trim() === "true") problems.push("a sparse checkout")
  const hidden = flags.stdout
    .split("\n")
    .filter((line) => /^(?:[a-z]|S) /.test(line))
    .map((line) => line.slice(2))
  if (flags.code !== 0) problems.push(describe("git ls-files -v", flags))
  else if (hidden.length > 0)
    problems.push(`files hidden by assume-unchanged or skip-worktree: ${hidden.join(", ")}`)
  if (ignored) {
    // Ignored files still reach the build, pack and tests that run in this tree.
    const listed = await git([
      "status",
      "--porcelain",
      "--ignored=matching",
      "--untracked-files=normal",
    ])
    const extra = listed.stdout
      .split("\n")
      .filter((line) => line.startsWith("!! "))
      .map((line) => line.slice(3))
      .filter((path) => !ALLOWED_IGNORED.includes(path))
    if (listed.code !== 0) problems.push(describe("git status --ignored", listed))
    else if (extra.length > 0)
      problems.push(
        `ignored files outside ${ALLOWED_IGNORED.join(", ")}: ${extra.slice(0, 10).join(", ")}${extra.length > 10 ? ` and ${extra.length - 10} more` : ""}`,
      )
  }
  return { commit: head.code === 0 ? head.stdout.trim() : undefined, problems }
}

async function checkCandidate(gate, context) {
  const state = await checkoutState((argv) => gate.run("candidate", argv), gate.root, {
    ignored: true,
  })
  context.commit = state.commit
  context.candidateState = state
  const problems = state.problems.map((problem) => `the candidate has ${problem}`)
  if (context.gateState.problems.length > 0)
    problems.push(
      ...context.gateState.problems.map((problem) => `the gate's own checkout has ${problem}`),
    )
  return problems.length === 0
    ? { status: "passed", reason: `clean, complete checkout of ${state.commit}` }
    : { status: "failed", reason: problems.join("; ") }
}

/** The candidate must still be the same clean commit when the last check ends. */
async function recheckCandidate(gate, context, check) {
  // A candidate that failed at the start keeps that reason; only a clean start can change.
  if (check.status !== "passed") return check
  const state = await checkoutState((argv) => gate.run("candidate", argv), gate.root, {
    ignored: true,
  })
  const gateState =
    context.gateRoot === gate.root
      ? { commit: undefined, problems: [] }
      : await checkoutState((argv) => gate.run("gate", argv), context.gateRoot)
  if (gateState.commit !== context.gateState.commit || gateState.problems.length > 0)
    return {
      ...check,
      status: "failed",
      reason: `the gate's own checkout changed during the run: ${
        gateState.problems.join("; ") || `HEAD moved to ${gateState.commit}`
      }`,
    }
  if (state.commit === context.commit && state.problems.length === 0) return check
  return {
    ...check,
    status: "failed",
    reason: `the candidate changed during the run: ${
      state.commit === context.commit ? "" : `HEAD moved to ${state.commit}; `
    }${state.problems.join("; ")}`.replace(/; $/, ""),
  }
}

async function checkToolchain(gate) {
  const pinnedNode = (await readFile(join(gate.root, ".nvmrc"), "utf8")).trim()
  const pkg = JSON.parse(await readFile(join(gate.root, "package.json"), "utf8"))
  const pinnedPnpm = pkg.packageManager.replace(/^pnpm@/, "")
  const pnpm = await gate.run("toolchain", ["pnpm", "--version"])
  const problems = []
  if (process.version !== `v${pinnedNode}`)
    problems.push(`Node.js ${process.version} is running, .nvmrc pins ${pinnedNode}`)
  if (pnpm.stdout.trim() !== pinnedPnpm)
    problems.push(
      `pnpm ${pnpm.stdout.trim() || "missing"} is installed, packageManager pins ${pinnedPnpm}`,
    )
  return problems.length === 0
    ? { status: "passed", reason: `Node.js ${pinnedNode}, pnpm ${pinnedPnpm}` }
    : { status: "failed", reason: problems.join("; ") }
}

export async function checkDocs(_gate, context) {
  const findings = documentFindings({ ...context.texts, minimums: SUPPORTED_NODE_MINIMUMS })
  return findings.length === 0
    ? {
        status: "passed",
        reason: `version ${context.texts.pkg.version}, eosa ${EOSA_PIN.version} and Node.js ${SUPPORTED_NODE_MINIMUMS.map((minimum) => `^${minimum}`).join(" || ")} agree; the Quickstart lines and the Homebrew limitation are checked against behavior in their own checks`,
      }
    : { status: "failed", reason: findings.join("; ") }
}

/**
 * Every committed `release/<dir>/manifest.json` with the snapshot manifest schema. A published
 * snapshot leaves its manifest out, so it has none.
 */
export async function snapshotManifests(repo) {
  let entries
  try {
    entries = await readdir(join(repo, "release"), { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries.filter((candidate) => candidate.isDirectory())) {
    const path = join(repo, "release", entry.name, "manifest.json")
    const manifest = parseJson(await readFile(path, "utf8").catch(() => ""))
    if (manifest?.schema === SNAPSHOT_MANIFEST_SCHEMA) found.push(relative(repo, path))
  }
  return found.sort()
}

async function checkPublicTree(gate, context) {
  if (context.commit === undefined) return { status: "not_checked", reason: "no commit" }
  const manifests = await snapshotManifests(gate.root)
  if (manifests.length === 0)
    return {
      status: "not_checked",
      reason:
        "this tree has no public snapshot manifest; run the gate in the development repository",
    }
  // A second manifest could relax the markers; the gate does not choose between them.
  if (manifests.length > 1)
    return {
      status: "failed",
      reason: `more than one public snapshot manifest: ${manifests.join(", ")}; keep exactly one`,
    }
  const manifest = manifests[0]
  // The committed blob, so results judged with different markers cannot be merged.
  const blob = await gate.run("public-tree", [
    "git",
    "rev-parse",
    "--verify",
    "--quiet",
    `${context.commit}:${manifest}`,
  ])
  if (blob.code !== 0)
    return {
      status: "not_checked",
      reason: `this commit has no ${manifest}; run the gate in the development repository`,
    }
  context.snapshotManifest = { path: manifest, blob: blob.stdout.trim() }
  const out = join(await physicalTemp("goppi-gate-snapshot-"), "tree")
  try {
    const build = await gate.run(
      "public-tree",
      [
        process.execPath,
        "scripts/public-snapshot.mjs",
        "build",
        "--commit",
        context.commit,
        "--manifest",
        manifest,
        "--out",
        out,
      ],
      { timeoutMs: 10 * MINUTE },
    )
    const summary = parseJson(build.stdout)
    if (build.code === 0 && summary?.findings === 0)
      return {
        status: "passed",
        reason: `snapshot of ${summary.files} files, 0 findings, tree_digest ${summary.tree_digest}`,
        details: summary,
      }
    return {
      status: "failed",
      reason: `${summary?.findings ?? "unknown"} findings; ${describe("public-snapshot build", build)}`,
      details: summary,
    }
  } finally {
    await rm(dirname(out), { recursive: true, force: true })
  }
}

async function checkQuality(gate, context, options) {
  if (options.quality === "skip")
    return { status: "not_checked", reason: "skipped with --quality=skip" }
  if (options.quality === "local") {
    const full = await gate.run("quality", ["pnpm", "run", "quality:full"], {
      timeoutMs: 180 * MINUTE,
    })
    return full.code === 0
      ? {
          status: "passed",
          reason: `pnpm run quality:full passed in ${full.seconds}s; see ${full.log}`,
        }
      : { status: "failed", reason: describe("pnpm run quality:full", full) }
  }
  if (context.commit === undefined) return { status: "not_checked", reason: "no commit" }
  // Only these calls receive the GitHub token; every other command runs without it.
  const { GH_TOKEN, GITHUB_TOKEN } = process.env
  const github = (path) =>
    gate.run("quality", ["gh", "api", path], {
      env: { ...COMMAND_ENVIRONMENT, GH_TOKEN, GITHUB_TOKEN },
    })
  /** Every item of a paged list, or a reason it could not be read whole. */
  const list = async (path, key) => {
    const items = []
    for (let page = 1; ; page += 1) {
      const response = await github(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      )
      const body = parseJson(response.stdout)
      if (
        response.code !== 0 ||
        !Array.isArray(body?.[key]) ||
        !Number.isInteger(body.total_count) ||
        page > 100
      )
        return { error: describe(`gh api ${path}`, response) }
      items.push(...body[key])
      if (items.length >= body.total_count || body[key].length === 0)
        return items.length === body.total_count
          ? { items }
          : { error: `${path} listed ${items.length} of ${body.total_count} entries` }
    }
  }
  const runs = await list(
    `repos/{owner}/{repo}/actions/runs?head_sha=${context.commit}`,
    "workflow_runs",
  )
  if (runs.error !== undefined)
    return {
      status: "not_checked",
      reason: `could not read GitHub Actions runs (${runs.error}); use --quality=local to run the full gate here`,
    }
  const entries = []
  for (const run of runs.items.filter(
    (candidate) => candidate.path === ".github/workflows/ci.yml",
  )) {
    const jobs = await list(
      `repos/{owner}/{repo}/actions/runs/${run.id}/jobs?filter=latest`,
      "jobs",
    )
    if (jobs.error !== undefined)
      return { status: "not_checked", reason: `reading jobs of CI run ${run.id}: ${jobs.error}` }
    // A rerun replaces a failed attempt's jobs in the latest view; keep the earlier attempts too.
    const earlier = []
    for (let attempt = 1; attempt < (run.run_attempt ?? 1); attempt += 1) {
      const attemptJobs = await list(
        `repos/{owner}/{repo}/actions/runs/${run.id}/attempts/${attempt}/jobs`,
        "jobs",
      )
      if (attemptJobs.error !== undefined)
        return {
          status: "not_checked",
          reason: `reading attempt ${attempt} of CI run ${run.id}: ${attemptJobs.error}`,
        }
      earlier.push({ attempt, jobs: attemptJobs.items })
    }
    entries.push({ run, jobs: jobs.items, earlier })
  }
  const verdict = evaluateCiRuns(entries)
  return verdict.status === "not_checked" && entries.length === 0
    ? {
        status: "not_checked",
        reason: `no CI run exists for ${context.commit}; dispatch the CI workflow with profile full (or acceptance) on this commit, or use --quality=local`,
      }
    : verdict
}

const PACK_SCRIPT = fileURLToPath(new URL("./pack-release.mjs", import.meta.url))

/**
 * The tarball, built and packed once by scripts/pack-release.mjs, the file the release workflow
 * runs, so every check reads the bytes that `npm publish` would receive.
 */
async function packOnce(gate, context) {
  if (context.pack !== undefined) return context.pack
  const directory = await physicalTemp("goppi-gate-pack-")
  context.cleanup.push(directory)
  const pack = await gate.run(
    "pack",
    [process.execPath, PACK_SCRIPT, "--pack-destination", directory],
    { timeoutMs: 15 * MINUTE },
  )
  context.pack = await packedTarball(directory, pack, await snapshotManifests(gate.root))
  if (context.pack.error === undefined) return context.pack
  context.pack.error = `${context.pack.error}; ${describe("scripts/pack-release.mjs", pack)}`
  return context.pack
}

/**
 * The tarball the pack script reported, or why it cannot be used: the script must have run the
 * release's pack command and written exactly the one tarball it names, with the SHA-256 it names.
 * In a tree with a public snapshot manifest, the script must also have checked the tarball with it.
 */
export async function packedTarball(directory, pack, manifests = []) {
  const packed = parseJson(pack.stdout.trim().split("\n").at(-1) ?? "")
  const files = (await readdir(directory)).filter((name) => name.endsWith(".tgz"))
  if (pack.code !== 0 || packed === undefined) return { error: "the pack failed" }
  if (packed.command !== PACK_COMMAND.join(" "))
    return { error: `the tarball was packed with ${packed.command}, not ${PACK_COMMAND.join(" ")}` }
  if (
    manifests.length > 0 &&
    (packed.public_check?.findings !== 0 ||
      !(packed.public_check.files > 0) ||
      packed.public_check.manifest !== manifests[0])
  )
    return { error: `the tarball did not pass the public check with ${manifests[0]}` }
  if (files.length !== 1 || files[0] !== packed.name)
    return { error: `the pack wrote ${files.join(", ") || "no tarball"}, reported ${packed.name}` }
  const tarball = join(directory, files[0])
  const sha256 = createHash("sha256")
    .update(await readFile(tarball))
    .digest("hex")
  if (sha256 !== packed.sha256)
    return { error: `${files[0]} has SHA-256 ${sha256}, the pack reported ${packed.sha256}` }
  return { tarball, name: files[0], sha256, command: packed.command, npm: packed.npm }
}

/**
 * The Node.js executable to use for one supported major, given as a number or as the string that
 * SUPPORTED_NODE_MAJORS holds: an explicit --node, or this process.
 */
function nodeForMajor(major, options) {
  const majorOf = (version) => Number(version.split(".")[0])
  for (const path of options.nodes) {
    const probe = spawnSync(path, ["-p", "process.versions.node"], { encoding: "utf8" })
    if (probe.status === 0 && majorOf(probe.stdout.trim()) === Number(major))
      return { path, version: probe.stdout.trim() }
  }
  if (majorOf(process.versions.node) === Number(major))
    return { path: process.execPath, version: process.versions.node }
  return undefined
}

function consumerEnvironment(home, nodeDirectory) {
  return {
    HOME: home,
    PATH: `${nodeDirectory}:${process.env.PATH ?? ""}`,
    TMPDIR: home,
    LANG: process.env.LANG ?? "C.UTF-8",
    npm_config_userconfig: join(home, ".npmrc"),
    npm_config_cache: join(home, "npm-cache"),
    npm_config_update_notifier: "false",
  }
}

async function checkInstall(gate, context, major, options) {
  const id = `install-node-${major}`
  const node = nodeForMajor(major, options)
  if (node === undefined)
    return {
      status: "not_checked",
      reason: `no Node.js ${major} executable; pass one with --node <path>`,
    }
  const pack = await packOnce(gate, context)
  if (pack.error !== undefined) return { status: "failed", reason: pack.error }
  const root = await physicalTemp(`goppi-gate-node${major}-`)
  context.cleanup.push(root)
  const home = join(root, "home")
  const consumer = join(root, "consumer")
  const project = join(root, "project")
  await Promise.all([home, consumer, project].map((path) => mkdir(path)))
  await writeFile(join(home, ".npmrc"), "")
  const env = consumerEnvironment(home, dirname(node.path))
  const goppi = join(consumer, "node_modules", ".bin", "goppi")
  const steps = [
    ["npm init", ["npm", "init", "--yes"], consumer],
    [
      "npm install",
      ["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", pack.tarball],
      consumer,
    ],
  ]
  for (const [step, argv, cwd] of steps) {
    const outcome = await gate.run(id, argv, { cwd, env, timeoutMs: 10 * MINUTE })
    if (outcome.code !== 0) return { status: "failed", reason: describe(step, outcome) }
  }
  const pkg = context.texts.pkg
  const version = await gate.run(id, [goppi, "--version"], { cwd: project, env })
  const code = versionLineCode(version.stdout.trim(), pkg.name, pkg.version)
  // An installed package always has a code number; "unknown" or none is a fault of the package.
  if (version.code !== 0 || !/^[0-9a-f]{12}$/.test(code ?? ""))
    return {
      status: "failed",
      reason: `goppi --version printed "${version.stdout.trim()}", expected "${pkg.name} ${pkg.version} (code <12 hex digits>)"; ${describe("goppi --version", version)}`,
    }
  const help = await gate.run(id, [goppi, "--help"], { cwd: project, env })
  if (
    help.code !== 0 ||
    !help.stdout.startsWith("goppi <command> [options]") ||
    !/^\s+try$/m.test(help.stdout)
  )
    return {
      status: "failed",
      reason: `goppi --help did not list the commands; ${describe("goppi --help", help)}`,
    }
  const tryRun = await gate.run(id, [goppi, "try", "--human"], {
    cwd: project,
    env,
    timeoutMs: 10 * MINUTE,
  })
  const expected = quickstartLines(context.texts.readme)
  if (tryRun.code !== 0 || !tryRun.stdout.includes(`${expected[0]}\n${expected[1]}\n`))
    return {
      status: "failed",
      reason: `goppi try --human did not print the README's two result lines; ${describe("goppi try --human", tryRun)}`,
    }
  const report = await gate.run(id, [goppi, "report", "--run", "try-1", "--human"], {
    cwd: join(project, "goppi-try"),
    env,
  })
  if (report.code !== 0)
    return { status: "failed", reason: describe("goppi report --run try-1", report) }
  context.installs.push({ major, node, consumer, goppi, project, env })
  return {
    status: "passed",
    reason: `${pack.name} (sha256 ${pack.sha256}, ${pack.command} with npm ${pack.npm}) on Node.js ${node.version}: --version, --help, try --human and report passed`,
    details: {
      tarball: pack.name,
      sha256: pack.sha256,
      command: pack.command,
      npm: pack.npm,
      node: node.version,
    },
  }
}

/**
 * Why the eosa commit's pins do not name the candidate, or undefined when they do. `pinsText`
 * is EOSA_TARBALL_PINS at `pin.commit`. Only pre-0.0.5 pins may use the fixture hash.
 */
export function eosaPinProblem(pinsText, sha256, pin, candidate) {
  const pins = parseJson(pinsText)
  if (pins === null || typeof pins !== "object" || Array.isArray(pins))
    return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} is not a pins object`
  if (Object.hasOwn(pins, "release")) {
    const release = pins.release
    if (release === null || typeof release !== "object" || Array.isArray(release))
      return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has an invalid release pin`
    if (release.goppi_version !== candidate.version)
      return `eosa commit ${pin.commit} pins goppi version ${String(release.goppi_version)} in ${EOSA_TARBALL_PINS}, but the candidate is ${candidate.version}`
    if (
      typeof release.tarball_sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(release.tarball_sha256)
    )
      return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has an invalid release.tarball_sha256`
    if (typeof release.source_commit !== "string" || !/^[0-9a-f]{40}$/.test(release.source_commit))
      return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has an invalid release.source_commit`
    if (release.source_commit !== candidate.commit)
      return `eosa commit ${pin.commit} pins goppi source commit ${release.source_commit} in ${EOSA_TARBALL_PINS}, but the candidate is ${candidate.commit}`
    if (release.tarball_sha256 !== sha256)
      return `eosa commit ${pin.commit} pins goppi tarball ${release.tarball_sha256} in ${EOSA_TARBALL_PINS}, but the gate packed ${sha256}; pass the eosa commit that pins this tarball with --eosa-ref`
    return undefined
  }
  if (candidate.version !== "0.0.3" && candidate.version !== "0.0.4")
    return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has no release pin for goppi ${candidate.version}`
  const pinned = pins.goppi_tarball_sha256
  if (typeof pinned !== "string" || !/^[0-9a-f]{64}$/.test(pinned))
    return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has no goppi_tarball_sha256`
  if (pinned !== sha256)
    return `eosa commit ${pin.commit} pins goppi tarball ${pinned} in ${EOSA_TARBALL_PINS}, but the gate packed ${sha256}; pass the eosa commit that pins this tarball with --eosa-ref`
  return undefined
}

/**
 * Why the eosa commit's release pin does not record this goppi's exchange contract digest, or
 * undefined when it matches. Kept separate from `eosaPinProblem` so version pinning evolves
 * independently. Pre-0.0.5 pins without `release` do not record a contract digest.
 */
export function eosaContractPinProblem(pinsText, contractSha256, pin, candidate) {
  try {
    return parsedEosaContractPinProblem(
      parseContractJsonText(pinsText),
      contractSha256,
      pin,
      candidate,
    )
  } catch (error) {
    return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} is not a pins object: ${error.message}`
  }
}

function parsedEosaContractPinProblem(pins, contractSha256, pin, candidate) {
  if (pins === null || typeof pins !== "object" || Array.isArray(pins))
    return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} is not a pins object`
  if (!Object.hasOwn(pins, "release")) {
    if (candidate.version === "0.0.3" || candidate.version === "0.0.4") return undefined
    return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has no release pin for goppi ${candidate.version}`
  }
  const release = pins.release
  if (release === null || typeof release !== "object" || Array.isArray(release))
    return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has an invalid release pin`
  const remedy =
    !Object.hasOwn(release, "exchange_contract_path") &&
    !Object.hasOwn(release, "exchange_contract_sha256")
      ? "add both fields to eosa's release pin with scripts/goppi_release_pin.py refresh --contract using the original candidate inputs"
      : "restore the contract fields from eosa's reviewed release pin"
  if (!isSafeRelativePath(release.exchange_contract_path))
    return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has no valid release.exchange_contract_path; ${remedy}`
  if (!isContractDigest(release.exchange_contract_sha256))
    return `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has no valid release.exchange_contract_sha256; ${remedy}`
  if (release.exchange_contract_sha256 !== contractSha256)
    return `eosa commit ${pin.commit} pins goppi exchange contract ${release.exchange_contract_sha256} in ${EOSA_TARBALL_PINS}, but this goppi has ${contractSha256}; pass the eosa commit that pins this goppi's exchange contract with --eosa-ref`
  return undefined
}

/** The pip direct-reference requirements for `pin.repository` at `pin.commit`. */
export function eosaPipRequirements(pin) {
  const requirement = `git+${pin.repository}@${pin.commit}`
  return [`eosa-core @ ${requirement}#subdirectory=packages/eosa-core`, `eosa @ ${requirement}`]
}

/**
 * Why the installed eosa packages reported by `pip freeze` do not match `pin`, or undefined when
 * both `eosa` and `eosa-core` were installed from `pin.repository` at `pin.commit`.
 */
export function eosaInstalledProblem(pipFreezeText, pin) {
  const expectedRepo = pin.repository.replace(/\.git$/, "")
  const lines = pipFreezeText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (const [label, pattern, subdirectory] of [
    [
      "eosa-core",
      /^eosa[-_]core\s+@\s+git\+([^@#\s]+)@([0-9a-f]{40})(?:#([^\s]+))?$/i,
      "packages/eosa-core",
    ],
    ["eosa", /^eosa\s+@\s+git\+([^@#\s]+)@([0-9a-f]{40})(?:#([^\s]+))?$/i, undefined],
  ]) {
    const match = lines.map((line) => pattern.exec(line)).find((found) => found !== null)
    if (match === undefined)
      return `pip freeze does not report ${label} installed from git at commit ${pin.commit}`
    const repo = match[1].replace(/\.git$/, "")
    const commit = match[2]
    const fragment = match[3] ?? ""
    if (repo !== expectedRepo)
      return `installed ${label} came from ${repo}, expected ${expectedRepo}`
    if (commit !== pin.commit)
      return `installed ${label} is at commit ${commit}, expected ${pin.commit}`
    if (subdirectory !== undefined && !fragment.split("&").includes(`subdirectory=${subdirectory}`))
      return `installed ${label} did not come from subdirectory ${subdirectory}`
  }
  return undefined
}

async function checkEosaContractPin(gate, source, parsedPins, pin, candidate) {
  const local = await readSafeRegularFile(join(gate.root, "fixtures"), CONTRACT_PATH, {
    maxBytes: MAX_CONTRACT_BYTES,
  })
  if (local.problem !== undefined) return `cannot read fixtures/${local.problem}`
  try {
    parseContractJson(local.bytes)
  } catch (error) {
    return `cannot read fixtures/${CONTRACT_PATH}: ${error.message}`
  }
  const contractSha256 = contractDigest(local.bytes)
  const contractProblem = parsedEosaContractPinProblem(parsedPins, contractSha256, pin, candidate)
  if (contractProblem !== undefined) return contractProblem
  if (parsedPins && Object.hasOwn(parsedPins, "release")) {
    const contractRelPath = `fixtures/conformance/goppi-execution-v2/${parsedPins.release.exchange_contract_path}`
    const treeEntry = await gate.run("eosa", [
      "git",
      "-C",
      source,
      "ls-tree",
      pin.commit,
      "--",
      contractRelPath,
    ])
    const treeLines = treeEntry.stdout.split("\n").filter(Boolean)
    const treeMatch =
      treeLines.length === 1 ? /^100644 blob [0-9a-f]{40}\t(.+)$/.exec(treeLines[0]) : null
    if (treeEntry.code !== 0 || treeMatch === null || treeMatch[1] !== contractRelPath)
      return `${contractRelPath} at eosa commit ${pin.commit} is missing or not a regular file; restore the pinned index in eosa and pass that commit with --eosa-ref`
    const pinnedShow = spawnSync(
      "git",
      ["-C", source, "show", `${pin.commit}:${contractRelPath}`],
      {
        env: COMMAND_ENVIRONMENT,
        maxBuffer: MAX_CONTRACT_BYTES + 1,
      },
    )
    if (pinnedShow.stdout?.byteLength > MAX_CONTRACT_BYTES)
      return `${contractRelPath} at eosa commit ${pin.commit}: exceeds ${MAX_CONTRACT_BYTES} bytes`
    if (pinnedShow.status !== 0 || !Buffer.isBuffer(pinnedShow.stdout)) {
      const detail =
        pinnedShow.stderr?.toString("utf8").trim() ||
        pinnedShow.error?.message ||
        `exit ${pinnedShow.status}`
      return `git show ${contractRelPath} failed: ${detail}`
    }
    // Matching the digest binds the pinned bytes to the local index checked above.
    const pinnedDigest = contractDigest(pinnedShow.stdout)
    if (pinnedDigest !== contractSha256)
      return `${contractRelPath} at eosa commit ${pin.commit} has ${pinnedDigest}, not this goppi's ${contractSha256}; restore the pinned index in eosa and pass that commit with --eosa-ref`
  }
}

/** `goppi run export-paired` of one run in the Quickstart project, in the given format. */
async function exportPaired(gate, { install, root }, { run, format }) {
  const exchange = join(root, `export-${format}`)
  const outcome = await gate.run(
    "eosa",
    [
      install.goppi,
      "run",
      "export-paired",
      "--run",
      run,
      "--output",
      exchange,
      // v1 is the default, and no other check of the gate exports without the flag.
      ...(format === "v1"
        ? []
        : ["--exchange-format", format, "--assignment-salt-output", join(root, `salt-${format}`)]),
      "--json",
    ],
    { cwd: join(install.project, "goppi-try"), env: install.env },
  )
  const result = parseJson(outcome.stdout)
  // Read back what goppi says it wrote: another format would pass for the one under test.
  return outcome.code === 0 && result?.status === "success" && result.data?.format === format
    ? { exchange, data: result.data, format }
    : { problem: describe(`goppi run export-paired (${format})`, outcome) }
}

/**
 * Why goppi's own verifier does not accept the files as the export that goppi reported, or undefined
 * when it does. The manifest digest and the row count tie the files to the run that was exported.
 */
async function exportedFilesProblem(gate, { install, root }, { exchange, data, format }) {
  const verify = await gate.run(
    "eosa",
    [install.goppi, "run", "verify-paired", "--input", exchange, "--json"],
    { cwd: root, env: install.env },
  )
  const found = parseJson(verify.stdout)?.data
  return verify.code === 0 &&
    found?.status === "valid" &&
    found.format === format &&
    typeof found.manifest_digest === "string" &&
    found.manifest_digest === data.manifest_digest &&
    found.row_count > 0 &&
    found.row_count === data.row_count
    ? undefined
    : `goppi run verify-paired on the ${format} export returned status ${found?.status}, format ${found?.format}, manifest ${found?.manifest_digest}, ${found?.row_count ?? "no"} rows, but goppi exported manifest ${data.manifest_digest} with ${data.row_count ?? "no"} rows; ${describe("goppi run verify-paired", verify)}`
}

/**
 * Why eosa's `check-result` answer does not confirm the exported result, or undefined when it does.
 * `recorded` is `paired/result.json` and `manifestSha256` the outer manifest's hash, both read by
 * the gate itself, so an answer about other bytes or with another conclusion does not pass.
 */
export function resultCheckProblem(answer, { recorded, manifestSha256, goppi, eosa }) {
  if (answer === null || typeof answer !== "object" || Array.isArray(answer))
    return "eosa check-result printed no JSON object"
  const expected = {
    schema: "eosa.result_check.v1",
    status: "passed",
    conclusion: "human_review_required",
    conclusion_reason: null,
    "checker.name": "eosa",
    "checker.version": eosa,
    "manifest.reference": "matched",
    "manifest.sha256": manifestSha256,
    "goppi.version": goppi,
    human_review: "required",
    merge_authorized: false,
  }
  for (const side of ["goppi", "recomputed"])
    for (const field of ["result", "reason", "stage"])
      expected[`${side}.${field}`] = recorded?.[field]
  for (const [path, value] of Object.entries(expected)) {
    const found = path.split(".").reduce((node, key) => node?.[key], answer)
    // A field that the record itself lacks must not agree with one that the answer lacks.
    if (value === undefined) return `the exported paired/result.json has no ${path.split(".")[1]}`
    if (found !== value)
      return `eosa check-result returned ${path} ${JSON.stringify(found)}, expected ${JSON.stringify(value)}`
  }
  for (const field of ["differences", "reasons"])
    if (!Array.isArray(answer[field]) || answer[field].length > 0)
      return `eosa check-result returned ${field} ${JSON.stringify(answer[field])}, expected none`
  return undefined
}

/**
 * The Quickstart run in format v4, the only one that goppi exports for a sealed comparison: eosa
 * calculates its result again and must get the recorded one, and goppi's own verifier must accept it.
 */
async function checkResultExport(gate, { eosa, install, root, versions }) {
  const exported = await exportPaired(gate, { install, root }, { run: "try-1", format: "v4" })
  if (exported.problem !== undefined) return exported
  const { exchange } = exported
  let manifest
  let recorded
  try {
    manifest = await readFile(join(exchange, "manifest.json"))
    recorded = parseJson(await readFile(join(exchange, "paired", "result.json"), "utf8"))
  } catch (error) {
    return { problem: `cannot read the v4 export: ${error.message}` }
  }
  const manifestSha256 = createHash("sha256").update(manifest).digest("hex")
  if (exported.data.manifest_digest !== `sha256:${manifestSha256}`)
    return {
      problem: `goppi run export-paired (v4) reported manifest ${exported.data.manifest_digest}, but the export's manifest.json is sha256:${manifestSha256}`,
    }
  const check = await gate.run(
    "eosa",
    [
      eosa,
      "check-result",
      "--exchange",
      exchange,
      "--expected-manifest-sha256",
      manifestSha256,
      "--json",
    ],
    { cwd: root, env: install.env, timeoutMs: 10 * MINUTE },
  )
  await writeFile(join(gate.out, "eosa-check-v4.json"), check.stdout)
  const problem =
    check.code !== 0
      ? "eosa did not check the v4 export"
      : resultCheckProblem(parseJson(check.stdout), {
          recorded,
          manifestSha256,
          ...versions,
        })
  if (problem !== undefined)
    return { problem: `${problem}; ${describe("eosa check-result", check)}` }
  const filesProblem = await exportedFilesProblem(gate, { install, root }, exported)
  if (filesProblem !== undefined) return { problem: filesProblem }
  return {
    reviews: [
      `v4 export: eosa calculated the recorded result (${recorded.result}, ${recorded.reason}, ${recorded.stage}) again, goppi's verifier accepted ${exported.data.row_count} rows`,
    ],
  }
}

/** The plan of the self-improvement gate that `goppi try` leaves in its project unused. */
const GATE_PLAN = ".goppi/examples/local/better/native-plan-authoring.json"

/**
 * Formats v1 and v2. goppi refuses them for the Quickstart's sealed comparison and still writes them
 * for a run of the self-improvement gate, so the gate makes one with the installed goppi: no model,
 * about a minute. eosa must read both and accept the installed goppi's verifier report.
 */
async function checkTrajectoryExports(gate, { eosa, install, root }) {
  const cwd = join(install.project, "goppi-try")
  const sealed = await gate.run(
    "eosa",
    [
      install.goppi,
      "config",
      "plan",
      "seal",
      "--spec",
      GATE_PLAN,
      "--for-self-improvement-gate",
      "--json",
    ],
    { cwd, env: install.env },
  )
  const plan = parseJson(sealed.stdout)?.alias
  if (sealed.code !== 0 || typeof plan !== "string")
    return { problem: describe(`goppi config plan seal --spec ${GATE_PLAN}`, sealed) }
  const cycle = await gate.run(
    "eosa",
    [
      install.goppi,
      "cycle",
      "--plan",
      plan,
      "--run",
      "gate-1",
      "--for-self-improvement-gate",
      "--json",
    ],
    { cwd, env: install.env, timeoutMs: 10 * MINUTE },
  )
  const ran = parseJson(cycle.stdout)
  if (cycle.code !== 0 || ran?.status !== "success")
    return { problem: describe("goppi cycle --run gate-1", cycle) }
  // The Quickstart's result lines were checked at installation. This run needs its own check: the
  // example is `better`, and a busy computer can leave pairs without an outcome.
  const { comparison_result: result, accounting } = ran.data ?? {}
  if (result !== "better" || accounting?.missing !== 0 || !(accounting.paired > 0))
    return {
      problem: `goppi cycle --run gate-1 ended as ${result} with ${accounting?.paired ?? "no"} complete and ${accounting?.missing ?? "no"} missing pairs, expected better with none missing; ${describe("goppi cycle", cycle)}`,
    }
  const reviews = []
  for (const [format, review] of [
    ["v1", "goppi_trajectory_review.v3"],
    ["v2", "goppi_trajectory_review.v4"],
  ]) {
    const exported = await exportPaired(gate, { install, root }, { run: "gate-1", format })
    if (exported.problem !== undefined) return exported
    if (exported.data.row_count !== 2 * accounting.paired)
      return {
        problem: `goppi run export-paired (${format}) wrote ${exported.data.row_count} rows for ${accounting.paired} pairs`,
      }
    const audit = await gate.run(
      "eosa",
      [
        eosa,
        "audit-trajectory",
        "--exchange",
        exported.exchange,
        "--goppi-executable",
        install.goppi,
        "--json",
      ],
      { cwd: root, env: install.env, timeoutMs: 10 * MINUTE },
    )
    const answer = parseJson(audit.stdout)
    await writeFile(join(gate.out, `eosa-audit-${format}.json`), audit.stdout)
    const trust = answer?.trust_scope
    if (
      audit.code !== 0 ||
      answer?.schema !== review ||
      answer?.state !== "analyzed" ||
      trust?.verifier_report_state !== "report_accepted" ||
      trust?.content_closure !== "verifier_reported_valid" ||
      trust?.verifier_source !== "operator_configured_executable" ||
      answer?.populations?.paired_rows !== exported.data.row_count
    )
      return {
        problem: `eosa audit-trajectory on the ${format} export returned ${answer?.schema ?? "no result"}, state ${answer?.state}, verifier report ${trust?.verifier_report_state}, closure ${trust?.content_closure}, verifier source ${trust?.verifier_source}, ${answer?.populations?.paired_rows ?? "no"} of ${exported.data.row_count} paired rows; ${describe("eosa audit-trajectory", audit)}`,
      }
    const filesProblem = await exportedFilesProblem(gate, { install, root }, exported)
    if (filesProblem !== undefined) return { problem: filesProblem }
    reviews.push(
      `${format} export: ${review} analyzed over ${answer.populations.paired_rows} paired rows, goppi's verifier report accepted, closure valid`,
    )
  }
  return { reviews }
}

/**
 * What the installed eosa says about the exports of the installed goppi: `{ reviews }`, one line per
 * format, or `{ problem }` for the first one that does not hold.
 */
export async function checkExports(gate, input) {
  const reviews = []
  for (const check of [checkResultExport, checkTrajectoryExports]) {
    const outcome = await check(gate, input)
    if (outcome.problem !== undefined) return outcome
    reviews.push(...outcome.reviews)
  }
  return { reviews }
}

async function checkEosa(gate, context, options) {
  const pin = options.eosa
  // eosa tests one goppi tarball; a pin for other bytes says nothing about this one.
  const pack = await packOnce(gate, context)
  if (pack.error !== undefined)
    return { status: "not_checked", reason: `no tarball to compare with eosa's pin: ${pack.error}` }
  const root = await physicalTemp("goppi-gate-eosa-")
  context.cleanup.push(root)
  const source = join(root, "source")
  for (const [step, argv] of [
    ["git init", ["git", "init", "--quiet", source]],
    [
      "git fetch eosa",
      ["git", "-C", source, "fetch", "--quiet", "--depth=1", pin.repository, pin.commit],
    ],
  ]) {
    const outcome = await gate.run("eosa", argv, { timeoutMs: 10 * MINUTE })
    if (outcome.code !== 0) return { status: "failed", reason: describe(step, outcome) }
  }
  const pins = await gate.run(
    "eosa",
    ["git", "-C", source, "show", `${pin.commit}:${EOSA_TARBALL_PINS}`],
    { rawStdoutLimit: MAX_CONTRACT_BYTES },
  )
  const unavailable = "Cannot check the exchange contract pin without readable release pins."
  if (pins.code !== 0)
    return {
      status: "failed",
      reason: `${describe(`git show ${EOSA_TARBALL_PINS}`, pins)}. ${unavailable}`,
    }
  if (pins.stdoutTooLarge)
    return {
      status: "failed",
      reason: `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} exceeds ${MAX_CONTRACT_BYTES} bytes. ${unavailable}`,
    }
  let pinsText
  try {
    pinsText = decodeContractText(pins.stdout)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    return {
      status: "failed",
      reason: `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} is not UTF-8. ${unavailable}`,
    }
  }
  let parsedPins
  try {
    parsedPins = parseContractJsonText(pinsText)
  } catch (error) {
    return {
      status: "failed",
      reason: `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} is not a pins object: ${error.message}. ${unavailable}`,
    }
  }
  const candidate = {
    version: context.texts.pkg.version,
    commit: context.commit,
  }
  let pinProblem
  try {
    pinProblem = eosaPinProblem(pinsText, pack.sha256, pin, candidate)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    pinProblem = `${EOSA_TARBALL_PINS} at eosa commit ${pin.commit} has an invalid release pin: ${error.message}`
  }
  const contractProblem = await checkEosaContractPin(gate, source, parsedPins, pin, candidate)
  const problems = [...new Set([pinProblem, contractProblem])].filter(
    (problem) => problem !== undefined,
  )
  if (problems.length > 0) return { status: "failed", reason: problems.join(". ") }
  const install = context.installs.at(-1)
  if (install === undefined)
    return { status: "not_checked", reason: "no installed goppi passed its Quickstart" }
  const python = await gate.run("eosa", [
    "python3",
    "-c",
    "import sys; print('%d.%d' % sys.version_info[:2])",
  ])
  const [pyMajor, pyMinor] = python.stdout.trim().split(".").map(Number)
  if (python.code !== 0 || pyMajor !== 3 || pyMinor < 12)
    return {
      status: "not_checked",
      reason: `eosa needs Python 3.12 or newer; ${describe("python3", python)}`,
    }
  const venv = join(root, "venv")
  const venvSetup = await gate.run("eosa", ["python3", "-m", "venv", venv])
  if (venvSetup.code !== 0)
    return { status: "not_checked", reason: describe("python3 -m venv", venvSetup) }
  const pip = await gate.run(
    "eosa",
    [
      join(venv, "bin", "python"),
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--no-input",
      ...eosaPipRequirements(pin),
    ],
    { timeoutMs: 10 * MINUTE },
  )
  if (pip.code !== 0) return { status: "failed", reason: describe("pip install eosa", pip) }
  const freeze = await gate.run("eosa", [join(venv, "bin", "python"), "-m", "pip", "freeze"])
  if (freeze.code !== 0) return { status: "failed", reason: describe("pip freeze", freeze) }
  const installedProblem = eosaInstalledProblem(freeze.stdout, pin)
  if (installedProblem !== undefined) return { status: "failed", reason: installedProblem }
  const eosa = join(venv, "bin", "eosa")
  const version = await gate.run("eosa", [eosa, "--version"])
  const code = versionLineCode(version.stdout.trim(), "eosa", pin.version)
  // eosa 0.0.6 prints no code number. The eosa that this gate installed never has an unknown one.
  if (code === undefined || code === "unknown")
    return {
      status: "failed",
      reason: `eosa --version printed "${version.stdout.trim()}" at commit ${pin.commit}, expected eosa ${pin.version}, without a code number or with a known one`,
    }
  const { problem: exportProblem, reviews } = await checkExports(gate, {
    eosa,
    install,
    root,
    versions: { goppi: context.texts.pkg.version, eosa: pin.version },
  })
  if (exportProblem !== undefined) return { status: "failed", reason: exportProblem }
  return {
    status: "passed",
    reason: `eosa ${pin.version} from ${pin.repository} commit ${pin.commit}, which pins this tarball (sha256 ${pack.sha256}); ${reviews.join("; ")}`,
    details: {
      pin,
      pinned_tarball_sha256: pack.sha256,
      pip_freeze: freeze.stdout.trim().split("\n"),
      reviews,
    },
  }
}

/**
 * Whether the eosa commit that accepted the exchange contract is merged and in the eosa release.
 * It reads Git history, without file contents, because the GitHub API limits unauthenticated
 * reads and the Linux run has no token. An unreadable eosa is not_checked, never a pass.
 */
export async function checkEosaAcceptance(gate, _context, options) {
  const { commit, problem } = await acceptedEosaCommit(join(gate.root, "fixtures"))
  if (problem !== undefined) return { status: "failed", reason: problem }
  const pin = options.eosa
  const root = await physicalTemp("goppi-gate-eosa-history-")
  try {
    // A fetch took 2 to 8 seconds on 2026-12-22. It must not wait for a password.
    const git = (...args) =>
      gate.run("eosa-acceptance", ["git", "-C", root, ...args], {
        env: { ...COMMAND_ENVIRONMENT, GIT_TERMINAL_PROMPT: "0" },
        timeoutMs: 2 * MINUTE,
      })
    const init = await git("init", "--quiet")
    if (init.code !== 0) return { status: "not_checked", reason: describe("git init", init) }
    const places = []
    for (const [name, ref] of [
      ["eosa main", "refs/heads/main"],
      ["the eosa commit under test", pin.commit],
    ]) {
      // Version 2 lets Git ask for a commit by its ID and get "not our ref" when there is none.
      const fetched = await git(
        "-c",
        "protocol.version=2",
        "fetch",
        "--quiet",
        "--no-tags",
        "--filter=tree:0",
        pin.repository,
        ref,
      )
      if (fetched.code !== 0) {
        // The server answered, and it has no such commit.
        const absent = (await readFile(join(gate.out, fetched.log), "utf8")).includes("not our ref")
        return absent
          ? { status: "failed", reason: `${pin.repository} has no commit ${ref}` }
          : {
              status: "not_checked",
              reason: `cannot read ${name}; ${describe("git fetch", fetched)}`,
            }
      }
      const history = await git("rev-list", "FETCH_HEAD")
      if (history.code !== 0)
        return {
          status: "not_checked",
          reason: `cannot read ${name}; ${describe("git rev-list", history)}`,
        }
      const commits = history.stdout.trim().split("\n")
      if (!commits.includes(commit))
        return {
          status: "failed",
          reason: `eosa commit ${commit}, which fixtures/${ACCEPTANCE_PATH} names, is not in the history of ${name} (${commits[0]})`,
        }
      places.push(`${name} (${commits[0]})`)
    }
    return {
      status: "passed",
      reason: `eosa commit ${commit}, which accepted the exchange contract, is in the history of ${places.join(" and ")}`,
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** Homebrew's own node on macOS, which loads libnode from beside itself. */
async function homebrewNode() {
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    try {
      const path = realpathSync(candidate)
      if (path.includes("/Cellar/node")) return path
    } catch {}
  }
  return undefined
}

async function checkHomebrewNode(gate, context) {
  if (process.platform !== "darwin")
    return { status: "not_checked", reason: "the limitation concerns macOS; run the gate on macOS" }
  const node = await homebrewNode()
  if (node === undefined)
    return { status: "not_checked", reason: "no Homebrew node is installed on this Mac" }
  const install = context.installs.at(-1)
  if (install === undefined)
    return { status: "not_checked", reason: "no installed goppi passed its Quickstart" }
  const project = await physicalTemp("goppi-gate-homebrew-")
  context.cleanup.push(project)
  const cli = join(install.consumer, "node_modules", "@ntts9990", "goppi", "dist", "cli.mjs")
  const attempt = await gate.run("homebrew-node", [node, cli, "try", "--json"], {
    cwd: project,
    env: install.env,
  })
  const result = parseJson(attempt.stdout)
  const written = await readdir(project)
  const listed = changelogListsHomebrewLimitation(
    context.texts.changelog,
    context.texts.pkg.version,
  )
  const verdict = homebrewVerdict({
    exitCode: attempt.code,
    failureCode: result?.failure_code,
    written: written.length,
    listed,
    version: context.texts.pkg.version,
  })
  return verdict.status === "failed"
    ? { ...verdict, reason: `${verdict.reason}; see ${attempt.log}` }
    : verdict
}

/**
 * Whether Homebrew's node behaves as the version's CHANGELOG says. The limitation belongs to
 * 0.0.2: while the known limitations list it, goppi must refuse that node before writing anything;
 * once a version lifts it and stops listing it, `goppi try` must succeed with that node.
 */
export function homebrewVerdict({ exitCode, failureCode, written, listed, version }) {
  const locationRefusal = failureCode === "NODE_EXECUTABLE_LOCATION_DEPENDENT"
  if (listed && locationRefusal && exitCode === 3 && written === 0)
    return {
      status: "passed",
      reason: `Homebrew node is refused with NODE_EXECUTABLE_LOCATION_DEPENDENT before anything is written, as the CHANGELOG's known limitations for ${version} say`,
    }
  // Without the limitation, the Quickstart must run with that node, not merely avoid the code.
  if (!listed && exitCode === 0 && failureCode === undefined)
    return {
      status: "passed",
      reason: `goppi try runs with Homebrew node, and the CHANGELOG for ${version} lists no limitation for it`,
    }
  if (failureCode === "NODE_VERSION_UNSUPPORTED")
    return {
      status: "failed",
      reason: `goppi try refused this Mac's Homebrew node with NODE_VERSION_UNSUPPORTED; goppi needs ${supportedNodeText}. Run brew upgrade node, then run the gate again`,
    }
  return {
    status: "failed",
    reason: listed
      ? `the CHANGELOG for ${version} lists the Homebrew limitation, but goppi try exited ${exitCode} with ${failureCode ?? "no failure code"} and wrote ${written} entries`
      : `the CHANGELOG for ${version} lists no Homebrew limitation, but goppi try with Homebrew node exited ${exitCode}${failureCode === undefined ? "" : ` with ${failureCode}`}`,
  }
}

const DOCKER_STEPS = Object.freeze([
  ["sh", "docker/pi-1.8.0/build-and-inspect.sh"],
  ["pnpm", "run", "test:docker"],
  ["pnpm", "run", "test:e2e:docker"],
  ["pnpm", "run", "test:e2e:task-run:docker"],
])

/**
 * The environment of each Docker step. The packaged lanes install the gate's tarball and, with its
 * SHA-256 set, fail rather than pack their own when the tarball is missing or different.
 */
export function dockerStepEnvironment(pack, base = COMMAND_ENVIRONMENT) {
  return {
    ...base,
    GOPPI_ACCEPTANCE_TARBALL: pack.tarball,
    GOPPI_ACCEPTANCE_TARBALL_SHA256: pack.sha256,
  }
}

/** Running containers that goppi or its tests started, by label or image. */
export function goppiContainers(psLines) {
  return psLines
    .map((line) => parseJson(line))
    .filter((container) => container !== undefined)
    .filter(
      (container) =>
        /(?:^|,)dev\.goppi\./.test(container.Labels ?? "") || /goppi/i.test(container.Image ?? ""),
    )
}

async function checkDocker(gate, context, options) {
  if (!options.docker) return { status: "not_checked", reason: "skipped with --skip-docker" }
  const ps = await gate.run("docker", ["docker", "ps", "--format", "{{json .}}"])
  if (ps.code !== 0)
    return {
      status: "not_checked",
      reason: `the Docker daemon is not reachable; ${describe("docker ps", ps)}`,
    }
  const busy = goppiContainers(ps.stdout.split("\n").filter(Boolean))
  if (busy.length > 0)
    return {
      status: "not_checked",
      reason: `another goppi Docker run is active (${busy.map((container) => container.Names).join(", ")}); run one Docker gate at a time`,
    }
  const pack = await packOnce(gate, context)
  if (pack.error !== undefined) return { status: "failed", reason: pack.error }
  const passed = []
  for (const argv of DOCKER_STEPS) {
    const step = await gate.run("docker", argv, {
      env: dockerStepEnvironment(pack),
      timeoutMs: 150 * MINUTE,
    })
    if (step.code !== 0) return { status: "failed", reason: describe(argv.join(" "), step) }
    passed.push(`${argv.slice(-1)[0]} ${Math.round(step.seconds)}s`)
  }
  return { status: "passed", reason: `passed: ${passed.join(", ")}` }
}

/**
 * Why this host must not start the agent run, or undefined on a GitHub-hosted Linux x64 runner.
 * Such a runner is discarded after the job and holds no one's login. On any other host the
 * candidate's code could reach a Docker daemon, a runner account or a login that outlives the run.
 */
export function agentRunHostProblem({ env, platform, arch }) {
  if (env.GITHUB_ACTIONS !== "true" || env.RUNNER_ENVIRONMENT !== "github-hosted")
    return "--agent-run runs only on a GitHub-hosted runner"
  if (platform !== "linux" || arch !== "x64")
    return `--agent-run needs Linux x64, not ${platform}-${arch}`
  return undefined
}

/** The `docker run` arguments: no network, no credential, no capability, read-only image. */
export function agentRunContainer({ name, image, source, inputs, results, uid, gid }) {
  return [
    ...["docker", "run", "--rm", "--name", name, "--pull", "never", "--platform", "linux/amd64"],
    ...["--network", "none", "--read-only", "--cap-drop", "ALL"],
    ...["--security-opt", "no-new-privileges", "--pids-limit", "512", "--memory", "4g"],
    // The bind mounts belong to the runner's account, and root without capabilities cannot use them.
    ...["--user", `${uid}:${gid}`],
    ...["--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=2g"],
    ...["--mount", `type=bind,src=${source},dst=/work`],
    ...["--mount", `type=bind,src=${inputs},dst=/inputs,readonly`],
    ...["--mount", `type=bind,src=${results},dst=/results`],
    ...["--workdir", "/work", "--env", "HOME=/tmp/goppi-home"],
    ...["--env", "GOPPI_CLAUDE_LOOPBACK_ISOLATED=1", "--env", "GOPPI_CLAUDE_BIN=/inputs/claude"],
    image,
    ...["/bin/bash", "-euo", "pipefail", "-c", AGENT_RUN_SCRIPT, "agent-run"],
    ...AGENT_RUN.tests.map(({ file }) => file),
  ]
}

const AGENT_RUN_SCRIPT = `mkdir -p "$HOME"
test ! -e /var/run/docker.sock
test -z "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}\${ANTHROPIC_API_KEY:-}"
node --version > /results/node-version.txt
/inputs/claude --version > /results/claude-version.txt
exec node node_modules/vitest/vitest.mjs run "$@" --maxWorkers=1 --reporter=default --reporter=json --outputFile.json=/results/vitest.json`

/**
 * Judge Vitest's JSON report: the counts, and the problem that keeps it from passing. Every
 * required test must have run and passed once in its own file, and nothing may be failed, skipped
 * or todo.
 */
export function judgeAgentRunReport(report) {
  if (!Array.isArray(report?.testResults)) return { problem: "there is no test report" }
  const tests = {
    total: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    skipped: report.numPendingTests,
    todo: report.numTodoTests,
  }
  for (const { file, title } of AGENT_RUN.tests) {
    const found = report.testResults
      .filter((result) => result.name.endsWith(`/${file}`))
      .flatMap((result) => result.assertionResults)
      .filter((assertion) => assertion.title === title)
    if (found.length !== 1 || found[0].status !== "passed")
      return {
        tests,
        problem: `the required test "${title}" in ${file} ${found.length === 1 ? `is ${found[0].status}` : `ran ${found.length} times`}`,
      }
  }
  if (
    report.success !== true ||
    !(tests.total > 0) ||
    tests.passed !== tests.total ||
    tests.failed !== 0 ||
    tests.skipped !== 0 ||
    tests.todo !== 0
  )
    return { tests, problem: `not every selected test passed: ${JSON.stringify(tests)}` }
  return { tests }
}

/** Negative when version `a` is older than `b`, 0 when they are equal. */
function compareVersions(a, b) {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number))
  const index = left.findIndex((part, position) => part !== right[position])
  return index === -1 ? 0 : left[index] - right[index]
}

/** The file with the list of Claude Code versions that a new run may use. */
export const CLAUDE_VERSION_LIST = "src/runner/claude-code-native-versions.ts"

/**
 * Why the pinned CLIs are not the oldest and the newest version of the candidate's list, or undefined
 * when they are. The list must be in order, oldest first. It reads the list as text: this process must not run the candidate's code.
 */
export function agentRunPinProblem(source, pins = AGENT_RUN.claude) {
  const list = /^export const CLAUDE_CODE_NATIVE_VERSIONS = \[([\s\d.",]*)\] as const$/m.exec(
    source,
  )
  const versions = [...(list?.[1] ?? "").matchAll(/"(\d+\.\d+\.\d+)"/g)].map((match) => match[1])
  if (versions.length === 0) return `cannot read the Claude Code versions in ${CLAUDE_VERSION_LIST}`
  const unordered = versions.findIndex(
    (version, index) => index > 0 && compareVersions(versions[index - 1], version) >= 0,
  )
  if (unordered !== -1)
    return `the Claude Code versions in ${CLAUDE_VERSION_LIST} are not oldest first at ${versions[unordered]}`
  const expected = [...new Set([versions[0], versions.at(-1)])].join(", ")
  const pinned = pins.map(({ version }) => version).join(", ")
  if (pinned !== expected)
    return `AGENT_RUN pins Claude Code ${pinned || "nothing"}, but the oldest and the newest version in ${CLAUDE_VERSION_LIST} are ${expected}`
  return undefined
}

/** Why an agent-run record does not show a pass for `commit`, or undefined when it does. */
export function agentRunProblem(record, commit) {
  if (record == null) return "there is no agent-run record"
  if (typeof commit !== "string" || record.commit !== commit)
    return `the agent run tested ${record.commit ?? "no commit"}, not ${commit}`
  if (record.status !== "passed") return `the agent run is recorded as ${record.status}`
  if (typeof record.run_url !== "string") return "the agent-run record has no run link"
  const runs = Array.isArray(record.claude_code) ? record.claude_code : []
  for (const { version } of AGENT_RUN.claude) {
    const found = runs.filter((entry) => entry?.version === version)
    if (found.length !== 1 || found[0].status !== "passed")
      return `the agent-run record has no single pass with Claude Code ${version}`
  }
  if (runs.length !== AGENT_RUN.claude.length)
    return "the agent-run record names a Claude Code version that the gate does not pin"
  return undefined
}

/** The commit ID that `git archive` wrote into the tar `bytes`, or null. */
export function archivedCommit(bytes) {
  const { status, error, stdout } = spawnSync("git", ["get-tar-commit-id"], {
    input: bytes.subarray(0, 4096),
    env: COMMAND_ENVIRONMENT,
    encoding: "utf8",
  })
  if (error || status !== 0) return null
  return stdout.trim() || null
}

async function checkAgentRun(gate, context, options) {
  if (!options.agentRun)
    return {
      status: "not_checked",
      reason: "not requested; the Linux Release gate workflow runs it with --agent-run",
    }
  // Failed until every step below succeeded, so a stop anywhere leaves a failed record.
  const record = { status: "failed", commit: null, run_url: null }
  context.agentRun = record
  const failed = (reason) => ({ status: "failed", reason })
  const env = process.env
  const host = agentRunHostProblem({ env, platform: process.platform, arch: process.arch })
  if (host !== undefined) return failed(host)
  record.run_url = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`
  if (context.commit === undefined) return failed("no commit")
  if (env.GITHUB_SHA !== context.commit)
    return failed(`this workflow run is for ${env.GITHUB_SHA}, not the candidate ${context.commit}`)
  const nodeVersion = (await readFile(join(gate.root, ".nvmrc"), "utf8")).trim()
  const image = AGENT_RUN.images[nodeVersion]
  if (image === undefined) return failed(`AGENT_RUN pins no image for Node.js ${nodeVersion}`)
  const list = await gate.run("agent-run", [
    "git",
    "show",
    `${context.commit}:${CLAUDE_VERSION_LIST}`,
  ])
  const stale = agentRunPinProblem(list.code === 0 ? list.stdout : "")
  if (stale !== undefined) return failed(stale)
  Object.assign(record, {
    node: nodeVersion,
    image,
    claude_code: AGENT_RUN.claude.map(({ version }) => ({ version, status: "not_run" })),
  })

  const root = await physicalTemp("goppi-gate-agent-run-")
  context.cleanup.push(root)
  const archive = join(root, "source.tar")
  const claudeOf = (version) => join(root, `inputs-${version}`, "claude")
  for (const { version } of AGENT_RUN.claude) await mkdir(dirname(claudeOf(version)))
  for (const [step, argv] of [
    ["git archive", ["git", "archive", "--format=tar", "-o", archive, context.commit]],
    ...AGENT_RUN.claude.map(({ version, url }) => [
      `claude ${version} download`,
      ["curl", "-fsSL", "--proto", "=https", "-o", claudeOf(version), url],
    ]),
    ["docker pull", ["docker", "pull", "--platform", "linux/amd64", image]],
  ]) {
    const outcome = await gate.run("agent-run", argv)
    if (outcome.code !== 0) return failed(describe(step, outcome))
  }
  // Git wrote this commit ID into the archive that the containers run.
  record.commit = archivedCommit(await readFile(archive))
  for (const { version, sha256: pinned } of AGENT_RUN.claude) {
    const sha256 = createHash("sha256")
      .update(await readFile(claudeOf(version)))
      .digest("hex")
    if (sha256 !== pinned)
      return failed(`Claude Code ${version} has SHA-256 ${sha256}, not ${pinned}`)
    await chmod(claudeOf(version), 0o555)
  }

  // One after the other: each container may use 4 GB, and a hosted runner can have only 8 GB. A
  // failed run does not stop the next version, so the result shows every version that fails.
  const problems = []
  const passed = []
  for (const entry of record.claude_code) {
    entry.status = "failed"
    const started = Date.now()
    const problem = await runAgentVersion(gate, {
      root,
      archive,
      image,
      nodeVersion,
      entry,
      claudeOf,
    })
    const seconds = Math.round((Date.now() - started) / 1000)
    if (problem !== undefined) {
      problems.push(`Claude Code ${entry.version}: ${problem}`)
      continue
    }
    entry.status = "passed"
    passed.push(
      `Claude Code ${entry.version} (${entry.tests.passed} of ${entry.tests.total} tests passed in ${seconds}s)`,
    )
  }
  if (problems.length > 0) return failed(problems.join("; "))
  record.status = "passed"
  const mismatch = agentRunProblem(record, context.commit)
  if (mismatch !== undefined) {
    record.status = "failed"
    return failed(mismatch)
  }
  return {
    status: "passed",
    reason: `${passed.join(" and ")} on Node.js ${nodeVersion} ran commit ${record.commit} with no network and a fake provider, each with the ${AGENT_RUN.tests.length} required tests of the installed CLI; ${record.run_url}`,
  }
}

/**
 * Run the candidate's tests with one pinned CLI, in a container and a source copy of its own.
 * Returns what keeps it from passing, or undefined, and writes the test counts to `entry`.
 */
async function runAgentVersion(gate, { root, archive, image, nodeVersion, entry, claudeOf }) {
  const { version } = entry
  const source = join(root, `source-${version}`)
  const results = join(gate.out, "agent-run", version)
  await mkdir(source)
  await mkdir(results, { recursive: true })
  for (const [step, argv] of [
    ["tar", ["tar", "-xf", archive, "-C", source]],
    ["cp node_modules", ["cp", "-a", join(gate.root, "node_modules"), source]],
  ]) {
    const outcome = await gate.run("agent-run", argv)
    if (outcome.code !== 0) return describe(step, outcome)
  }
  const inputs = dirname(claudeOf(version))
  const name = `goppi-gate-agent-run-${version}`
  const [uid, gid] = [process.getuid(), process.getgid()]
  const run = await gate.run(
    "agent-run",
    agentRunContainer({ name, image, source, inputs, results, uid, gid }),
    { timeoutMs: 20 * MINUTE },
  )
  // The time limit ends only the Docker client. The container must not run on beside the next one.
  if (run.timedOut) await gate.run("agent-run", ["docker", "rm", "--force", name])
  const read = (name) => readFile(join(results, name), "utf8").catch(() => "")
  const { tests, problem } = judgeAgentRunReport(parseJson(await read("vitest.json")))
  if (tests !== undefined) entry.tests = tests
  if (run.code !== 0) return describe("the isolated agent run", run)
  if (problem !== undefined) return `${problem}; see ${run.log}`
  for (const [observed, expected] of [
    [await read("node-version.txt"), `v${nodeVersion}`],
    [await read("claude-version.txt"), `${version} (Claude Code)`],
  ])
    if (observed.trim() !== expected)
      return `the container ran "${observed.trim()}", not ${expected}`
  return undefined
}

const RUNNERS = Object.freeze({
  candidate: checkCandidate,
  toolchain: checkToolchain,
  docs: checkDocs,
  "public-tree": checkPublicTree,
  quality: checkQuality,
  eosa: checkEosa,
  "eosa-acceptance": checkEosaAcceptance,
  "homebrew-node": checkHomebrewNode,
  docker: checkDocker,
  "agent-run": checkAgentRun,
})

// ---------------------------------------------------------------------------------------------

async function readTexts(repo) {
  const read = (path) => readFile(join(repo, path), "utf8")
  return {
    pkg: JSON.parse(await read("package.json")),
    readme: await read("README.md"),
    readmeKo: await read("README.ko.md"),
    changelog: await read("CHANGELOG.md"),
  }
}

async function reserveOut(out) {
  await mkdir(dirname(out), { recursive: true })
  try {
    await mkdir(out)
  } catch (error) {
    if (error.code === "EEXIST") throw new UsageError(`output directory already exists: ${out}`)
    throw error
  }
}

async function writeResult(out, result) {
  await writeFile(join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`)
  const table = renderTable(result)
  await writeFile(join(out, "result.md"), table)
  return table
}

/**
 * Refuse an output directory inside a checkout unless Git ignores it: the gate's own files would
 * otherwise make the candidate look modified.
 */
async function checkOutLocation(out, checkouts) {
  for (const checkout of new Set(checkouts)) {
    const inside = relative(checkout, out)
    if (inside.startsWith("..") || isAbsolute(inside)) continue
    const ignored = spawnSync("git", ["-C", checkout, "check-ignore", "-q", `${inside}/`], {
      env: COMMAND_ENVIRONMENT,
    })
    if (ignored.status !== 0)
      throw new UsageError(
        `output directory ${out} is inside ${checkout} and not ignored by Git; choose a directory outside the checkout or under qa-evidence/`,
      )
  }
}

/** A path with its existing ancestors' symbolic links resolved, as checkouts are. */
async function physicalPath(path) {
  try {
    return await realpath(path)
  } catch {
    return dirname(path) === path ? path : join(await physicalPath(dirname(path)), basename(path))
  }
}

async function runGate(options) {
  const startedAt = new Date().toISOString()
  const stamp = startedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
  const repo = await realpath(options.repo)
  const gateRoot = await realpath(gateCheckout)
  const out = resolve(options.out ?? join(repo, "qa-evidence", "release-gate", stamp))
  await checkOutLocation(await physicalPath(out), [repo, gateRoot])
  await reserveOut(out)
  await mkdir(join(out, "logs"))
  const gate = new Gate(repo, out)
  const context = { texts: await readTexts(repo), installs: [], cleanup: [] }
  context.gateRoot = gateRoot
  context.gateState =
    gateRoot === repo
      ? { commit: undefined, problems: [] }
      : await checkoutState((argv) => gate.run("gate", argv), gateRoot)
  const checks = []
  try {
    for (const [id, title] of CHECKS) {
      // The per-run checks always run: every other result depends on their tree and tools.
      if (options.only !== undefined && !PER_RUN.includes(id) && !options.only.includes(id)) {
        checks.push({ id, title, status: "not_checked", reason: "not selected with --only" })
        continue
      }
      process.stderr.write(`release gate: ${id}\n`)
      const major = /^install-node-(\d+)$/.exec(id)?.[1]
      let outcome
      try {
        outcome =
          major === undefined
            ? await RUNNERS[id](gate, context, options)
            : await checkInstall(gate, context, Number(major), options)
      } catch (error) {
        outcome = { status: "failed", reason: `the check itself failed: ${error.message}` }
      }
      checks.push({ id, title, ...outcome })
      process.stderr.write(`release gate: ${id} ${outcome.status}\n`)
    }
    const candidate = checks.findIndex((check) => check.id === "candidate")
    if (context.candidateState !== undefined)
      checks[candidate] = await recheckCandidate(gate, context, checks[candidate])
  } finally {
    for (const path of context.cleanup) await rm(path, { recursive: true, force: true })
  }
  const result = {
    schema: RESULT_SCHEMA,
    kind: "run",
    commit: context.commit,
    partial: options.partial,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
    },
    gate: {
      commit: gateRoot === repo ? context.commit : context.gateState.commit,
      clean:
        gateRoot === repo
          ? context.candidateState?.problems.length === 0
          : context.gateState.problems.length === 0,
      separate_checkout: gateRoot !== repo,
    },
    options: {
      docker: options.docker,
      quality: options.quality,
      partial: options.partial,
      only: options.only ?? null,
      snapshot_manifest: context.snapshotManifest ?? null,
      eosa_ref_explicit: options.eosaRefExplicit,
      nodes: SUPPORTED_NODE_MAJORS.map((major) => nodeForMajor(major, options)?.version ?? null),
    },
    eosa_pin: options.eosa,
    package:
      context.pack?.sha256 === undefined
        ? null
        : {
            name: context.pack.name,
            sha256: context.pack.sha256,
            command: context.pack.command,
            npm: context.pack.npm,
          },
    agent_run: context.agentRun ?? null,
    checks,
    verdict: verdictOf(checks, { selected: options.only !== undefined }),
  }
  process.stdout.write(await writeResult(out, result))
  process.stderr.write(`release gate: result in ${out}\n`)
  return result
}

async function runMerge(options) {
  const results = await Promise.all(
    options.inputs.map(async (path) => JSON.parse(await readFile(path, "utf8"))),
  )
  const merged = mergeResults(results)
  const git = (args) =>
    spawnSync("git", ["-C", gateCheckout, ...args], { encoding: "utf8", env: COMMAND_ENVIRONMENT })
  const own = git(["rev-parse", "HEAD"])
  if (own.status !== 0 || own.stdout.trim() !== merged.gate.commit)
    throw new UsageError(
      `this gate checkout is at ${own.stdout.trim() || "an unknown commit"}, but the results came from gate ${merged.gate.commit}; merge with that gate`,
    )
  // The committed gate is the one that merges, not local edits to it.
  const changed = git(["status", "--porcelain", "--untracked-files=all"])
  if (changed.status !== 0 || changed.stdout.trim() !== "")
    throw new UsageError(
      "this gate checkout has uncommitted or untracked files; merge from a clean checkout of the gate commit",
    )
  await reserveOut(options.out)
  process.stdout.write(await writeResult(options.out, merged))
  return merged
}

export async function main(args) {
  const options = parseArguments(args)
  requireGitVariables()
  const result = options.command === "merge" ? await runMerge(options) : await runGate(options)
  return exitCodeOf(result)
}

if (isDirectRun(import.meta)) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = error instanceof UsageError ? 64 : 1
  }
}
