import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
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
  checkPackage,
  decodeText,
  formatFinding,
  parseManifest,
} from "../../scripts/public-snapshot.mjs"
import {
  AGENT_RUN,
  agentRunContainer,
  agentRunHostProblem,
  agentRunPinProblem,
  agentRunProblem,
  archivedCommit,
  CHECKS,
  CLAUDE_VERSION_LIST,
  changelogListsHomebrewLimitation,
  checkDocs,
  checkEosaAcceptance,
  checkExports,
  dockerStepEnvironment,
  documentFindings,
  EOSA_PIN,
  EOSA_TARBALL_PINS,
  eosaInstalledProblem,
  eosaPinProblem,
  eosaPipRequirements,
  evaluateCiRuns,
  exitCodeOf,
  Gate,
  goppiContainers,
  homebrewVerdict,
  judgeAgentRunReport,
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
import { SUPPORTED_NODE_MAJORS, SUPPORTED_NODE_MINIMUMS } from "../../scripts/supported-node.mjs"
import { versionLineCode } from "../../scripts/version-line.mjs"
import { CLAUDE_CODE_NATIVE_VERSIONS } from "../../src/runner/claude-code-native-versions.ts"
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

const agentRunRecord = (commit, change = {}) => ({
  status: "passed",
  commit,
  run_url: "https://github.com/o/r/actions/runs/1/attempts/1",
  claude_code: AGENT_RUN.claude.map(({ version }) => ({ version, status: "passed" })),
  ...change,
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
    agent_run: agentRunRecord("a".repeat(40)),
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
  // The refusal names the value: it can be a workflow input typed by hand. It stays on one line,
  // so the value cannot start a workflow command such as `::error::` in the Actions log.
  for (const [ref, shown] of [
    ["f".repeat(8), `"${"f".repeat(8)}"`],
    ["f".repeat(41), `"${"f".repeat(41)}"`],
    ["main", '"main"'],
    ["F".repeat(40), `"${"F".repeat(40)}"`],
    ["", '""'],
    [" ", '" "'],
    [` ${"f".repeat(40)}`, `" ${"f".repeat(40)}"`],
    [`${"f".repeat(40)}\n`, `"${"f".repeat(40)}\\n"`],
    ["main\r\n::error::forged", '"main\\r\\n::error::forged"'],
  ])
    assert.throws(
      () => parseArguments(["--eosa-ref", ref]),
      (error) =>
        error instanceof UsageError &&
        error.message.endsWith(`, not ${shown}`) &&
        !/[\r\n]/.test(error.message),
      shown,
    )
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

test("only an agent run that passed on the judged commit counts", () => {
  const commit = "a".repeat(40)
  assert.equal(agentRunProblem(agentRunRecord(commit), commit), undefined)
  const bad = [
    null,
    agentRunRecord("b".repeat(40)),
    agentRunRecord(null),
    agentRunRecord(commit, { status: "failed" }),
    agentRunRecord(commit, { run_url: null }),
    // One of the pinned versions is missing, did not run, failed or is there twice; an old record.
    ...AGENT_RUN.claude.flatMap(({ version }) => {
      const { claude_code: all } = agentRunRecord(commit)
      const withStatus = (status) =>
        all.map((entry) => (entry.version === version ? { ...entry, status } : entry))
      return [
        all.filter((entry) => entry.version !== version),
        withStatus("failed"),
        withStatus("not_run"),
        [...all, { version, status: "passed" }],
        version,
      ].map((claude_code) => agentRunRecord(commit, { claude_code }))
    }),
    agentRunRecord(commit, { claude_code: undefined }),
    agentRunRecord(commit, {
      claude_code: [...agentRunRecord(commit).claude_code, { version: "9.9.9", status: "passed" }],
    }),
  ]
  for (const record of bad) {
    assert.notEqual(agentRunProblem(record, commit), undefined, JSON.stringify(record))
    assert.throws(
      () => mergeResults([{ ...run({}), agent_run: record }, run({})]),
      (error) => error instanceof UsageError && /agent-run passed, but/.test(error.message),
      JSON.stringify(record),
    )
  }
  assert.notEqual(agentRunProblem(agentRunRecord(undefined), undefined), undefined)
  // A host that did not run it leaves the check to the Linux run, whose record the merge keeps.
  const mac = { ...run({ "agent-run": "not_checked" }), agent_run: null }
  const merged = mergeResults([mac, run({})])
  assert.equal(merged.verdict, "pass")
  assert.deepEqual(merged.agent_run, agentRunRecord(commit))
  assert.match(
    renderTable(merged),
    /^Agent run: passed on commit `a{40}`, https:\/\/github\.com\/o\/r\/actions\/runs\/1\/attempts\/1$/m,
  )
  // Without any agent run the candidate does not pass; with a failed one it fails.
  assert.equal(mergeResults([mac, mac]).verdict, "incomplete")
  const failedRecord = agentRunRecord(commit, { status: "failed" })
  const failedRun = { ...run({ "agent-run": "failed" }), agent_run: failedRecord }
  const withFailure = mergeResults([run({}), failedRun])
  assert.equal(withFailure.verdict, "fail")
  assert.deepEqual(withFailure.agent_run, failedRecord)
})

/** Vitest's JSON report when every required test passed. */
function agentRunReport() {
  return {
    success: true,
    numTotalTests: 3,
    numPassedTests: 3,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: AGENT_RUN.tests.map(({ file, title }, index) => ({
      name: `/work/${file}`,
      assertionResults: [
        { title, status: "passed" },
        ...(index === 0 ? [{ title: "another", status: "passed" }] : []),
      ],
    })),
  }
}

test("a missing, skipped, todo or failed agent-run test is not a pass", () => {
  assert.deepEqual(judgeAgentRunReport(agentRunReport()), {
    tests: { total: 3, passed: 3, failed: 0, skipped: 0, todo: 0 },
  })
  for (const report of [undefined, {}, { success: true }])
    assert.equal(judgeAgentRunReport(report).problem, "there is no test report")
  for (const [name, change] of Object.entries({
    "a skipped required test": (report) => {
      report.testResults[1].assertionResults[0].status = "skipped"
    },
    "a removed required test": (report) => report.testResults[1].assertionResults.pop(),
    "a duplicated required test": (report) =>
      report.testResults[1].assertionResults.push(report.testResults[1].assertionResults[0]),
    "a missing file": (report) => report.testResults.pop(),
    "the required test in another file": (report) => {
      report.testResults[1].name = "/work/tests/other.test.ts"
    },
    "another failed test": (report) => {
      report.numPassedTests = 2
      report.numFailedTests = 1
    },
    "another skipped test": (report) => {
      report.numPassedTests = 2
      report.numPendingTests = 1
    },
    "a todo test": (report) => {
      report.numPassedTests = 2
      report.numTodoTests = 1
    },
    "an unsuccessful run": (report) => {
      report.success = false
    },
  })) {
    const report = agentRunReport()
    change(report)
    assert.notEqual(judgeAgentRunReport(report).problem, undefined, name)
  }
})

test("the gate pins the oldest and the newest accepted Claude Code", async () => {
  // Fails when a version joins the list and AGENT_RUN keeps the old pins.
  // docs/CLAUDE_CODE_VERSIONS.md, step 4 of "Add a version", says what to change.
  const source = await read(CLAUDE_VERSION_LIST)
  assert.equal(agentRunPinProblem(source), undefined)
  assert.deepEqual(
    AGENT_RUN.claude.map(({ version }) => version),
    [CLAUDE_CODE_NATIVE_VERSIONS[0], CLAUDE_CODE_NATIVE_VERSIONS.at(-1)],
  )
  for (const { version, url, sha256 } of AGENT_RUN.claude) {
    assert.equal(
      url,
      `https://downloads.claude.ai/claude-code-releases/${version}/linux-x64/claude`,
    )
    assert.match(sha256, /^[0-9a-f]{64}$/)
  }
  assert.equal(new Set(AGENT_RUN.claude.map(({ sha256 }) => sha256)).size, AGENT_RUN.claude.length)

  const [oldest, newest] = AGENT_RUN.claude
  const added = source.replace(`  "${newest.version}",\n]`, `  "${newest.version}",\n  "9.9.9",\n]`)
  assert.notEqual(added, source)
  for (const problem of [
    agentRunPinProblem(added),
    agentRunPinProblem(source.replace(`  "${oldest.version}",\n`, "")),
    agentRunPinProblem(source, [oldest]),
    agentRunPinProblem(source, [newest]),
    agentRunPinProblem(source, [newest, oldest]),
    agentRunPinProblem(source, []),
  ])
    assert.match(problem ?? "", /but the oldest and the newest version in .* are /)
  // "Newest" is the last entry, so a version in the wrong place must not hide.
  for (const [before, version] of [
    [newest.version, "9.9.9"],
    [newest.version, "2.1.99"],
    [newest.version, newest.version],
  ])
    assert.match(
      agentRunPinProblem(source.replace(`  "${before}",\n`, `  "${version}",\n  "${before}",\n`)) ??
        "",
      /are not oldest first at /,
      version,
    )
  for (const unreadable of ["", "export const CLAUDE_CODE_NATIVE_VERSIONS = [] as const\n"])
    assert.match(agentRunPinProblem(unreadable) ?? "", /cannot read the Claude Code versions/)
  // A list with one version needs one run.
  const single = `export const CLAUDE_CODE_NATIVE_VERSIONS = ["${oldest.version}"] as const\n`
  assert.equal(agentRunPinProblem(single, [oldest]), undefined)
})

test("the agent run stays offline, without credentials, on a discarded hosted runner", async () => {
  const hosted = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }
  const host = { env: hosted, platform: "linux", arch: "x64" }
  assert.equal(agentRunHostProblem(host), undefined)
  for (const change of [
    { env: {} },
    { env: { ...hosted, RUNNER_ENVIRONMENT: "self-hosted" } },
    { env: { RUNNER_ENVIRONMENT: "github-hosted" } },
    { platform: "darwin" },
    { arch: "arm64" },
  ])
    assert.notEqual(agentRunHostProblem({ ...host, ...change }), undefined, JSON.stringify(change))

  const image = AGENT_RUN.images[(await read(".nvmrc")).trim()]
  assert.match(image ?? "", /@sha256:[0-9a-f]{64}$/, "AGENT_RUN pins an image for .nvmrc")
  const argv = agentRunContainer({
    name: "goppi-gate-agent-run-1.2.3",
    image,
    source: "/t/source",
    inputs: "/t/inputs",
    results: "/out/agent-run",
    uid: 1001,
    gid: 1002,
  })
  const options = argv.slice(0, argv.indexOf(image))
  const values = (flag) => options.filter((_, index) => options[index - 1] === flag)
  assert.deepEqual(values("--network"), ["none"])
  assert.deepEqual(values("--cap-drop"), ["ALL"])
  assert.deepEqual(values("--security-opt"), ["no-new-privileges"])
  assert.deepEqual(values("--user"), ["1001:1002"])
  assert.deepEqual(values("--pull"), ["never"])
  assert.ok(options.includes("--read-only"))
  // Only the candidate copy, the pinned CLI and the results are shared, and no host login or key.
  assert.deepEqual(values("--mount"), [
    "type=bind,src=/t/source,dst=/work",
    "type=bind,src=/t/inputs,dst=/inputs,readonly",
    "type=bind,src=/out/agent-run,dst=/results",
  ])
  assert.deepEqual(values("--env"), [
    "HOME=/tmp/goppi-home",
    "GOPPI_CLAUDE_LOOPBACK_ISOLATED=1",
    "GOPPI_CLAUDE_BIN=/inputs/claude",
  ])
  assert.doesNotMatch(
    options.join(" "),
    /--privileged|--cap-add|--volume|docker\.sock|(?:^| )-[ev]/,
  )
  for (const { file, title } of AGENT_RUN.tests) {
    assert.ok(argv.includes(file))
    assert.equal((await read(file)).split(`"${title}"`).length, 2, `${file} has the test once`)
  }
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
  assert.deepEqual(documentFindings({ ...texts, minimums: SUPPORTED_NODE_MINIMUMS }), [])
  // The gate's own check, with the floor it passes itself.
  assert.equal((await checkDocs(undefined, { texts })).status, "passed")
  assert.equal(quickstartLines(texts.readme).length, 2)
  assert.equal(changelogListsHomebrewLimitation(texts.changelog, texts.pkg.version), false)
  assert.equal(changelogListsHomebrewLimitation(texts.changelog, "0.0.4"), true)
  const drifted = documentFindings({
    ...texts,
    pkg: { ...texts.pkg, version: "9.9.9" },
    minimums: [...SUPPORTED_NODE_MINIMUMS, "28.0.0"],
  })
  assert.ok(drifted.some((finding) => /README\.md has no compatibility row/.test(finding)))
  assert.ok(drifted.some((finding) => /CHANGELOG\.md has no entry for 9\.9\.9/.test(finding)))
  assert.ok(drifted.some((finding) => /engines/.test(finding)))
  const wider = { ...texts.pkg, engines: { node: `${texts.pkg.engines.node} || >=27` } }
  assert.ok(
    documentFindings({ ...texts, pkg: wider, minimums: SUPPORTED_NODE_MINIMUMS }).some((finding) =>
      /expected exactly/.test(finding),
    ),
  )
  // An older floor than the runtime gate's would let npm install a package that then refuses to run.
  const older = { ...texts.pkg, engines: { node: "^24.0.0 || ^26.0.0" } }
  assert.ok(
    documentFindings({ ...texts, pkg: older, minimums: SUPPORTED_NODE_MINIMUMS }).some((finding) =>
      /expected exactly \^24\.0\.0 \|\| \^26\.15\.1/.test(finding),
    ),
  )
  // Each README sentence and table row is held to the same minimum.
  for (const [key, from, to] of [
    ["readme", "Node.js **24.x, or 26.15.1 and later 26.x**", "Node.js **24 or 26**"],
    ["readme", "| 24.x, or 26.15.1 and later 26.x |", "| Any 24.x or 26.x release |"],
    ["readmeKo", "Node.js **24.x, 또는 26.15.1 이상의 26.x**", "Node.js **24 또는 26**"],
    ["readmeKo", "| 24.x, 또는 26.15.1 이상의 26.x |", "| 24.x·26.x의 모든 릴리스 |"],
  ]) {
    const stale = { ...texts, [key]: texts[key].replace(from, to) }
    assert.notEqual(stale[key], texts[key])
    assert.equal(documentFindings({ ...stale, minimums: SUPPORTED_NODE_MINIMUMS }).length, 1, from)
  }
  const raised = documentFindings({ ...texts, minimums: ["24.0.0", "26.16.0"] })
  assert.equal(raised.length, 5, raised.join("\n"))
  const otherEosa = texts.readme.replace(`| \`${EOSA_PIN.version}\` (PyPI`, "| `0.0.9` (PyPI")
  assert.ok(
    documentFindings({ ...texts, readme: otherEosa, minimums: SUPPORTED_NODE_MINIMUMS }).some(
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
  // The tested commit is the one this run checked out: no commit or branch is pinned in the file.
  assert.doesNotMatch(workflow, /^\s+(?:ref|repository):|(?<!@)\b[0-9a-f]{40}\b/m)
  const gateJob = /^ {2}gate:\n[\s\S]*?(?=^ {2}[\w-]+:$|(?![\s\S]))/m.exec(workflow)[0]
  assert.match(gateJob, /^ {4}runs-on: ubuntu-\d+\.\d+$/m)
  // Every agent run can reach its limit of 20 minutes before the job's own limit ends the job.
  const minutes = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(gateJob)[1])
  assert.ok(minutes >= AGENT_RUN.claude.length * 20 + 20, `${minutes} minutes`)
  assert.match(workflow, /--quality=skip/)
  assert.match(
    workflow,
    /release-gate\.mjs --node "\$RELEASE_GATE_NODE_24" --eosa-ref "\$EOSA_REF" --agent-run --skip-docker --quality=skip --partial --out "\$RUNNER_TEMP\//,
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

/**
 * What a Git hook sets for its own repository. The gate must not follow it, so every gate process
 * here gets it.
 */
const HOOK_ENVIRONMENT = Object.freeze({
  GIT_DIR: join(tmpdir(), "no-such-git-directory"),
  GIT_INDEX_FILE: join(tmpdir(), "no-such-index"),
})

async function runGateProcess(args, { bin, env = {}, script = gateScript } = {}) {
  const outcome = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...HOOK_ENVIRONMENT,
      ...env,
      PATH: `${bin ? `${bin}:` : ""}${process.env.PATH}`,
    },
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

test("the agent run stops before any command off a hosted runner or for another commit", async () => {
  await withRoot(async (root) => {
    const { repo, git } = await candidateRepository(root)
    const commit = git("rev-parse", "HEAD").toString().trim()
    // Commands the check would start; each leaves a trace.
    const bin = join(root, "bin")
    await mkdir(bin)
    for (const name of ["docker", "curl"]) {
      await writeFile(
        join(bin, name),
        `#!/bin/sh\ntouch ${JSON.stringify(join(root, "started"))}\n`,
      )
      await chmod(join(bin, name), 0o755)
    }
    const actions = {
      GITHUB_ACTIONS: "true",
      RUNNER_ENVIRONMENT: "github-hosted",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "7",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_SHA: commit,
    }
    const cases = [
      [[], actions, "not_checked", /not requested/],
      [
        ["--agent-run"],
        { ...actions, RUNNER_ENVIRONMENT: "self-hosted" },
        "failed",
        /only on a GitHub-hosted runner/,
      ],
    ]
    if (process.platform === "linux" && process.arch === "x64")
      cases.push([
        ["--agent-run"],
        { ...actions, GITHUB_SHA: "b".repeat(40) },
        "failed",
        /is for b{40}, not the candidate/,
      ])
    for (const [index, [args, env, status, reason]] of cases.entries()) {
      const out = join(root, `out-${index}`)
      const outcome = await runGateProcess(
        ["--repo", repo, "--only", "agent-run", "--partial", ...args, "--out", out],
        { bin, env },
      )
      const check = await checkStatus(out, "agent-run")
      assert.equal(check.status, status, check.reason)
      assert.match(check.reason, reason)
      const { agent_run: record } = JSON.parse(await readFile(join(out, "result.json"), "utf8"))
      // A run that was asked for and did not happen turns the job red and stays on record.
      if (status === "failed") {
        assert.equal(outcome.status, 1)
        assert.equal(record.status, "failed")
        assert.equal(record.commit, null)
      } else assert.equal(record, null)
    }
    assert.deepEqual((await readdir(root)).includes("started"), false)
  })
})

test("the agent run needs a pass with every pinned Claude Code", {
  skip: process.platform !== "linux" || process.arch !== "x64" ? "needs Linux x64" : false,
}, async () => {
  await withRoot(async (root) => {
    const { repo, git } = await candidateRepository(root)
    await mkdir(join(repo, "src", "runner"), { recursive: true })
    await mkdir(join(repo, "node_modules"))
    await writeFile(join(repo, ".gitignore"), "qa-evidence/\nnode_modules/\n")
    await writeFile(join(repo, ".nvmrc"), await read(".nvmrc"))
    await writeFile(join(repo, CLAUDE_VERSION_LIST), await read(CLAUDE_VERSION_LIST))
    git("add", "--all")
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "y")
    const commit = git("rev-parse", "HEAD").toString().trim()

    // This gate, but for the checksums: the fake `curl` writes the URL as the CLI.
    const gate = join(root, "gate")
    for (const directory of ["scripts", "src/runtime"])
      await cp(new URL(`../../${directory}`, import.meta.url), join(gate, directory), {
        recursive: true,
      })
    const script = join(gate, "scripts", "release-gate.mjs")
    let text = await readFile(script, "utf8")
    for (const { url, sha256 } of AGENT_RUN.claude)
      text = text.replace(sha256, createHash("sha256").update(url).digest("hex"))
    await writeFile(script, text)

    const bin = join(root, "bin")
    await mkdir(bin)
    const tool = async (name, body) => {
      await writeFile(join(bin, name), `#!${process.execPath}\n${body}`)
      await chmod(join(bin, name), 0o755)
    }
    await tool(
      "curl",
      `const args = process.argv.slice(2)
require("node:fs").writeFileSync(args[args.indexOf("-o") + 1], args.at(-1))`,
    )
    // A container that reports what FAKE_AGENT_RUN says for the version of its mounted CLI.
    await tool(
      "docker",
      `const fs = require("node:fs")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(join(root, "docker.log"))}, args.slice(0, 5).join(" ") + "\\n")
if (args[0] !== "run") process.exit(0)
const mounted = (dst) =>
  args.map((arg) => /^type=bind,src=([^,]+),dst=([^,]+)/.exec(arg)).find((m) => m?.[2] === dst)[1]
const version = /releases\\/([^/]+)\\//.exec(fs.readFileSync(mounted("/inputs") + "/claude", "utf8"))[1]
const work = mounted("/work")
const results = mounted("/results")
if (fs.existsSync(work + "/left-by-a-run")) process.exit(9)
fs.writeFileSync(work + "/left-by-a-run", "")
const change = JSON.parse(process.env.FAKE_AGENT_RUN)[version] ?? {}
if (change.hang) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000)
fs.writeFileSync(results + "/node-version.txt", process.env.FAKE_NODE + "\\n")
fs.writeFileSync(results + "/claude-version.txt", (change.version ?? version) + " (Claude Code)\\n")
fs.writeFileSync(results + "/vitest.json", JSON.stringify({ ...JSON.parse(process.env.FAKE_REPORT), ...change.report }))
process.exit(change.exit ?? 0)
`,
    )

    const [oldest, newest] = AGENT_RUN.claude.map(({ version }) => version)
    const agentRun = async (name, changes, gateText = text) => {
      await writeFile(script, gateText)
      const out = join(root, `out-${name}`)
      const outcome = await runGateProcess(
        ["--repo", repo, "--only", "agent-run", "--partial", "--agent-run", "--out", out],
        {
          bin,
          script,
          env: {
            GITHUB_ACTIONS: "true",
            RUNNER_ENVIRONMENT: "github-hosted",
            GITHUB_SERVER_URL: "https://github.com",
            GITHUB_REPOSITORY: "o/r",
            GITHUB_RUN_ID: "7",
            GITHUB_RUN_ATTEMPT: "2",
            GITHUB_SHA: commit,
            FAKE_AGENT_RUN: JSON.stringify(changes),
            FAKE_NODE: `v${(await read(".nvmrc")).trim()}`,
            FAKE_REPORT: JSON.stringify(agentRunReport()),
          },
        },
      )
      const { agent_run: record } = JSON.parse(await readFile(join(out, "result.json"), "utf8"))
      const check = await checkStatus(out, "agent-run")
      assert.equal(record.status, check.status, outcome.stderr)
      return { check, record, out }
    }
    const statuses = ({ record }) => record.claude_code?.map((entry) => entry.status)

    const good = await agentRun("good", {})
    assert.equal(good.check.status, "passed", good.check.reason)
    assert.equal(agentRunProblem(good.record, commit), undefined)
    for (const version of [oldest, newest]) {
      assert.ok(good.check.reason.includes(`Claude Code ${version} (3 of 3 tests passed`))
      assert.ok((await readdir(join(good.out, "agent-run", version))).includes("vitest.json"))
    }

    const skipped = { numPassedTests: 2, numPendingTests: 1 }
    for (const [name, version, change] of [
      ["skip-oldest", oldest, { report: skipped }],
      ["skip-newest", newest, { report: skipped }],
      ["fail-newest", newest, { exit: 1 }],
      ["other-newest", newest, { version: oldest }],
    ]) {
      const result = await agentRun(name, { [version]: change })
      assert.equal(result.check.status, "failed", name)
      assert.match(result.check.reason, new RegExp(`^Claude Code ${RegExp.escape(version)}: `))
      // The other version still ran, and the record names the one that failed.
      assert.deepEqual(
        statuses(result),
        [oldest, newest].map((each) => (each === version ? "failed" : "passed")),
      )
    }

    // At the time limit, the container goes away before the next version starts.
    const limit = "{ timeoutMs: 20 * MINUTE }"
    assert.equal(text.split(limit).length, 2)
    await rm(join(root, "docker.log"))
    const late = await agentRun(
      "late-oldest",
      { [oldest]: { hang: true } },
      text.replace(limit, "{ timeoutMs: 2_000 }"),
    )
    assert.match(late.check.reason, /timed out/)
    assert.deepEqual(statuses(late), ["failed", "passed"])
    assert.deepEqual(
      (await readFile(join(root, "docker.log"), "utf8")).trim().split("\n").slice(1),
      [
        `run --rm --name goppi-gate-agent-run-${oldest} --pull`,
        `rm --force goppi-gate-agent-run-${oldest}`,
        `run --rm --name goppi-gate-agent-run-${newest} --pull`,
      ],
    )

    // A file with another checksum never runs, whichever version it is.
    for (const { version, url } of AGENT_RUN.claude) {
      const pin = createHash("sha256").update(url).digest("hex")
      const wrong = await agentRun(`sha-${version}`, {}, text.replace(pin, "0".repeat(64)))
      assert.equal(wrong.check.status, "failed")
      assert.match(
        wrong.check.reason,
        new RegExp(`^Claude Code ${RegExp.escape(version)} has SHA-256`),
      )
      assert.deepEqual(statuses(wrong), ["not_run", "not_run"])
    }

    // A gate that lost one of the two versions fails before it starts a container.
    const entries = [
      ...text.matchAll(/^ {4}Object\.freeze\(\{\n {6}version: [\s\S]*?^ {4}\}\),\n/gm),
    ]
    assert.equal(entries.length, 2)
    for (const [index, [entry]] of entries.entries()) {
      const result = await agentRun(`without-${index}`, {}, text.replace(entry, ""))
      assert.equal(result.check.status, "failed")
      assert.match(result.check.reason, /^AGENT_RUN pins Claude Code .*, but the oldest and the/)
    }
  })
})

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

/** Puts a command `name` first on PATH that writes its arguments and environment, then runs `script`. */
async function recordingTool(root, name, script) {
  const bin = join(root, "recording-bin")
  const calls = join(root, `${name}-calls`)
  await mkdir(bin, { recursive: true })
  await writeFile(
    join(bin, name),
    `#!${process.execPath}
const args = process.argv.slice(2)
require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, env: process.env }) + "\\n")
${script}
`,
  )
  await chmod(join(bin, name), 0o755)
  const read = async () =>
    (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  return { bin, read }
}
const TOKENS = Object.freeze({ GH_TOKEN: "gh-token", GITHUB_TOKEN: "github-token" })
const boundToRepository = (env) => Object.keys(HOOK_ENVIRONMENT).filter((name) => name in env)

test("the quality check gives gh the tokens and no variable that binds Git to a repository", async () => {
  await withRoot(async (root) => {
    const { repo } = await candidateRepository(root)
    const gh = await recordingTool(
      root,
      "gh",
      `console.log(JSON.stringify({ total_count: 0, workflow_runs: [] }))`,
    )
    await runGateProcess(["--repo", repo, "--only", "quality", "--out", join(root, "out")], {
      bin: gh.bin,
      env: TOKENS,
    })
    const calls = await gh.read()
    assert.equal(calls.length, 1)
    for (const { args, env } of calls) {
      assert.equal(args[0], "api")
      assert.deepEqual({ GH_TOKEN: env.GH_TOKEN, GITHUB_TOKEN: env.GITHUB_TOKEN }, TOKENS)
      assert.deepEqual(boundToRepository(env), [])
    }
  })
})

test("the commit of the agent run's archive is read without tokens or a bound repository", async () => {
  await withRoot(async (root) => {
    const { git } = await candidateRepository(root)
    const archive = join(root, "source.tar")
    git("archive", "--format=tar", "-o", archive, "HEAD")
    assert.equal(
      archivedCommit(await readFile(archive)),
      git("rev-parse", "HEAD").toString().trim(),
    )
    assert.equal(archivedCommit(Buffer.alloc(1024)), null)
    // The gate takes its environment when it starts, so this needs a process of its own.
    const tool = await recordingTool(
      root,
      "git",
      `if (args[0] === "rev-parse") console.log("GIT_DIR\\nGIT_INDEX_FILE")`,
    )
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const gate = await import(${JSON.stringify(new URL("../../scripts/release-gate.mjs", import.meta.url).href)}); gate.archivedCommit(Buffer.alloc(8192))`,
      ],
      {
        encoding: "utf8",
        env: {
          ...HOOK_ENVIRONMENT,
          ...TOKENS,
          NPM_TOKEN: "npm-marker",
          PRIVATE_VALUE: "private-marker",
          PATH: tool.bin,
        },
      },
    )
    assert.equal(child.status, 0, child.stderr)
    const calls = await tool.read()
    assert.deepEqual(
      calls.map(({ args }) => args),
      [["rev-parse", "--local-env-vars"], ["get-tar-commit-id"]],
    )
    for (const { env } of calls) {
      assert.deepEqual(boundToRepository(env), [])
      assert.deepEqual(
        Object.keys(TOKENS).filter((name) => name in env),
        [],
      )
    }
    assert.equal(calls[0].env.NPM_TOKEN, undefined)
    assert.equal(calls[0].env.PRIVATE_VALUE, undefined)
  })
})

test("a failed git get-tar-commit-id cannot supply the commit for an agent run", async () => {
  await withRoot(async (root) => {
    const commit = "a".repeat(40)
    const script = `import { archivedCommit } from ${JSON.stringify(gateScript)}
      console.log(JSON.stringify(archivedCommit(Buffer.alloc(1024))))`
    for (const failure of ["missing", "exit 128", "kill -TERM $$"]) {
      const git = join(root, "git")
      if (failure !== "missing")
        await writeFile(
          git,
          `#!/bin/sh\nif [ "$1" = rev-parse ]; then echo GIT_DIR; exit 0; fi\necho ${commit}\n${failure}\n`,
          { mode: 0o755 },
        )
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        env: { PATH: root },
        encoding: "utf8",
      })
      assert.equal(child.status, 0, child.stderr)
      const archived = JSON.parse(child.stdout)
      assert.equal(archived, null, failure)
      assert.match(agentRunProblem(agentRunRecord(archived), commit), /tested no commit/)
    }
  })
})

test("the gate does not start when Git cannot name the variables that bind it to a repository", async () => {
  await withRoot(async (root) => {
    const { repo } = await candidateRepository(root)
    const bin = join(root, "bin")
    await mkdir(bin)
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
    const out = join(root, "out")
    for (const [answer, reason] of [
      ["echo GIT_DIR; exit 1", /: it exited 1$/],
      ["echo private-output; echo private-error >&2; exit 128", /: it exited 128$/],
      ["exit 0", /: it exited 0 without GIT_DIR in its output$/m],
      ["kill -9 $$", /: it was ended by SIGKILL$/m],
    ]) {
      await writeFile(
        join(bin, "git"),
        `#!/bin/sh\ncase "$*" in "rev-parse --local-env-vars") ${answer} ;; esac\nexec "${realGit}" "$@"\n`,
      )
      await chmod(join(bin, "git"), 0o755)
      for (const args of [
        ["--repo", repo, "--only", "docs", "--out", out],
        ["merge", "one.json", "two.json", "--out", out],
      ]) {
        const stopped = await runGateProcess(args, { bin })
        assert.equal(stopped.status, 1, stopped.stderr)
        assert.equal(stopped.stdout, "")
        assert.match(stopped.stderr, /^the release gate did not start: /)
        assert.match(stopped.stderr.trim(), reason)
        assert.doesNotMatch(stopped.stderr, /private-output|private-error/)
        assert.equal((await readdir(root)).includes("out"), false)
      }
    }
    await rm(join(bin, "git"))
    const missing = spawnSync(process.execPath, [gateScript, "merge", "a", "b", "--out", out], {
      env: { PATH: bin },
      encoding: "utf8",
    })
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /git was not found \(ENOENT\)/)
  })
})

test("each read of eosa's history has 2 minutes, and a read that hits a limit is not checked", async () => {
  await withRoot(async (root) => {
    const { commit } = JSON.parse(await read("fixtures/exchange-contract/eosa-acceptance.json"))
    const log = "read.log"
    await writeFile(join(root, log), "")
    const commands = []
    const check = (outcomeOf) =>
      checkEosaAcceptance(
        {
          root: fileURLToPath(new URL("../../", import.meta.url)),
          out: root,
          run: async (_id, argv, options) => {
            commands.push([argv, options])
            return { code: 0, stdout: `${commit}\n`, log, timedOut: false, ...outcomeOf(argv) }
          },
        },
        {},
        { eosa: EOSA_PIN },
      )
    assert.equal((await check(() => ({}))).status, "passed")
    assert.equal(commands.filter(([argv]) => argv.includes("fetch")).length, 2)
    for (const [argv, options] of commands)
      assert.equal(options.timeoutMs, 2 * 60_000, argv.join(" "))
    const stopped = await check((argv) =>
      argv.includes("fetch") ? { code: 124, timedOut: true } : {},
    )
    assert.equal(stopped.status, "not_checked")
    assert.match(stopped.reason, /^cannot read eosa main; git fetch exited 124 \(timed out\)/)

    // The gate ends a command, and the processes it started, at the limit.
    await mkdir(join(root, "logs"))
    const gate = new Gate(root, root)
    const slow = await gate.run("slow", ["sh", "-c", "sleep 20; echo late"], { timeoutMs: 200 })
    assert.deepEqual([slow.code, slow.timedOut, slow.stdout], [124, true, ""])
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
  // A Homebrew node below goppi's minimum is the Mac's to fix, and the message says how.
  const old = verdict({ exitCode: 3, failureCode: "NODE_VERSION_UNSUPPORTED", written: 0 }, false)
  assert.match(old.reason, /26\.15\.1 or later.*brew upgrade node/)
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
      "scripts/direct-run.mjs",
      "scripts/exchange-contract.mjs",
      "scripts/pack-release.mjs",
      "scripts/public-snapshot.mjs",
      "scripts/supported-node.mjs",
      "scripts/version-line.mjs",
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
        { encoding: "utf8", env: { ...process.env, ...HOOK_ENVIRONMENT } },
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
  await mkdir(join(dir, "fixtures", "exchange-contract"), { recursive: true })
  await writeFile(
    join(dir, "fixtures", "exchange-contract", "contract.json"),
    await read("fixtures/exchange-contract/contract.json"),
  )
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
      public_check: null,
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

const PUBLIC_MANIFEST = "release/snapshot/manifest.json"
/** A synthetic public snapshot manifest: one fake name, one allowance and one excluded directory. */
const publicManifest = {
  schema: "goppi.public_snapshot_manifest.v1",
  overlay_root: "release/snapshot/overlay/",
  exclude: [
    { path: "release/snapshot/", reason: "Snapshot sources." },
    { path: "plans/", reason: "Internal plans." },
  ],
  overlay: [],
  binary: [],
  markers: [
    {
      id: "agent-name",
      pattern: "(?<![A-Za-z0-9])quokkabot(?![A-Za-z0-9])|\uc6d4\ub77c\ube44\ubd07",
      flags: "i",
      reason: "Synthetic name.",
    },
    { id: "local-path", pattern: '/workstation/[^\\s"]+', reason: "Developer paths." },
  ],
  allow: [
    { path: "src/a.ts", marker: "local-path", match: "/workstation/place", reason: "Documented." },
    {
      path: "src/a.ts",
      marker: "local-path",
      match: "/workstation/public.json",
      reason: "Documented.",
    },
  ],
}

/** A small package with the synthetic manifest, whose build writes `files` into dist/. */
async function packageWithBuild(root, files, { manifest = publicManifest, tracked = {} } = {}) {
  const dir = await smallPackage(root)
  const contents = {
    [PUBLIC_MANIFEST]: typeof manifest === "string" ? manifest : JSON.stringify(manifest),
    "plans/next.md": "internal\n",
    "build.mjs": `import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
for (const [path, text] of ${JSON.stringify(Object.entries(files))}) {
  mkdirSync(dirname("dist/" + path), { recursive: true })
  writeFileSync("dist/" + path, text)
}
`,
    ...tracked,
  }
  for (const [path, text] of Object.entries(contents)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), text)
  }
  commit(dir)
  return dir
}

/** Pack a package with this build; `lines` are the public check's findings on stderr. */
async function packBuild(files, options) {
  let packed
  await withRoot(async (root) => {
    const dir = await packageWithBuild(root, files, options)
    packed = packWithScript(dir, await mkdtemp(join(root, "npm-")))
  })
  const lines = packed.stderr
    .split("\n")
    .filter((line) => /^(?:marker|reference|package)\t/.test(line))
  return { ...packed, lines }
}

test("the pack script refuses an internal name in a packed file's name or content", async () => {
  const clean = await packBuild({ "index.js": "export {}\n" })
  assert.equal(clean.status, 0, clean.stderr)
  assert.deepEqual(JSON.parse(clean.stdout).public_check, {
    manifest: PUBLIC_MANIFEST,
    files: 6,
    findings: 0,
  })
  const pack = await packBuild(
    { "index.js": "export {}\n// by quokkabot\n", "quokkabot-Ab12.js": "export {}\n" },
    { tracked: { "notes/a.md": "Quokkabot\n" } },
  )
  assert.equal(pack.status, 1, pack.stderr)
  assert.equal(pack.stdout, "")
  assert.deepEqual(pack.lines.sort(), [
    "marker\tdist/index.js:2\tagent-name: quokkabot",
    "marker\tdist/quokkabot-Ab12.js\tagent-name: quokkabot in the path",
    "marker\tnotes/a.md:1\tagent-name: Quokkabot",
  ])
  assert.match(pack.stderr, /x-1\.0\.0\.tgz has 3 findings by the rules in release\/snapshot/)
})

test("the package check reads build output as its strings are read, by the public tree's rules", () => {
  const tracked = [PUBLIC_MANIFEST, "plans/next.md", "notes/a.md"]
  /** Findings in a package with these dist files and the tracked notes/a.md. */
  const check = (files, manifest = publicManifest) =>
    checkPackage(
      [
        { path: "notes/a.md", text: "a\n" },
        ...Object.entries(files).map(([name, text]) => ({
          path: `dist/${name}`,
          text: decodeText(Buffer.from(text)),
          built: true,
        })),
      ],
      tracked,
      parseManifest(JSON.stringify(manifest)),
    ).map(formatFinding)
  const escaped = (text) =>
    text.replace(/[\s\S]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
  const region = (path, code) => `//#region ${path}\n${code}\n//#endregion\n`
  for (const [name, files, expected, manifest] of [
    [
      "source map",
      { "index.js.map": JSON.stringify({ sources: ["../src/quokkabot.ts"], mappings: "" }) },
      ["marker\tdist/index.js.map:1\tagent-name: quokkabot"],
    ],
    [
      // A line break written as \n joins its n to the name; the reader of the string sees neither.
      "escaped string",
      { "index.js": 'export const a = 1\nexport const b = "by\\nquokkabot"\n' },
      ["marker\tdist/index.js:2\tagent-name: quokkabot"],
    ],
    [
      "escaped letters",
      { "index.js": 'export const b = "\\uc6d4\\ub77c\\ube44\\ubd07 \\x71uokkabot"\n' },
      [
        "marker\tdist/index.js:1\tagent-name: \uc6d4\ub77c\ube44\ubd07",
        "marker\tdist/index.js:1\tagent-name: quokkabot",
      ],
    ],
    [
      // Two escaped code units make one letter, and separate jamo make one syllable.
      "escapes that combine",
      {
        "index.js": `a("\\ud835\\udc2auokkabot", "${escaped("\uc6d4\ub77c\ube44\ubd07".normalize("NFD"))}")\n`,
      },
      [
        "marker\tdist/index.js:1\tagent-name: quokkabot",
        "marker\tdist/index.js:1\tagent-name: \uc6d4\ub77c\ube44\ubd07",
      ],
    ],
    [
      "string inside a source map",
      { "index.js.map": JSON.stringify({ sourcesContent: ['a("by\\nquokkabot")'] }) },
      ["marker\tdist/index.js.map:1\tagent-name: quokkabot"],
    ],
    [
      "escaped excluded path",
      { "index.js": 'a()\nb("see\\nplans/next.md", "\\u0070lans/x", "plans\\/y")\n' },
      ["reference\tdist/index.js:2\tnames excluded path plans/"],
    ],
    [
      "inline source map",
      { "index.js": "export {}\n//# sourceMappingURL=data:application/json;base64,e30=\n" },
      ["package\tdist/index.js:2\tan inline source map hides its content from this check"],
    ],
    [
      "excluded path",
      { "index.js": "// see plans/next.md\n" },
      ["reference\tdist/index.js:1\tnames excluded path plans/"],
    ],
    [
      "binary",
      { "index.js": "export {}\n", "blob.bin": "a\0b" },
      ["marker\tdist/blob.bin\tbinary file is not declared in the manifest"],
    ],
    [
      "excluded file",
      { "index.js": "export {}\n" },
      ["package\tnotes/a.md\tthe public tree excludes this packed file"],
      {
        ...publicManifest,
        exclude: [...publicManifest.exclude, { path: "notes/", reason: "Internal." }],
      },
    ],
    [
      // An allowance holds only in the code of the source it names.
      "allowance of another source",
      {
        "index.js": `${region("src/a.ts", 'f("/workstation/place")')}${region("src/b.ts", 'f("/workstation/place")')}f("/workstation/place")\n`,
      },
      [
        "marker\tdist/index.js:5\tlocal-path: /workstation/place",
        "marker\tdist/index.js:7\tlocal-path: /workstation/place",
      ],
    ],
    [
      // The allowed source comes last, so only the end of its region stops the allowance.
      "allowed text after the region of its source",
      { "index.js": `${region("src/a.ts", 'f("/workstation/place")')}f("/workstation/place")\n` },
      ["marker\tdist/index.js:4\tlocal-path: /workstation/place"],
    ],
    [
      "another value in the allowed source",
      { "index.js": region("src/a.ts", 'f("/workstation/place-2", "quokkabot")') },
      [
        "marker\tdist/index.js:2\tagent-name: quokkabot",
        "marker\tdist/index.js:2\tlocal-path: /workstation/place-2",
      ],
    ],
  ])
    assert.deepEqual(check(files, manifest), expected, name)
  // The code of a source keeps the source's allowances, also where the bundler escaped a quote.
  const bundled = region(
    "src/a.ts",
    'f("/workstation/place", "read \\"/workstation/public.json\\"")',
  )
  assert.deepEqual(check({ "index.js": bundled }), [])
})

test("the pack script stops when it cannot read one public snapshot manifest", async () => {
  const files = { "index.js": "export {}\n" }
  const second = "release/other/manifest.json"
  for (const [options, message] of [
    [{ manifest: "{" }, /manifest\.json: .*JSON/],
    [{ manifest: { ...publicManifest, schema: "x" } }, /manifest schema must be/],
    [
      { tracked: { [second]: JSON.stringify(publicManifest) } },
      /more than one public snapshot manifest: release\/other\/manifest\.json, release\/snapshot/,
    ],
  ]) {
    const pack = await packBuild(files, options)
    assert.equal(pack.status, 1, pack.stderr)
    assert.equal(pack.stdout, "")
    assert.match(pack.stderr, message)
  }
  // The public repository has no manifest, so nothing there can be checked, and the script says so.
  await withRoot(async (root) => {
    const pack = packWithScript(await smallPackage(root), await mkdtemp(join(root, "npm-")))
    assert.equal(pack.status, 0, pack.stderr)
    assert.equal(JSON.parse(pack.stdout).public_check, null)
    assert.match(pack.stderr, /no public snapshot manifest: .* not checked/)
  })
})

test("the gate refuses a tarball that did not pass the public check", async () => {
  await withRoot(async (root) => {
    const dir = await packageWithBuild(root, { "index.js": "export {}\n" })
    const destination = join(root, "npm")
    await mkdir(destination)
    const pack = packWithScript(dir, destination)
    assert.equal(pack.status, 0, pack.stderr)
    const result = JSON.parse(pack.stdout)
    const report = (public_check, manifests = [PUBLIC_MANIFEST]) =>
      packedTarball(
        destination,
        { code: 0, stdout: JSON.stringify({ ...result, public_check }) },
        manifests,
      )
    assert.equal((await report(result.public_check)).error, undefined)
    for (const check of [
      undefined,
      null,
      { ...result.public_check, findings: 1 },
      { ...result.public_check, findings: undefined },
      { ...result.public_check, files: 0 },
      { ...result.public_check, files: undefined },
      { ...result.public_check, manifest: "release/other/manifest.json" },
    ])
      assert.match((await report(check)).error, /did not pass the public check/)
    // A tree without a manifest has nothing to check with; its public-tree check stays not_checked.
    assert.equal((await report(null, [])).error, undefined)
  })
  // The whole gate: a finding in the build stops the install check.
  await withRoot(async (root) => {
    const dir = await packageWithBuild(root, { "index.js": "// quokkabot\n" })
    const major = Number(process.versions.node.split(".")[0])
    const out = join(root, "out")
    await runGateProcess(["--repo", dir, "--only", `install-node-${major}`, "--out", out])
    const { checks, package: recorded } = JSON.parse(
      await readFile(join(out, "result.json"), "utf8"),
    )
    const check = checks.find(({ id }) => id === `install-node-${major}`)
    assert.equal(check.status, "failed")
    assert.match(check.reason, /the pack failed/)
    assert.equal(recorded, null)
  })
  // The gate looks for the manifest itself. The pack script reads tracked files, so it packs this
  // tree, where Git ignores the manifest, without the check.
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    await writeFile(join(dir, ".gitignore"), "dist/\nqa-evidence/\nrelease/\n")
    commit(dir)
    await mkdir(dirname(join(dir, PUBLIC_MANIFEST)), { recursive: true })
    await writeFile(join(dir, PUBLIC_MANIFEST), JSON.stringify(publicManifest))
    const pack = packWithScript(dir, await mkdtemp(join(root, "npm-")))
    assert.equal(pack.status, 0, pack.stderr)
    assert.equal(JSON.parse(pack.stdout).public_check, null)
    const id = `install-node-${process.versions.node.split(".")[0]}`
    const out = join(root, "out")
    await runGateProcess(["--repo", dir, "--only", id, "--out", out])
    const { checks, package: recorded } = JSON.parse(
      await readFile(join(out, "result.json"), "utf8"),
    )
    const check = checks.find((candidate) => candidate.id === id)
    assert.equal(check.status, "failed")
    assert.match(
      check.reason,
      /did not pass the public check with release\/snapshot\/manifest\.json/,
    )
    assert.equal(recorded, null)
  })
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

test("a version line is exactly the name and version, with or without a code number", () => {
  const code = (text) => versionLineCode(text, "eosa", "0.0.6")
  assert.equal(code("eosa 0.0.6"), "")
  assert.equal(code("eosa 0.0.6 (code 2a91313b7fef)"), "2a91313b7fef")
  assert.equal(code("eosa 0.0.6 (code unknown)"), "unknown")
  for (const other of [
    "",
    "eosa",
    "0.0.6",
    "eosa 0.0.5",
    "eosa 0.0.61",
    "eosa 0.0.61 (code 2a91313b7fef)",
    "eosa 0.0.6.1",
    "eosa 0.0.6-rc.1",
    "eosa 0a0.6",
    "goppi 0.0.6",
    "xeosa 0.0.6",
    "eosa 0.0.6 ",
    "eosa 0.0.6 extra",
    "eosa 0.0.6(code 2a91313b7fef)",
    "eosa 0.0.6 (code )",
    "eosa 0.0.6 (code 2a91313b7fe)",
    "eosa 0.0.6 (code 2a91313b7fef0)",
    "eosa 0.0.6 (code 2A91313B7FEF)",
    "eosa 0.0.6 (code Unknown)",
    "eosa 0.0.6 (code 2a91313b7fef) extra",
    "eosa 0.0.6 (code 2a91313b7fef)\n",
    "eosa 0.0.6 (code unknown) (code unknown)",
    "eosa 0.0.6\nextra (code unknown)",
  ])
    assert.equal(code(other), undefined, JSON.stringify(other))
})

test("the install check needs a code number from the package under test", async () => {
  await withRoot(async (root) => {
    const dir = await runnableSmallPackage(root)
    const major = Number(process.versions.node.split(".")[0])
    const cli = await readFile(join(dir, "cli.mjs"), "utf8")
    const lines = ["x 1.0.0", "x 1.0.0 (code unknown)", "x 1.0.01 (code 0123456789ab)"]
    for (const [index, line] of lines.entries()) {
      await writeFile(join(dir, "cli.mjs"), cli.replace("x 1.0.0 (code 0123456789ab)", line))
      commit(dir)
      const out = join(root, `out-${index}`)
      await runGateProcess(["--repo", dir, "--only", `install-node-${major}`, "--out", out])
      const { checks } = JSON.parse(await readFile(join(out, "result.json"), "utf8"))
      const install = checks.find(({ id }) => id === `install-node-${major}`)
      assert.equal(install.status, "failed", line)
      assert.ok(install.reason.includes(`goppi --version printed "${line}"`), install.reason)
    }
  })
})

test("the eosa pin uses the canonical repository for default and explicit commits", () => {
  for (const args of [[], ["--eosa-ref", "f".repeat(40)]])
    assert.equal(parseArguments(args).eosa.repository, "https://github.com/ntts9990/eosa")
})

test("the eosa pin section of both release gate guides names EOSA_PIN.version", async () => {
  const v = EOSA_PIN.version
  const guides = {
    "docs/release/RELEASE_GATE.md": [
      `For the \`${v}\`\ncandidate, \`EOSA_PIN\` in \`scripts/release-gate.mjs\` expects eosa version \`${v}\``,
      `Pass the confirmed eosa \`${v}\`\ncommit`,
      `omitting \`--eosa-ref\` on a \`${v}\` candidate`,
    ],
    "docs/release/RELEASE_GATE.ko.md": [
      `\`${v}\` 후보에서는`,
      `eosa 버전 \`${v}\`을 기대하되`,
      `확정한 eosa \`${v}\` 커밋을`,
      `\`${v}\` 후보에서 \`--eosa-ref\`를 생략하면`,
    ],
  }
  for (const [path, phrases] of Object.entries(guides)) {
    const text = await read(path)
    for (const phrase of phrases) assert.ok(text.includes(phrase), `${path} lacks: ${phrase}`)
  }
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
async function fakeEosa(
  root,
  shas,
  {
    repoName = "eosa",
    contractBytes,
    contractSha256,
    contractPath = "goppi-exchange-contract.json",
    omitContractFile = false,
    contractSubdir = false,
    releaseVersion,
    rewritePins = (text) => text,
  } = {},
) {
  const repo = join(root, repoName)
  const pins = join(repo, EOSA_TARBALL_PINS)
  const sourceCommit = execFileSync("git", ["-C", join(root, "package"), "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim()
  const { version } = JSON.parse(await readFile(join(root, "package", "package.json"), "utf8"))
  const rawContract =
    contractBytes ??
    (await readFile(join(root, "package", "fixtures/exchange-contract/contract.json")))
  const digest =
    contractSha256 ?? `sha256:${createHash("sha256").update(rawContract).digest("hex")}`
  await mkdir(dirname(pins), { recursive: true })
  execFileSync("git", ["-C", repo, "init", "--quiet"])
  const commits = []
  for (const sha of shas) {
    if (contractSubdir) {
      await mkdir(join(dirname(pins), contractPath), { recursive: true })
      await writeFile(join(dirname(pins), contractPath, "nested.json"), rawContract)
    } else if (!omitContractFile) {
      await writeFile(join(dirname(pins), contractPath), rawContract)
    }
    await writeFile(
      pins,
      rewritePins(
        `${JSON.stringify({
          goppi_tarball_sha256: "e".repeat(64),
          release: {
            goppi_version: releaseVersion ?? version,
            source_commit: sourceCommit,
            tarball_sha256: sha,
            exchange_contract_path: contractPath,
            exchange_contract_sha256: digest,
          },
        })}\n`,
      ),
    )
    commit(repo)
    commits.push(
      execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    )
  }
  return { commits, env: await eosaFrom(root, repo) }
}

/** Git settings that read the eosa repository from `path`; the gate removes GIT_CONFIG_COUNT. */
async function eosaFrom(root, path, settings = "") {
  const file = join(root, "gitconfig")
  await writeFile(file, `[url "file://${path}"]\n\tinsteadOf = ${EOSA_PIN.repository}\n${settings}`)
  return { GIT_CONFIG_GLOBAL: file }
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

    // Matching tarball pin, but wrong or missing goppi exchange contract pin must fail eosa check.
    const wrongContract = await fakeEosa(root, [sha256], {
      repoName: "eosa-wrong-contract",
      contractSha256: `sha256:${"0".repeat(64)}`,
    })
    const wrongOut = join(root, "wrong-contract-out")
    await runGateProcess(
      ["--repo", dir, "--only", "eosa", "--eosa-ref", wrongContract.commits[0], "--out", wrongOut],
      { env: wrongContract.env },
    )
    const wrongResult = JSON.parse(await readFile(join(wrongOut, "result.json"), "utf8"))
    const wrongCheck = wrongResult.checks.find((check) => check.id === "eosa")
    assert.equal(wrongCheck.status, "failed")
    assert.match(wrongCheck.reason, /pins goppi exchange contract sha256:0{64}/)
    assert.match(wrongCheck.reason, /pass the eosa commit that pins this goppi's exchange contract/)

    const missingFile = await fakeEosa(root, [sha256], {
      repoName: "eosa-missing-contract",
      omitContractFile: true,
    })
    const missingOut = join(root, "missing-contract-out")
    await runGateProcess(
      ["--repo", dir, "--only", "eosa", "--eosa-ref", missingFile.commits[0], "--out", missingOut],
      { env: missingFile.env },
    )
    const missingResult = JSON.parse(await readFile(join(missingOut, "result.json"), "utf8"))
    const missingCheck = missingResult.checks.find((check) => check.id === "eosa")
    assert.equal(missingCheck.status, "failed")
    assert.match(
      missingCheck.reason,
      /goppi-exchange-contract\.json.*missing or not a regular file/,
    )
    assert.match(missingCheck.reason, /restore the pinned index/)

    const subdirFile = await fakeEosa(root, [sha256], {
      repoName: "eosa-subdir-contract",
      contractPath: "nested-dir",
      contractSubdir: true,
    })
    const subdirOut = join(root, "subdir-contract-out")
    await runGateProcess(
      ["--repo", dir, "--only", "eosa", "--eosa-ref", subdirFile.commits[0], "--out", subdirOut],
      { env: subdirFile.env },
    )
    const subdirResult = JSON.parse(await readFile(join(subdirOut, "result.json"), "utf8"))
    const subdirCheck = subdirResult.checks.find((check) => check.id === "eosa")
    assert.equal(subdirCheck.status, "failed")
    assert.match(subdirCheck.reason, /nested-dir.*missing or not a regular file/)
  })
})

test("the eosa check reports a bad release pin alongside a failed or blocked contract check", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const contractPath = join(dir, "fixtures/exchange-contract/contract.json")
    const contractBytes = await readFile(contractPath)
    const mismatched = await fakeEosa(root, ["e".repeat(64)], {
      contractBytes,
      contractSha256: `sha256:${"0".repeat(64)}`,
    })
    const examine = async (name) => {
      const out = join(root, name)
      await runGateProcess(
        ["--repo", dir, "--only", "eosa", "--eosa-ref", mismatched.commits[0], "--out", out],
        { env: mismatched.env },
      )
      const check = await checkStatus(out, "eosa")
      assert.equal(check.status, "failed")
      assert.match(check.reason, /pins goppi (?:tarball|source commit)/)
      return check.reason
    }
    const both = await examine("both")
    const checkReason = /pins goppi exchange contract sha256:0{64}/
    await rm(contractPath)
    commit(dir)
    const unreadable = await examine("unreadable")
    assert.match(both, checkReason)
    assert.match(unreadable, /cannot read fixtures\/exchange-contract\/contract\.json.*missing/)
  })
})

test("an invalid release version still lets the eosa check report the contract mismatch", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const malformed = await fakeEosa(root, ["e".repeat(64)], {
      contractSha256: `sha256:${"0".repeat(64)}`,
      releaseVersion: { toString: null },
    })
    const malformedOut = join(root, "malformed")
    await runGateProcess(
      ["--repo", dir, "--only", "eosa", "--eosa-ref", malformed.commits[0], "--out", malformedOut],
      { env: malformed.env },
    )
    const malformedCheck = await checkStatus(malformedOut, "eosa")
    assert.equal(malformedCheck.status, "failed")
    assert.match(malformedCheck.reason, /invalid release pin/)
    assert.match(malformedCheck.reason, /pins goppi exchange contract sha256:0{64}/)
  })
})

test("the eosa check rejects release pins whose bytes are not UTF-8 or whose JSON is ambiguous", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const reference = join(root, "reference")
    await mkdir(reference)
    const pack = packWithScript(dir, reference)
    assert.equal(pack.status, 0, pack.stderr)
    for (const [name, prefix, reason] of [
      [
        "utf8",
        Buffer.concat([Buffer.from('{"extra":"'), Buffer.from([0xff]), Buffer.from('",')]),
        /not UTF-8/,
      ],
      ["duplicate", Buffer.from('{"extra":0,"\\u0065xtra":1,'), /duplicate JSON object key/],
      ["unsafe", Buffer.from('{"extra":9007199254740993,'), /outside the safe range/],
    ]) {
      const eosa = await fakeEosa(root, [JSON.parse(pack.stdout).sha256], {
        repoName: name,
        rewritePins: (text) => Buffer.concat([prefix, Buffer.from(text.slice(1))]),
      })
      const out = join(root, `out-${name}`)
      await runGateProcess(
        ["--repo", dir, "--only", "eosa", "--eosa-ref", eosa.commits[0], "--out", out],
        { env: eosa.env },
      )
      const check = await checkStatus(out, "eosa")
      assert.equal(check.status, "failed")
      assert.match(check.reason, /pins\.json/)
      assert.match(check.reason, reason)
      assert.match(check.reason, /cannot check the exchange contract pin/i)
    }
  })
})

test("the eosa check caps each index at 1,048,576 bytes", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    const contractPath = join(dir, "fixtures/exchange-contract/contract.json")
    const realContract = await readFile(contractPath)
    const limit = 1_048_576
    const atLimit = Buffer.concat([realContract, Buffer.alloc(limit - realContract.length, " ")])
    const oversized = Buffer.concat([atLimit, Buffer.from(" ")])
    const digestAtLimit = `sha256:${createHash("sha256").update(atLimit).digest("hex")}`
    for (const [name, local, pinned, pinnedDigest, expectation] of [
      ["at-limit", atLimit, atLimit, undefined, /no installed goppi passed its Quickstart/],
      [
        "local-too-large",
        oversized,
        oversized,
        undefined,
        /fixtures\/exchange-contract\/contract\.json: exceeds 1048576 bytes/,
      ],
      [
        "pinned-too-large",
        atLimit,
        oversized,
        digestAtLimit,
        /goppi-exchange-contract\.json.*exceeds 1048576 bytes/,
      ],
      [
        "pinned-truncated",
        atLimit,
        Buffer.concat([oversized, Buffer.from(" ")]),
        digestAtLimit,
        /goppi-exchange-contract\.json.*exceeds 1048576 bytes/,
      ],
    ]) {
      await writeFile(contractPath, local)
      if (name !== "pinned-truncated") commit(dir)
      const reference = join(root, `${name}-pack`)
      await mkdir(reference)
      const pack = packWithScript(dir, reference)
      assert.equal(pack.status, 0, pack.stderr)
      const eosa = await fakeEosa(root, [JSON.parse(pack.stdout).sha256], {
        repoName: `eosa-${name}`,
        contractBytes: pinned,
        contractSha256: pinnedDigest,
      })
      const out = join(root, name)
      await runGateProcess(
        ["--repo", dir, "--only", "eosa", "--eosa-ref", eosa.commits[0], "--out", out],
        { env: eosa.env },
      )
      const check = await checkStatus(out, "eosa")
      assert.match(check.reason, expectation, name)
      assert.equal(check.status, name === "at-limit" ? "not_checked" : "failed", name)
    }
  })
})

test("the accepted eosa commit must be in the history of eosa main and of --eosa-ref", async () => {
  await withRoot(async (root) => {
    const dir = await smallPackage(root)
    // main: before, accepted, release. The unmerged branch leaves main at `before`.
    const eosa = join(root, "eosa")
    await mkdir(eosa)
    const git = (...args) => execFileSync("git", ["-C", eosa, ...args], { encoding: "utf8" }).trim()
    git("init", "--quiet", "--initial-branch=main")
    const add = async (name) => {
      await writeFile(join(eosa, name), `${name}\n`)
      commit(eosa)
      return git("rev-parse", "HEAD")
    }
    const before = await add("before")
    const accepted = await add("accepted")
    const release = await add("release")
    git("checkout", "--quiet", "-b", "unmerged", before)
    const unmerged = await add("unmerged")
    git("checkout", "--quiet", "main")
    // An old protocol in the caller's settings must not change the result. `git init` would make
    // the caller's GIT_DIR, so it is inside this test's directory.
    const from = async (path) => ({
      ...(await eosaFrom(root, path, "[protocol]\n\tversion = 0\n")),
      GIT_DIR: join(root, "no-such-git-directory"),
    })
    // The candidate has the real contract; only the accepted commit differs.
    const contract = join(dir, "fixtures", "exchange-contract")
    await mkdir(contract, { recursive: true })
    await writeFile(
      join(contract, "contract.json"),
      await read("fixtures/exchange-contract/contract.json"),
    )
    const recorded = JSON.parse(await read("fixtures/exchange-contract/eosa-acceptance.json"))
    let runs = 0
    const check = async (text, ref, source = eosa, bin = undefined) => {
      const path = join(contract, "eosa-acceptance.json")
      await rm(path, { force: true })
      if (text !== undefined) await writeFile(path, text)
      runs += 1
      const out = join(root, `out-${runs}`)
      const gate = await runGateProcess(
        ["--repo", dir, "--only", "eosa-acceptance", "--eosa-ref", ref, "--out", out],
        { bin, env: await from(source) },
      )
      const found = await checkStatus(out, "eosa-acceptance")
      assert.ok(found, gate.stderr)
      const table = await readFile(join(out, "result.md"), "utf8")
      assert.ok(table.includes(found.reason), table)
      return found
    }
    const named = (sha) => JSON.stringify({ ...recorded, commit: sha })

    const both = await check(named(accepted), release)
    assert.equal(both.status, "passed", both.reason)
    for (const sha of [accepted, release]) assert.ok(both.reason.includes(sha), both.reason)
    // Git worked in the gate's own directory, not in the caller's repository.
    await assert.rejects(readFile(join(root, "no-such-git-directory", "HEAD")), { code: "ENOENT" })
    // The commit under test may itself be the one that accepted the contract.
    assert.equal((await check(named(accepted), accepted)).status, "passed")

    const nowhere = "0".repeat(40)
    for (const [text, ref, reason] of [
      // On an unmerged branch: even when that branch is the commit under test.
      [named(unmerged), unmerged, `eosa commit ${unmerged}, .* history of eosa main`],
      [named(nowhere), release, `eosa commit ${nowhere}, .* history of eosa main`],
      [named(accepted), before, `eosa commit ${accepted}, .* the eosa commit under test`],
      [named(accepted), nowhere, `has no commit ${nowhere}`],
      [undefined, release, "^cannot read fixtures/exchange-contract/eosa-acceptance\\.json$"],
      ["not json", release, "^fixtures/exchange-contract/eosa-acceptance\\.json is not JSON"],
      ...["null", "[]", '"text"'].map((text) => [
        text,
        release,
        "^fixtures/exchange-contract/eosa-acceptance\\.json is not a JSON object$",
      ]),
      [
        JSON.stringify({ ...recorded, commit: [accepted] }),
        release,
        "commit must be 40 lowercase hex characters",
      ],
      ["{}", release, "unknown schema.*commit must be 40 lowercase hex characters"],
      [named(accepted.slice(1)), release, "commit must be 40 lowercase hex characters"],
      // eosa accepted another contract than the one of this tree.
      [
        JSON.stringify({ ...recorded, commit: accepted, contract_sha256: "0".repeat(64) }),
        release,
        `^eosa accepted contract ${"0".repeat(64)}, not sha256:`,
      ],
    ]) {
      const found = await check(text, ref)
      assert.equal(found.status, "failed", found.reason)
      assert.match(found.reason, new RegExp(reason))
    }

    const unread = await check(named(accepted), release, join(root, "no-such-repository"))
    assert.equal(unread.status, "not_checked", unread.reason)
    assert.match(unread.reason, /^cannot read eosa main; git fetch exited 128/)

    // eosa main is readable, then the connection fails on the commit under test.
    const bin = join(root, "bin")
    await mkdir(bin)
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
    // Each Git command that can fail without an answer from eosa. No failure is a pass or a FAIL.
    for (const [pattern, reason] of [
      ["*' init --quiet'", /^git init exited 128/],
      ["*' refs/heads/main'", /^cannot read eosa main; git fetch exited 128/],
      [`*' ${release}'`, /^cannot read the eosa commit under test; git fetch exited 128/],
      ["*' rev-list FETCH_HEAD'", /^cannot read eosa main; git rev-list exited 128/],
    ]) {
      await writeFile(
        join(bin, "git"),
        `#!/bin/sh\ncase "$*" in ${pattern}) echo "prompt=$GIT_TERMINAL_PROMPT" >&2; exit 128 ;; esac\nexec "${realGit}" "$@"\n`,
      )
      await chmod(join(bin, "git"), 0o755)
      const stopped = await check(named(accepted), release, eosa, bin)
      assert.equal(stopped.status, "not_checked", stopped.reason)
      assert.match(stopped.reason, reason)
      const log = await readFile(
        join(root, `out-${runs}`, stopped.reason.split("; see ")[1]),
        "utf8",
      )
      assert.match(log, /^prompt=0$/m)
    }

    for (const text of ["null", "[]", '"text"']) {
      await writeFile(join(contract, "contract.json"), text)
      const noObject = await check(named(accepted), release)
      assert.equal(noObject.status, "failed", noObject.reason)
      assert.equal(noObject.reason, "fixtures/exchange-contract/contract.json is not a JSON object")
    }
    await writeFile(join(contract, "contract.json"), "not json")
    const badContract = await check(named(accepted), release)
    assert.equal(badContract.status, "failed", badContract.reason)
    assert.match(badContract.reason, /^fixtures\/exchange-contract\/contract\.json is not JSON/)
  })
})

test("merge needs the acceptance check from one run and keeps its failure", () => {
  const merged = (...statuses) =>
    mergeResults(statuses.map((status) => run({ "eosa-acceptance": status }))).verdict
  assert.equal(merged("passed", "not_checked"), "pass")
  assert.equal(merged("not_checked", "not_checked"), "incomplete")
  assert.equal(merged("passed", "failed"), "fail")
})

/**
 * The goppi commands that the exchange checks use, with goppi's own rules: the run of `goppi try`
 * exports only as v4, and v1 and v2 need a run of the self-improvement gate that was sealed and
 * started with its flag. FAKE_GOPPI names one fault, FAKE_ROWS the rows of each export.
 */
const FAKE_GOPPI_EXCHANGE = `import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const args = process.argv.slice(2)
const fault = process.env.FAKE_GOPPI
const rows = Number(process.env.FAKE_ROWS ?? 2)
const value = (flag) => args[args.indexOf(flag) + 1]
const gate = args.includes("--for-self-improvement-gate")
const command = args.slice(0, 2).join(" ")
const print = (result) => {
  console.log(JSON.stringify(result))
  // Everything was written and reported, but the command failed.
  if (fault === "exit:" + command) process.exitCode = 1
}
const refuse = (code) => {
  print({ status: "refused", data: { storage_code: code } })
  process.exit(3)
}
if (command === "config plan") {
  if (!gate || !value("--spec").endsWith("/native-plan-authoring.json")) refuse("NO_PLAN")
  if (fault === "seal") refuse("SEAL")
  writeFileSync("sealed", "")
  print({ alias: "gate-plan" })
} else if (args[0] === "cycle") {
  if (!gate || !existsSync("sealed") || value("--plan") !== "gate-plan") refuse("NO_PLAN")
  if (fault === "cycle") refuse("CYCLE")
  writeFileSync("run-" + value("--run"), "")
  print({
    status: "success",
    data: {
      comparison_result:
        fault === "gate-worse" ? "worse" : fault === "gate-unchanged" ? "unchanged" : "better",
      accounting: { paired: rows / 2, missing: fault === "gate-missing" ? 1 : 0 },
    },
  })
} else if (command === "run export-paired") {
  const [run, output] = [value("--run"), value("--output")]
  const format = args.includes("--exchange-format") ? value("--exchange-format") : "v1"
  const comparison = run === "try-1"
  if (!comparison && !existsSync("run-" + run)) refuse("NO_RUN")
  if (comparison !== (format === "v4") || (comparison && fault === "old-run"))
    refuse("PAIRED_EXPORT_UNSUPPORTED_SOURCE")
  mkdirSync(join(output, "paired"), { recursive: true })
  const result = JSON.stringify({
    ...(fault === "no-result-fields" ? {} : {
          result: fault === "unchanged" ? "unchanged" : "better",
          reason: "improvement_met",
          stage: "held_in",
        }),
    producer: { name: "goppi", version: "1.0.0" },
  })
  writeFileSync(join(output, "paired", "result.json"), result)
  const sha256 = (text) => createHash("sha256").update(text).digest("hex")
  const manifest = JSON.stringify({ result: sha256(result), format })
  if (fault !== "no-manifest") writeFileSync(join(output, "manifest.json"), manifest)
  if (fault === "changed-record")
    writeFileSync(join(output, "paired", "result.json"), result.replace("better", "worse"))
  if (fault === "changed-manifest") writeFileSync(join(output, "manifest.json"), manifest + " ")
  print({
    status: "success",
    data: {
      format:
        fault === "old-format" && format === "v4" ? "v2" : fault === "other-" + format ? "v3" : format,
      row_count: fault === "fewer-" + format ? rows - 1 : rows,
      manifest_digest: "sha256:" + sha256(manifest),
    },
  })
} else if (command === "run verify-paired") {
  const manifest = readFileSync(join(value("--input"), "manifest.json"))
  const { format } = JSON.parse(manifest)
  const faulty = (name) => fault === name + "-" + format
  print({
    status: "success",
    data: {
      status: faulty("verify") ? "invalid" : "valid",
      format: faulty("verify-format") ? "v3" : format,
      row_count: faulty("verify-rows") ? rows - 1 : rows,
      manifest_digest: faulty("verify-other")
        ? "sha256:0"
        : "sha256:" + createHash("sha256").update(manifest).digest("hex"),
    },
  })
} else process.exit(1)
`

/** eosa's two exchange commands, as CommonJS. FAKE_EOSA is one change to the answer, or a fault. */
const FAKE_EOSA_EXCHANGE = `const { createHash } = require("node:crypto")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const args = process.argv.slice(2)
const value = (flag) => args[args.indexOf(flag) + 1]
const exchange = value("--exchange")
const [command, path, json] = (process.env.FAKE_EOSA ?? "").split(" ")
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
let answer
if (args[0] === "check-result") {
  const manifest = readFileSync(join(exchange, "manifest.json"))
  const result = readFileSync(join(exchange, "paired", "result.json"))
  const matches = sha256(manifest) === value("--expected-manifest-sha256")
  if (!matches || JSON.parse(manifest).result !== sha256(result)) {
    console.log(JSON.stringify({ schema: "evidence_error.v2", code: "INVALID_INPUT" }))
    process.exit(2)
  }
  const recorded = JSON.parse(result)
  const conclusion = { result: recorded.result, reason: recorded.reason, stage: recorded.stage }
  answer = {
    schema: "eosa.result_check.v1",
    status: "passed",
    ...(recorded.result === "unchanged"
      ? { conclusion: "rejected", conclusion_reason: "result_not_accepted" }
      : { conclusion: "human_review_required", conclusion_reason: null }),
    checker: { name: "eosa", version: "${EOSA_PIN.version}" },
    manifest: { reference: "matched", sha256: sha256(manifest) },
    goppi: { ...conclusion, version: recorded.producer.version },
    recomputed: { ...conclusion, notices: [] },
    differences: [],
    reasons: [],
    human_review: "required",
    merge_authorized: false,
  }
} else if (args[0] === "audit-trajectory" && value("--goppi-executable").includes("goppi")) {
  answer = {
    schema: exchange.endsWith("export-v2")
      ? "goppi_trajectory_review.v4"
      : "goppi_trajectory_review.v3",
    state: "analyzed",
    trust_scope: {
      verifier_report_state: "report_accepted",
      content_closure: "verifier_reported_valid",
      verifier_source: "operator_configured_executable",
    },
    populations: { paired_rows: Number(process.env.FAKE_ROWS ?? 2) },
  }
} else process.exit(1)
let text = JSON.stringify(answer)
if (command === args[0]) {
  if (path === "truncated") text = text.slice(0, -1)
  else if (path === "exit") process.exitCode = Number(json)
  else {
    const keys = path.split(".")
    const last = keys.pop()
    keys.reduce((node, key) => node[key], answer)[last] = JSON.parse(json)
    text = JSON.stringify(answer)
  }
}
console.log(text)`

/** `checkExports` with the two fakes and one fault of either. */
async function exportsWith(faults) {
  let outcome
  await withRoot(async (root) => {
    const bin = async (name, text) => {
      await writeFile(join(root, name), text)
      await chmod(join(root, name), 0o755)
      return join(root, name)
    }
    const goppi = await bin("goppi.mjs", `#!${process.execPath}\n${FAKE_GOPPI_EXCHANGE}`)
    const eosa = await bin("eosa.cjs", `#!${process.execPath}\n${FAKE_EOSA_EXCHANGE}`)
    const out = join(root, "out")
    await mkdir(join(out, "logs"), { recursive: true })
    await mkdir(join(root, "project", "goppi-try"), { recursive: true })
    await mkdir(join(root, "work"))
    outcome = await checkExports(new Gate(root, out), {
      eosa,
      install: { goppi, project: join(root, "project"), env: { ...process.env, ...faults } },
      root: join(root, "work"),
      versions: { goppi: "1.0.0", eosa: EOSA_PIN.version },
    })
  })
  return outcome
}

test("the eosa check accepts v4 of the Quickstart run and v1 and v2 of a self-improvement gate run", async () => {
  const { problem, reviews } = await exportsWith({})
  assert.equal(problem, undefined)
  assert.deepEqual(
    reviews.map((review) => review.slice(0, 9)),
    ["v4 export", "v1 export", "v2 export"],
  )
  assert.match(reviews[0], /\(better, improvement_met, held_in\)/)
})

test("the eosa check compares every row up to eosa's limit", async () => {
  // eosa's check-result reads at most 10,000 rows.
  const rows = { FAKE_ROWS: "10000" }
  const [whole, ...short] = await Promise.all([
    exportsWith(rows),
    exportsWith({ ...rows, FAKE_GOPPI: "verify-rows-v4" }),
    exportsWith({ ...rows, FAKE_GOPPI: "fewer-v1" }),
    exportsWith({ ...rows, FAKE_EOSA: "audit-trajectory populations.paired_rows 9999" }),
  ])
  assert.equal(whole.problem, undefined)
  assert.match(whole.reviews[0], /accepted 10000 rows/)
  assert.match(short[0].problem, /9999 rows, but goppi exported .* with 10000 rows/)
  assert.match(short[1].problem, /wrote 9999 rows for 5000 pairs/)
  assert.match(short[2].problem, / 9999 of 10000 paired rows/)
})

test("the eosa check stops on each broken record and each wrong eosa answer", async () => {
  const goppi = (fault) => ({ FAKE_GOPPI: fault })
  const eosa = (command, path, value) => ({
    FAKE_EOSA: [command, path, ...(value === undefined ? [] : [JSON.stringify(value)])].join(" "),
  })
  const answer = (path, value) => eosa("check-result", path, value)
  const audit = (path, value) => eosa("audit-trajectory", path, value)
  const cases = [
    // The record.
    [goppi("changed-record"), /^eosa did not check the v4 export; eosa check-result exited 2/],
    [goppi("changed-manifest"), /reported manifest sha256:.* but the export's manifest\.json is/],
    [goppi("no-manifest"), /^cannot read the v4 export: ENOENT/],
    [goppi("no-result-fields"), /^the exported paired\/result\.json has no result/],
    [goppi("old-run"), /^goppi run export-paired \(v4\) exited 3/],
    [goppi("old-format"), /^goppi run export-paired \(v4\) exited 0/],
    ...["v4", "v1", "v2"].flatMap((format) => [
      [goppi(`verify-${format}`), new RegExp(`verify-paired on the ${format} .* status invalid`)],
      [goppi(`verify-format-${format}`), new RegExp(`on the ${format} export .* format v3`)],
      [goppi(`verify-rows-${format}`), new RegExp(`on the ${format} .* 1 rows, but .* 2 rows`)],
      [goppi(`verify-other-${format}`), new RegExp(`on the ${format} .* manifest sha256:0,`)],
      [goppi(`other-${format}`), new RegExp(`export-paired \\(${format}\\) exited 0`)],
    ]),
    [goppi("fewer-v1"), /^goppi run export-paired \(v1\) wrote 1 rows for 1 pairs/],
    [goppi("fewer-v2"), /^goppi run export-paired \(v2\) wrote 1 rows for 1 pairs/],
    [goppi("gate-worse"), /^goppi cycle --run gate-1 ended as worse/],
    // No difference: both runs of the example must end as better.
    [goppi("unchanged"), /conclusion "rejected", expected "human_review_required"/],
    [goppi("gate-unchanged"), /^goppi cycle --run gate-1 ended as unchanged/],
    [goppi("gate-missing"), /ended as better with 1 complete and 1 missing pairs/],
    [goppi("exit:run export-paired"), /^goppi run export-paired \(v4\) exited 1/],
    [goppi("exit:run verify-paired"), /goppi run verify-paired exited 1/],
    [goppi("exit:config plan"), /^goppi config plan seal .* exited 1/],
    [goppi("exit:cycle --plan"), /^goppi cycle --run gate-1 exited 1/],
    [goppi("seal"), /^goppi config plan seal .* exited 3/],
    [goppi("cycle"), /^goppi cycle --run gate-1 exited 3/],
    // Another conclusion, also when the answer calls itself passed.
    [answer("recomputed.result", "worse"), /recomputed\.result "worse", expected "better"/],
    [answer("recomputed.reason", "x"), /recomputed\.reason "x"/],
    [answer("recomputed.stage", "held_out"), /recomputed\.stage "held_out"/],
    [answer("goppi.result", "worse"), /goppi\.result "worse", expected "better"/],
    [answer("goppi.reason", "x"), /goppi\.reason "x"/],
    [answer("goppi.stage", "held_out"), /goppi\.stage "held_out"/],
    [answer("goppi.version", "0.0.1"), /goppi\.version "0\.0\.1", expected "1\.0\.0"/],
    [answer("recomputed", null), /recomputed\.result undefined/],
    [answer("status", "failed"), /status "failed"/],
    [answer("conclusion", "rejected"), /conclusion "rejected"/],
    [answer("conclusion_reason", "result_not_accepted"), /conclusion_reason/],
    [answer("differences", [{ field: "counts" }]), /returned differences \[/],
    [answer("reasons", ["RESULT_DIFFERS"]), /returned reasons \[/],
    [answer("reasons", null), /returned reasons null/],
    [answer("manifest.sha256", "0"), /manifest\.sha256 "0"/],
    [answer("manifest.reference", "not_given"), /manifest\.reference "not_given"/],
    [answer("checker.version", "0.0.1"), /checker\.version "0\.0\.1"/],
    [answer("checker.name", "other"), /checker\.name "other"/],
    [answer("schema", "eosa.result_check.v2"), /schema "eosa\.result_check\.v2"/],
    [answer("human_review", "not_required"), /human_review "not_required"/],
    [answer("merge_authorized", true), /merge_authorized true/],
    // An answer that is not one, and a failed command with a good answer.
    [answer("truncated"), /^eosa check-result printed no JSON object/],
    [answer("exit", 1), /^eosa did not check the v4 export; eosa check-result exited 1/],
    [audit("truncated"), /audit-trajectory on the v1 export returned no result/],
    [audit("exit", 1), /audit-trajectory on the v1 export .* exited 1/],
    [audit("state", "refused"), /state refused/],
    [audit("schema", "goppi_trajectory_review.v3"), /on the v2 export returned goppi_traj.*v3/],
    [audit("trust_scope.verifier_report_state", "report_rejected"), /report_rejected/],
    [audit("trust_scope.content_closure", "not_checked"), /closure not_checked/],
    [audit("trust_scope.verifier_source", "none"), /verifier source none/],
    [audit("populations.paired_rows", 0), / 0 of 2 paired rows/],
    [audit("populations.paired_rows", 1), / 1 of 2 paired rows/],
  ]
  const outcomes = await inBatches(cases, 4, ([faults]) => exportsWith(faults))
  for (const [index, [faults, expected]] of cases.entries()) {
    const name = Object.values(faults)[0]
    assert.equal(outcomes[index].reviews, undefined, name)
    assert.match(outcomes[index].problem ?? "", expected, name)
  }
})

/** `task` for every item, at most `size` at a time. */
async function inBatches(items, size, task) {
  const results = []
  for (let index = 0; index < items.length; index += size)
    results.push(...(await Promise.all(items.slice(index, index + size).map(task))))
  return results
}

/**
 * Extend `smallPackage` with a minimal `goppi` CLI and Quickstart README lines so `install-node-*`
 * passes and `checkEosa` proceeds through `pip install` and `audit-trajectory`.
 */
async function runnableSmallPackage(root) {
  const dir = await smallPackage(root)
  const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"))
  manifest.bin = { goppi: "./cli.mjs" }
  manifest.files = [...manifest.files, "cli.mjs", "exchange.mjs"]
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
if (args[0] === "--version") console.log("x 1.0.0 (code 0123456789ab)")
else if (args[0] === "--help") console.log("goppi <command> [options]\\n  try\\n")
else if (args[0] === "try") {
  mkdirSync("goppi-try", { recursive: true })
  console.log("Quickstart line 1\\nQuickstart line 2")
} else if (args[0] === "report") process.exit(0)
else await import("./exchange.mjs")
`,
  )
  await writeFile(join(dir, "exchange.mjs"), FAKE_GOPPI_EXCHANGE)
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
  // The gate runs the installed eosa in its own environment, so the fault is kept in the file.
  writeFileSync(eosaBin, ${JSON.stringify(
    `#!${process.execPath}
process.env.FAKE_EOSA = FAULT
const args = process.argv.slice(2)
if (args[0] === "--version") console.log(process.env.FAKE_EOSA_LINE ?? "eosa ${EOSA_PIN.version}")
else {
${FAKE_EOSA_EXCHANGE}
}
`,
  )}.replace("FAULT", () => JSON.stringify(process.env.FAKE_EOSA ?? "")))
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
    // The release evidence that RELEASING names.
    for (const [file, schema] of [
      ["eosa-check-v4.json", "eosa.result_check.v1"],
      ["eosa-audit-v1.json", "goppi_trajectory_review.v3"],
      ["eosa-audit-v2.json", "goppi_trajectory_review.v4"],
    ])
      assert.equal(JSON.parse(await readFile(join(out, file), "utf8")).schema, schema)
    const pipArgs = JSON.parse(await readFile(pipLog, "utf8"))
    for (const expected of eosaPipRequirements({ ...EOSA_PIN, commit: ref }))
      assert.ok(pipArgs.includes(expected), `pip args missing ${expected}: ${pipArgs.join(" ")}`)
    assert.ok(
      !pipArgs.some((arg) => arg.includes(EOSA_PIN.commit)),
      `pip args fell back to default pin: ${pipArgs.join(" ")}`,
    )

    // A wrong answer from eosa fails the check of the whole gate, not only `checkExports`.
    const wrongOut = join(root, "wrong-answer")
    await runGateProcess(
      ["--repo", dir, "--only", `install-node-${major},eosa`, "--eosa-ref", ref, "--out", wrongOut],
      { bin: pybin, env: { ...eosa.env, FAKE_EOSA: 'check-result recomputed.result "worse"' } },
    )
    const wrong = await checkStatus(wrongOut, "eosa")
    assert.equal(wrong.status, "failed", wrong.reason)
    assert.match(wrong.reason, /recomputed\.result "worse", expected "better"/)

    // The same eosa with a code number is accepted; an unknown one or another version is not.
    for (const [index, [line, status]] of [
      [`eosa ${EOSA_PIN.version} (code 2a91313b7fef)`, "passed"],
      [`eosa ${EOSA_PIN.version} (code unknown)`, "failed"],
      [`eosa ${EOSA_PIN.version}1 (code 2a91313b7fef)`, "failed"],
    ].entries()) {
      const lineOut = join(root, `line-${index}`)
      await runGateProcess(
        [
          "--repo",
          dir,
          "--only",
          `install-node-${major},eosa`,
          "--eosa-ref",
          ref,
          "--out",
          lineOut,
        ],
        { bin: pybin, env: { ...eosa.env, FAKE_EOSA_LINE: line } },
      )
      const { checks } = JSON.parse(await readFile(join(lineOut, "result.json"), "utf8"))
      const check = checks.find(({ id }) => id === "eosa")
      assert.equal(check.status, status, `${line}: ${check.reason}`)
      if (status === "failed")
        assert.match(check.reason, /eosa --version printed .* or with a known one/)
    }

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
