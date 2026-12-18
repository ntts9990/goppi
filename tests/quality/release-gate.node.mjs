import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import {
  BUILD_COMMAND,
  PACK_COMMAND,
  PackError,
  packRelease,
  tarballProblems,
  tarEntries,
} from "../../scripts/pack-release.mjs"
import {
  CHECKS,
  changelogListsHomebrewLimitation,
  dockerStepEnvironment,
  documentFindings,
  EOSA_PIN,
  EOSA_TARBALL_PINS,
  eosaInstalledProblem,
  eosaPinProblem,
  eosaPipRequirements,
  evaluateCiRuns,
  exitCodeOf,
  goppiContainers,
  homebrewVerdict,
  mergeResults,
  PER_RUN,
  packedTarball,
  parseArguments,
  quickstartLines,
  RESULT_SCHEMA,
  renderTable,
  UsageError,
  verdictOf,
} from "../../scripts/release-gate.mjs"
import { SUPPORTED_NODE_MAJORS } from "../../scripts/supported-node.mjs"
import { releaseTarballIn } from "../e2e/release-tarball.mjs"
import { assertNoFailureTurnedGreen, assertReleaseWorkflow } from "./ci-workflow.mjs"

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8")
const passed = (id) => ({ id, title: id, status: "passed", reason: "ok" })
const packed = Object.freeze({
  name: "goppi.tgz",
  sha256: "d".repeat(64),
  command: "npm pack --ignore-scripts",
  npm: "11.21.3",
})

function run(statuses, host = { platform: "linux", arch: "x64", node: "26.14.0" }) {
  const checks = CHECKS.map(([id, title]) => ({
    id,
    title,
    status: statuses[id] ?? "passed",
    reason: `${id} on ${host.platform}`,
  }))
  return {
    schema: RESULT_SCHEMA,
    kind: "run",
    commit: "a".repeat(40),
    partial: true,
    host,
    gate: { commit: "c".repeat(40), clean: true, separate_checkout: false },
    options: { eosa_ref_explicit: true },
    eosa_pin: EOSA_PIN,
    package: packed,
    checks,
    verdict: verdictOf(checks),
  }
}

test("only a run where every check passed is a pass", () => {
  assert.equal(verdictOf([passed("a"), passed("b")]), "pass")
  assert.equal(verdictOf([passed("a"), { id: "b", status: "not_checked" }]), "incomplete")
  assert.equal(
    verdictOf([
      { id: "a", status: "failed" },
      { id: "b", status: "not_checked" },
    ]),
    "fail",
  )
  assert.equal(verdictOf([]), "incomplete")
  assert.equal(verdictOf([passed("a")], { selected: true }), "partial")
  assert.equal(exitCodeOf({ verdict: "partial", partial: false }), 2)
})

test("a partial run exits 0 unless a check failed, and still reports incomplete", () => {
  assert.equal(exitCodeOf({ verdict: "incomplete", partial: true }), 0)
  assert.equal(exitCodeOf({ verdict: "incomplete", partial: false }), 2)
  assert.equal(exitCodeOf({ verdict: "fail", partial: true }), 1)
  assert.equal(exitCodeOf({ verdict: "pass", partial: false }), 0)
})

test("skipping a check is explicit and never a pass", () => {
  const options = parseArguments(["--skip-docker", "--quality=skip", "--node", "/n24", "--partial"])
  assert.deepEqual(
    { docker: options.docker, quality: options.quality, nodes: options.nodes },
    { docker: false, quality: "skip", nodes: ["/n24"] },
  )
  assert.equal(parseArguments([]).docker, true)
  assert.equal(parseArguments(["--", "--skip-docker"]).docker, false)
  assert.equal(parseArguments(["--repo", "/candidate"]).repo, "/candidate")
  assert.deepEqual(parseArguments(["--only", "docs,quality"]).only, ["docs", "quality"])
  assert.throws(() => parseArguments(["--only", "docs,nothing"]), UsageError)
  assert.equal(parseArguments([]).quality, "ci")
  assert.throws(() => parseArguments(["--quality=none"]), UsageError)
  assert.throws(() => parseArguments(["--node"]), UsageError)
  assert.equal(parseArguments([]).eosa, EOSA_PIN)
  assert.equal(parseArguments([]).eosaRefExplicit, false)
  assert.equal(parseArguments(["--eosa-ref", EOSA_PIN.commit]).eosaRefExplicit, true)
  assert.deepEqual(parseArguments(["--eosa-ref", "f".repeat(40)]).eosa, {
    ...EOSA_PIN,
    commit: "f".repeat(40),
  })
  assert.equal(parseArguments(["--eosa-ref", "f".repeat(40)]).eosaRefExplicit, true)
  // A full commit, which pip and a shallow fetch both take.
  for (const ref of ["f".repeat(8), "main", "F".repeat(40)])
    assert.throws(() => parseArguments(["--eosa-ref", ref]), UsageError, ref)
  assert.throws(() => parseArguments(["merge", "--out", "x", "one.json"]), UsageError)
})

test("merge completes a Linux run without Docker with a macOS run that has it", () => {
  const linux = run({ docker: "not_checked", "homebrew-node": "not_checked" })
  const mac = run(
    { quality: "not_checked" },
    { platform: "darwin", arch: "arm64", node: "26.14.0" },
  )
  assert.equal(linux.verdict, "incomplete")
  const merged = mergeResults([linux, mac])
  assert.equal(merged.verdict, "pass")
  const docker = merged.checks.find((check) => check.id === "docker")
  assert.deepEqual(
    docker.sources.map((source) => source.status),
    ["not_checked", "passed"],
  )
  assert.match(docker.reason, /^darwin-arm64/)
})

test("merge keeps any failure and refuses results for different commits", () => {
  const merged = mergeResults([run({ eosa: "failed" }), run({})])
  assert.equal(merged.verdict, "fail")
  assert.equal(merged.checks.find((check) => check.id === "eosa").status, "failed")
  assert.equal(
    mergeResults([run({ docker: "not_checked" }), run({ docker: "not_checked" })]).verdict,
    "incomplete",
  )
  assert.throws(() => mergeResults([run({}), { ...run({}), commit: "b".repeat(40) }]), UsageError)
  assert.throws(() => mergeResults([run({}), { ...run({}), schema: "other" }]), UsageError)
})

test("merge refuses a check it does not know instead of dropping it from the verdict", () => {
  const unknown = (result) => ({
    ...result,
    checks: [...result.checks, { id: "install-node-28", title: "t", status: "failed" }],
  })
  assert.throws(() => mergeResults([unknown(run({})), unknown(run({}))]), /install-node-28/)
})

test("merge refuses results judged with different snapshot manifests", () => {
  const withManifest = (blob) => ({
    ...run({}),
    options: { ...run({}).options, snapshot_manifest: { path: "release/x/manifest.json", blob } },
  })
  assert.throws(
    () => mergeResults([withManifest("a".repeat(40)), withManifest("b".repeat(40))]),
    /snapshot manifest/,
  )
  assert.equal(
    mergeResults([withManifest("a".repeat(40)), withManifest("a".repeat(40))]).verdict,
    "pass",
  )
})

test("result.json records whether --eosa-ref was explicit, and merge refuses implicit refs", async () => {
  const implicit = { ...run({}), options: { eosa_ref_explicit: false } }
  const missingFlag = { ...run({}), options: {} }
  const noOptions = { ...run({}) }
  delete noOptions.options
  for (const bad of [implicit, missingFlag, noOptions]) {
    assert.throws(
      () => mergeResults([run({}), bad]),
      (error) => error instanceof UsageError && /--eosa-ref/.test(error.message),
    )
    assert.throws(
      () => mergeResults([bad, run({})]),
      (error) => error instanceof UsageError && /--eosa-ref/.test(error.message),
    )
  }
  assert.equal(mergeResults([run({}), run({})]).verdict, "pass")
  await withRoot(async (root) => {
    const { repo } = await candidateRepository(root)
    const defaultOut = join(root, "default")
    await runGateProcess(["--repo", repo, "--only", "docs", "--out", defaultOut])
    const defaultResult = JSON.parse(await readFile(join(defaultOut, "result.json"), "utf8"))
    assert.deepEqual(defaultResult.eosa_pin, EOSA_PIN)
    assert.equal(defaultResult.options.eosa_ref_explicit, false)

    const explicitOut = join(root, "explicit")
    await runGateProcess([
      "--repo",
      repo,
      "--only",
      "docs",
      "--eosa-ref",
      EOSA_PIN.commit,
      "--out",
      explicitOut,
    ])
    const explicitResult = JSON.parse(await readFile(join(explicitOut, "result.json"), "utf8"))
    assert.deepEqual(explicitResult.eosa_pin, EOSA_PIN)
    assert.equal(explicitResult.options.eosa_ref_explicit, true)
    // Merging the real result.json outputs refuses the default-pin run and accepts two explicit runs.
    const cleanGate = { commit: "c".repeat(40), clean: true, separate_checkout: true }
    assert.throws(
      () =>
        mergeResults([
          { ...defaultResult, gate: cleanGate },
          { ...explicitResult, gate: cleanGate },
        ]),
      (error) => error instanceof UsageError && /--eosa-ref/.test(error.message),
    )
    const mergedExplicit = mergeResults([
      { ...explicitResult, gate: cleanGate },
      { ...explicitResult, gate: cleanGate },
    ])
    assert.equal(
      mergedExplicit.runs.every((entry) => entry.options.eosa_ref_explicit),
      true,
    )
  })
})

test("merge refuses combining a snapshot or public repository run with a development repository run", () => {
  const devMac = {
    ...run({}, { platform: "darwin", arch: "arm64", node: "26.14.0" }),
    commit: "a".repeat(40),
    gate: { commit: "a".repeat(40), clean: true, separate_checkout: false },
    options: {
      eosa_ref_explicit: true,
      snapshot_manifest: { path: "release/x/manifest.json", blob: "9".repeat(40) },
    },
  }
  const snapshotBase = run(
    { docker: "not_checked", "homebrew-node": "not_checked", "public-tree": "not_checked" },
    { platform: "linux", arch: "x64", node: "26.14.0" },
  )
  const snapshotLinux = {
    ...snapshotBase,
    commit: "b".repeat(40),
    gate: { commit: "b".repeat(40), clean: true, separate_checkout: false },
    options: { eosa_ref_explicit: true, snapshot_manifest: null },
    checks: snapshotBase.checks.map((check) =>
      check.id === "public-tree"
        ? {
            ...check,
            reason:
              "this tree has no public snapshot manifest; run the gate in the development repository",
          }
        : check,
    ),
  }
  // A rehearsal/snapshot root commit cannot merge with a development candidate commit.
  assert.throws(
    () => mergeResults([snapshotLinux, devMac]),
    (error) =>
      error instanceof UsageError &&
      /different commits.*cannot merge a snapshot or public repository run with a development repository run/.test(
        error.message,
      ),
  )
  // Different commits without public-tree details still explain that snapshot root commits cannot merge.
  assert.throws(
    () => mergeResults([run({}), { ...run({}), commit: "b".repeat(40) }]),
    (error) =>
      error instanceof UsageError &&
      /snapshot or rehearsal root commit cannot be merged/.test(error.message),
  )
  // Even with a matching commit string, a no-manifest snapshot run cannot mix with a dev run.
  assert.throws(
    () => mergeResults([{ ...snapshotLinux, commit: devMac.commit, gate: devMac.gate }, devMac]),
    (error) =>
      error instanceof UsageError &&
      /cannot merge a snapshot or public repository run/.test(error.message),
  )
})

test("a merged PASS needs every run to pass the per-run checks", () => {
  for (const id of PER_RUN) {
    const merged = mergeResults([run({ [id]: "not_checked" }), run({})])
    assert.equal(merged.checks.find((check) => check.id === id).status, "not_checked", id)
    assert.equal(merged.verdict, "incomplete", id)
  }
})

test("merge combines only results of one gate, one eosa pin and one tarball, and keeps them", () => {
  const merged = mergeResults([run({}), run({}, { platform: "darwin", arch: "arm64", node: "26" })])
  assert.deepEqual(
    { gate: merged.gate.commit, eosa: merged.eosa_pin, sha: merged.package.sha256 },
    { gate: "c".repeat(40), eosa: EOSA_PIN, sha: "d".repeat(64) },
  )
  const other = (change) => [run({}), { ...run({}), ...change }]
  for (const change of [{ version: "0.0.1" }, { commit: "f".repeat(40) }])
    assert.throws(() => mergeResults(other({ eosa_pin: { ...EOSA_PIN, ...change } })), /eosa pin/)
  // A Linux and a macOS tarball of one commit must be the same bytes, packed the same way.
  for (const change of [{ sha256: "e".repeat(64) }, { command: "pnpm pack" }, { npm: "11.0.0" }])
    assert.throws(
      () => mergeResults(other({ package: { ...packed, ...change } })),
      /package tarball/,
    )
  assert.throws(
    () => mergeResults(other({ gate: { commit: "f".repeat(40), clean: true } })),
    /gate/,
  )
  assert.throws(
    () => mergeResults(other({ gate: { commit: "c".repeat(40), clean: false } })),
    /clean/,
  )
  assert.equal(mergeResults(other({ package: null })).package.sha256, "d".repeat(64))
})

test("the table shows every check and says not checked is not a pass", () => {
  const table = renderTable({
    ...run({ docker: "not_checked" }),
    started_at: "s",
    finished_at: "f",
  })
  for (const [id] of CHECKS) assert.match(table, new RegExp(`\\| ${id}: `))
  assert.match(table, /^# Release gate: INCOMPLETE \(partial run, not a release verdict\)$/m)
  assert.match(table, /\| NOT CHECKED \| skipped|\| NOT CHECKED \| docker on linux \|/)
  assert.match(table, /NOT CHECKED is not a pass\.$/m)
  assert.match(
    table,
    /^Package: `goppi\.tgz`, SHA-256 `d{64}`, packed with `npm pack --ignore-scripts` \(npm 11\.21\.3\)$/m,
  )
})

const job = (name, conclusion = "success", status = "completed") => ({ name, status, conclusion })
const ciRun = (id, conclusion = "success", status = "completed") => ({
  id,
  status,
  conclusion,
  html_url: `u${id}`,
})
const fullJobs = [
  job("Quality / Linux"),
  job("Product tests / Linux (1/8)"),
  job("Product tests / Linux"),
  job("Packed runtime / macOS (manual)", "skipped"),
]
const quickJobs = [
  job("Quality / Linux"),
  job("Product tests / Linux (unexpanded matrix name)", "skipped"),
  job("Product tests / Linux", "skipped"),
]

test("the CI runs of a commit pass only with a finished full run and no failed job anywhere", () => {
  assert.equal(evaluateCiRuns([{ run: ciRun(1), jobs: fullJobs }]).status, "passed")
  assert.equal(
    evaluateCiRuns([
      {
        run: ciRun(1),
        jobs: [
          job("Quality / Linux"),
          job("Full / Linux / product tests (1/8)"),
          job("Full / Linux"),
        ],
      },
    ]).status,
    "passed",
  )
  // A quick run is no evidence of the full gate, and not a failure either.
  assert.equal(evaluateCiRuns([{ run: ciRun(2), jobs: quickJobs }]).status, "not_checked")
  assert.equal(
    evaluateCiRuns([
      { run: ciRun(2), jobs: quickJobs },
      { run: ciRun(1), jobs: fullJobs },
    ]).status,
    "passed",
  )
  // A full run still going, before its merged job exists, keeps an older success from passing.
  const going = evaluateCiRuns([
    {
      run: ciRun(3, null, "in_progress"),
      jobs: [
        job("Quality / Linux"),
        job("Packed runtime / macOS (manual)", "failure"),
        job("Product tests / Linux (1/8)", null, "in_progress"),
      ],
    },
    { run: ciRun(1), jobs: fullJobs },
  ])
  assert.equal(going.status, "not_checked")
  assert.match(going.reason, /CI run 3 is still in_progress/)
  // Any failed job in any run of the commit fails the check, even beside a successful full run.
  const failed = evaluateCiRuns([
    { run: ciRun(4, "failure"), jobs: [...fullJobs, job("Packed runtime / macOS", "failure")] },
    { run: ciRun(1), jobs: fullJobs },
  ])
  assert.equal(failed.status, "failed")
  assert.match(failed.reason, /CI run 4 .* failed jobs: Packed runtime \/ macOS/)
  // A cancelled run is not evidence and not a failure.
  assert.equal(
    evaluateCiRuns([
      { run: ciRun(5, "cancelled"), jobs: [job("Quality / Linux", "cancelled")] },
      { run: ciRun(1), jobs: fullJobs },
    ]).status,
    "passed",
  )
  assert.equal(evaluateCiRuns([]).status, "not_checked")
  // A pull-request run tests the merge with its base, so it is not full evidence for the commit.
  assert.equal(
    evaluateCiRuns([{ run: { ...ciRun(7), event: "pull_request" }, jobs: fullJobs }]).status,
    "not_checked",
  )
  // A failed earlier attempt stays visible as a warning after a successful rerun.
  const rerun = evaluateCiRuns([
    {
      run: { ...ciRun(8), run_attempt: 2 },
      jobs: fullJobs,
      earlier: [{ attempt: 1, jobs: [job("Packed runtime / macOS (manual)", "failure")] }],
    },
  ])
  assert.equal(rerun.status, "passed")
  assert.match(rerun.warnings[0], /CI run 8 attempt 1 of 2 failed Packed runtime/)
})

test("cancelled and timed_out jobs in earlier rerun attempts appear as warnings", () => {
  const cancelledRerun = evaluateCiRuns([
    {
      run: { ...ciRun(9), run_attempt: 2 },
      jobs: fullJobs,
      earlier: [
        {
          attempt: 1,
          jobs: [
            job("Quality / Linux", "success"),
            job("Docker integration / Node 26 / Linux (2/5)", "cancelled"),
          ],
        },
      ],
    },
  ])
  assert.equal(cancelledRerun.status, "passed")
  assert.match(
    cancelledRerun.warnings?.[0] ?? "",
    /CI run 9 attempt 1 of 2 failed Docker integration \/ Node 26 \/ Linux \(2\/5\) \(cancelled\) before a rerun/,
  )

  const timedOutRerun = evaluateCiRuns([
    {
      run: { ...ciRun(10), run_attempt: 2 },
      jobs: fullJobs,
      earlier: [
        {
          attempt: 1,
          jobs: [job("Product tests / Linux (3/8)", "timed_out")],
        },
      ],
    },
  ])
  assert.equal(timedOutRerun.status, "passed")
  assert.match(
    timedOutRerun.warnings?.[0] ?? "",
    /CI run 10 attempt 1 of 2 failed Product tests \/ Linux \(3\/8\) \(timed_out\) before a rerun/,
  )

  // A standalone cancelled run (not an earlier rerun attempt) stays non-failing without a warning.
  const standaloneCancelled = evaluateCiRuns([
    { run: ciRun(11, "cancelled"), jobs: [job("Quality / Linux", "cancelled")] },
    { run: ciRun(1), jobs: fullJobs },
  ])
  assert.equal(standaloneCancelled.status, "passed")
  assert.equal(standaloneCancelled.warnings, undefined)
})

test("the documents agree with the package today, and a drift is reported", async () => {
  const texts = {
    pkg: JSON.parse(await read("package.json")),
    readme: await read("README.md"),
    readmeKo: await read("README.ko.md"),
    changelog: await read("CHANGELOG.md"),
  }
  assert.deepEqual(documentFindings({ ...texts, majors: SUPPORTED_NODE_MAJORS }), [])
  assert.equal(quickstartLines(texts.readme).length, 2)
  assert.equal(changelogListsHomebrewLimitation(texts.changelog, texts.pkg.version), false)
  assert.equal(changelogListsHomebrewLimitation(texts.changelog, "0.0.4"), true)
  const drifted = documentFindings({
    ...texts,
    pkg: { ...texts.pkg, version: "9.9.9" },
    majors: [...SUPPORTED_NODE_MAJORS, 28],
  })
  assert.ok(drifted.some((finding) => /README\.md has no compatibility row/.test(finding)))
  assert.ok(drifted.some((finding) => /CHANGELOG\.md has no entry for 9\.9\.9/.test(finding)))
  assert.ok(drifted.some((finding) => /engines/.test(finding)))
  const wider = { ...texts.pkg, engines: { node: `${texts.pkg.engines.node} || >=27` } }
  assert.ok(
    documentFindings({ ...texts, pkg: wider, majors: SUPPORTED_NODE_MAJORS }).some((finding) =>
      /expected exactly/.test(finding),
    ),
  )
  const otherEosa = texts.readme.replace(`| \`${EOSA_PIN.version}\` (PyPI`, "| `0.0.9` (PyPI")
  assert.ok(
    documentFindings({ ...texts, readme: otherEosa, majors: SUPPORTED_NODE_MAJORS }).some(
      (finding) => /pairs goppi .* with eosa 0\.0\.9/.test(finding),
    ),
  )
})

test("only goppi's own containers block the Docker gate", () => {
  const lines = [
    JSON.stringify({ Names: "postgres-1", Image: "postgres:17", Labels: "com.docker.compose=1" }),
    JSON.stringify({ Names: "a", Image: "node:24", Labels: "dev.goppi.managed=true" }),
    JSON.stringify({ Names: "b", Image: "goppi-pi:1.8.0", Labels: "" }),
  ]
  assert.deepEqual(
    goppiContainers(lines).map((container) => container.Names),
    ["a", "b"],
  )
})

test("the release gate workflow is manual, read-only and cannot turn a failure green", async () => {
  const workflow = await read(".github/workflows/release-gate.yml")
  assertNoFailureTurnedGreen(workflow)
  assert.match(workflow, /^on:\n {2}workflow_dispatch:/m)
  // The Linux run names its eosa commit, as the macOS run it is merged with does.
  assert.match(
    workflow,
    /^ {6}eosa_ref:\n {8}description: .*\n {8}required: true\n {8}type: string$/m,
  )
  assert.match(workflow, /^ {10}EOSA_REF: \$\{\{ inputs\.eosa_ref \}\}$/m)
  assert.doesNotMatch(workflow, /^ {2}(?:push|pull_request|schedule)/m)
  // The Linux job holds no GitHub token for the gate; the macOS run reads the CI runs.
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m)
  assert.doesNotMatch(workflow, /GH_TOKEN|GITHUB_TOKEN|github\.token/)
  assert.match(workflow, /--quality=skip/)
  assert.match(
    workflow,
    /release-gate\.mjs --node "\$RELEASE_GATE_NODE_24" --eosa-ref "\$EOSA_REF" --skip-docker --quality=skip --partial --out "\$RUNNER_TEMP\//,
  )
})

// The runner itself, end to end, against a throwaway candidate and a fake `gh` on PATH.
const gateScript = fileURLToPath(new URL("../../scripts/release-gate.mjs", import.meta.url))

async function candidateRepository(root) {
  const repo = join(root, "candidate")
  await mkdir(repo)
  const files = {
    "package.json": JSON.stringify({ name: "x", version: "0.0.0", engines: { node: "^26.0.0" } }),
    "README.md": "readme\n",
    "README.ko.md": "readme\n",
    "CHANGELOG.md": "changelog\n",
    ".gitignore": "qa-evidence/\n",
  }
  for (const [name, text] of Object.entries(files)) await writeFile(join(repo, name), text)
  const git = (...args) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: ["ignore", "pipe", "pipe"] })
  git("init", "--quiet")
  git("add", "--all")
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "x")
  return { repo, git }
}

/**
 * A `gh` that answers the runs listing, each run's latest jobs and each earlier attempt's jobs from
 * fixed JSON, `pageSize` entries per page, with GitHub's `total_count` (or `listedTotal` if given).
 */
async function fakeGh(root, runs, { pageSize = 100, listedTotal } = {}) {
  const bin = join(root, "bin")
  await mkdir(bin)
  const data = join(root, "gh.json")
  await writeFile(data, JSON.stringify({ runs, pageSize, listedTotal }))
  await writeFile(
    join(bin, "gh"),
    `#!${process.execPath}
const { runs, pageSize, listedTotal } = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(data)}, "utf8"))
const path = process.argv[3]
const page = Number(/[?&]page=(\\d+)/.exec(path)[1])
const id = /runs\\/(\\d+)\\//.exec(path)?.[1]
const attempt = /attempts\\/(\\d+)\\/jobs/.exec(path)?.[1]
const entry = runs.find(({ run }) => String(run.id) === id)
const [key, all] = id === undefined
  ? ["workflow_runs", runs.map(({ run }) => ({ ...run, path: ".github/workflows/ci.yml" }))]
  : ["jobs", attempt === undefined ? entry.jobs : entry.attempts[attempt]]
const items = all.slice((page - 1) * pageSize, page * pageSize)
console.log(JSON.stringify({ total_count: id === undefined ? (listedTotal ?? all.length) : all.length, [key]: items }))
`,
  )
  await chmod(join(bin, "gh"), 0o755)
  return bin
}

async function runGateProcess(args, { bin, env = {} } = {}) {
  const outcome = spawnSync(process.execPath, [gateScript, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env, PATH: `${bin ? `${bin}:` : ""}${process.env.PATH}` },
  })
  return outcome
}

async function withRoot(body) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "release-gate-test-")))
  try {
    await body(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const checkStatus = async (out, id) =>
  JSON.parse(await readFile(join(out, "result.json"), "utf8")).checks.find((c) => c.id === id)

test("the gate refuses an output directory that would make the candidate look modified", async () => {
  await withRoot(async (root) => {
    const { repo } = await candidateRepository(root)
    const inside = await runGateProcess([
      "--repo",
      repo,
      "--only",
      "docs",
      "--out",
      join(repo, "out"),
    ])
    assert.equal(inside.status, 64)
    assert.match(inside.stderr, /not ignored by Git/)
    const ignored = join(repo, "qa-evidence", "gate")
    const allowed = await runGateProcess(["--repo", repo, "--only", "docs", "--out", ignored])
    // The candidate itself is clean; only this test's own gate checkout may have edits.
    assert.doesNotMatch((await checkStatus(ignored, "candidate")).reason, /the candidate has/)
    assert.equal(allowed.status === 64, false, allowed.stderr)
  })
})

test("the candidate check sees files hidden by skip-worktree", async () => {
  await withRoot(async (root) => {
    const { repo, git } = await candidateRepository(root)
    git("update-index", "--skip-worktree", "README.md")
    await writeFile(join(repo, "README.md"), "tampered\n")
    const out = join(root, "out")
    await runGateProcess(["--repo", repo, "--only", "docs", "--out", out])
    const candidate = await checkStatus(out, "candidate")
    assert.equal(candidate.status, "failed")
    assert.match(candidate.reason, /skip-worktree: README\.md/)
    // A candidate that was not clean at the start keeps that reason after the final recheck.
    assert.doesNotMatch(candidate.reason, /changed during the run/)
    const result = JSON.parse(await readFile(join(out, "result.json"), "utf8"))
    assert.equal(result.verdict, "fail")
  })
})

test("the quality check reads every CI run of the commit through gh", async () => {
  const cases = [
    [[{ run: ciRun(1), jobs: fullJobs }], "passed"],
    [[{ run: ciRun(2), jobs: quickJobs }], "not_checked"],
    [
      [
        { run: ciRun(3, null, "in_progress"), jobs: [job("Quality / Linux")] },
        { run: ciRun(1), jobs: fullJobs },
      ],
      "not_checked",
    ],
    [
      [
        { run: ciRun(4, "failure"), jobs: [job("Packed runtime / macOS (manual)", "failure")] },
        { run: ciRun(1), jobs: fullJobs },
      ],
      "failed",
    ],
  ]
  const retried = {
    run: { ...ciRun(6), run_attempt: 2 },
    jobs: fullJobs,
    attempts: { 1: [...fullJobs, job("Product tests / Linux (2/8)", "failure")] },
  }
  const retriedCancelled = {
    run: { ...ciRun(9), run_attempt: 2 },
    jobs: fullJobs,
    attempts: {
      1: [...fullJobs, job("Docker integration / Node 26 / Linux (2/5)", "cancelled")],
    },
  }
  const many = [
    { run: ciRun(1), jobs: fullJobs },
    { run: ciRun(2), jobs: quickJobs },
    { run: ciRun(4, "failure"), jobs: [job("Quality / Linux", "failure")] },
  ]
  cases.push(
    [[retried], "passed", {}, /attempt 1 of 2 failed Product tests \/ Linux \(2\/8\)/],
    [
      [retriedCancelled],
      "passed",
      {},
      /attempt 1 of 2 failed Docker integration \/ Node 26 \/ Linux \(2\/5\) \(cancelled\)/,
    ],
    // The failed run is on the second page.
    [many, "failed", { pageSize: 2 }],
    // A listing that ends before its total is not read whole.
    [many.slice(0, 2), "not_checked", { pageSize: 2, listedTotal: 3 }],
  )
  for (const [runs, expected, paging = {}, warning] of cases)
    await withRoot(async (root) => {
      const { repo } = await candidateRepository(root)
      const bin = await fakeGh(root, runs, paging)
      const out = join(root, "out")
      await runGateProcess(["--repo", repo, "--only", "quality", "--out", out], {
        bin,
      })
      const quality = await checkStatus(out, "quality")
      assert.equal(quality.status, expected, `${JSON.stringify(runs)}: ${quality.reason}`)
      if (warning !== undefined) assert.match(quality.warnings.join("\n"), warning)
      const result = JSON.parse(await readFile(join(out, "result.json"), "utf8"))
      // A run of selected checks is never a whole verdict, even when they all passed.
      const failed = result.checks.some((check) => check.status === "failed")
      assert.equal(result.verdict, failed ? "fail" : "partial")
      // The throwaway candidate pins no tools, so the per-run checks may fail too.
      const perRunFailed = result.checks.some(
        (check) => PER_RUN.includes(check.id) && check.status === "failed",
      )
      assert.equal(failed, expected === "failed" || perRunFailed)
      if (warning !== undefined)
        assert.match(await readFile(join(out, "result.md"), "utf8"), /^Warnings /m)
    })
})

test("the candidate check sees ignored files outside dependencies, the build and gate evidence", async () => {
  await withRoot(async (root) => {
    const { repo } = await candidateRepository(root)
    await mkdir(join(repo, "node_modules"))
    await writeFile(join(repo, "node_modules", "x.js"), "")
    await writeFile(join(repo, ".git", "info", "exclude"), "node_modules/\n.pnpmfile.cjs\n")
    const out = join(root, "clean")
    await runGateProcess(["--repo", repo, "--only", "docs", "--out", out])
    assert.doesNotMatch((await checkStatus(out, "candidate")).reason, /the candidate has/)
    await writeFile(join(repo, ".pnpmfile.cjs"), "module.exports = {}\n")
    const dirty = join(root, "dirty")
    await runGateProcess(["--repo", repo, "--only", "docs", "--out", dirty])
    const candidate = await checkStatus(dirty, "candidate")
    assert.equal(candidate.status, "failed")
    assert.match(candidate.reason, /ignored files outside .*: \.pnpmfile\.cjs/)
  })
})

test("an --only run still checks the toolchain", async () => {
  await withRoot(async (root) => {
    const { repo } = await candidateRepository(root)
    const out = join(root, "out")
    await runGateProcess(["--repo", repo, "--only", "docs", "--out", out])
    // The throwaway candidate pins no Node.js, so the check runs and cannot pass.
    assert.notEqual((await checkStatus(out, "toolchain")).reason, "not selected with --only")
  })
})

test("the public-tree check fails when a second snapshot manifest could relax the markers", async () => {
  await withRoot(async (root) => {
    const { repo, git } = await candidateRepository(root)
    const manifest = JSON.stringify({ schema: "goppi.public_snapshot_manifest.v1" })
    for (const dir of ["public-snapshot", "aaa"]) {
      await mkdir(join(repo, "release", dir), { recursive: true })
      await writeFile(join(repo, "release", dir, "manifest.json"), manifest)
    }
    git("add", "--all")
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "m")
    const out = join(root, "out")
    await runGateProcess(["--repo", repo, "--only", "public-tree", "--out", out])
    const check = await checkStatus(out, "public-tree")
    assert.equal(check.status, "failed")
    assert.match(
      check.reason,
      /more than one public snapshot manifest: release\/aaa\/manifest\.json/,
    )
  })
})

test("merge runs only with the gate that produced the results", async () => {
  await withRoot(async (root) => {
    const inputs = []
    for (const name of ["a", "b"]) {
      const path = join(root, `${name}.json`)
      await writeFile(path, JSON.stringify(run({})))
      inputs.push(path)
    }
    const merged = await runGateProcess(["merge", "--out", join(root, "merged"), ...inputs])
    assert.equal(merged.status, 64)
    assert.match(merged.stderr, /results came from gate c{40}/)
  })
})

test("the Homebrew check follows the CHANGELOG: refused while listed, not refused once lifted", () => {
  const refusal = { exitCode: 3, failureCode: "NODE_EXECUTABLE_LOCATION_DEPENDENT", written: 0 }
  const ran = { exitCode: 0, failureCode: undefined, written: 1 }
  const verdict = (outcome, listed) => homebrewVerdict({ ...outcome, listed, version: "0.0.2" })
  assert.equal(verdict(refusal, true).status, "passed")
  assert.equal(verdict(ran, false).status, "passed")
  // Without the limitation, an abort or any other failure is a mismatch, not a lifted limitation.
  for (const outcome of [
    { exitCode: 134, failureCode: undefined, written: 0 },
    { exitCode: 3, failureCode: "NODE_VERSION_UNSUPPORTED", written: 0 },
    { exitCode: 1, failureCode: undefined, written: 1 },
    { exitCode: 124, failureCode: undefined, written: 0 },
  ])
    assert.equal(verdict(outcome, false).status, "failed", JSON.stringify(outcome))
  assert.equal(verdict(ran, true).status, "failed")
  assert.equal(verdict(refusal, false).status, "failed")
  // A refusal that wrote files is not the documented refusal.
  assert.equal(verdict({ ...refusal, written: 1 }, true).status, "failed")
})

test("merge runs only from a clean checkout of the gate commit", async () => {
  await withRoot(async (root) => {
    // A committed copy of the gate, so this test can dirty its checkout.
    const gate = join(root, "gate")
    for (const path of [
      "scripts/release-gate.mjs",
      "scripts/pack-release.mjs",
      "scripts/supported-node.mjs",
      "src/runtime/node-version.ts",
    ]) {
      await mkdir(join(gate, path, ".."), { recursive: true })
      await writeFile(join(gate, path), await read(path))
    }
    const git = (...args) =>
      execFileSync("git", ["-C", gate, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })
    git("init", "--quiet")
    git("add", "--all")
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "g")
    const commit = git("rev-parse", "HEAD").trim()
    const inputs = []
    for (const name of ["a", "b"]) {
      const path = join(root, `${name}.json`)
      await writeFile(path, JSON.stringify({ ...run({}), gate: { commit, clean: true } }))
      inputs.push(path)
    }
    const merge = (out) =>
      spawnSync(
        process.execPath,
        [join(gate, "scripts/release-gate.mjs"), "merge", "--out", join(root, out), ...inputs],
        {
          encoding: "utf8",
        },
      )
    await writeFile(join(gate, "scripts", "local-edit.mjs"), "")
    const dirty = merge("dirty")
    assert.equal(dirty.status, 64)
    assert.match(dirty.stderr, /uncommitted or untracked files/)
    await rm(join(gate, "scripts", "local-edit.mjs"))
    const clean = merge("clean")
    assert.equal(clean.status, 0, clean.stderr)
    assert.match(clean.stdout, /^# Release gate: PASS/)
  })
})

// The tarball: the gate checks the bytes the release workflow publishes.
const packScript = fileURLToPath(new URL("../../scripts/pack-release.mjs", import.meta.url))
const commit = (dir) => {
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" })
  git("add", "--all")
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "x")
}

/**
 * A committed package with a build, a prepack script, packageManager, an executable file, and
 * fake Docker steps that record what the gate gives them.
 */
async function smallPackage(root) {
  const dir = join(root, "package")
  await mkdir(join(dir, "notes"), { recursive: true })
  await mkdir(join(dir, "docker", "pi-1.8.0"), { recursive: true })
  const step = (name) => `node record-step.mjs ${name}`
  const manifest = {
    name: "x",
    version: "1.0.0",
    scripts: {
      build: "node build.mjs",
      prepack: "node build.mjs",
      "test:docker": step("test:docker"),
      "test:e2e:docker": step("test:e2e:docker"),
      "test:e2e:task-run:docker": step("test:e2e:task-run:docker"),
    },
    files: ["dist", "notes", "run.sh"],
    packageManager: JSON.parse(await read("package.json")).packageManager,
  }
  await writeFile(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(
    join(dir, "build.mjs"),
    'import { mkdirSync, writeFileSync } from "node:fs"\nmkdirSync("dist", { recursive: true })\nwriteFileSync("dist/index.js", "export {}\\n")\n',
  )
  await writeFile(
    join(dir, "record-step.mjs"),
    `import { createHash } from "node:crypto"
import { appendFileSync, readFileSync } from "node:fs"
const tarball = process.env.GOPPI_ACCEPTANCE_TARBALL
const actual = tarball && createHash("sha256").update(readFileSync(tarball)).digest("hex")
appendFileSync(process.env.STEP_LOG, JSON.stringify({ step: process.argv[2], tarball, actual, expected: process.env.GOPPI_ACCEPTANCE_TARBALL_SHA256 }) + "\\n")
`,
  )
  await writeFile(join(dir, "docker", "pi-1.8.0", "build-and-inspect.sh"), `${step("sh")}\n`)
  await writeFile(join(dir, "notes", "a.md"), "a\n")
  await writeFile(join(dir, "run.sh"), "#!/bin/sh\n")
  await chmod(join(dir, "run.sh"), 0o755)
  for (const name of ["README.md", "README.ko.md", "CHANGELOG.md"])
    await writeFile(join(dir, name), "text\n")
  await writeFile(join(dir, ".gitignore"), "dist/\nqa-evidence/\n")
  execFileSync("git", ["-C", dir, "init", "--quiet"])
  commit(dir)
  return dir
}

const sha256Of = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex")

/** Run the pack script in `dir`, optionally under a shell prefix such as `umask 077;`. */
function packWithScript(dir, destination, { shell = "", env = process.env } = {}) {
  return spawnSync(
    "sh",
    [
      "-c",
      `${shell} exec "$0" "$1" --pack-destination "$2"`,
      process.execPath,
      packScript,
      destination,
    ],
    { cwd: dir, encoding: "utf8", env },
  )
}

test("the release workflow and the gate pack with the one script, never with pnpm pack", async () => {
  assert.deepEqual(BUILD_COMMAND, ["pnpm", "run", "build"])
  assert.deepEqual(PACK_COMMAND, ["npm", "pack", "--ignore-scripts"])
  // The public tree has the release workflow; the development tree checks its overlay copy in
  // its own workflow test.
  const workflow = await read(".github/workflows/release.yml").catch(() => undefined)
  if (workflow !== undefined) assertReleaseWorkflow(workflow)
  // Only the pack script packs: no script or packaged test runs a package manager's pack itself,
  // with an argument array or in a command string. Comment lines may name the commands.
  const direct = [
    /["'](?:npm|pnpm|yarn)["'],\s*\[?\s*(?:["']--silent["'],\s*)?["']pack["']/,
    /\b(?:npm|pnpm|yarn)\s+(?:--silent\s+)?pack\b/,
  ]
  const packs = (text) =>
    direct.some((pattern) => pattern.test(text.replace(/^\s*(?:\/\/|\/?\*).*$/gm, "")))
  for (const call of [
    'spawnSync("pnpm", ["pack", "--pack-destination", dir])',
    'execFileSync("npm", ["--silent", "pack"])',
    'execSync("pnpm pack --pack-destination " + dir)',
    "execSync(`yarn  pack --out x.tgz`)",
  ])
    assert.ok(packs(call), call)
  assert.ok(!packs("// `pnpm pack` rewrites package.json\nrun(PACK_COMMAND)"))
  const sources = [
    ...(await readdir(new URL("../../scripts/", import.meta.url))).map((name) => `scripts/${name}`),
    ...(await readdir(new URL("../e2e/", import.meta.url))).map((name) => `tests/e2e/${name}`),
  ].filter((path) => /\.m?[jt]s$/.test(path) && path !== "scripts/pack-release.mjs")
  for (const path of sources) assert.ok(!packs(await read(path)), path)
  for (const path of [
    "tests/e2e/local-docker-cycle-smoke.mjs",
    "tests/e2e/task-world-live-install-docker.mjs",
  ])
    assert.match(await read(path), /await releaseTarballIn\(/, path)
})

test("the pack script packs with the npm beside Node.js under umask 022, and checks the tarball", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    // An npm earlier on PATH is not the one the release runner uses.
    const bin = join(root, "bin")
    await mkdir(bin)
    await writeFile(join(bin, "npm"), "#!/bin/sh\necho 0.0.0-elsewhere\n")
    await chmod(join(bin, "npm"), 0o755)
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }
    const packs = []
    for (const shell of ["", "umask 077;"]) {
      // A fresh build, so the files' modes come from this umask.
      await rm(join(dir, "dist"), { recursive: true, force: true })
      const destination = await mkdtemp(join(root, "npm-"))
      const pack = packWithScript(dir, destination, { shell, env })
      assert.equal(pack.status, 0, pack.stderr)
      packs.push({ destination, result: JSON.parse(pack.stdout) })
    }
    const npm = execFileSync(join(process.execPath, "..", "npm"), ["--version"], {
      encoding: "utf8",
    })
    const [{ destination, result }] = packs
    assert.deepEqual(result, {
      name: "x-1.0.0.tgz",
      sha256: await sha256Of(join(destination, "x-1.0.0.tgz")),
      build: "pnpm run build",
      command: "npm pack --ignore-scripts",
      npm: npm.trim(),
    })
    assert.deepEqual(await readdir(destination), ["x-1.0.0.tgz"])
    // Under umask 077 the build would write dist/index.js as 0600; the script packs 0644.
    assert.equal(packs[1].result.sha256, result.sha256)
    const modes = tarEntries(await readFile(join(destination, result.name))).map(
      ({ path, mode }) => `${path} ${mode.toString(8)}`,
    )
    assert.deepEqual(modes.sort(), [
      "package/README.ko.md 644",
      "package/README.md 644",
      "package/dist/index.js 644",
      "package/notes/a.md 644",
      "package/package.json 644",
      "package/run.sh 755",
    ])
    // A file a test left in a packed directory is not published.
    await writeFile(join(dir, "notes", "left-behind.md"), "x\n")
    const leftover = packWithScript(dir, await mkdtemp(join(root, "npm-")))
    assert.equal(leftover.status, 1)
    assert.match(
      leftover.stderr,
      /notes\/left-behind\.md is neither tracked by Git nor build output/,
    )
  })
})

test("a pnpm-packed tarball fails the pack script's check", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const tracked = new Set(
      execFileSync("git", ["-C", dir, "ls-files", "-z"], { encoding: "utf8" })
        .split("\0")
        .filter(Boolean),
    )
    // pnpm pack rewrites package.json and drops run.sh's executable bit.
    const pnpmDestination = join(root, "pnpm")
    execFileSync("pnpm", ["pack", "--pack-destination", pnpmDestination], {
      cwd: dir,
      stdio: "ignore",
    })
    const [pnpmTarball] = await readdir(pnpmDestination)
    const problems = [
      "package.json differs from the source",
      "run.sh is mode 644 in the tarball, 755 in the source",
    ]
    assert.deepEqual(
      await tarballProblems(
        tarEntries(await readFile(join(pnpmDestination, pnpmTarball))),
        dir,
        tracked,
      ),
      problems,
    )
    // The pipeline runs that check: the same pack through it is refused, and it restores the umask
    // it set for the build.
    const umask = process.umask(0o027)
    await assert.rejects(
      packRelease({
        cwd: dir,
        destination: await mkdtemp(join(root, "p-")),
        packCommand: ["pnpm", "pack"],
      }),
      (error) =>
        error instanceof PackError && problems.every((problem) => error.message.includes(problem)),
    )
    assert.equal(process.umask(umask), 0o027)
  })
})

test("the tarball check names every way a packed file can differ from the source", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const source = await readFile(join(dir, "package.json"))
    const file = (path, mode = 0o644, data = Buffer.from("")) => ({ path, type: "0", mode, data })
    const tracked = new Set(["package.json", "run.sh", "notes/a.md", "notes/gone.md"])
    assert.deepEqual(
      await tarballProblems(
        [
          file("package/package.json", 0o644, source),
          file("package/notes/a.md", 0o600),
          file("package/notes/gone.md"),
          file("package/notes/new.md"),
          file("package/dist/index.js", 0o664),
          file("other/x.md"),
          { path: "package/link", type: "2", mode: 0o777, data: Buffer.from("") },
        ],
        dir,
        tracked,
      ),
      [
        "dist/index.js has no source file",
        "dist/index.js is mode 664 in the tarball, not 644 or 755",
        "link is not a regular file",
        "notes/a.md is mode 600 in the tarball, not 644 or 755",
        "notes/gone.md has no source file",
        "notes/new.md has no source file",
        "notes/new.md is neither tracked by Git nor build output",
        "other/x.md is outside package/",
      ],
    )
    assert.deepEqual(await tarballProblems([file("package/run.sh", 0o755)], dir, tracked), [
      "the tarball has no package/package.json",
    ])
  })
})

test("tarballProblems normalizes paths before the dist/ check and refuses parent-directory segments", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const source = await readFile(join(dir, "package.json"))
    // An untracked file that exists on disk so stat() succeeds if the tracked-file check is skipped.
    await writeFile(join(dir, "notes", "left-behind.md"), "untracked\n")
    await mkdir(join(dir, "dist"), { recursive: true })
    await writeFile(join(dir, "dist", "index.js"), "export {}\n")
    const file = (path, mode = 0o644, data = Buffer.from("")) => ({ path, type: "0", mode, data })
    const tracked = new Set(["package.json", "run.sh", "notes/a.md"])
    assert.deepEqual(
      await tarballProblems(
        [
          file("package/package.json", 0o644, source),
          file("package/dist/../notes/left-behind.md"),
          file("package/dist/../package.json", 0o644, Buffer.from("{}")),
          file("package/dist/../../outside.md"),
          file("package/dist/.."),
          file("package//etc/passwd"),
          file("package/dist/../notes/a.md"),
          file("package/dist/./index.js"),
        ],
        dir,
        tracked,
      ),
      [
        "notes/left-behind.md is neither tracked by Git nor build output",
        "package.json differs from the source",
        "package//etc/passwd is outside package/",
        "package/dist/.. is outside package/",
        "package/dist/../../outside.md is outside package/",
        "package/dist/../notes/a.md contains a parent-directory segment",
        "package/dist/../notes/left-behind.md contains a parent-directory segment",
        "package/dist/../package.json contains a parent-directory segment",
      ],
    )
  })
})

/**
 * A gzipped tar archive of ustar headers. `size` writes a header size other than the data's, as an
 * entry whose pax header holds its real size has.
 */
function tarOf(entries) {
  const blocks = entries.flatMap(({ name, type = "0", data = "", size, mode = 0o644 }) => {
    const body = Buffer.from(data)
    const header = Buffer.alloc(512)
    header.write(name, 0)
    header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100)
    header.write(`${(size ?? body.length).toString(8).padStart(11, "0")}\0`, 124)
    header.write(type, 156)
    header.write("ustar\u000000", 257)
    return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

/** One pax record, `<length> <keyword>=<value>\n`, whose length counts its own digits. */
function paxRecord(keyword, value) {
  const rest = Buffer.byteLength(` ${keyword}=${value}\n`)
  let length = rest + String(rest).length
  if (String(length).length !== String(rest).length) length = rest + String(length).length
  return `${length} ${keyword}=${value}\n`
}

test("the tarball reader applies pax path and size records and refuses what it cannot apply", () => {
  const long = `package/${"d".repeat(120)}/x.md`
  // A comment value can hold a newline and text that looks like a path record.
  const pax =
    paxRecord("comment", `a\n${paxRecord("path", "package/evil")}`) + paxRecord("path", long)
  assert.deepEqual(
    tarEntries(
      tarOf([
        { name: "PaxHeader/x", type: "x", data: pax },
        { name: "package/short", data: "x\n", mode: 0o755 },
        { name: "PaxHeader/s", type: "x", data: paxRecord("size", "5") },
        { name: "package/s.md", data: "hello", size: 0 },
        { name: "package/t.md", data: "t\n" },
      ]),
    ).map(({ path, type, mode, data }) => [path, type, mode.toString(8), data.toString()]),
    [
      [long, "0", "755", "x\n"],
      ["package/s.md", "0", "644", "hello"],
      ["package/t.md", "0", "644", "t\n"],
    ],
  )
  for (const [entries, error] of [
    [[{ name: "PaxHeader/x", type: "x", data: "99 path=package/x\n" }], /malformed pax header/],
    [[{ name: "PaxHeader/x", type: "x", data: "path=package/x\n" }], /malformed pax header/],
    // Trailing bytes with no space after a valid record must throw rather than loop forever.
    [
      [{ name: "PaxHeader/x", type: "x", data: `${paxRecord("path", "package/x")}junk` }],
      /malformed pax header/,
    ],
    // Zero-length record after a valid record must throw.
    [
      [{ name: "PaxHeader/x", type: "x", data: `${paxRecord("path", "package/x")}0 a=b\n` }],
      /malformed pax header/,
    ],
    // Exact stated length with no trailing newline (T5 mutation) must throw.
    [[{ name: "PaxHeader/x", type: "x", data: "17 path=package/x" }], /malformed pax header/],
    [[{ name: "PaxHeader/x", type: "x", data: "18 path=package/x!" }], /malformed pax header/],
    [
      [{ name: "PaxHeader/x", type: "x", data: paxRecord("size", "-1") }, { name: "package/a" }],
      /malformed pax size/,
    ],
    [
      [{ name: "PaxHeader/g", type: "g", data: paxRecord("path", "package/x") }],
      /global pax header/,
    ],
  ])
    assert.throws(() => tarEntries(tarOf(entries)), error)
  // A global header without path or size, such as git archive's commit comment, changes nothing.
  assert.deepEqual(
    tarEntries(
      tarOf([
        { name: "pax_global_header", type: "g", data: paxRecord("comment", "c".repeat(40)) },
        { name: "package/a.md", data: "a" },
      ]),
    ).map(({ path }) => path),
    ["package/a.md"],
  )
})

test("the gate takes only the tarball the pack script reported", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const destination = join(root, "npm")
    await mkdir(destination)
    const pack = packWithScript(dir, destination)
    assert.equal(pack.status, 0, pack.stderr)
    const result = JSON.parse(pack.stdout)
    const report = (change, code = 0) =>
      packedTarball(destination, { code, stdout: `${JSON.stringify({ ...result, ...change })}\n` })
    assert.deepEqual(await report({}), {
      tarball: join(destination, result.name),
      name: result.name,
      sha256: result.sha256,
      command: result.command,
      npm: result.npm,
    })
    for (const [change, code, error] of [
      [{}, 1, /^the pack failed$/],
      [{ command: "pnpm pack" }, 0, /packed with pnpm pack, not npm pack --ignore-scripts/],
      [{ name: "y-1.0.0.tgz" }, 0, /the pack wrote x-1\.0\.0\.tgz, reported y-1\.0\.0\.tgz/],
      [
        { sha256: "0".repeat(64) },
        0,
        /x-1\.0\.0\.tgz has SHA-256 [0-9a-f]{64}, the pack reported 0{64}/,
      ],
    ])
      assert.match((await report(change, code)).error, error)
  })
})

test("the gate installs the release script's tarball and records its SHA-256, command and npm", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const reference = join(root, "reference")
    await mkdir(reference)
    const pack = packWithScript(dir, reference)
    assert.equal(pack.status, 0, pack.stderr)
    const expected = JSON.parse(pack.stdout)
    const major = Number(process.versions.node.split(".")[0])
    const out = join(root, "out")
    await runGateProcess(["--repo", dir, "--only", `install-node-${major}`, "--out", out])
    const result = JSON.parse(await readFile(join(out, "result.json"), "utf8"))
    // npm pack gives the same bytes for the same files, so the gate packed what the release packs.
    assert.deepEqual(result.package, {
      name: expected.name,
      sha256: expected.sha256,
      command: expected.command,
      npm: expected.npm,
    })
    const table = await readFile(join(out, "result.md"), "utf8")
    assert.ok(
      table.includes(
        `Package: \`${expected.name}\`, SHA-256 \`${expected.sha256}\`, packed with \`npm pack --ignore-scripts\` (npm ${expected.npm})`,
      ),
      table,
    )
    // This package has no goppi to run; the install itself used the packed tarball.
    const install = result.checks.find((check) => check.id === `install-node-${major}`)
    assert.equal(install.status, "failed")
    assert.match(install.reason, /goppi --version/)
  })
})

test("the eosa pin uses the canonical repository for default and explicit commits", () => {
  for (const args of [[], ["--eosa-ref", "f".repeat(40)]])
    assert.equal(parseArguments(args).eosa.repository, "https://github.com/ntts9990/eosa")
})

test("eosa's pin must name the gate's tarball", () => {
  const pin = { ...EOSA_PIN, commit: "f".repeat(40) }
  const candidate = { version: "0.0.4", commit: "a".repeat(40) }
  const pins = (sha) => JSON.stringify({ goppi_tarball_sha256: sha })
  assert.equal(eosaPinProblem(pins("d".repeat(64)), "d".repeat(64), pin, candidate), undefined)
  assert.equal(
    eosaPinProblem(
      JSON.stringify({ schema: "example.fixture-pins.v1", goppi_tarball_sha256: "d".repeat(64) }),
      "d".repeat(64),
      pin,
      { ...candidate, version: "0.0.3" },
    ),
    undefined,
  )
  assert.match(
    eosaPinProblem(pins("e".repeat(64)), "d".repeat(64), pin, candidate),
    /^eosa commit f{40} pins goppi tarball e{64} in .*, but the gate packed d{64}; pass the eosa commit that pins this tarball with --eosa-ref$/,
  )
  for (const text of ["{}", "not json", pins("E".repeat(64)), pins(null)])
    assert.match(
      eosaPinProblem(text, "d".repeat(64), pin, candidate),
      /pins object|has no goppi_tarball_sha256$/,
      text,
    )
})

test("eosa release pins bind candidate bytes, version and source without fixture fallback", () => {
  const pin = { ...EOSA_PIN, commit: "f".repeat(40) }
  const candidate = { version: "0.0.5", commit: "a".repeat(40) }
  const release = {
    goppi_version: candidate.version,
    tarball_sha256: "d".repeat(64),
    source_commit: candidate.commit,
  }
  const pins = (value) => JSON.stringify({ goppi_tarball_sha256: "e".repeat(64), ...value })
  assert.equal(eosaPinProblem(pins({ release }), "d".repeat(64), pin, candidate), undefined)
  const oldHashMatches = (value) =>
    JSON.stringify({ goppi_tarball_sha256: "d".repeat(64), ...value })
  const cases = [
    [{}, /has no release pin/],
    [{ release: null }, /invalid release pin/],
    [{ release: {} }, /pins goppi version/],
    [{ release: { ...release, goppi_version: "0.0.4" } }, /pins goppi version/],
    [{ release: { ...release, tarball_sha256: null } }, /invalid release\.tarball_sha256/],
    [{ release: { ...release, tarball_sha256: "e".repeat(64) } }, /gate packed/],
    [{ release: { ...release, source_commit: null } }, /invalid release\.source_commit/],
    [{ release: { ...release, source_commit: "b".repeat(40) } }, /source commit/],
  ]
  for (const [value, expected] of cases)
    assert.match(eosaPinProblem(oldHashMatches(value), "d".repeat(64), pin, candidate), expected)
  assert.match(
    eosaPinProblem(
      oldHashMatches({ release: { ...release, goppi_version: "0.0.5" } }),
      "d".repeat(64),
      pin,
      { ...candidate, version: "0.0.4" },
    ),
    /pins goppi version/,
  )
})

/**
 * An eosa source repository with one commit per pinned tarball SHA-256, and the environment that
 * makes Git fetch from it wherever the gate names eosa's repository.
 */
async function fakeEosa(root, shas) {
  const repo = join(root, "eosa")
  const pins = join(repo, EOSA_TARBALL_PINS)
  const sourceCommit = execFileSync("git", ["-C", join(root, "package"), "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim()
  const { version } = JSON.parse(await readFile(join(root, "package", "package.json"), "utf8"))
  await mkdir(dirname(pins), { recursive: true })
  execFileSync("git", ["-C", repo, "init", "--quiet"])
  const commits = []
  for (const sha of shas) {
    await writeFile(
      pins,
      `${JSON.stringify({
        goppi_tarball_sha256: "e".repeat(64),
        release: { goppi_version: version, source_commit: sourceCommit, tarball_sha256: sha },
      })}\n`,
    )
    commit(repo)
    commits.push(
      execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    )
  }
  const env = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${repo}.insteadOf`,
    GIT_CONFIG_VALUE_0: EOSA_PIN.repository,
  }
  return { commits, env }
}

test("the eosa check fails unless the given eosa commit pins the gate's tarball, and records it", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"))
    manifest.version = "0.0.5"
    await writeFile(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
    commit(dir)
    const reference = join(root, "reference")
    await mkdir(reference)
    const pack = packWithScript(dir, reference)
    assert.equal(pack.status, 0, pack.stderr)
    const { sha256 } = JSON.parse(pack.stdout)
    assert.notEqual(sha256, "e".repeat(64))
    const eosa = await fakeEosa(root, ["e".repeat(64), sha256])
    // The result records the Node.js version each supported major would use: the running one, and
    // one given with --node, here an executable that only reports the other major's version.
    const running = process.versions.node.split(".")[0]
    const otherMajor = SUPPORTED_NODE_MAJORS.find((major) => major !== running)
    const otherNode = join(root, "node-other")
    await writeFile(otherNode, `#!/bin/sh\necho ${otherMajor}.99.0\n`)
    await chmod(otherNode, 0o755)
    const nodes = (given) =>
      SUPPORTED_NODE_MAJORS.map((major) =>
        major === running ? process.versions.node : major === given ? `${given}.99.0` : null,
      )
    const gateRun = async (ref, name, args = []) => {
      const out = join(root, name)
      await runGateProcess(
        ["--repo", dir, "--only", "eosa", ...args, "--eosa-ref", ref, "--out", out],
        { env: eosa.env },
      )
      const result = JSON.parse(await readFile(join(out, "result.json"), "utf8"))
      assert.deepEqual(result.options.nodes, nodes(args.length > 0 ? otherMajor : undefined))
      return result
    }
    const other = await gateRun(eosa.commits[0], "other")
    assert.deepEqual(other.eosa_pin, { ...EOSA_PIN, commit: eosa.commits[0] })
    const failed = other.checks.find((check) => check.id === "eosa")
    assert.equal(failed.status, "failed", failed.reason)
    assert.equal(
      failed.reason,
      `eosa commit ${eosa.commits[0]} pins goppi tarball ${"e".repeat(64)} in ${EOSA_TARBALL_PINS}, but the gate packed ${sha256}; pass the eosa commit that pins this tarball with --eosa-ref`,
    )
    assert.equal(other.verdict, "fail")
    const same = await gateRun(eosa.commits[1], "same", ["--node", otherNode])
    assert.deepEqual(same.eosa_pin, { ...EOSA_PIN, commit: eosa.commits[1] })
    assert.equal(same.package.sha256, sha256)
    // The pin matches; this package has no goppi, so no install gave eosa anything to read.
    assert.deepEqual(
      same.checks.find((check) => check.id === "eosa"),
      {
        id: "eosa",
        title: CHECKS.find(([id]) => id === "eosa")[1],
        status: "not_checked",
        reason: "no installed goppi passed its Quickstart",
      },
    )
  })
})

/**
 * Extend `smallPackage` with a minimal `goppi` CLI and Quickstart README lines so `install-node-*`
 * passes and `checkEosa` proceeds through `pip install` and `audit-trajectory`.
 */
async function runnableSmallPackage(root) {
  const dir = await smallPackage(root)
  const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"))
  manifest.bin = { goppi: "./cli.mjs" }
  manifest.files = [...manifest.files, "cli.mjs"]
  await writeFile(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(
    join(dir, "README.md"),
    "The first two result lines are exactly:\n\n```text\nQuickstart line 1\nQuickstart line 2\n```\n",
  )
  await writeFile(
    join(dir, "cli.mjs"),
    `#!/usr/bin/env node
import { mkdirSync } from "node:fs"
const args = process.argv.slice(2)
if (args[0] === "--version") console.log("x 1.0.0")
else if (args[0] === "--help") console.log("goppi <command> [options]\\n  try\\n")
else if (args[0] === "try") {
  mkdirSync("goppi-try", { recursive: true })
  console.log("Quickstart line 1\\nQuickstart line 2")
} else if (args[0] === "report") process.exit(0)
else if (args[0] === "run" && args[1] === "export-paired") console.log(JSON.stringify({ status: "success" }))
else process.exit(1)
`,
  )
  await chmod(join(dir, "cli.mjs"), 0o755)
  commit(dir)
  return dir
}

/**
 * A fake `python3` on PATH that creates a fake venv, logs the exact `pip install` arguments to
 * `PIP_LOG`, echoes the installed requirements (or `FAKE_FREEZE_OVERRIDE`) from `pip freeze`, and
 * creates a fake `eosa` CLI that returns valid trajectory reviews.
 */
async function fakePython(root) {
  const bin = join(root, "pybin")
  await mkdir(bin)
  const fakeVenvPython = `#!${process.execPath}
const { chmodSync, readFileSync, writeFileSync } = require("node:fs")
const { dirname, join } = require("node:path")
const args = process.argv.slice(2)
const venvBin = dirname(process.argv[1])
const state = join(venvBin, "installed.txt")
if (args[0] === "-m" && args[1] === "pip" && args[2] === "install") {
  if (process.env.PIP_LOG) writeFileSync(process.env.PIP_LOG, JSON.stringify(args) + "\\n")
  const reqs = args.slice(3).filter((arg) => !arg.startsWith("--"))
  writeFileSync(state, reqs.join("\\n") + "\\n")
  const eosaBin = join(venvBin, "eosa")
  writeFileSync(eosaBin, ${JSON.stringify(
    `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === "--version") console.log("eosa ${EOSA_PIN.version}")
else if (args[0] === "audit-trajectory") {
  const exchange = args[args.indexOf("--exchange") + 1] ?? ""
  const schema = exchange.endsWith("export-v2")
    ? "goppi_trajectory_review.v4"
    : "goppi_trajectory_review.v3"
  console.log(JSON.stringify({
    schema,
    state: "analyzed",
    trust_scope: {
      verifier_report_state: "report_accepted",
      content_closure: "verifier_reported_valid",
      verifier_source: "operator_configured_executable",
    },
    populations: { paired_rows: 2 },
  }))
} else process.exit(1)
`,
  )})
  chmodSync(eosaBin, 0o755)
} else if (args[0] === "-m" && args[1] === "pip" && args[2] === "freeze") {
  process.stdout.write(process.env.FAKE_FREEZE_OVERRIDE ?? readFileSync(state, "utf8"))
} else {
  process.exit(1)
}
`
  await writeFile(
    join(bin, "python3"),
    `#!${process.execPath}
const { chmodSync, mkdirSync, writeFileSync } = require("node:fs")
const { join } = require("node:path")
const args = process.argv.slice(2)
if (args[0] === "-c") {
  console.log("3.12")
} else if (args[0] === "-m" && args[1] === "venv") {
  const venvBin = join(args[2], "bin")
  mkdirSync(venvBin, { recursive: true })
  const py = join(venvBin, "python")
  writeFileSync(py, ${JSON.stringify(fakeVenvPython)})
  chmodSync(py, 0o755)
} else {
  process.exit(1)
}
`,
  )
  await chmod(join(bin, "python3"), 0o755)
  return bin
}

test("the eosa check installs the --eosa-ref commit via pip and verifies pip freeze matches it", async () => {
  const customPin = { ...EOSA_PIN, commit: "f".repeat(40) }
  assert.deepEqual(eosaPipRequirements(customPin), [
    `eosa-core @ git+${EOSA_PIN.repository}@${"f".repeat(40)}#subdirectory=packages/eosa-core`,
    `eosa @ git+${EOSA_PIN.repository}@${"f".repeat(40)}`,
  ])
  const goodFreeze = [
    `eosa @ git+${EOSA_PIN.repository}@${"f".repeat(40)}`,
    `eosa-core @ git+${EOSA_PIN.repository}@${"f".repeat(40)}#subdirectory=packages/eosa-core`,
  ].join("\n")
  assert.equal(eosaInstalledProblem(goodFreeze, customPin), undefined)
  assert.equal(
    eosaInstalledProblem(goodFreeze.replace("eosa-core", "eosa_core"), customPin),
    undefined,
  )
  assert.match(
    eosaInstalledProblem(goodFreeze.replaceAll("f".repeat(40), EOSA_PIN.commit), customPin),
    /installed eosa-core is at commit .* expected f{40}/,
  )
  assert.match(
    eosaInstalledProblem(
      [
        `eosa @ git+${EOSA_PIN.repository}@${EOSA_PIN.commit}`,
        `eosa-core @ git+${EOSA_PIN.repository}@${"f".repeat(40)}#subdirectory=packages/eosa-core`,
      ].join("\n"),
      customPin,
    ),
    /installed eosa is at commit .* expected f{40}/,
  )
  assert.match(
    eosaInstalledProblem("eosa==0.0.2\neosa-core==0.0.2\n", customPin),
    /pip freeze does not report eosa-core installed from git/,
  )

  await withRoot(async (root) => {
    const dir = await runnableSmallPackage(root)
    const reference = join(root, "reference")
    await mkdir(reference)
    const pack = packWithScript(dir, reference)
    assert.equal(pack.status, 0, pack.stderr)
    const { sha256 } = JSON.parse(pack.stdout)
    const eosa = await fakeEosa(root, [sha256])
    const ref = eosa.commits[0]
    assert.notEqual(ref, EOSA_PIN.commit)
    const pybin = await fakePython(root)
    const major = Number(process.versions.node.split(".")[0])

    const pipLog = join(root, "pip-args.json")
    const out = join(root, "out")
    await runGateProcess(
      ["--repo", dir, "--only", `install-node-${major},eosa`, "--eosa-ref", ref, "--out", out],
      { bin: pybin, env: { ...eosa.env, PIP_LOG: pipLog } },
    )
    const result = JSON.parse(await readFile(join(out, "result.json"), "utf8"))
    const eosaCheck = result.checks.find((check) => check.id === "eosa")
    assert.equal(eosaCheck.status, "passed", eosaCheck.reason)
    const pipArgs = JSON.parse(await readFile(pipLog, "utf8"))
    for (const expected of eosaPipRequirements({ ...EOSA_PIN, commit: ref }))
      assert.ok(pipArgs.includes(expected), `pip args missing ${expected}: ${pipArgs.join(" ")}`)
    assert.ok(
      !pipArgs.some((arg) => arg.includes(EOSA_PIN.commit)),
      `pip args fell back to default pin: ${pipArgs.join(" ")}`,
    )

    // If pip installed the default pin instead of --eosa-ref, pip freeze verification fails eosa.
    const mismatchOut = join(root, "mismatch")
    const wrongFreeze = `${eosaPipRequirements(EOSA_PIN).join("\n")}\n`
    await runGateProcess(
      [
        "--repo",
        dir,
        "--only",
        `install-node-${major},eosa`,
        "--eosa-ref",
        ref,
        "--out",
        mismatchOut,
      ],
      { bin: pybin, env: { ...eosa.env, FAKE_FREEZE_OVERRIDE: wrongFreeze } },
    )
    const mismatchResult = JSON.parse(await readFile(join(mismatchOut, "result.json"), "utf8"))
    const mismatchCheck = mismatchResult.checks.find((check) => check.id === "eosa")
    assert.equal(mismatchCheck.status, "failed", mismatchCheck.reason)
    assert.match(
      mismatchCheck.reason,
      new RegExp(`installed eosa-core is at commit ${EOSA_PIN.commit}, expected ${ref}`),
    )
  })
})

test("every Docker step receives the gate's tarball and its SHA-256", async () => {
  assert.deepEqual(
    dockerStepEnvironment({ tarball: "/t/x.tgz", sha256: "a".repeat(64) }, { PATH: "/bin" }),
    {
      PATH: "/bin",
      GOPPI_ACCEPTANCE_TARBALL: "/t/x.tgz",
      GOPPI_ACCEPTANCE_TARBALL_SHA256: "a".repeat(64),
    },
  )
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    // A `docker` that lists no containers, so the steps below are the package's own recorders.
    const bin = join(root, "bin")
    await mkdir(bin)
    await writeFile(join(bin, "docker"), "#!/bin/sh\nexit 0\n")
    await chmod(join(bin, "docker"), 0o755)
    const log = join(root, "steps.jsonl")
    const out = join(root, "out")
    const gate = spawnSync(
      process.execPath,
      [gateScript, "--repo", dir, "--only", "docker", "--out", out],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STEP_LOG: log },
      },
    )
    const result = JSON.parse(await readFile(join(out, "result.json"), "utf8"))
    assert.equal(result.checks.find((check) => check.id === "docker").status, "passed", gate.stderr)
    const steps = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.deepEqual(
      steps.map(({ step }) => step),
      ["sh", "test:docker", "test:e2e:docker", "test:e2e:task-run:docker"],
    )
    for (const step of steps) {
      assert.equal(step.actual, result.package.sha256, step.step)
      assert.equal(step.expected, result.package.sha256, step.step)
      assert.match(step.tarball, new RegExp(`/${result.package.name.replace(/\./g, "\\.")}$`))
    }
  })
})

test("a packaged lane installs the given tarball, and with a SHA-256 set never packs its own", async () => {
  await withRoot(async (root) => {
    const source = join(root, "x-1.0.0.tgz")
    await writeFile(source, "bytes")
    const sha = await sha256Of(source)
    const into = async (environment) => {
      const directory = await mkdtemp(join(root, "lane-"))
      return releaseTarballIn(join(root, "no-repository"), directory, environment)
    }
    const copied = await into({
      GOPPI_ACCEPTANCE_TARBALL: source,
      GOPPI_ACCEPTANCE_TARBALL_SHA256: sha,
    })
    assert.equal(await sha256Of(copied), sha)
    assert.equal(copied.endsWith("/x-1.0.0.tgz"), true)
    assert.equal(await sha256Of(await into({ GOPPI_ACCEPTANCE_TARBALL: source })), sha)
    await assert.rejects(
      into({ GOPPI_ACCEPTANCE_TARBALL: source, GOPPI_ACCEPTANCE_TARBALL_SHA256: "0".repeat(64) }),
      /GOPPI_ACCEPTANCE_TARBALL has SHA-256 [0-9a-f]{64}, expected 0{64}/,
    )
    await assert.rejects(
      into({ GOPPI_ACCEPTANCE_TARBALL_SHA256: sha }),
      /GOPPI_ACCEPTANCE_TARBALL_SHA256 is set without GOPPI_ACCEPTANCE_TARBALL/,
    )
  })
})
