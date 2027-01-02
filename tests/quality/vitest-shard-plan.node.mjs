import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { test } from "node:test"

import { getGate } from "../../scripts/quality.mjs"
import { refreshVitestDurations } from "../../scripts/update-vitest-durations.mjs"
import {
  DURATIONS_PATH,
  DURATIONS_SCHEMA,
  DURATIONS_SCHEMA_V1,
  FILE_START_SECONDS,
  fileWeights,
  planShards,
  readDurationsRecord,
  readRecordedDurations,
  refreshedDurations,
  shardSeconds,
} from "../../scripts/vitest-shard-plan.mjs"
import { workflowJobs } from "./ci-workflow.mjs"
import {
  NATIVE_IMPORT_SECONDS,
  nativeStage,
  root,
  SLOW_RUNNER,
  testFiles,
  vitestMinutes,
} from "./vitest-forecast.mjs"

/**
 * Each sharded CI suite: its files as its package script selects them, its job's shard count and
 * limit from ci.yml, and the job time that file times leave out. Setup is checkout through build:
 * job time less Vitest's duration was 0.6 to 0.8 minutes for product shards and 1.4 to 1.8 for
 * Docker shards on Azure runners in runs 45161293865 and 45172002941. Module import adds a share of
 * a shard's Vitest import time (24 to 51 s over two product workers, 9 to 12 s for one Docker
 * worker), and each file FILE_START_SECONDS of worker start.
 */
function suites() {
  const jobs = workflowJobs(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"))
  const shape = (id) => {
    const job = jobs.get(id) ?? ""
    const shards = /^ {8}shard: \[([^\]]+)\]$/m.exec(job)
    const limit = /^ {4}timeout-minutes: (\d+)$/m.exec(job)
    assert.ok(shards && limit, `${id} has a shard matrix and a limit`)
    return { shards: shards[1].split(",").length, limitMinutes: Number(limit[1]) }
  }
  const files = testFiles()
  return [
    {
      name: "product",
      files: files.filter(
        (file) => !file.startsWith("tests/integration/") && !file.startsWith("tests/course/"),
      ),
      ...shape("product-tests"),
      workers: 2,
      setupMinutes: 0.8,
      importSeconds: 25,
    },
    {
      name: "Docker integration",
      files: files.filter((file) => file.startsWith("tests/integration/")),
      ...shape("docker-integration"),
      workers: 1,
      setupMinutes: 1.8,
      importSeconds: 12,
    },
  ]
}

test("plans every file into exactly one shard, heaviest first into the lightest", () => {
  const recorded = new Map([
    ["a", 9],
    ["b", 7],
    ["c", 6],
    ["d", 5],
    ["e", 1],
  ])
  const plan = planShards(["e", "d", "c", "b", "a"], recorded, 2)
  assert.deepEqual(plan, [
    ["a", "d"],
    ["b", "c", "e"],
  ])
  assert.deepEqual(planShards(["a", "b", "c", "d", "e"], recorded, 2), plan)
  assert.deepEqual(planShards(["a", "b"], recorded, 3), [["a"], ["b"], []])
  assert.throws(() => planShards(["a", "a"], recorded, 2), /listed twice/)
  assert.throws(() => planShards(["a"], recorded, 0), RangeError)
})

test("plans the same shards whatever order the files come in", () => {
  // A float sum depends on its order: summed as listed, the mean here is 1.1 or 1.0999999999999999,
  // which ties c or falls below it, and Vitest lists the files to each shard job in no fixed order.
  const recorded = new Map([
    ["a", 1],
    ["b", 1.2],
    ["c", 1.1],
  ])
  const orders = (files) =>
    files.length <= 1
      ? [files]
      : files.flatMap((file, index) =>
          orders(files.filter((_, other) => other !== index)).map((rest) => [file, ...rest]),
        )
  const plans = orders(["a", "b", "c", "z"]).map((files) => planShards(files, recorded, 3))
  assert.equal(plans.length, 24)
  for (const plan of plans) assert.deepEqual(plan, plans[0])
})

test("charges every file its start, so files recorded at 0 s spread over the shards", () => {
  const recorded = new Map(["a", "b", "c", "d"].map((file) => [file, 0]))
  assert.deepEqual(planShards(["a", "b", "c", "d"], recorded, 2), [
    ["a", "c"],
    ["b", "d"],
  ])
})

test("refreshes times at the record's speed, leaving estimates out of a runner's factor", () => {
  const previous = {
    reference: "Azure",
    estimated: new Set(["e1", "e2", "e3", "e4", "kept"]),
    seconds: new Map([
      ["a", 10],
      ["b", 10],
      ["c", 10],
      ["e1", 100],
      ["e2", 100],
      ["e3", 100],
      ["e4", 100],
      ["gone", 1],
      ["kept", 7],
      ["unrun", 3],
    ]),
  }
  // On a runner twice as slow, the measured files a to c take 20 s. Four estimates that took 40 s
  // would make the median ratio 0.4 if they counted; leaving them out, the factor is 2.
  const slow = {
    label: "slow",
    files: [
      ["a", 20],
      ["b", 20],
      ["c", 20],
      ["e1", 40],
      ["e2", 40],
      ["e3", 40],
      ["e4", 40],
    ],
  }
  // A runner at the record's speed times a again, and b once more; a file run twice takes the median.
  const even = {
    label: "even",
    files: [
      ["a", 11],
      ["b", 12],
      ["c", 10],
    ],
  }
  const { record, factors } = refreshedDurations(previous, [slow, even], (file) => file !== "gone")
  assert.deepEqual(factors, [
    ["slow", 2],
    ["even", 1.1],
  ])
  assert.deepEqual(record, {
    schema: DURATIONS_SCHEMA,
    reference: "Azure",
    // Measured now, e1 to e4 are no longer estimates; kept was not run and stays one.
    estimated: ["kept"],
    seconds: { a: 10, b: 10.5, c: 9.5, e1: 20, e2: 20, e3: 20, e4: 20, kept: 7, unrun: 3 },
  })
})

test("weighs a file without a recorded time as the mean, and all files alike without a record", () => {
  const weights = fileWeights(
    ["a", "b", "new"],
    new Map([
      ["a", 10],
      ["b", 20],
      ["gone", 90],
    ]),
  )
  assert.deepEqual(
    [...weights],
    [
      ["a", 10],
      ["b", 20],
      ["new", 15],
    ],
  )
  assert.deepEqual(planShards(["c", "a", "b", "d"], new Map(), 2), [
    ["a", "c"],
    ["b", "d"],
  ])
  // Two workers take b, then new, then a on the one free first: 20 + 1 and 15 + 1 + 10 + 1.
  assert.equal(shardSeconds(["a", "b", "new"], weights, 2, 1), 27)
})

test("reads no durations from an absent file and refuses a malformed one", () => {
  const scratch = mkdtempSync(join(tmpdir(), "goppi-shard-plan-"))
  try {
    assert.equal(readRecordedDurations(scratch).size, 0)
    mkdirSync(join(scratch, "tests"))
    const write = (text) => writeFileSync(join(scratch, DURATIONS_PATH), text)
    write(JSON.stringify({ schema: DURATIONS_SCHEMA, seconds: { "tests/a.test.ts": 1.5 } }))
    assert.deepEqual([...readRecordedDurations(scratch)], [["tests/a.test.ts", 1.5]])
    write(JSON.stringify({ schema: "other", seconds: {} }))
    assert.throws(() => readRecordedDurations(scratch), /not a goppi\.vitest_file_durations\.v1/)
    write(JSON.stringify({ schema: DURATIONS_SCHEMA, seconds: { "tests/a.test.ts": -1 } }))
    assert.throws(() => readRecordedDurations(scratch), /no valid time/)
    write(
      JSON.stringify({
        schema: DURATIONS_SCHEMA,
        estimated: ["tests/a.test.ts"],
        seconds: { "tests/a.test.ts": 1.5, "tests/b.test.ts": 2 },
      }),
    )
    assert.deepEqual([...readDurationsRecord(scratch).estimated], ["tests/a.test.ts"])
    for (const estimated of [
      ["tests/c.test.ts"],
      ["tests/b.test.ts", "tests/a.test.ts"],
      "tests/a.test.ts",
      null,
    ]) {
      write(
        JSON.stringify({
          schema: DURATIONS_SCHEMA,
          estimated,
          seconds: { "tests/a.test.ts": 1.5, "tests/b.test.ts": 2 },
        }),
      )
      assert.throws(() => readDurationsRecord(scratch), /estimated must list recorded paths/u)
    }
    write("{")
    assert.throws(() => readRecordedDurations(scratch), SyntaxError)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("reads v1 as measured and round-trips v2 estimates through the report updater", () => {
  const scratch = mkdtempSync(join(tmpdir(), "goppi-duration-refresh-"))
  try {
    const tests = join(scratch, "tests")
    mkdirSync(tests)
    const files = ["a", "b", "c"].map((name) => join(tests, `${name}.test.ts`))
    for (const file of files) writeFileSync(file, "")
    const estimate = "tests/split.test.ts"
    writeFileSync(join(scratch, estimate), "")
    const durationsPath = join(scratch, DURATIONS_PATH)
    const report = join(scratch, "report.json")
    const reportFor = (names) =>
      writeFileSync(
        report,
        JSON.stringify({
          testResults: names.map((name) => ({
            name,
            startTime: 1_000,
            endTime: 21_000,
          })),
        }),
      )
    writeFileSync(
      durationsPath,
      JSON.stringify({
        schema: DURATIONS_SCHEMA_V1,
        reference: "Azure",
        seconds: Object.fromEntries(files.map((file) => [relative(scratch, file), 10])),
      }),
    )
    reportFor(files)

    assert.throws(
      () => refreshVitestDurations(scratch, [report, join(scratch, ".", "report.json")]),
      /supplied more than once/u,
    )
    assert.equal(JSON.parse(readFileSync(durationsPath, "utf8")).schema, DURATIONS_SCHEMA_V1)

    const migrated = refreshVitestDurations(scratch, [report])
    assert.equal(migrated.reports[0].files.length, 3)
    assert.equal(migrated.factors[0][0], migrated.reports[0].label)
    assert.equal(migrated.factors[0][1], 2)
    assert.deepEqual(JSON.parse(readFileSync(durationsPath, "utf8")), {
      schema: DURATIONS_SCHEMA,
      reference: "Azure",
      seconds: {
        "tests/a.test.ts": 10,
        "tests/b.test.ts": 10,
        "tests/c.test.ts": 10,
      },
    })

    writeFileSync(
      durationsPath,
      JSON.stringify({
        schema: DURATIONS_SCHEMA_V1,
        reference: "Azure",
        estimated: [estimate],
        seconds: { [estimate]: 20 },
      }),
    )
    assert.throws(() => readDurationsRecord(scratch), /v1 records cannot contain estimated paths/u)

    writeFileSync(
      durationsPath,
      JSON.stringify({
        schema: DURATIONS_SCHEMA,
        reference: "Azure",
        estimated: [estimate],
        seconds: {
          "tests/a.test.ts": 10,
          "tests/b.test.ts": 10,
          "tests/c.test.ts": 10,
          [estimate]: 20,
        },
      }),
    )
    const roundTrip = refreshVitestDurations(scratch, [report])
    assert.deepEqual(roundTrip.record.estimated, [estimate])
    assert.equal(JSON.parse(readFileSync(durationsPath, "utf8")).estimated[0], estimate)

    writeFileSync(report, JSON.stringify({ testResults: [] }))
    assert.throws(
      () => refreshVitestDurations(scratch, [report]),
      /contains no current repository test files/u,
    )
    writeFileSync(
      report,
      JSON.stringify({
        testResults: [
          { name: files[0], startTime: 1_000, endTime: 21_000 },
          { name: files[0], startTime: 1_000, endTime: 21_000 },
        ],
      }),
    )
    assert.throws(
      () => refreshVitestDurations(scratch, [report]),
      /lists tests\/a\.test\.ts more than once/u,
    )
    writeFileSync(
      report,
      JSON.stringify({
        testResults: [
          {
            name: join(scratch, "missing", "tests", "removed.test.ts"),
            startTime: 0,
            endTime: 1,
          },
        ],
      }),
    )
    assert.throws(
      () => refreshVitestDurations(scratch, [report]),
      /contains no current repository test files/u,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("models every sharded CI job within two thirds of its limit using duration weights", () => {
  const recorded = readRecordedDurations(root)
  // Without the record every file weighs the same, which says nothing about time.
  assert.ok(recorded.size > 0, `${DURATIONS_PATH} records the test file times`)
  for (const suite of suites()) {
    const weights = fileWeights(suite.files, recorded)
    const minutes = planShards(suite.files, recorded, suite.shards).map(
      (files) =>
        SLOW_RUNNER *
        ((shardSeconds(files, weights, suite.workers, FILE_START_SECONDS) + suite.importSeconds) /
          60 +
          suite.setupMinutes),
    )
    const worst = Math.max(...minutes)
    assert.ok(
      worst <= (suite.limitMinutes * 2) / 3,
      `${suite.name}: duration-weight forecast is ${worst.toFixed(1)} minutes, exceeding two thirds ` +
        `of its ${suite.limitMinutes}-minute timeout after ${SLOW_RUNNER}x scaling`,
    )
  }
})

test("models the test:native stage within its limit on a slow runner", () => {
  const { files, workers } = nativeStage()
  const { timeoutMs } = getGate("acceptance").find(({ label }) => label === "test:native")
  const recorded = readRecordedDurations(root)
  const minutes = SLOW_RUNNER * vitestMinutes(files, recorded, workers, NATIVE_IMPORT_SECONDS)
  // The limit of a stage is twice its longest measured time, so this forecast may use all of it.
  // The two thirds above are the target for the number of shards.
  assert.ok(
    minutes < timeoutMs / 60_000,
    `test:native: the forecast for ${files.length} files is ${minutes.toFixed(1)} minutes after ` +
      `${SLOW_RUNNER}x scaling, not below its ${timeoutMs / 60_000}-minute limit; raise the limit ` +
      "in scripts/quality.mjs and that of the acceptance job in both ci.yml files (docs/LOCAL_CI.md)",
  )
})
