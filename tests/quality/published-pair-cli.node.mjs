// The installed pair check as its command runs it, without a network: fake git, npm and python3
// answer as the real ones do, and a preloaded fetch stands in for the npm registry.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(new URL("../../scripts/check-published-pair.mjs", import.meta.url))
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`
const EOSA_COMMIT = "e".repeat(40)
const GOPPI_COMMIT = "1".repeat(40)
const packed = (version) => Buffer.from(`goppi ${version} tarball`)

/** One program for every fake tool: the name of the link that started it says which one. */
const TOOL = String.raw`
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto")
const self = process.argv[1], tool = path.basename(self), here = path.dirname(self)
const args = process.argv.slice(2), last = args.at(-1), fake = JSON.parse(process.env.FAKE_PAIR)
const after = (flag) => args[args.indexOf(flag) + 1]
const link = (name, dir) => fs.symlinkSync(fs.realpathSync(self), path.join(dir, name))
const wheels = () => args.filter((arg) => /^eosa.*==/.test(arg)).map((arg) => arg.split("=="))
const wheel = (name, version) => name + " " + version + " wheel"
if (tool === "git") {
  if (args[0] === "init") fs.mkdirSync(last)
  else if (args.includes("fetch")) fs.writeFileSync(path.join(args[1], "ref"), last)
  else if (args.includes("checkout")) fs.cpSync(fake.eosaSource, args[1], { recursive: true })
  else if (args.includes("rev-parse")) console.log(fs.readFileSync(path.join(args[1], "ref"), "utf8"))
} else if (tool === "npm") {
  const bin = path.join(after("--prefix"), "node_modules/.bin")
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, "version"), /(\d+\.\d+\.\d+)\.tgz$/.exec(last)[1])
  link("goppi", bin)
} else if (tool === "goppi") {
  console.log("@ntts9990/goppi " + fs.readFileSync(path.join(here, "version"), "utf8"))
} else if (tool === "eosa") {
  console.log(JSON.stringify({
    schema: "goppi_trajectory_review.v3", state: "analyzed", populations: { paired_rows: 144 },
    trust_scope: { verifier_report_state: "report_accepted", content_closure: "verifier_reported_valid",
      verifier_source: "operator_configured_executable" } }))
} else if (args.includes("venv")) {
  const bin = path.join(last, "bin")
  fs.mkdirSync(bin, { recursive: true })
  link("python", bin)
  link("eosa", bin)
} else if (args.includes("--dry-run")) {
  // pip reports a yanked version it selected, and exits 0. An older pip has no is_yanked field.
  fs.writeFileSync(after("--report"), JSON.stringify({ version: "1", install: wheels().map(([name, version]) => ({
    metadata: { name, version }, is_yanked: fake.yanked?.includes(name),
    download_info: { archive_info: { hashes: { sha256: fake.wheelSha256 ??
      crypto.createHash("sha256").update(wheel(name, version)).digest("hex") } } } })) }))
} else if (args.includes("download")) {
  // pip downloads a yanked version named with ==, warns on stderr and exits 0.
  for (const [name, version] of wheels()) {
    if (fake.yanked?.includes(name)) console.error("WARNING: The candidate selected for download or install is a yanked version")
    fs.writeFileSync(path.join(after("-d"), name.replace("-", "_") + "-" + version + "-py3-none-any.whl"), wheel(name, version))
  }
} else if (args.includes("install")) {
  const installed = args.filter((arg) => arg.endsWith(".whl")).map((file) => path.basename(file).split("-"))
  fs.writeFileSync(path.join(here, "installed"),
    JSON.stringify(Object.fromEntries(installed.map(([name, version]) => [name.replace("_", "-"), version]))))
} else if (args[0] === "-c") {
  console.log(fs.readFileSync(path.join(here, "installed"), "utf8"))
} else if (args[0].endsWith("check_goppi_installed_pair.py")) {
  // eosa writes its report to the file and, after a failure, to stderr too, and exits 1.
  const { report = JSON.stringify({ status: "passed" }), stderr } = fake.candidate
  if (report !== null) fs.writeFileSync(after("--report"), report)
  if (stderr !== undefined) {
    console.error(stderr)
    process.exitCode = 1
  }
} else throw new Error("unexpected " + tool + " " + args.join(" "))
`

const FETCH = `
const fake = JSON.parse(process.env.FAKE_PAIR)
globalThis.fetch = async (url) => {
  const tarball = (version) => "https://registry.npmjs.org/@ntts9990/goppi/-/goppi-" + version + ".tgz"
  if (String(url) === "https://registry.npmjs.org/@ntts9990%2fgoppi")
    return Response.json({ versions: Object.fromEntries(Object.entries(fake.npm).map(([version, { integrity }]) =>
      [version, { dist: { tarball: tarball(version), integrity } }])) })
  for (const [version, { served }] of Object.entries(fake.npm))
    if (String(url) === tarball(version)) return new Response(served)
  return new Response("not found", { status: 404 })
}
`

/** eosa's release pins and candidate fixture for goppi `version`, as eosa's refresh writes them. */
async function eosaSource(dir, version, tarballSha256) {
  const pins = join(dir, "fixtures/conformance/goppi-execution-v2")
  const candidate = `${pins}-candidate-${version.split(".")[2].padStart(3, "0")}`
  await mkdir(pins, { recursive: true })
  await mkdir(candidate)
  const named = {
    goppi_version: version,
    source_commit: GOPPI_COMMIT,
    tarball_sha256: tarballSha256,
  }
  await writeFile(
    join(pins, "pins.json"),
    JSON.stringify({
      release: named,
      candidate_verification: {
        ...named,
        schema: "eosa.goppi_candidate_verification.v1",
        status: "match",
        package_json_sha256: "3".repeat(64),
      },
    }),
  )
  await writeFile(
    join(candidate, "pins.json"),
    JSON.stringify({
      schema: "eosa.goppi_execution_v2_fixture_pins.v1",
      source_commit: GOPPI_COMMIT,
      producer: { goppi_version: version },
      members: { "paired/manifest.json": { sha256: `sha256:${"4".repeat(64)}` } },
      goppi_tarball_sha256: tarballSha256,
    }),
  )
}

// One set of fakes for the file: the operating system then checks each new program only once.
const fakes = await mkdtemp(join(tmpdir(), "goppi-pair-cli-fakes-"))
after(() => rm(fakes, { recursive: true, force: true }))
await writeFile(join(fakes, "tool"), `#!${process.execPath}\n${TOOL}`, { mode: 0o755 })
await writeFile(join(fakes, "fetch.mjs"), FETCH)
for (const tool of ["git", "npm", "python3"]) await symlink("tool", join(fakes, tool))

/**
 * Run the command with the fakes; `eosa` is the goppi version the eosa commit pins, `yanked: null`
 * is a pip that does not report yanked versions, and `candidate` is what eosa's candidate check
 * leaves: its report file, or null for none, and its stderr when it fails.
 */
async function check(
  args,
  { yanked = [], npm = {}, eosa = "0.0.6", wheelSha256, candidate = {} } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "goppi-pair-cli-test-"))
  try {
    const source = join(dir, "eosa")
    await eosaSource(source, eosa, sha256(packed(eosa)))
    const tarball = join(dir, "ntts9990-goppi-0.0.6.tgz")
    await writeFile(tarball, packed("0.0.6"))
    const summary = join(dir, "summary.md")
    const published = Object.fromEntries(
      ["0.0.4", "0.0.5"].map((version) => [
        version,
        { served: String(packed(version)), integrity: integrity(packed(version)) },
      ]),
    )
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        join(fakes, "fetch.mjs"),
        script,
        ...args.map((arg) => (arg === "TARBALL" ? tarball : arg)),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakes}${delimiter}${process.env.PATH}`,
          GITHUB_STEP_SUMMARY: summary,
          FAKE_PAIR: JSON.stringify({
            eosaSource: source,
            npm: { ...published, ...npm },
            yanked,
            wheelSha256,
            candidate,
          }),
        },
      },
    )
    return { ...result, summary: await readFile(summary, "utf8").catch(() => "") }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const PAIR = ["--goppi", "0.0.5", "--eosa", "0.0.5", "--eosa-ref", EOSA_COMMIT]

test("an installed pair of published packages passes", async () => {
  const { status, stdout, stderr } = await check(PAIR)
  assert.equal(status, 0, stderr)
  const report = JSON.parse(stdout)
  assert.equal(report.status, "passed")
  assert.equal(report.tarball_sha256, sha256(packed("0.0.5")))
})

for (const name of ["eosa", "eosa-core"])
  test(`a yanked ${name} release is refused`, async () => {
    const { status, stdout, stderr } = await check(PAIR, { yanked: [name] })
    assert.equal(status, 1, stdout)
    assert.match(stderr, new RegExp(`${name} 0\\.0\\.5 is yanked`))
  })

test("a pip report that does not say whether a release is yanked is refused", async () => {
  const { status, stdout, stderr } = await check(PAIR, { yanked: null })
  assert.equal(status, 1, stdout)
  assert.match(stderr, /pip did not report whether eosa 0\.0\.5 is yanked/)
})

test("npm bytes that differ from the registry's own integrity are refused", async () => {
  const npm = { "0.0.5": { served: "changed bytes", integrity: integrity(packed("0.0.5")) } }
  const { status, stdout, stderr } = await check(PAIR, { npm })
  assert.equal(status, 1, stdout)
  assert.match(stderr, /goppi@0\.0\.5 .* does not match its registry integrity/)
  // Without an integrity there is nothing to compare with, which is not a match.
  const unrecorded = await check(PAIR, { npm: { "0.0.5": { served: "changed bytes" } } })
  assert.equal(unrecorded.status, 1, unrecorded.stdout)
})

test("a wheel that differs from the hash PyPI lists is refused", async () => {
  const { status, stdout, stderr } = await check(PAIR, { wheelSha256: "0".repeat(64) })
  assert.equal(status, 1, stdout)
  assert.match(stderr, /eosa 0\.0\.5 wheel has SHA-256 /)
})

const RELEASE = [
  ...["release", "--tag", "v0.0.6", "--eosa-ref", EOSA_COMMIT],
  ...["--goppi-sha256", sha256(packed("0.0.6"))],
]
const BEFORE_NPM = [...RELEASE, "--goppi-tarball", "TARBALL"]
const reports = (stdout) =>
  stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))

test("before npm has the release, every pair of the release is checked on the packed tarball", async () => {
  const { status, stdout, stderr, summary } = await check(BEFORE_NPM)
  assert.equal(status, 0, stderr)
  assert.deepEqual(
    reports(stdout).map(({ status, profile, versions }) => [
      status,
      profile,
      versions.goppi,
      versions.eosa,
    ]),
    [
      ["passed", "default", "0.0.6", "0.0.6"],
      ["passed", "default", "0.0.5", "0.0.6"],
      ["passed", "default", "0.0.6", "0.0.5"],
      ["passed", "default", "0.0.4", "0.0.5"],
      ["passed", "candidate", "0.0.6", "0.0.6"],
    ],
  )
  // The maintainer who approves the publication sees each result in the run summary.
  assert.equal(summary.match(/^- Installed pair .*: passed/gm).length, 5)
})

test("an eosa commit that still pins the previous release stops the release before npm", async () => {
  const { status, stdout, summary } = await check(BEFORE_NPM, { eosa: "0.0.5" })
  assert.equal(status, 1)
  const failed = reports(stdout).filter(({ status }) => status !== "passed")
  assert.deepEqual(
    failed.map(({ profile, versions }) => [profile, versions.goppi]),
    [["candidate", "0.0.6"]],
  )
  assert.match(
    failed[0].reason,
    /^this eosa commit has no candidate record for goppi 0\.0\.6 \(.*goppi-execution-v2-candidate-006\/pins\.json\)/,
  )
  assert.match(summary, /^- Installed pair .*candidate.*: failed: /m)
})

test("a release tarball other than the one the tag names is refused, local or from npm", async () => {
  const other = [...BEFORE_NPM]
  other[other.indexOf("--goppi-sha256") + 1] = "0".repeat(64)
  const local = await check(other)
  assert.equal(local.status, 1)
  // Every pair with the release's own goppi fails; the older published versions are not its bytes.
  assert.deepEqual(
    reports(local.stdout).map(({ status }) => status),
    ["failed", "passed", "failed", "passed", "failed"],
  )
  // npm serving other bytes with a matching integrity of their own is still not this release.
  const npm = { "0.0.6": { served: "other bytes", integrity: integrity("other bytes") } }
  const published = await check(RELEASE, { npm })
  assert.equal(published.status, 1)
  assert.match(reports(published.stdout)[0].reason, /has SHA-256 .*, not /)
})

test("after publication the pairs read the release from npm", async () => {
  const bytes = packed("0.0.6")
  const { status, stderr } = await check(RELEASE, {
    npm: { "0.0.6": { served: String(bytes), integrity: integrity(bytes) } },
  })
  assert.equal(status, 0, stderr)
  // Not published yet, or no longer: not a pass.
  assert.equal((await check(RELEASE)).status, 1)
})

test("a release without a pair list or a required value stops", async () => {
  for (const [args, reason] of [
    [RELEASE.map((arg) => (arg === "v0.0.6" ? "v0.0.7" : arg)), /lists no installed pairs/],
    [RELEASE.map((arg) => (arg === "v0.0.6" ? "v0.0.6-rc.1" : arg)), /lists no installed pairs/],
    // Without the v the release's own SHA-256 would apply to none of the pairs.
    [RELEASE.map((arg) => (arg === "v0.0.6" ? "0.0.6" : arg)), /lists no installed pairs/],
    [RELEASE.map((arg) => (arg === EOSA_COMMIT ? "main" : arg)), /full --eosa-ref/],
    [RELEASE.slice(0, -2), /--goppi-sha256/],
  ]) {
    const { status, stderr } = await check(args)
    assert.equal(status, 1)
    assert.match(stderr, reason)
  }
})

const CANDIDATE = [
  ...["--goppi", "0.0.6", "--eosa", "0.0.6", "--eosa-ref", EOSA_COMMIT],
  ...["--profile", "candidate", "--candidate-pins", "eosa-record", "--goppi-tarball", "TARBALL"],
]

test("a failed candidate check shows the reason in eosa's report, which its last output lacks", async () => {
  const failure = {
    phase: "setup",
    reason: "UV_UNAVAILABLE",
    location: "/uv",
    next_action: "INSTALL_UV",
  }
  const report = JSON.stringify({ failure, fixture: "x".repeat(3_000), status: "failed" })
  const candidate = { report, stderr: report }
  const { status, stdout, summary } = await check(BEFORE_NPM, { candidate })
  assert.equal(status, 1)
  const reason =
    "eosa's candidate check failed in setup: UV_UNAVAILABLE at /uv, next action INSTALL_UV"
  assert.ok(reports(stdout).at(-1).reason.startsWith(`${reason}\n`))
  assert.ok(summary.includes(`(candidate): failed: ${reason}\n`), summary)
  // The report alone decides when eosa's check exits 0 without passing.
  const silent = await check(CANDIDATE, { candidate: { report } })
  assert.equal(silent.status, 1)
  assert.ok(silent.stderr.startsWith(`${reason}\n`), silent.stderr)
})

for (const [name, report] of [
  ["no report", null],
  ["a report cut short", '{"failure":{"phase":"set'],
  ["a report without a reason", '{"status":"failed","failure":{"phase":"setup"}}'],
])
  test(`a failed candidate check with ${name} keeps the original error`, async () => {
    const candidate = { report, stderr: "Traceback: the disk is full" }
    const { status, stderr } = await check(CANDIDATE, { candidate })
    assert.equal(status, 1)
    assert.match(stderr, /check_goppi_installed_pair\.py failed: Traceback: the disk is full/)
  })
