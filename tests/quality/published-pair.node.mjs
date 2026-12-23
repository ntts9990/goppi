import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  checkCandidateRecord,
  checkRelease,
  checkVersions,
  loadCandidatePins,
  PairError,
  parseArgs,
  run,
} from "../../scripts/check-published-pair.mjs"

const ref = "a".repeat(40)
const hash = "b".repeat(64)
const fixture = {
  schema: "eosa.goppi_execution_v2_fixture_pins.v1",
  source_commit: "c".repeat(40),
  producer: { goppi_version: "0.0.6" },
  members: {
    "paired/manifest.json": { sha256: `sha256:${hash}` },
    "paired/schema.json": { sha256: `sha256:${hash}` },
  },
  goppi_tarball_sha256: "d".repeat(64),
}
const record = {
  release: { goppi_version: "0.0.6", source_commit: ref, tarball_sha256: hash },
  candidate_verification: {
    schema: "eosa.goppi_candidate_verification.v1",
    status: "match",
    goppi_version: "0.0.6",
    source_commit: ref,
    tarball_sha256: hash,
    package_json_sha256: "e".repeat(64),
  },
}

test("default accepts the four supported same-series patch pairs", () => {
  for (const [goppi, eosa] of [
    ["0.0.6", "0.0.6"],
    ["0.0.5", "0.0.6"],
    ["0.0.6", "0.0.5"],
    ["0.0.4", "0.0.5"],
  ])
    assert.equal(checkVersions(goppi, eosa, eosa).rule, "same_major_minor")
})

test("candidate requires three exact canonical versions and explicit pins", () => {
  assert.equal(
    checkVersions("0.0.6", "0.0.6", "0.0.6", "candidate").rule,
    "exact_candidate_version",
  )
  assert.throws(
    () =>
      parseArgs([
        "--goppi",
        "0.0.6",
        "--eosa",
        "0.0.6",
        "--profile",
        "candidate",
        "--eosa-ref",
        ref,
      ]),
    PairError,
  )
  assert.throws(
    () =>
      parseArgs([
        "--goppi",
        "0.0.6",
        "--eosa",
        "0.0.6",
        "--candidate-pins",
        "pins.json",
        "--eosa-ref",
        ref,
      ]),
    PairError,
  )
  assert.equal(
    parseArgs([
      "--goppi",
      "0.0.6",
      "--eosa",
      "0.0.6",
      "--profile",
      "candidate",
      "--candidate-pins",
      "pins.json",
      "--eosa-ref",
      ref,
    ]).versions.eosa_core,
    "0.0.6",
  )
})

test("refuse mismatched series, prereleases, noncanonical versions and core patch", () => {
  for (const versions of [
    ["0.1.6", "0.0.6", "0.0.6"],
    ["0.0.06", "0.0.6", "0.0.6"],
    ["0.0.6-rc.1", "0.0.6", "0.0.6"],
    ["0.0.6", "0.0.6", "0.0.5"],
  ])
    assert.throws(
      () => checkVersions(...versions, versions[0] === "0.0.6" ? "candidate" : "default"),
      PairError,
    )
  assert.throws(() => checkVersions("0.0.6", "0.0.5", "0.0.5", "candidate"), PairError)
})

test("candidate rejects record, fixture and tarball identity mismatches", () => {
  const versions = checkVersions("0.0.6", "0.0.6", "0.0.6", "candidate")
  assert.deepEqual(checkCandidateRecord(record, fixture, versions, hash), { ...fixture, ...record })
  assert.doesNotThrow(() =>
    checkCandidateRecord(
      {
        ...fixture,
        ...record,
        members: Object.fromEntries(Object.entries(fixture.members).reverse()),
      },
      fixture,
      versions,
      hash,
    ),
  )
  for (const changed of [
    { ...record, release: { ...record.release, goppi_version: "0.0.5" } },
    { ...record, release: { ...record.release, source_commit: "e".repeat(40) } },
    { ...record, release: { ...record.release, tarball_sha256: "e".repeat(64) } },
    { ...record, members: {} },
    { ...record, candidate_verification: undefined },
    { ...record, candidate_verification: { ...record.candidate_verification, status: "mismatch" } },
  ])
    assert.throws(() => checkCandidateRecord(changed, fixture, versions, hash), PairError)
  assert.throws(() => checkCandidateRecord(record, fixture, versions, "e".repeat(64)), PairError)
  assert.throws(
    () =>
      checkCandidateRecord(
        record,
        { ...fixture, producer: { goppi_version: "0.0.5" } },
        versions,
        hash,
      ),
    PairError,
  )
})

test("eosa-record selects separate release and fixture files and fails closed", async () => {
  const work = await mkdtemp(join(tmpdir(), "goppi-pair-record-test-"))
  try {
    const fixtureDir = join(work, "fixtures/conformance/goppi-execution-v2-candidate-006")
    const releaseDir = join(work, "fixtures/conformance/goppi-execution-v2")
    await mkdir(fixtureDir, { recursive: true })
    await mkdir(releaseDir, { recursive: true })
    await writeFile(join(fixtureDir, "pins.json"), JSON.stringify(fixture))
    const releasePath = join(releaseDir, "pins.json")
    const source = { ...record, members: { "other/fixture": { sha256: `sha256:${hash}` } } }
    await writeFile(releasePath, JSON.stringify(source))
    const versions = checkVersions("0.0.6", "0.0.6", "0.0.6", "candidate")
    const prepared = await loadCandidatePins(work, "eosa-record", versions, hash, work)
    assert.deepEqual(JSON.parse(await readFile(prepared, "utf8")), { ...fixture, ...record })
    await writeFile(
      releasePath,
      JSON.stringify({ ...source, release: { ...record.release, tarball_sha256: "f".repeat(64) } }),
    )
    await assert.rejects(loadCandidatePins(work, "eosa-record", versions, hash, work), PairError)
    await rm(releasePath)
    await assert.rejects(loadCandidatePins(work, "eosa-record", versions, hash, work), {
      code: "ENOENT",
    })
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test("an empty pair list is not a pass", async () => {
  await assert.rejects(checkRelease([]), /pair list is empty: nothing was checked/)
})

test("a command stopped at its time limit says so, and other failures do not", async () => {
  const node = (script, timeout) => run(process.execPath, ["-e", script], tmpdir(), timeout)
  await assert.rejects(
    node("console.error('started'); setInterval(() => {}, 1000)", 1_000),
    (error) =>
      error instanceof PairError && /was stopped at its limit of 1 seconds: /.test(error.message),
  )
  await assert.rejects(node("console.error('refused'); process.exit(3)"), / -e failed: refused/)
  // Node also stops a command whose output is too long, which is not the time limit.
  await assert.rejects(
    node("process.stdout.write('x'.repeat(9 * 1024 * 1024))"),
    / -e failed: .*maxBuffer/,
  )
})
