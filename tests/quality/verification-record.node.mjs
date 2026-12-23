import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { getAcceptanceCiStages } from "../../scripts/quality.mjs"
import { isVerificationRun } from "../../scripts/record-verification.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const recorder = join(root, "scripts/record-verification.mjs")
/**
 * Ends a test whose processes hang. It never decides a result: a test passes or fails on the state
 * it observes, however long a busy computer takes to reach that state.
 */
const hangLimitMs = 60_000

/** Read a state until it is defined. */
async function observed(state, read) {
  const giveUp = performance.now() + hangLimitMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    assert.ok(performance.now() < giveUp, `hung before ${state}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function running(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}

async function recorded(outputDirectory) {
  const names = await readdir(outputDirectory)
  assert.equal(names.length, 1)
  const path = join(outputDirectory, names[0])
  return {
    record: JSON.parse(await readFile(join(path, "result.json"), "utf8")),
    log: await readFile(join(path, "output.log"), "utf8"),
    mode: (await stat(join(path, "result.json"))).mode & 0o777,
  }
}

test("successful focused verification leaves a private, source-bound result and log", async () => {
  const output = await mkdtemp(join(tmpdir(), "goppi-check-record-"))
  try {
    const run = spawnSync(
      process.execPath,
      [
        recorder,
        "--output-dir",
        output,
        "focused",
        "--",
        process.execPath,
        "-e",
        "console.log('passed')",
      ],
      { cwd: root, encoding: "utf8" },
    )
    assert.equal(run.status, 0, run.stderr)
    const { record, log, mode } = await recorded(output)
    assert.equal(record.schema, "goppi.development_verification_result.v1")
    assert.equal(record.status, "passed")
    assert.equal(record.exit_code, 0)
    assert.equal(record.test_counts, null)
    assert.match(record.source.git_head, /^[a-f0-9]{40}$/)
    assert.match(record.source.start_digest, /^[a-f0-9]{64}$/)
    assert.equal(record.source.start_digest, record.source.end_digest)
    assert.ok(record.duration_ms >= 0)
    assert.match(log, /passed/)
    assert.equal(mode, 0o600)
  } finally {
    await rm(output, { recursive: true, force: true })
  }
})

test("failed checks retain failure status and log without a pass receipt", async () => {
  const output = await mkdtemp(join(tmpdir(), "goppi-check-record-"))
  try {
    const run = spawnSync(
      process.execPath,
      [
        recorder,
        "--output-dir",
        output,
        "focused",
        "--",
        process.execPath,
        "-e",
        "console.error('broken');process.exit(7)",
      ],
      { cwd: root, encoding: "utf8" },
    )
    assert.equal(run.status, 7)
    const { record, log } = await recorded(output)
    assert.equal(record.status, "failed")
    assert.equal(record.exit_code, 7)
    assert.match(log, /broken/)
  } finally {
    await rm(output, { recursive: true, force: true })
  }
})

test("a quality gate label records only a run of that whole gate", () => {
  const quality = (...args) => ["node", "scripts/quality.mjs", ...args]
  const flagged = (...args) => ["node", "--no-warnings", "scripts/quality.mjs", ...args]
  for (const [label, command, expected] of [
    ["quality:quick", quality("quick"), true],
    ["quality:full", quality("full"), true],
    ["quality:acceptance", quality("acceptance"), true],
    ["quality:acceptance", quality("acceptance", "--reuse-full"), true],
    ["quality:full", flagged("full"), true],
    ["quality:quick", quality("quick", "--list"), false],
    ["quality:acceptance", quality("acceptance", "--ci-stages"), false],
    ["quality:full", flagged("full", "--list"), false],
    // Other labels record whatever they run.
    ["focused", quality("acceptance", "--ci-stage=test:native"), true],
    ["quality:test", ["pnpm", "run", "quality:test"], true],
  ]) {
    assert.equal(isVerificationRun(label, command), expected, `${label}: ${command.join(" ")}`)
  }
  for (const [label, command, refusal] of [
    ["quality:acceptance", quality("acceptance", "--ci-stage=test:native"), /directly/],
    ["quality:acceptance", flagged("acceptance", "--ci-stage=test:native"), /directly/],
    ["quality:full", quality("full", "--reuse-full"), /Usage: node scripts\/quality\.mjs /],
    ["quality:quick", quality("quick", "--unknown"), /Usage: node scripts\/quality\.mjs /],
    ["quality:acceptance", quality("quick"), /quality:quick/],
    ["quality:test", quality("full"), /quality:full/],
    ["quality:full", ["pnpm", "run", "check"], /node scripts\/quality\.mjs full/],
    [
      "quality:quick",
      ["node", "-e", "0", "scripts/quality.mjs", "quick"],
      /scripts\/quality\.mjs quick/,
    ],
  ]) {
    assert.throws(
      () => isVerificationRun(label, command),
      refusal,
      `${label}: ${command.join(" ")}`,
    )
  }
})

test("quality gate labels record gate runs only, as scripts/quality.mjs reads its arguments", async () => {
  const output = await mkdtemp(join(tmpdir(), "goppi-check-record-"))
  const bin = await mkdtemp(join(tmpdir(), "goppi-check-record-bin-"))
  // The caller's shell may select acceptance scopes; these runs select none.
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GOPPI_ACCEPTANCE_")),
  )
  // Without a PATH no stage, Git or pnpm can start, so nothing here verifies anything.
  const record = (label, command, env = { PATH: "" }) => {
    const args = [recorder, "--output-dir", output, label, "--", ...command]
    const run = spawnSync(process.execPath, args, {
      cwd: root,
      encoding: "utf8",
      env,
      timeout: hangLimitMs,
    })
    assert.ifError(run.error)
    return run
  }
  const quality = (label, ...args) =>
    record(label, [process.execPath, "scripts/quality.mjs", ...args])
  const refused = (run, reason) => {
    assert.equal(run.status, 1)
    assert.match(run.stderr, reason)
    assert.doesNotMatch(run.stdout + run.stderr, /→|Verification record/)
  }
  try {
    const listed = quality("quality:acceptance", "acceptance", "--list")
    assert.equal(listed.status, 0, listed.stderr)
    assert.match(listed.stdout, /^pnpm run quality:test \(5 min\)\n/)
    const ciStages = quality("quality:acceptance", "acceptance", "--ci-stages")
    assert.equal(ciStages.status, 0, ciStages.stderr)
    assert.deepEqual(
      JSON.parse(ciStages.stdout),
      getAcceptanceCiStages().map((stage) => stage.label),
    )
    // A node flag before the script changes nothing.
    const flagged = record("quality:full", [
      process.execPath,
      "--no-warnings",
      "scripts/quality.mjs",
      "full",
      "--list",
    ])
    assert.equal(flagged.status, 0, flagged.stderr)
    // One CI stage is not the gate the label names, nor is another gate.
    refused(
      quality("quality:acceptance", "acceptance", "--ci-stage=test:e2e:answers"),
      /node scripts\/quality\.mjs acceptance --ci-stage=test:e2e:answers/,
    )
    refused(
      record("quality:acceptance", [
        process.execPath,
        "--no-warnings",
        "scripts/quality.mjs",
        "acceptance",
        "--ci-stage=test:e2e:answers",
      ]),
      /--ci-stage=test:e2e:answers/,
    )
    refused(quality("quality:acceptance", "quick"), /quality:quick/)
    refused(quality("quality:full", "full", "--reuse-full"), /^Usage: node scripts\/quality\.mjs /)
    assert.deepEqual(await readdir(output), [])
    // A gate run is recorded, here against a pnpm stand-in; so are other labels: a focused label
    // may time one CI stage, and a quality: label that names no gate is an ordinary check.
    await writeFile(join(bin, "pnpm"), "#!/bin/sh\nexit 0\n")
    await chmod(join(bin, "pnpm"), 0o755)
    const standIn = { ...environment, PATH: `${bin}:${environment.PATH}` }
    const recordedGate = record(
      "quality:quick",
      [process.execPath, "scripts/quality.mjs", "quick"],
      standIn,
    )
    assert.equal(recordedGate.status, 0, recordedGate.stderr)
    const focused = record(
      "focused",
      [process.execPath, "scripts/quality.mjs", "acceptance", "--ci-stage=test:e2e:answers"],
      standIn,
    )
    assert.equal(focused.status, 0, focused.stderr)
    const other = record("quality:test", [process.execPath, "-e", "console.log('ok')"], environment)
    assert.equal(other.status, 0, other.stderr)
    const records = await Promise.all(
      (await readdir(output)).map(async (name) =>
        JSON.parse(await readFile(join(output, name, "result.json"), "utf8")),
      ),
    )
    assert.deepEqual(records.map(({ label, status }) => `${label} ${status}`).sort(), [
      "focused passed",
      "quality:quick passed",
      "quality:test passed",
    ])
  } finally {
    await rm(output, { recursive: true, force: true })
    await rm(bin, { recursive: true, force: true })
  }
})

test("concurrent checks create separate records", async () => {
  const output = await mkdtemp(join(tmpdir(), "goppi-check-record-"))
  try {
    const run = () =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            recorder,
            "--output-dir",
            output,
            "focused",
            "--",
            process.execPath,
            "-e",
            "console.log('ok')",
          ],
          { cwd: root, stdio: "ignore" },
        )
        child.once("error", reject)
        child.once("close", (code) => resolve(code))
      })
    assert.deepEqual(await Promise.all([run(), run()]), [0, 0])
    assert.equal((await readdir(output)).length, 2)
  } finally {
    await rm(output, { recursive: true, force: true })
  }
})

test("interrupted checks remain incomplete and retain their signal", async () => {
  const output = await mkdtemp(join(tmpdir(), "goppi-check-record-"))
  try {
    const child = spawn(
      process.execPath,
      [
        recorder,
        "--output-dir",
        output,
        "focused",
        "--",
        process.execPath,
        "-e",
        "process.on('SIGTERM', () => process.exit(0));console.log('ready');setInterval(() => {}, 1000)",
      ],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    )
    await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.stdout.on("data", (chunk) => {
        if (chunk.includes("ready")) resolve()
      })
    })
    child.kill("SIGTERM")
    const code = await new Promise((resolve) => child.once("close", resolve))
    assert.equal(code, 143)
    const { record } = await recorded(output)
    assert.equal(record.status, "interrupted")
    assert.equal(record.signal, "SIGTERM")
  } finally {
    await rm(output, { recursive: true, force: true })
  }
})

test("an asynchronous log write failure terminates and reaps the owned check", async () => {
  const output = await mkdtemp(join(tmpdir(), "goppi-check-record-"))
  let checkPid
  try {
    const command = `
      import { Writable } from "node:stream";
      import { main } from ${JSON.stringify(recorder)};
      await main(["--output-dir", ${JSON.stringify(output)}, "focused", "--", process.execPath,
        "-e", "process.on('SIGTERM', () => {});console.log('check-pid=' + process.pid);setInterval(() => {}, 1000)"], {
          createLogStream: () => new Writable({ write(_chunk, _encoding, callback) {
            setImmediate(() => callback(Object.assign(new Error('log full'), { code: 'ENOSPC' })));
          }}),
          forceDelayMs: 50,
        });
    `
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", command], {
      cwd: root,
      encoding: "utf8",
      timeout: hangLimitMs,
    })
    checkPid = Number(/check-pid=(\d+)/.exec(run.stdout)?.[1])
    // At the limit spawnSync sends SIGTERM, which the recorder handles as an ordinary interruption.
    assert.ifError(run.error)
    assert.ok(Number.isSafeInteger(checkPid) && checkPid > 0, run.stderr)
    assert.equal(run.status, 1, run.stderr)
    const [runId] = await readdir(output)
    const record = JSON.parse(await readFile(join(output, runId, "result.json"), "utf8"))
    assert.equal(record.status, "failed")
    assert.equal(record.log, null)
    assert.throws(() => process.kill(checkPid, 0), { code: "ESRCH" })
  } finally {
    if (checkPid) {
      try {
        process.kill(checkPid, "SIGKILL")
      } catch {}
    }
    await rm(output, { recursive: true, force: true })
  }
})

test("a log failure lets the quality runner reap its detached stage", {
  skip: process.platform === "win32",
}, async () => {
  const output = await mkdtemp(join(tmpdir(), "goppi-check-nested-cleanup-"))
  const ready = join(output, "stage-ready.json")
  const stageCode = [
    "const fs = require('node:fs')",
    "process.on('SIGTERM', () => {})",
    `fs.writeFileSync(${JSON.stringify(`${ready}.partial`)}, JSON.stringify([process.pid, process.ppid]))`,
    `fs.renameSync(${JSON.stringify(`${ready}.partial`)}, ${JSON.stringify(ready)})`,
    "console.log('stage-ready')",
    "setInterval(() => {}, 1000)",
  ].join(";\n")
  // The stage limit is longer than the hang limit, so it cannot end a stage that nothing stopped.
  const qualityCode = `
    import { runStages } from ${JSON.stringify(new URL("../../scripts/quality.mjs", import.meta.url).href)};
    await runStages([{ label: 'nested', command: process.execPath,
      args: ['-e', ${JSON.stringify(stageCode)}], timeoutMs: ${2 * hangLimitMs} }],
      { log: () => {}, stdio: 'inherit', forceDelayMs: 150 })
      .catch(() => { process.exitCode = 1 });
  `
  // The recorder runs on a virtual clock that stops when the quality runner's production cleanup
  // window has passed. The recorder must not have killed the runner by then, and a slow runner
  // cannot lose a race against a clock that stands still.
  const command = `
    import { Writable } from 'node:stream';
    import { mock } from 'node:test';
    import { stageTerminationGraceMs } from ${JSON.stringify(new URL("../../scripts/quality.mjs", import.meta.url).href)};
    import { main } from ${JSON.stringify(new URL("../../scripts/record-verification.mjs", import.meta.url).href)};
    mock.timers.enable({ apis: ['setTimeout'] });
    await main(['--output-dir', ${JSON.stringify(output)}, 'focused', '--', process.execPath,
      '--input-type=module', '-e', ${JSON.stringify(qualityCode)}], {
      createLogStream: () => new Writable({ write(_chunk, _encoding, callback) {
        setImmediate(() => {
          callback(Object.assign(new Error('log full'), { code: 'ENOSPC' }));
          setImmediate(() => mock.timers.tick(stageTerminationGraceMs));
        });
      }}),
    });
  `
  const recorderProcess = spawn(process.execPath, ["--input-type=module", "-e", command], {
    cwd: root,
    stdio: "ignore",
  })
  let recorderCode
  const closed = new Promise((resolve) =>
    recorderProcess.once("close", (code) => {
      recorderCode = code
      resolve()
    }),
  )
  let stagePid
  let qualityPid
  try {
    ;[stagePid, qualityPid] = await observed("the nested stage started", () =>
      readFile(ready, "utf8").then(JSON.parse, () => undefined),
    )
    // The runner reaps its stage before it exits, so a stage that outlives the runner is orphaned.
    const outcome = await observed("the recorder finished", () => {
      if (recorderCode !== undefined) return `exit ${recorderCode}`
      if (!running(qualityPid) && running(stagePid)) return "orphaned stage"
    })
    assert.equal(outcome, "exit 1")
    const [runId] = (await readdir(output)).filter((name) => name !== "stage-ready.json")
    const record = JSON.parse(await readFile(join(output, runId, "result.json"), "utf8"))
    assert.equal(record.status, "failed")
    assert.equal(record.log, null)
    assert.equal(running(stagePid), false)
  } finally {
    if (stagePid) {
      try {
        process.kill(-stagePid, "SIGKILL")
      } catch {}
    }
    if (qualityPid) {
      try {
        process.kill(qualityPid, "SIGKILL")
      } catch {}
    }
    recorderProcess.kill("SIGKILL")
    await closed
    await rm(output, { recursive: true, force: true })
  }
})
